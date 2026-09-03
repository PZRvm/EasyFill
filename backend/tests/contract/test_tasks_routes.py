"""tasks 路由契约测试（阶段 5 步骤 4）：六端点成功/失败路径与安全守卫。

覆盖：
- 六端点全部挂 require_auth：无 Token → 401 AUTH_REQUIRED（含非 Bearer scheme）；
- 创建：成功信封形状、generate 缺 prompt 400（reason=prompt_required）、
  请求体非法 400（固定脱敏文案，不回显提示词）、重复指纹幂等（版本不变）；
- 上传：multipart 整批成功、MIME 不支持 400 FILE_UNSUPPORTED、空批次 400；
- 容量：通过 200 预算明细、超限 422 且任务停 capacity_checked 失败态、
  之后 generate 被 409 阻断（模型调用前阻断）；
- 生成：Mock 执行器注入缝（app.config["TASKS_GENERATION_RUNNER"]）成功闭环、
  缺 prompt/指纹不一致 400、form_fill 任务 409；
- 越权（他人任务）403 FORBIDDEN、不存在 404 TASK_NOT_FOUND；
- 负向断言：提示词原文不出现在任何服务端表行与请求日志（rg 语义等价扫描）。
"""

import io
import json
import logging

import pytest
from flask import Flask
from flask.testing import FlaskClient
from sqlalchemy import select

from src import config as src_config
from src.api.auth import service as auth_service
from src.api.tasks.service import task_service as task_service_module
from src.api.tasks.service.task_service import (
    GenerationContext,
    GenerationOutput,
    build_artifact_meta,
    reset_task_file_store,
)
from src.app import create_app
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase, RemoteTask
from src.schemas.responses import ApiResponse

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
def tasks_app(runner: FakeGenerationRunner) -> Flask:
    """tasks 专用应用：TestConfig + create_all + Fake 执行器注入缝。"""
    application = create_app(src_config.TestConfig())
    application.config["PROPAGATE_EXCEPTIONS"] = False
    application.config["TASKS_GENERATION_RUNNER"] = runner
    # 契约测试不经 Alembic 子进程：直接 create_all 建表后释放连接
    engine = create_database_engine(application.config["DATABASE_PATH"])
    ModelBase.metadata.create_all(engine)
    engine.dispose()
    return application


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
    """生成前置链路：创建（带提示词）→ 上传一份文本 → 容量通过。"""
    task_id = _create_generate_task(client, token_value).get_json()["data"]["task_id"]
    response = _upload(
        client, token_value, task_id, [("材料.txt", "text/plain", file_text.encode("utf-8"))]
    )
    assert response.status_code == 200, response.get_json()
    response = client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token_value))
    assert response.status_code == 200, response.get_json()
    return task_id


# ============================================================================
# 场景 1：鉴权守卫（六端点全量）
# ============================================================================


class TestAuthGuard:
    SIX_ENDPOINTS = [
        ("POST", "/api/tasks"),
        ("POST", "/api/tasks/{id}/files"),
        ("POST", "/api/tasks/{id}/capacity-check"),
        ("POST", "/api/tasks/{id}/generate"),
        ("GET", "/api/tasks/{id}"),
        ("POST", "/api/tasks/{id}/cancel"),
    ]

    @pytest.mark.parametrize(("method", "path"), SIX_ENDPOINTS)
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

    def test_capacity_check_before_files_returns_409(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]

        response = client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token))

        assert response.status_code == 409
        assert response.get_json()["error"]["code"] == "TASK_INVALID_STATE"


# ============================================================================
# 场景 4：容量复核（含超限阻断）
# ============================================================================


class TestCapacityCheckRoute:
    def test_capacity_pass_returns_budget_detail(self, client, token):
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]
        upload = _upload(
            client, token, task_id, [("材料.txt", "text/plain", "申请材料内容".encode())]
        )
        assert upload.status_code == 200

        response = client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token))

        assert response.status_code == 200
        data = response.get_json()["data"]
        assert data["passed"] is True
        assert data["file_count"] == 1
        assert data["files"][0]["file_name"] == "材料.txt"
        assert data["remaining_tokens"] >= 0
        # 信封经共享模型复验
        envelope = ApiResponse.model_validate(response.get_json())
        assert envelope.error is None

    def test_capacity_exceeded_returns_422_and_blocks_generate(self, client, token):
        # 约 10 万字符（2.5 万 token）输入：超 Mock 上限 32000（输入预算 22784）
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]
        big_text = "容量超限测试材料" * 13000
        upload = _upload(client, token, task_id, [("big.txt", "text/plain", big_text.encode())])
        assert upload.status_code == 200

        response = client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token))

        assert response.status_code == 422
        error = response.get_json()["error"]
        assert error["code"] == "CONTEXT_CAPACITY_EXCEEDED"
        assert error["retryable"] is False
        assert error["details"]["exceeded_tokens"] > 0
        # 任务停 capacity_checked 失败态
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "capacity_checked"
        assert status["error_code"] == "CONTEXT_CAPACITY_EXCEEDED"
        # 模型调用前阻断：generate 被状态机 + error_code 守卫拒绝
        blocked = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )
        assert blocked.status_code == 409
        assert blocked.get_json()["error"]["code"] == "TASK_INVALID_STATE"

    def test_capacity_recovery_via_reupload(self, client, token):
        # 容量失败 → 重传小材料 → 复核通过 → error_code 清除
        task_id = _create_generate_task(client, token).get_json()["data"]["task_id"]
        big_text = "容量超限测试材料" * 13000
        _upload(client, token, task_id, [("big.txt", "text/plain", big_text.encode())])
        exceeded = client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token))
        assert exceeded.status_code == 422

        _upload(client, token, task_id, [("small.txt", "text/plain", "精简材料".encode())])
        passed = client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token))

        assert passed.status_code == 200
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["error_code"] is None


# ============================================================================
# 场景 5：生成触发
# ============================================================================


class TestGenerateRoute:
    def test_generate_full_success_flow(self, client, token, runner):
        task_id = _prepared_task(client, token)

        response = client.post(
            f"/api/tasks/{task_id}/generate", json={"prompt": PROMPT}, headers=_auth(token)
        )

        assert response.status_code == 200
        data = response.get_json()["data"]
        assert set(data) == {"task_id", "status", "analysis_version", "markdown", "artifact_meta"}
        assert data["status"] == "completed"
        assert data["markdown"].startswith("# 契约测试生成结果")
        assert data["artifact_meta"]["artifact_type"] == "markdown"
        assert len(data["artifact_meta"]["content_hash"]) == 64
        # 执行器收到完整任务上下文（提示词原文只在请求栈内传递）
        assert runner.contexts[0].prompt == PROMPT
        assert runner.contexts[0].task_id == task_id
        # 状态视图同步为 completed
        status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
        assert status["status"] == "completed"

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
        client.post(f"/api/tasks/{task_id}/capacity-check", headers=_auth(token))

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
            ("POST", f"/api/tasks/{task_id}/capacity-check"),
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
        assert generated.status_code == 200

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
        assert generated.status_code == 200

        # 1) 表行级负向断言：全部 MVP 表行序列化后不含提示词原文
        engine = create_database_engine(tasks_app.config["DATABASE_PATH"])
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
        engine = create_database_engine(tasks_app.config["DATABASE_PATH"])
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
