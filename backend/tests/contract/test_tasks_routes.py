"""tasks 路由契约测试（阶段 5 步骤 4）：六端点成功/失败路径与安全守卫。

覆盖：
- 六端点全部挂 require_auth：无 Token → 401 AUTH_REQUIRED（含非 Bearer scheme）；
- 创建：成功信封形状、generate 缺 prompt 400（reason=prompt_required）、
  请求体非法 400（固定脱敏文案，不回显提示词）、重复指纹幂等（版本不变）；
- 上传：multipart 整批成功、MIME 不支持 400 FILE_UNSUPPORTED、空批次 400；
  之后 generate 被 409 阻断（模型调用前阻断）；
- 生成（SSE 批次步骤 2 起 202 受理）：受理载荷 GenerationAcceptedData 同构、
  轮询 GET /tasks/{id}（带上限，不用固定 sleep）至 completed 后断言产物；
  缺 prompt/指纹不一致 400、form_fill 任务 409；
- 越权（他人任务）403 FORBIDDEN、不存在 404 TASK_NOT_FOUND；
- 负向断言：提示词原文不出现在任何服务端表行与请求日志（rg 语义等价扫描）。
"""

import io
import json
import logging
import threading
import time

import pytest
from flask import Flask
from flask.testing import FlaskClient
from sqlalchemy import select

from src.api.auth import service as auth_service
from src.api.tasks.schema.generation import GenerationAcceptedData
from src.api.tasks.service import task_service as task_service_module
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    GenerationContext,
    GenerationOutput,
    build_artifact_meta,
    reset_task_file_store,
)
from src.app import create_app
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase, RemoteTask

# 契约冻结的默认测试凭据与任务输入（仅测试夹具，非任何真实数据）
PASSWORD = "super-secret-1"
ALICE = "alice"
BOB = "bob"
PROMPT = "请基于来源材料生成一份奖学金申请说明"
PROMPT_ALT = "请基于来源材料生成一份实习总结"
FILE_SET_HASH = "c" * 64
CLIENT_TASK_ID = "0b1b2c3d-1111-4222-8333-444455556666"

# 生成任务缺提示词时的固定 reason（契约冻结值）
REASON_PROMPT_REQUIRED = "prompt_required"


class FakeGenerationRunner:
    """契约测试注入的生成执行器：记录上下文、产出确定性 Markdown。"""

    def __init__(self) -> None:
        self.contexts: list[GenerationContext] = []

    def run(self, context: GenerationContext, adapted_files) -> GenerationOutput:
        self.contexts.append(context)
        markdown = (
            "# 契约测试生成结果\n\n"
            f"- 任务：{context.task_id}\n"
            f"- 版本：v{context.analysis_version}\n"
            f"- 来源：{len(adapted_files)} 份\n"
        )
        return GenerationOutput(markdown=markdown, artifact_meta=build_artifact_meta(markdown))


class BlockingFakeRunner(FakeGenerationRunner):
    """可阻塞的生成执行器：进入 run 后等待 release（幂等用例的确定性等待）。"""

    def __init__(self) -> None:
        super().__init__()
        self.entered = threading.Event()
        self.release = threading.Event()

    def run(self, context: GenerationContext, adapted_files) -> GenerationOutput:
        self.contexts.append(context)
        self.entered.set()
        # 防死锁上限 10s：用例未放行时自动继续触发终态
        self.release.wait(timeout=10)
        markdown = "# 幂等用例生成结果\n"
        return GenerationOutput(markdown=markdown, artifact_meta=build_artifact_meta(markdown))


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话工厂缓存 + 任务文件暂存。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def runner() -> FakeGenerationRunner:
    """共享的 Fake 生成执行器（断言执行器收到了任务上下文）。"""
    return FakeGenerationRunner()


@pytest.fixture
def tasks_app(runner: FakeGenerationRunner, mysql_test_config) -> Flask:
    """tasks 专用应用：TestConfig（当用例 MySQL schema）+ create_all + Fake 执行器注入缝。

    teardown 关停应用级生成执行服务（等待已在跑的执行体结束），防止后台线程
    跨用例触碰已被 DROP 的 schema。
    """
    application = create_app(mysql_test_config)
    application.config["PROPAGATE_EXCEPTIONS"] = False
    application.config["TASKS_GENERATION_RUNNER"] = runner
    # 契约测试不经 Alembic 子进程：直接 create_all 建表后释放连接
    engine = create_database_engine(application.config["DATABASE_URL"])
    ModelBase.metadata.create_all(engine)
    engine.dispose()
    yield application
    execution = application.extensions.get(GENERATION_EXECUTION_EXTENSION_KEY)
    if isinstance(execution, GenerationExecutionService):
        execution.shutdown(wait=True)


@pytest.fixture
def client(tasks_app: Flask) -> FlaskClient:
    return tasks_app.test_client()


@pytest.fixture
def token(client: FlaskClient) -> str:
    """注册默认账户并返回其访问令牌。"""
    body = client.post(
        "/api/auth/register", json={"login_name": ALICE, "password": PASSWORD}
    ).get_json()
    return body["data"]["token"]


def _auth(token_value: str | None) -> dict:
    return {"Authorization": f"Bearer {token_value}"} if token_value else {}


def _create_generate_task(client: FlaskClient, token_value: str, **overrides) -> object:
    payload = {
        "client_task_id": CLIENT_TASK_ID,
        "task_type": "generate",
        "file_set_hash": FILE_SET_HASH,
        "prompt": PROMPT,
    }
    payload.update(overrides)
    return client.post("/api/tasks", json=payload, headers=_auth(token_value))


def _upload(
    client: FlaskClient, token_value: str, task_id: str, files: list[tuple[str, str, bytes]]
):
    multipart = {"files": [(io.BytesIO(content), name, mime) for name, mime, content in files]}
    return client.post(
        f"/api/tasks/{task_id}/files",
        data=multipart,
        content_type="multipart/form-data",
        headers=_auth(token_value),
    )


def _prepared_task(
    client: FlaskClient, token_value: str, *, file_text: str = "奖学金申请材料内容"
) -> str:
    """生成前置链路：创建（带提示词）→ 上传一份文本（容量复核已移除）。"""
    task_id = _create_generate_task(client, token_value).get_json()["data"]["task_id"]
    response = _upload(
        client, token_value, task_id, [("材料.txt", "text/plain", file_text.encode("utf-8"))]
    )
    assert response.status_code == 200, response.get_json()
    return task_id


def _poll_status(
    client: FlaskClient,
    token_value: str,
    task_id: str,
    *,
    expected_status: str,
    timeout: float = 5.0,
) -> dict:
    """轮询 GET /tasks/{id} 至目标状态（带超时上限；不依赖固定 sleep 时序）。

    202 受理后生成在 easyfill-gen 后台线程执行，测试经状态端点确定性等待
    终态（SSE 端点随步骤 5 落地后契约测试再切换直接订阅）。
    """
    deadline = time.monotonic() + timeout
    last_payload: dict = {}
    while time.monotonic() < deadline:
        last_payload = client.get(f"/api/tasks/{task_id}", headers=_auth(token_value)).get_json()[
            "data"
        ]
        if last_payload["status"] == expected_status:
            return last_payload
        time.sleep(0.02)
    pytest.fail(f"任务 {task_id} 未在 {timeout}s 内进入 {expected_status}：{last_payload}")


# ============================================================================
# 场景 1：鉴权守卫（五端点全量）
# ============================================================================


class TestAuthGuard:
    # 五端点（capacity-check 已随容量复核移除，2026-09）
    FIVE_ENDPOINTS = [
        ("POST", "/api/tasks"),
        ("POST", "/api/tasks/{id}/files"),
        ("POST", "/api/tasks/{id}/generate"),
        ("GET", "/api/tasks/{id}"),
        ("POST", "/api/tasks/{id}/cancel"),
    ]

    @pytest.mark.parametrize(("method", "path"), FIVE_ENDPOINTS)
    def test_without_token_returns_401(self, client, method, path):
        url = path.format(id="0b1b2c3d-0000-4000-8000-000000000001")
        response = client.open(url, method=method)

        assert response.status_code == 401
        body = response.get_json()
        assert body["data"] is None
        assert body["error"]["code"] == "AUTH_REQUIRED"

    def test_non_bearer_scheme_rejected(self, client, token):
        response = client.post(
            "/api/tasks", json={}, headers={"Authorization": "Token abc.def.ghi"}
        )

        assert response.status_code == 401
        assert response.get_json()["error"]["code"] == "AUTH_REQUIRED"

    def test_garbage_token_rejected(self, client):
        response = client.get(
            "/api/tasks/0b1b2c3d-0000-4000-8000-000000000001",
            headers={"Authorization": "Bearer not.a.jwt"},
        )

        assert response.status_code == 401


# ============================================================================
# 场景 2：创建任务
# ============================================================================


class TestCreateTaskRoute:
    def test_create_success_envelope_shape(self, client, token):
        response = _create_generate_task(client, token)

        assert response.status_code == 200
        body = response.get_json()
        # 统一信封三键 + data 字段集合冻结
        assert set(body) == {"data", "error", "request_id"}
        assert body["error"] is None
        assert body["request_id"].startswith("req_")
        assert response.headers["X-Request-ID"] == body["request_id"]
        data = body["data"]
        assert set(data) == {
            "task_id",
            "client_task_id",
            "status",
            "task_type",
            "analysis_version",
            "file_set_hash",
            "prompt_hash",
            "provider_binding",
            "idempotent",
            "created_at",
        }
        assert data["status"] == "created"
        assert data["task_type"] == "generate"
        assert data["analysis_version"] == 1
        assert data["idempotent"] is False
        assert len(data["prompt_hash"]) == 64
        assert set(data["provider_binding"]) == {
            "provider_id",
            "model_id",
            "adapter_version",
            "capability_version",
        }
        # 无激活配置：Binding 固定为 Mock Provider 兜底口径
        assert data["provider_binding"]["provider_id"] == "mock"

    def test_generate_without_prompt_returns_400_with_reason(self, client, token):
        response = _create_generate_task(client, token, prompt=None)

        assert response.status_code == 400
        error = response.get_json()["error"]
        assert error["code"] == "INVALID_REQUEST"
        assert error["retryable"] is False
        assert error["details"] == {"reason": REASON_PROMPT_REQUIRED}

    def test_invalid_body_sanitized_without_prompt_leak(self, client, token):
        # 多余键 + 短 hash：pydantic 校验失败走固定脱敏文案，绝不回显提示词
        response = client.post(
            "/api/tasks",
            json={
                "client_task_id": CLIENT_TASK_ID,
                "task_type": "generate",
                "file_set_hash": "tooshort",
                "prompt": PROMPT,
                "extra": "field",
            },
            headers=_auth(token),
        )

        assert response.status_code == 400
        error = response.get_json()["error"]
        assert error["code"] == "INVALID_REQUEST"
        assert PROMPT not in json.dumps(error, ensure_ascii=False)

    def test_non_json_body_returns_400(self, client, token):
        response = client.post(
            "/api/tasks",
            data="not-a-json",
            content_type="application/json",
            headers=_auth(token),
        )

        assert response.status_code == 400
        assert response.get_json()["error"]["code"] == "INVALID_REQUEST"

    def test_same_fingerprint_retry_keeps_version(self, client, token):
        first = _create_generate_task(client, token).get_json()["data"]

        second = _create_generate_task(client, token).get_json()["data"]

        # 幂等命中：同任务 ID、版本不变、idempotent 标记翻转
        assert second["task_id"] == first["task_id"]
        assert second["analysis_version"] == first["analysis_version"] == 1
        assert second["idempotent"] is True

    def test_changed_prompt_reopens_new_version(self, client, token):
        first = _create_generate_task(client, token).get_json()["data"]

        second = _create_generate_task(client, token, prompt=PROMPT_ALT).get_json()["data"]

        assert second["task_id"] == first["task_id"]
        assert second["analysis_version"] == 2
        assert second["prompt_hash"] != first["prompt_hash"]


# ============================================================================
# 场景 3：文件整批上传
# ============================================================================


class TestUploadFilesRoute:
    def test_upload_batch_success(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]

        response = _upload(
            client,
            token,
            task_id,
            [
                ("a.txt", "text/plain", "第一份材料".encode()),
                ("b.txt", "text/plain; charset=utf-8", "第二份材料".encode()),
            ],
        )

        assert response.status_code == 200
        data = response.get_json()["data"]
        assert data["status"] == "files_received"
        assert data["file_count"] == 2
        # MIME 参数段被规范化剥离后进入响应
        assert data["files"][1]["mime_type"] == "text/plain"

    def test_unsupported_mime_rejects_whole_batch(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]

        response = _upload(
            client,
            token,
            task_id,
            [
                ("ok.txt", "text/plain", b"fine"),
                ("evil.exe", "application/x-msdownload", b"MZ"),
            ],
        )

        assert response.status_code == 400
        error = response.get_json()["error"]
        assert error["code"] == "FILE_UNSUPPORTED"
        assert error["details"] == {"file_name": "evil.exe"}
        # 整批原子：任务状态未流转
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "created"

    def test_missing_files_field_returns_400(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]

        response = client.post(
            f"/api/tasks/{task_id}/files",
            data={},
            content_type="multipart/form-data",
            headers=_auth(token),
        )

        assert response.status_code == 400
        error = response.get_json()["error"]
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"] == {"reason": "files_required"}


# ============================================================================
# 场景 4：容量复核端点已退役（2026-09 产品决策移除容量门禁）
# ============================================================================


class TestCapacityCheckRouteRetired:
    def test_capacity_check_endpoint_returns_404(self, client, token):
        # 端点已删除：任意任务 ID 访问 capacity-check 一律 404（URL 规则未命中）
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]

        response = client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token))

        assert response.status_code == 404


# ============================================================================
# 场景 5：生成触发
# ============================================================================


class TestGenerateRoute:
    def test_generate_full_success_flow(self, client, token, runner):
        task_id = _prepared_task(client, token)

        response = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )

        # 202 受理：统一信封 + GenerationAcceptedData 载荷（无 Markdown 正文——
        # 产物改由 SSE done 事件携带，正文断言移交后台终态后的执行器上下文）
        assert response.status_code == 202
        body = response.get_json()
        assert body["error"] is None
        data = body["data"]
        GenerationAcceptedData.model_validate(data)
        assert set(data) == {"task_id", "status", "stream_path", "analysis_version"}
        assert data["task_id"] == task_id
        assert data["status"] == "generating"
        assert data["stream_path"] == f"/api/tasks/{task_id}/events"
        assert data["analysis_version"] == 1

        # 后台执行确定性等待：轮询状态端点至 completed（上限 5s，非固定 sleep）
        status = _poll_status(client, token, task_id, expected_status="completed")
        assert status["error_code"] is None
        # 执行器收到完整任务上下文（提示词原文只在请求/执行线程栈内传递）
        assert runner.contexts[0].prompt == PROMPT
        assert runner.contexts[0].task_id == task_id

    def test_generate_idempotent_retrigger_while_running(self, tasks_app, client, token):
        # 幂等口径（主会话裁决）：任务在 generating 且执行器确实在跑 → 重复
        # 触发返回同一 202 载荷（不派生新版本）。用阻塞执行器保证"在跑"状态
        # 的确定性（快速执行器会在两次触发之间竞态完成）
        blocking = BlockingFakeRunner()
        tasks_app.config["TASKS_GENERATION_RUNNER"] = blocking
        task_id = _prepared_task(client, token)

        first = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )
        assert blocking.entered.wait(timeout=5)
        second = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )

        assert first.status_code == 202
        assert second.status_code == 202
        assert second.get_json()["data"] == first.get_json()["data"]
        blocking.release.set()
        _poll_status(client, token, task_id, expected_status="completed")
        # 幂等受理不派生第二次执行
        assert len(blocking.contexts) == 1

    def test_generate_completed_retrigger_returns_409(self, client, token):
        # 主会话裁决 #1：completed 再触发保持 409（"重新执行"走任务重建的
        # restart_version 路径），幂等 202 不适用于终态
        task_id = _prepared_task(client, token)
        assert (
            client.post(
                f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
            ).status_code
            == 202
        )
        _poll_status(client, token, task_id, expected_status="completed")

        response = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )

        assert response.status_code == 409
        assert response.get_json()["error"]["code"] == "TASK_INVALID_STATE"

    def test_generate_without_prompt_returns_400(self, client, token):
        task_id = _prepared_task(client, token)

        response = client.post(f"/api/tasks/{task_id}/generate", json={}, headers=_auth(token))

        assert response.status_code == 400
        assert response.get_json()["error"]["code"] == "INVALID_REQUEST"

    def test_generate_prompt_mismatch_returns_400(self, client, token):
        task_id = _prepared_task(client, token)

        response = client.post(
            f"/api/tasks/{task_id}/generate",
            json={"prompt": PROMPT_ALT},
            headers=_auth(token),
        )

        error = response.get_json()["error"]
        assert response.status_code == 400
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"] == {"reason": "prompt_mismatch"}

    def test_generate_for_form_fill_returns_409(self, client, token):
        created = client.post(
            "/api/tasks",
            json={
                "client_task_id": CLIENT_TASK_ID,
                "task_type": "form_fill",
                "file_set_hash": FILE_SET_HASH,
            },
            headers=_auth(token),
        )
        task_id = created.get_json()["data"]["task_id"]
        _upload(client, token, task_id, [("材料.txt", "text/plain", "填表材料".encode())])

        response = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": "提示词"}, headers=_auth(token)
        )

        assert response.status_code == 409
        assert response.get_json()["error"]["code"] == "TASK_INVALID_STATE"


# ============================================================================
# 场景 6：状态 / 取消 / 越权
# ============================================================================


class TestStatusAndCancelRoutes:
    def test_get_status_sanitized_view(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]

        response = client.get(f"/api/tasks/{task_id}", headers=_auth(token))

        assert response.status_code == 200
        data = response.get_json()["data"]
        assert set(data) == {
            "task_id",
            "client_task_id",
            "status",
            "task_type",
            "analysis_version",
            "error_code",
            "prompt_hash",
            "file_set_hash",
            "provider_binding",
            "created_at",
            "updated_at",
        }
        # 脱敏：状态视图只含指纹，不含提示词原文
        assert PROMPT not in json.dumps(data, ensure_ascii=False)

    def test_foreign_task_returns_403_forbidden(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]
        bob_token = client.post(
            "/api/auth/register", json={"login_name": BOB, "password": PASSWORD}
        ).get_json()["data"]["token"]

        for method, path in [
            ("GET", f"/api/tasks/{task_id}"),
            ("POST", f"/api/tasks/{task_id}/cancel"),
            ("POST", f"/api/tasks/{task_id}/files"),
        ]:
            response = client.open(path, method=method, headers=_auth(bob_token))
            assert response.status_code == 403
            assert response.get_json()["error"]["code"] == "FORBIDDEN"

    def test_unknown_task_returns_404(self, client, token):
        response = client.get(
            "/api/tasks/0b1b2c3d-0000-4000-8000-00000000dead", headers=_auth(token)
        )

        assert response.status_code == 404
        assert response.get_json()["error"]["code"] == "TASK_NOT_FOUND"

    def test_cancel_from_created_and_idempotent_retry(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]

        first = client.post(f"/api/tasks/{task_id}/cancel", headers=_auth(token))
        second = client.post(f"/api/tasks/{task_id}/cancel", headers=_auth(token))

        assert first.status_code == 200
        assert first.get_json()["data"] == {"task_id": task_id, "status": "cancelled"}
        assert second.status_code == 200
        assert second.get_json()["data"]["status"] == "cancelled"

    def test_cancel_completed_returns_409(self, client, token):
        task_id = _prepared_task(client, token)
        generated = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )
        assert generated.status_code == 202
        # 等待后台执行至 completed 后再取消（completed 终态拒绝的口径不变）
        _poll_status(client, token, task_id, expected_status="completed")

        response = client.post(f"/api/tasks/{task_id}/cancel", headers=_auth(token))

        assert response.status_code == 409
        assert response.get_json()["error"]["code"] == "TASK_INVALID_STATE"


# ============================================================================
# 场景 7：提示词原文不落任何服务端存储（负向断言）
# ============================================================================


class TestPromptNeverPersisted:
    def test_full_flow_leaves_no_prompt_plaintext_anywhere(self, tasks_app, client, token, caplog):
        caplog.set_level(logging.INFO, logger="src.app")
        task_id = _prepared_task(client, token)
        generated = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )
        assert generated.status_code == 202
        # 等待后台执行终态：终态落库完成后扫表（扫描面覆盖全部 MVP 表行）
        _poll_status(client, token, task_id, expected_status="completed")

        # 1) 表行级负向断言：全部 MVP 表行序列化后不含提示词原文
        engine = create_database_engine(tasks_app.config["DATABASE_URL"])
        try:
            with engine.connect() as connection:
                for table in ModelBase.metadata.sorted_tables:
                    rows = connection.execute(select(table)).mappings().all()
                    dumped = json.dumps(
                        [dict(row) for row in rows], ensure_ascii=False, default=str
                    )
                    assert PROMPT not in dumped, f"提示词原文泄漏进表 {table.name}"
        finally:
            engine.dispose()

        # 2) 日志级负向断言：请求期日志（含访问日志与错误文案）不含提示词原文
        assert PROMPT not in caplog.text

        # 3) 落库行确实只有指纹：remote_task.prompt_hash 为 64 位 hex
        engine = create_database_engine(tasks_app.config["DATABASE_URL"])
        try:
            from sqlalchemy.orm import sessionmaker

            factory = sessionmaker(bind=engine)
            with factory() as session:
                row = session.scalar(select(RemoteTask))
                assert row is not None
                assert row.prompt_hash is not None
                assert len(row.prompt_hash) == 64
                assert row.prompt_hash == task_service_module.hash_prompt(PROMPT)
        finally:
            engine.dispose()


# ============================================================================
# 场景 8：信封兼容回归（未知路径仍走传输层兜底）
# ============================================================================


class TestTransportEnvelopeRegression:
    def test_unknown_task_path_shape(self, client, token):
        response = client.get("/api/tasks/nope", headers=_auth(token))

        # 不存在的主键仍按 404 业务码处理（id 非法形状也走任务不存在路径）
        assert response.status_code == 404
        body = response.get_json()
        assert set(body) == {"data", "error", "request_id"}
        assert body["error"]["code"] == "TASK_NOT_FOUND"
