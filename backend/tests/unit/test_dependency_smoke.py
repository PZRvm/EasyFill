"""阶段 5 新增依赖冒烟测试：PyJWT / markitdown / langgraph / httpx / waitress。

目标（计划步骤 2）：只验证五个新依赖在当前 venv（Python 3.13）中安装可用、
基础能力正常，不覆盖业务语义——鉴权、文件适配、生成工作流等真实用法由
后续步骤（3/5/8）的模块测试承接。

冒烟纪律：全程不访问外网。httpx 经 WSGI 传输直连 Flask 测试应用；
waitress 在本机随机端口短暂起服务并在用例内完成关闭。
"""

import threading
import time
from typing import TypedDict

import httpx
import jwt
import pytest
from flask import Flask
from langgraph.graph import END, START, StateGraph
from markitdown import MarkItDown
from waitress.server import create_server

# PyJWT 2.13 对不足 32 字节的 HMAC 密钥会发 InsecureKeyLengthWarning，
# 冒烟密钥刻意取 32 字节以上，保持输出干净（与安全基线的密钥长度口径一致）
SMOKE_SECRET_KEY = "easyfill-dependency-smoke-secret-0123456789abcdef"


def _swallow_known_close_noise(*args: object) -> None:
    """静默 waitress 关闭期的已知线程噪声：见 TestWaitressSmoke 内注释。"""
    return None


class TestPyJwtSmoke:
    def test_encode_decode_round_trip(self):
        """JWT 签发/校验往返：HS256 签发后按同密钥解码，声明字段原样取回。"""
        now = int(time.time())
        # 声明结构对齐阶段 5 鉴权模块约定：sub + token_id + iat + exp
        token = jwt.encode(
            {"sub": "user-1", "token_id": "session-1", "iat": now, "exp": now + 600},
            SMOKE_SECRET_KEY,
            algorithm="HS256",
        )

        decoded = jwt.decode(token, SMOKE_SECRET_KEY, algorithms=["HS256"])

        assert decoded["sub"] == "user-1"
        assert decoded["token_id"] == "session-1"

    def test_expired_token_is_rejected(self):
        """过期 Token 必须在解码校验时被拒绝（ExpiredSignatureError）。"""
        now = int(time.time())
        expired = jwt.encode(
            {"sub": "user-1", "iat": now - 120, "exp": now - 60},
            SMOKE_SECRET_KEY,
            algorithm="HS256",
        )

        with pytest.raises(jwt.ExpiredSignatureError):
            jwt.decode(expired, SMOKE_SECRET_KEY, algorithms=["HS256"])


class TestMarkitdownSmoke:
    def test_convert_txt_fixture(self, tmp_path):
        """markitdown 转换 TXT 夹具：临时文件生成，适配产物保留原文内容。"""
        fixture = tmp_path / "smoke-source.txt"
        fixture.write_text("第一行：易填通依赖冒烟夹具\nsecond line for smoke", encoding="utf-8")

        result = MarkItDown().convert(str(fixture))

        # TXT 适配是"原文透传"语义：两行内容都必须完整出现在产物中，不允许截断
        assert "易填通依赖冒烟夹具" in result.text_content
        assert "second line for smoke" in result.text_content


class SmokeState(TypedDict, total=False):
    """LangGraph 冒烟状态：单个 steps 列表，节点按执行顺序追加标记。"""

    steps: list[str]


class TestLanggraphSmoke:
    def test_two_node_graph_runs_in_order(self):
        """langgraph 建两节点顺序图并跑通：状态沿 START → first → second → END 流转。"""

        def node_first(state: SmokeState) -> dict[str, list[str]]:
            return {"steps": state.get("steps", []) + ["first"]}

        def node_second(state: SmokeState) -> dict[str, list[str]]:
            return {"steps": state.get("steps", []) + ["second"]}

        builder = StateGraph(SmokeState)
        builder.add_node("first", node_first)
        builder.add_node("second", node_second)
        builder.add_edge(START, "first")
        builder.add_edge("first", "second")
        builder.add_edge("second", END)

        result = builder.compile().invoke({"steps": []})

        # 两个节点都恰好执行一次且顺序正确，说明图编排与状态合并可用
        assert result["steps"] == ["first", "second"]


class TestHttpxSmoke:
    def test_request_local_health_over_wsgi(self, app: Flask):
        """httpx 请求本地 health：经 WSGI 传输直连测试应用，不触外网。

        httpx 0.28 已移除 Client(app=...) 快捷方式，必须显式构造 WSGITransport。
        """
        transport = httpx.WSGITransport(app=app)
        with httpx.Client(transport=transport, base_url="http://testserver") as client:
            response = client.get("/api/health")

        assert response.status_code == 200
        envelope = response.json()
        # 断言统一信封形状：成功 data + null error + req_ 前缀请求 ID
        assert envelope["data"]["status"] == "ok"
        assert envelope["data"]["checks"]["database"] == "ok"
        assert envelope["error"] is None
        assert envelope["request_id"].startswith("req_")


class TestWaitressSmoke:
    def test_serve_app_and_shutdown(self, app: Flask):
        """waitress 生产服务冒烟：本机随机端口起服务、响应 health 后即关闭。

        waitress 的 asyncore 循环没有官方停止入口：主线程 close() 会让阻塞中的
        select() 在服务线程内抛 OSError(Errno 9)——这是已知的关闭期噪声（服务
        已正常退出），因此临时替换 threading.excepthook 静默该异常，避免冒烟
        输出被无关堆栈淹没。
        """
        # port=0 由系统分配空闲端口；create_server 返回即完成 bind。
        # 注意 waitress 3.x 的 effective_port 返回字符串，须转 int 再断言
        server = create_server(app, host="127.0.0.1", port=0)
        assert int(server.effective_port) > 0

        serve_thread = threading.Thread(target=server.run, daemon=True)
        original_hook = threading.excepthook
        threading.excepthook = _swallow_known_close_noise
        try:
            serve_thread.start()
            base_url = f"http://127.0.0.1:{server.effective_port}"
            # 服务线程就绪存在微小窗口，短暂重试直到首次请求成功（本地回环，毫秒级）
            response = None
            for _ in range(30):
                try:
                    response = httpx.get(f"{base_url}/api/health", timeout=2)
                    break
                except httpx.TransportError:
                    time.sleep(0.1)

            assert response is not None
            assert response.status_code == 200
            assert response.json()["data"]["status"] == "ok"
        finally:
            server.close()
            server.task_dispatcher.shutdown()
            serve_thread.join(timeout=5)
            threading.excepthook = original_hook

        # 服务线程必须真实退出，不向后续用例泄漏存活的服务
        assert not serve_thread.is_alive()
