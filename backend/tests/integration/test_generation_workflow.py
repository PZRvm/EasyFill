"""生成工作流集成测试（阶段 5 步骤 8）：LangGraph runner 的全链路与三类失败注入。

覆盖（容量精算节点已按产品决策移除，2026-09，四节点顺序图）：
- Mock Provider 全链路经 LangGraph runner：创建→上传→生成→completed，
  产物与元数据一致、workflow_checkpoint 落 completed 终态；
- 三种失败注入各自在正确节点阻断（检查点 workflow_state 的 failed@<node>
  是节点定位的权威证据），并断言 remote_task 状态与 error_code：
  ① 文件级适配失败（损坏字节文件）→ adapt_source_files；
  ② Provider 超时（Mock 文件名标记）→ generate_output；
  ③ 非法输出（Mock 子类注入空/超长产物）→ validate_model_output；
- 协作取消：生成进行中取消 → 工作流在节点边界中止，任务保持 cancelled
  终态（不被 failed 覆盖），Provider 取消面完成 request_id 登记（清理登记）；
- 检查点安全负向断言：全部 JSON 列不含提示词原文、不含 Markdown 正文、
  不含来源文件名，字段集合为恢复必需白名单。

说明：①损坏文件经 HTTP 上传闸口不可达（上传只做 MIME/字节校验），故构造
上传好材料后暂存被损坏字节替换的场景，直接以协议调用 runner 断言节点定位。
"""

import hashlib
import io
import json
import threading
from typing import Any

import pytest
from flask import Flask
from flask.testing import FlaskClient
from sqlalchemy import text

from src import config as src_config
from src.agent.adaptation.markitdown_adapter import adapt_source_file
from src.agent.providers.mock import GENERATION_MARKDOWN_MAX_LENGTH, MockProvider
from src.agent.workflows.graph import LangGraphGenerationRunner
from src.agent.workflows.nodes.generate_output import WorkflowMarkdownResult
from src.api.auth import service as auth_service
from src.api.tasks.service.task_service import (
    GenerationContext,
    get_task_file_store,
    reset_task_file_store,
)
from src.app import create_app
from src.errors import EasyFillError
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase

# 测试夹具常量（与契约测试同口径；仅测试数据，非任何真实凭据）
PASSWORD = "super-secret-1"
ALICE = "alice"
PROMPT = "请基于来源材料生成一份奖学金申请说明"
FILE_SET_HASH = "c" * 64
CLIENT_TASK_ID = "0b1b2c3d-1111-4222-8333-444455556666"

# 确定性高熵垃圾字节（与 test_adaptation 的损坏容器夹具同源）
CORRUPT_BYTES = hashlib.sha256(b"easyfill-corrupt-fixture").digest() * 2
PDF_MIME = "application/pdf"

# 检查点 JSON 列读取列集（与 workflow_checkpoint 表列一一对应）
_CHECKPOINT_COLUMNS = (
    "remote_task_id",
    "analysis_version",
    "version",
    "workflow_state",
    "field_decisions_json",
    "user_input_json",
    "provider_binding_json",
    "request_summary_json",
)


# ============================================================================
# 夹具与链路助手
# ============================================================================


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话工厂缓存 + 任务文件暂存。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def workflow_app(mysql_test_config) -> Flask:
    """工作流专用应用：TestConfig（当用例 MySQL schema）+ create_all + 默认 LangGraph runner 注入。

    app.py 工厂已注入 LangGraphGenerationRunner（本步骤接线，构造期捕获
    config.DATABASE_URL 即当用例 schema）；本夹具在 teardown 释放其惰性
    engine，避免残留连接指向已被 DROP 的 schema。
    """
    application = create_app(mysql_test_config)
    application.config["PROPAGATE_EXCEPTIONS"] = False
    engine = create_database_engine(application.config["DATABASE_URL"])
    ModelBase.metadata.create_all(engine)
    engine.dispose()
    yield application
    runner = application.config.get("TASKS_GENERATION_RUNNER")
    if isinstance(runner, LangGraphGenerationRunner):
        runner.close()


@pytest.fixture
def inject_runner(workflow_app: Flask):
    """替换应用级生成执行器（同一 TASKS_GENERATION_RUNNER 注入缝）并登记清理。"""
    registered: list[LangGraphGenerationRunner] = []

    def _inject(runner: LangGraphGenerationRunner) -> None:
        workflow_app.config["TASKS_GENERATION_RUNNER"] = runner
        registered.append(runner)

    yield _inject
    for runner in registered:
        runner.close()


@pytest.fixture
def client(workflow_app: Flask) -> FlaskClient:
    return workflow_app.test_client()


@pytest.fixture
def token(client: FlaskClient) -> str:
    """注册默认账户并返回其访问令牌。"""
    body = client.post(
        "/api/auth/register", json={"login_name": ALICE, "password": PASSWORD}
    ).get_json()
    return body["data"]["token"]


def _auth(token_value: str) -> dict:
    return {"Authorization": f"Bearer {token_value}"}


def _create_generate_task(client: FlaskClient, token_value: str) -> dict:
    """创建生成任务，返回 data 载荷（含 task_id 与 Binding 四元组）。"""
    response = client.post(
        "/api/tasks",
        json={
            "client_task_id": CLIENT_TASK_ID,
            "task_type": "generate",
            "file_set_hash": FILE_SET_HASH,
            "prompt": PROMPT,
        },
        headers=_auth(token_value),
    )
    assert response.status_code == 200, response.get_json()
    return response.get_json()["data"]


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


def _prepare_task(
    client: FlaskClient,
    token_value: str,
    *,
    file_name: str = "材料.txt",
    file_text: str = "奖学金申请材料内容",
) -> dict:
    """生成前置链路：创建（带提示词）→ 上传一份文本（容量复核已移除）；返回创建载荷。"""
    created = _create_generate_task(client, token_value)
    upload = _upload(
        client,
        token_value,
        created["task_id"],
        [(file_name, "text/plain", file_text.encode("utf-8"))],
    )
    assert upload.status_code == 200, upload.get_json()
    return created


def _runner_context(created: dict, request_id: str) -> GenerationContext:
    """按服务层同口径构造执行器上下文（直接驱动 runner 时使用）。"""
    return GenerationContext(
        task_id=created["task_id"],
        task_type="generate",
        analysis_version=created["analysis_version"],
        prompt=PROMPT,
        provider_binding=created["provider_binding"],
        request_id=request_id,
    )


def _declared_files_from_store(task_id: str) -> list:
    """按服务层同口径从暂存适配出协议入参（声明侧适配产物）。"""
    return [
        adapt_source_file(file.file_name, file.mime_type, file.content)
        for file in get_task_file_store().load(task_id)
    ]


def _checkpoint_rows(database_url: str) -> list[dict[str, Any]]:
    """直连 MySQL 读取全部检查点行（绕过 ORM，断言真实落库内容）。

    原直连 sqlite3，引擎切换后按 DSN 经 SQLAlchemy 裸 SQL 读取；每次独立
    建/释 engine，避免连接跨用例指向已被 DROP 的 schema。
    显式 ORDER BY version：InnoDB 无插入顺序保证（SQLite 时代恰好按序返回），
    与仓储 list_by_task_version 的升序口径一致。
    """
    engine = create_database_engine(database_url)
    try:
        with engine.connect() as connection:
            rows = connection.execute(
                text(
                    "SELECT remote_task_id, analysis_version, version, workflow_state, "
                    "field_decisions_json, user_input_json, provider_binding_json, "
                    "request_summary_json FROM workflow_checkpoint "
                    "ORDER BY version ASC"
                )
            ).all()
    finally:
        engine.dispose()
    return [dict(zip(_CHECKPOINT_COLUMNS, row, strict=True)) for row in rows]


def _raw_checkpoint_text(database_url: str) -> str:
    """全部检查点行的原文拼接（负向断言的扫描语料）。"""
    return json.dumps(_checkpoint_rows(database_url), ensure_ascii=False, default=str)


def _temporary_file_count(database_url: str, task_id: str) -> int:
    """统计任务的 Provider 临时文件登记行数（Mock 语义应为 0）。"""
    engine = create_database_engine(database_url)
    try:
        with engine.connect() as connection:
            (count,) = connection.execute(
                text(
                    "SELECT COUNT(*) FROM provider_temporary_file WHERE remote_task_id = :task_id"
                ),
                {"task_id": task_id},
            ).one()
            return int(count)
    finally:
        engine.dispose()


# ============================================================================
# 场景 1：Mock 全链路（经 LangGraph runner）
# ============================================================================


class TestFullChainThroughLangGraph:
    def test_full_chain_completes_via_langgraph_runner(self, client, token, workflow_app):
        created = _prepare_task(client, token)

        response = client.post(
            f"/api/tasks/{created['task_id']}/generate",
            json={"prompt": PROMPT},
            headers=_auth(token),
        )

        assert response.status_code == 200, response.get_json()
        data = response.get_json()["data"]
        assert data["status"] == "completed"
        assert data["analysis_version"] == 1
        # Mock Provider 确定性产物（回显来源清单 + 提示词 + 版本）
        assert data["markdown"].startswith("# 易填通生成结果")
        assert data["artifact_meta"]["artifact_type"] == "markdown"
        assert data["artifact_meta"]["character_count"] == len(data["markdown"])
        assert (
            data["artifact_meta"]["content_hash"]
            == hashlib.sha256(data["markdown"].encode("utf-8")).hexdigest()
        )
        # 任务终态与检查点（completed，version 从 1 起）
        status = client.get(f"/api/tasks/{created['task_id']}", headers=_auth(token)).get_json()[
            "data"
        ]
        assert status["status"] == "completed"
        assert status["error_code"] is None
        rows = _checkpoint_rows(workflow_app.config["DATABASE_URL"])
        assert len(rows) == 1
        row = rows[0]
        assert row["remote_task_id"] == created["task_id"]
        assert row["analysis_version"] == 1
        assert row["version"] == 1
        assert row["workflow_state"] == "completed"
        # Binding 快照与任务固定四元组一致（恢复时一致性校验依据）
        assert json.loads(row["provider_binding_json"]) == created["provider_binding"]
        summary = json.loads(row["request_summary_json"])
        assert summary["request_id"].startswith("req_")
        assert summary["node"] == "validate_model_output"
        assert summary["file_count"] == 1
        assert summary["artifact_character_count"] == len(data["markdown"])
        # 摘要白名单：不得出现白名单之外的键（容量 token 摘要已随容量节点移除）
        assert set(summary) <= {
            "request_id",
            "node",
            "file_count",
            "artifact_content_hash",
            "artifact_character_count",
            "error_code",
            "exception_type",
        }

    def test_embedded_image_docx_chain_and_checkpoint_no_base64(self, client, token, workflow_app):
        """嵌入图安全收口【2026-09 多模态批次】：带图 docx 全链路 completed，且
        workflow_checkpoint 全部 JSON 列不含 data:image / base64 片段——嵌入图片
        字节只允许进入 Provider 请求栈，与提示词原文同一安全口径。

        断言有效性自证：先经 adapt_source_file 证明测试输入确实携带嵌入图
        （占位符 + embedded_images 非空），避免"输入没图导致空转绿"。
        """
        from io import BytesIO

        from docx import Document
        from docx.shared import Inches
        from PIL import Image

        # 内存生成 png 并嵌入 docx（与 unit 夹具同口径，零仓库外依赖）
        buffer = BytesIO()
        Image.new("RGB", (32, 32), color=(200, 30, 30)).save(buffer, format="PNG")
        buffer.seek(0)
        doc = Document()
        doc.add_paragraph("嵌入图安全验证正文：简历项目经历。")
        doc.add_picture(buffer, width=Inches(1))
        doc.add_paragraph("图片之后的第二段正文。")
        docx_io = BytesIO()
        doc.save(docx_io)
        docx_bytes = docx_io.getvalue()

        # 自证：适配后占位符就位且 embedded_images 携带字节
        adapted_probe = adapt_source_file(
            "嵌入图文档.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            docx_bytes,
        )
        assert "#image1.png" in adapted_probe.text or "未附上" in adapted_probe.text
        assert len(adapted_probe.embedded_images) == 1
        assert adapted_probe.embedded_images[0].mime_type == "image/png"

        # 全链路：创建 → 上传 → 生成 completed（Mock Provider，走真实 LangGraph）
        created = _create_generate_task(client, token)
        task_id = created["task_id"]
        upload = _upload(
            client,
            token,
            task_id,
            [
                (
                    "嵌入图文档.docx",
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    docx_bytes,
                )
            ],
        )
        assert upload.status_code == 200, upload.get_json()

        response = client.post(
            f"/api/tasks/{task_id}/generate",
            json={"prompt": PROMPT},
            headers=_auth(token),
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json()["data"]["status"] == "completed"

        # 负向断言：检查点全部 JSON 列不含图片数据痕迹
        raw = _raw_checkpoint_text(workflow_app.config["DATABASE_URL"])
        assert "data:image" not in raw
        assert ";base64," not in raw
        assert "image1.png" not in raw

    def test_scanned_pdf_full_chain_and_checkpoint_no_renders(self, client, token, workflow_app):
        """扫描 PDF 行为变更【2026-09 第二批次】：纯扫描件不再 FILE_UNREADABLE
        阻断——页级渲染页图进上下文，全链路 completed；渲染页 PNG 不进
        workflow_checkpoint 任何 JSON 列（与嵌入图同一安全口径）。

        断言有效性自证：先经 adapt_source_file 证明夹具确实无文字层且产出页图，
        避免"夹具意外有文字层导致空转绿"。
        """
        from io import BytesIO

        from PIL import Image

        # PIL 多图 PDF（纯图像无文字层）＝扫描件形态夹具
        pages = []
        for color in [(180, 40, 40), (40, 80, 180)]:
            buf = BytesIO()
            Image.new("RGB", (320, 450), color=color).save(buf, format="PDF")
            pages.append(buf.getvalue())
        merged = BytesIO()
        Image.new("RGB", (320, 450), color=(180, 40, 40)).save(
            merged,
            format="PDF",
            save_all=True,
            append_images=[Image.new("RGB", (320, 450), color=(40, 80, 180))],
        )
        pdf_bytes = merged.getvalue()

        # 自证：无文字层 + 页图产出（不抛 FILE_UNREADABLE + embedded_images 非空）
        from src.agent.adaptation.markitdown_adapter import adapt_source_file

        adapted_probe = adapt_source_file("扫描证书.pdf", "application/pdf", pdf_bytes)
        assert "扫描件，无文字层" in adapted_probe.text
        assert "#第1页.png" in adapted_probe.text
        assert len(adapted_probe.embedded_images) == 2

        # 全链路：创建 → 上传 → 生成 completed（Mock Provider 回显来源清单）
        created = _create_generate_task(client, token)
        task_id = created["task_id"]
        upload = _upload(client, token, task_id, [("扫描证书.pdf", "application/pdf", pdf_bytes)])
        assert upload.status_code == 200, upload.get_json()

        response = client.post(
            f"/api/tasks/{task_id}/generate",
            json={"prompt": PROMPT},
            headers=_auth(token),
        )
        assert response.status_code == 200, response.get_json()
        assert response.get_json()["data"]["status"] == "completed"

        # 负向：检查点全部 JSON 列不含渲染页痕迹（base64/媒体名）
        raw = _raw_checkpoint_text(workflow_app.config["DATABASE_URL"])
        assert "data:image" not in raw
        assert ";base64," not in raw
        assert "第1页.png" not in raw

    def test_checkpoints_store_no_prompt_or_markdown(self, client, token, workflow_app):
        """负向断言：检查点 JSON 列不含提示词原文、产物正文与来源文件名。"""
        created = _prepare_task(client, token)
        response = client.post(
            f"/api/tasks/{created['task_id']}/generate",
            json={"prompt": PROMPT},
            headers=_auth(token),
        )
        assert response.status_code == 200
        markdown = response.get_json()["data"]["markdown"]

        raw = _raw_checkpoint_text(workflow_app.config["DATABASE_URL"])
        assert PROMPT not in raw
        assert markdown[:40] not in raw
        assert "材料.txt" not in raw
        # 生成分支无字段决策与人工输入，两个 JSON 列必须是 JSON null
        # （SQLAlchemy JSON 序列化 None 为字面量 'null' 字符串，解析后判定）
        rows = _checkpoint_rows(workflow_app.config["DATABASE_URL"])
        for row in rows:
            for column in ("field_decisions_json", "user_input_json"):
                value = row[column]
                parsed = json.loads(value) if isinstance(value, str) else value
                assert parsed is None


# ============================================================================
# 场景 2：三类失败注入（各自在正确节点阻断）
# ============================================================================


class TestFailureInjections:
    def test_adapt_failure_blocks_at_adapt_node(self, client, token, workflow_app):
        """①损坏字节文件：直接驱动 runner，在 adapt 节点整批失败。

        损坏文件经 HTTP 上传闸口不可达（上传只做 MIME/字节校验，适配在生成
        阶段执行），故构造上传好材料后暂存被损坏字节替换的场景，直接以协议
        调用 runner，断言 FILE_UNREADABLE 与 failed@adapt_source_files 检查点；
        runner 不改写任务状态（状态流转归服务层），任务保持 files_received。
        """
        created = _prepare_task(client, token)
        task_id = created["task_id"]
        # 先取协议入参（好材料的声明侧适配产物），再整批替换暂存为损坏 PDF
        # （MIME 在白名单、字节非空，能通过上传闸口；若先损坏再取声明，会在
        # 测试助手内提前抛出文件错误，绕开被测的 runner 路径）
        declared = _declared_files_from_store(task_id)
        get_task_file_store().store(task_id, [("bad.pdf", PDF_MIME, CORRUPT_BYTES)])

        runner = workflow_app.config["TASKS_GENERATION_RUNNER"]
        with pytest.raises(EasyFillError) as exc_info:
            runner.run(_runner_context(created, "req_it_adapt_0001"), declared)

        error = exc_info.value
        assert error.code == "FILE_UNREADABLE"
        assert error.status_code == 400
        assert error.details == {"file_name": "bad.pdf"}
        # 阻断节点锁定：检查点 workflow_state 指向 adapt 节点
        rows = _checkpoint_rows(workflow_app.config["DATABASE_URL"])
        assert [row["workflow_state"] for row in rows] == ["failed@adapt_source_files"]
        # 同一版本重跑：检查点 version 递增（恢复点按序重放依据）
        with pytest.raises(EasyFillError):
            runner.run(_runner_context(created, "req_it_adapt_0002"), declared)
        rows = _checkpoint_rows(workflow_app.config["DATABASE_URL"])
        assert [row["version"] for row in rows] == [1, 2]
        # 任务状态不被 runner 改写（runner 契约：只抛错，流转归服务层）
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "files_received"

    def test_corrupt_upload_is_blocked_at_generate(self, client, token):
        """①'服务层闸口（对照）：损坏文件上传通过，生成时适配失败转 failed。"""
        created = _create_generate_task(client, token)
        upload = _upload(client, token, created["task_id"], [("bad.pdf", PDF_MIME, CORRUPT_BYTES)])
        assert upload.status_code == 200

        response = client.post(
            f"/api/tasks/{created['task_id']}/generate",
            json={"prompt": PROMPT},
            headers=_auth(token),
        )

        assert response.status_code == 400
        assert response.get_json()["error"]["code"] == "FILE_UNREADABLE"
        status = client.get(f"/api/tasks/{created['task_id']}", headers=_auth(token)).get_json()[
            "data"
        ]
        assert status["status"] == "failed"
        assert status["error_code"] == "FILE_UNREADABLE"

    def test_provider_timeout_blocks_at_generate_node(self, client, token, workflow_app):
        """③Provider 超时（Mock 文件名标记）：在唯一模型调用节点阻断。"""
        created = _prepare_task(client, token, file_name="模拟AI超时.txt")

        response = client.post(
            f"/api/tasks/{created['task_id']}/generate",
            json={"prompt": PROMPT},
            headers=_auth(token),
        )

        assert response.status_code == 504
        error = response.get_json()["error"]
        assert error["code"] == "PROVIDER_TIMEOUT"
        assert error["retryable"] is True
        status = client.get(f"/api/tasks/{created['task_id']}", headers=_auth(token)).get_json()[
            "data"
        ]
        assert status["status"] == "failed"
        assert status["error_code"] == "PROVIDER_TIMEOUT"
        rows = _checkpoint_rows(workflow_app.config["DATABASE_URL"])
        assert [row["workflow_state"] for row in rows] == ["failed@generate_output"]
        assert json.loads(rows[0]["request_summary_json"])["error_code"] == "PROVIDER_TIMEOUT"

    @pytest.mark.parametrize(
        ("injected_markdown", "reason"),
        [
            ("", "markdown_empty"),
            ("x" * (GENERATION_MARKDOWN_MAX_LENGTH + 1), "markdown_too_long"),
        ],
        ids=["empty", "overlong"],
    )
    def test_invalid_output_blocks_at_validate_node(
        self, client, token, workflow_app, inject_runner, injected_markdown, reason
    ):
        """④非法输出（Mock 注入空/超长产物）：Provider 正常返回，validate 节点阻断。"""

        class InvalidOutputMockProvider(MockProvider):
            """Mock 子类：绕过抛错路径，直接返回注入产物供 validate 节点拦截。"""

            def structured_generate(self, *, operation, payload, response_schema):
                self._raise_injected_failure(payload)
                return WorkflowMarkdownResult(markdown=injected_markdown)

        inject_runner(
            LangGraphGenerationRunner(
                database_url=workflow_app.config["DATABASE_URL"],
                config=src_config.TestConfig(),
                providers={"mock": InvalidOutputMockProvider()},
            )
        )
        created = _prepare_task(client, token)

        response = client.post(
            f"/api/tasks/{created['task_id']}/generate",
            json={"prompt": PROMPT},
            headers=_auth(token),
        )

        assert response.status_code == 502
        error = response.get_json()["error"]
        assert error["code"] == "PROVIDER_INVALID_OUTPUT"
        assert error["details"]["reason"] == reason
        status = client.get(f"/api/tasks/{created['task_id']}", headers=_auth(token)).get_json()[
            "data"
        ]
        assert status["status"] == "failed"
        assert status["error_code"] == "PROVIDER_INVALID_OUTPUT"
        rows = _checkpoint_rows(workflow_app.config["DATABASE_URL"])
        assert [row["workflow_state"] for row in rows] == ["failed@validate_model_output"]
        # 失败注入场景同样满足负向断言：无原文无正文
        raw = _raw_checkpoint_text(workflow_app.config["DATABASE_URL"])
        assert PROMPT not in raw


# ============================================================================
# 场景 3：协作取消（节点边界中止 + 清理登记）
# ============================================================================


class TestCollaborativeCancellation:
    def test_cancel_during_generation_aborts_at_node_boundary(
        self, client, token, workflow_app, inject_runner
    ):
        """生成进行中取消：validate 节点边界检测到 cancelled 并中止。

        断言四点：
        1. 任务保持 cancelled 终态（HTTPException 中止信号穿透服务层，不被
           failed 流转覆盖）；
        2. Provider 取消面完成 request_id 登记（清理登记就位）；
        3. 检查点记录 cancelled@validate_model_output（中止节点可定位）；
        4. Mock 无临时文件上传，provider_temporary_file 登记空集。
        """
        entered = threading.Event()
        release = threading.Event()

        class BlockingMockProvider(MockProvider):
            """可控 Mock：模型调用阻塞至主线程完成取消，再正常返回产物。"""

            def structured_generate(self, *, operation, payload, response_schema):
                entered.set()
                assert release.wait(timeout=10), "模型调用阻塞超时"
                return super().structured_generate(
                    operation=operation, payload=payload, response_schema=response_schema
                )

        provider = BlockingMockProvider()
        inject_runner(
            LangGraphGenerationRunner(
                database_url=workflow_app.config["DATABASE_URL"],
                config=src_config.TestConfig(),
                providers={"mock": provider},
            )
        )
        created = _prepare_task(client, token)
        task_id = created["task_id"]

        generate_result: dict[str, Any] = {}

        def _do_generate() -> None:
            # 独立测试客户端：Flask test client 不保证跨线程共享安全
            with workflow_app.test_client() as thread_client:
                generate_result["response"] = thread_client.post(
                    f"/api/tasks/{task_id}/generate",
                    json={"prompt": PROMPT},
                    headers=_auth(token),
                )

        worker = threading.Thread(target=_do_generate)
        worker.start()
        try:
            assert entered.wait(timeout=10), "生成线程未进入模型调用节点"
            cancelled = client.post(f"/api/tasks/{task_id}/cancel", headers=_auth(token))
            assert cancelled.status_code == 200
            assert cancelled.get_json()["data"]["status"] == "cancelled"
        finally:
            release.set()
        worker.join(timeout=15)
        assert not worker.is_alive(), "生成线程未在超时内退出"

        response = generate_result["response"]
        # 中止信号经统一错误处理器转 409 信封（通用 4xx 映射：REQUEST_FAILED）
        assert response.status_code == 409
        assert response.get_json()["error"]["retryable"] is False
        # 1) 任务保持 cancelled 终态（关键：未被 generate 失败路径覆盖为 failed）
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "cancelled"
        assert status["error_code"] is None
        # 2) Provider 取消登记的 request_id 与检查点摘要一致
        rows = _checkpoint_rows(workflow_app.config["DATABASE_URL"])
        assert [row["workflow_state"] for row in rows] == ["cancelled@validate_model_output"]
        summary = json.loads(rows[0]["request_summary_json"])
        assert provider.cancelled_request_ids == {summary["request_id"]}
        # 4) Mock 登记空集：生成任务不产生 provider_temporary_file 行
        assert _temporary_file_count(workflow_app.config["DATABASE_URL"], task_id) == 0
