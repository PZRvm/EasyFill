"""填表分析触发端点契约测试（阶段 6 步骤 4：POST /api/tasks/{id}/analyze）。

覆盖（阶段 6 计划 §5 步骤 4 验收口径）：
- 合法受理：form_fill 任务 + xlsx 目标表 + 1 份 txt 来源 → 202、
  data.status=="analyzing"、stream_path 正确、GET status 为 analyzing；
- 任务类型守卫：generate 任务触发 analyze → 409 TASK_INVALID_STATE；
- 状态机守卫：未上传文件（created 态）→ 409；
- 声明校验：目标表缺失/非 xlsx 400 TARGET_FILE_REQUIRED、两份同名目标表
  → 400 INVALID_REQUEST（reason=target_name_ambiguous）、来源声明少一份/
  声明不存在 400 SOURCE_FILE_REQUIRED；
- form_schema 非法：output_schema_version 错误 → 400 FORM_SCHEMA_INVALID；
  结构非法 → 400 INVALID_REQUEST（固定脱敏文案，不回显提交值）；
- prompt 指纹：任务未存指纹但请求携带 prompt / 指纹不一致 → 400（固定
  脱敏文案，提示词原文不得出现在错误响应）；
- 归属守卫：未登录 401、他人任务 403、不存在 404；
- 幂等受理：挂起执行器保持"在跑"→ 重复触发 → 两次 202 载荷完全相同。

执行段说明（步骤 8 更新）：202 即提交真后台执行（LangGraph 填表工作流），
受理层断言经挂起桩（HangingAnalysisRunner）获得确定性的 analyzing 停留；
SSE 事件序、终态与恢复断言见 test_analysis_stream.py 与
integration/test_analysis_recovery.py。
"""

import io
import json
import threading
from typing import Any

import pytest
from flask import Flask
from flask.testing import FlaskClient

from src.api.auth import service as auth_service
from src.api.tasks.schema.analysis import ANALYSIS_OUTPUT_SCHEMA_VERSION
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    ANALYZE_FOR_GENERATE_MESSAGE,
    PROMPT_MISMATCH_MESSAGE,
    reset_task_file_store,
)
from src.app import create_app
from src.errors import CODE_INVALID_REQUEST
from src.persistence.db import create_database_engine
from src.persistence.models import ModelBase

# 契约冻结的默认测试凭据与任务输入（仅测试夹具，非任何真实数据）
PASSWORD = "super-secret-1"
ALICE = "alice"
BOB = "bob"
ANALYZE_PROMPT = "请如实依据来源材料填写目标表格"
ANALYZE_PROMPT_ALT = "另一份提示词，指纹必然不同"
FILE_SET_HASH = "d" * 64
CLIENT_TASK_ID = "2c2d3e4f-1111-4222-8333-444455557777"

# 填表链路测试文件（上传仅校验 MIME 白名单与字节非空，xlsx 内容无需真实工作簿）
TARGET_FILE_NAME = "个人信息与竞赛成果汇总表.xlsx"
TARGET_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
TARGET_FILE_BYTES = b"PK\x03\x04target-workbook-bytes"
SOURCE_FILE_NAME = "奖学金申请材料.txt"
SOURCE_FILE_TEXT = "姓名：张三；联系电话：13800000000"

# 最小合法 Form Schema（写入白名单快照；结构校验在 AnalyzeTriggerData 模型层）
FORM_SCHEMA = {
    "workbook_name": TARGET_FILE_NAME,
    "schema_version": "form-schema-v1",
    "fields": [
        {
            "id": "field_name",
            "label": "姓名",
            "sheet": "汇总表",
            "target_range": "C2",
            "data_type": "string",
            "required": True,
            "generative": False,
        },
        {
            "id": "field_phone",
            "label": "联系电话",
            "sheet": "汇总表",
            "target_range": "C3",
            "data_type": "string",
            "required": True,
            "generative": False,
        },
    ],
    "unrecognized_regions": [],
}

# router 层请求体非法的固定脱敏文案（与 router.INVALID_TASK_REQUEST_MESSAGE 同值；
# 不 import 路由模块私有常量，契约断言用冻结字符串）
SANITIZED_REQUEST_MESSAGE = "请求参数无效：任务参数不符合要求"


class HangingAnalysisRunner:
    """挂起桩：进入 run 即阻塞等待 release（步骤 8 起 202 即真后台执行，
    受理层断言需要确定性的"analyzing 停留"手段——release 前执行体不推进）。

    满足 AnalysisRunner 协议形状（run 返回 AnalysisOutput）；released 后返回
    最小合法决策载荷，供 teardown 前后台线程正常收尾。
    """

    def __init__(self) -> None:
        self.entered = threading.Event()
        self.release = threading.Event()
        self.contexts: list[Any] = []

    def run(self, context, adapted_files):
        from src.api.tasks.schema.analysis import AnalysisFieldDecision, AnalysisResultData

        self.contexts.append(context)
        self.entered.set()
        assert self.release.wait(timeout=10), "挂起桩释放超时"
        result = AnalysisResultData(
            task_id=context.task_id,
            status="analyzed",
            analysis_version=context.analysis_version,
            fields=[
                AnalysisFieldDecision(
                    field_id="field_name",
                    label="姓名",
                    required=True,
                    status="Missing",
                    candidates=[],
                    user_modified=False,
                    requires_review=True,
                )
            ],
        )
        from src.api.tasks.service.task_service import AnalysisOutput

        return AnalysisOutput(result=result)


@pytest.fixture(autouse=True)
def _reset_process_state(tmp_path):
    """每用例后清空进程级状态：auth 频控/会话工厂缓存 + 任务文件暂存。"""
    yield
    auth_service.reset_rate_limiter()
    auth_service.reset_auth_session_cache()
    reset_task_file_store(tmp_path / "task-files")


@pytest.fixture
def tasks_app(mysql_test_config) -> Flask:
    """analyze 专用应用：TestConfig（当用例 MySQL schema）+ create_all。

    teardown 关停应用级生成执行服务，防止后台线程跨用例触碰已 DROP 的 schema。
    """
    application = create_app(mysql_test_config)
    application.config["PROPAGATE_EXCEPTIONS"] = False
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


def _default_upload_files() -> list[tuple[str, str, bytes]]:
    """默认整批上传：1 份 xlsx 目标表 + 1 份 txt 来源。"""
    return [
        (TARGET_FILE_NAME, TARGET_XLSX_MIME, TARGET_FILE_BYTES),
        (SOURCE_FILE_NAME, "text/plain", SOURCE_FILE_TEXT.encode("utf-8")),
    ]


def _create_task(
    client: FlaskClient, token_value: str, *, task_type: str = "form_fill", prompt: str = None
):
    payload = {
        "client_task_id": CLIENT_TASK_ID,
        "task_type": task_type,
        "file_set_hash": FILE_SET_HASH,
    }
    if prompt is not None:
        payload["prompt"] = prompt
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


def _analyze_body(**overrides) -> dict:
    body = {
        "form_schema": FORM_SCHEMA,
        "target_file_name": TARGET_FILE_NAME,
        "sources": [{"source_id": "src-1", "file_name": SOURCE_FILE_NAME}],
        "output_schema_version": ANALYSIS_OUTPUT_SCHEMA_VERSION,
    }
    body.update(overrides)
    return body


def _analyze(client: FlaskClient, token_value: str, task_id: str, *, body: dict | None = None):
    return client.post(
        f"/api/tasks/{task_id}/analyze",
        json=body if body is not None else _analyze_body(),
        headers=_auth(token_value),
    )


def _prepared_task(
    client: FlaskClient,
    token_value: str,
    *,
    prompt: str = None,
    files: list[tuple[str, str, bytes]] | None = None,
) -> str:
    """填表前置链路：创建 form_fill 任务 → 上传目标表与来源；返回 task_id。"""
    task_id = _create_task(client, token_value, prompt=prompt).get_json()["data"]["task_id"]
    response = _upload(
        client, token_value, task_id, files if files is not None else _default_upload_files()
    )
    assert response.status_code == 200, response.get_json()
    return task_id


def _error_of(response) -> dict:
    body = response.get_json()
    assert body["error"] is not None, body
    return body["error"]


# ============================================================================
# 场景 1：合法受理
# ============================================================================


class TestAnalyzeAcceptance:
    def test_valid_form_fill_accepted_202(self, client, token, tasks_app):
        """合法受理：202 + AnalysisAcceptedData 同构载荷，任务进入 analyzing。

        步骤 8 起 202 即提交真后台执行：注入挂起桩冻结执行体（release 前不
        推进），"GET status 为 analyzing"才是确定性断言而非竞态。
        """
        hanging = HangingAnalysisRunner()
        tasks_app.config["TASKS_ANALYSIS_RUNNER"] = hanging
        try:
            task_id = _prepared_task(client, token)
            response = _analyze(client, token, task_id)

            assert response.status_code == 202, response.get_json()
            data = response.get_json()["data"]
            assert data["task_id"] == task_id
            assert data["status"] == "analyzing"
            assert data["stream_path"] == f"/api/tasks/{task_id}/events"
            assert data["analysis_version"] == 1

            assert hanging.entered.wait(timeout=10), "执行体应已进入 run"
            status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
            assert status["status"] == "analyzing"
            assert status["task_type"] == "form_fill"
        finally:
            hanging.release.set()

    def test_valid_with_matching_prompt_202(self, client, token):
        """创建时携带提示词的填表任务：analyze 重新提交同文 → 指纹一致受理。"""
        task_id = _prepared_task(client, token, prompt=ANALYZE_PROMPT)
        response = _analyze(client, token, task_id, body=_analyze_body(prompt=ANALYZE_PROMPT))
        assert response.status_code == 202, response.get_json()
        assert response.get_json()["data"]["status"] == "analyzing"

    def test_without_token_returns_401(self, client, token):
        task_id = _prepared_task(client, token)
        response = client.post(f"/api/tasks/{task_id}/analyze", json=_analyze_body())
        assert response.status_code == 401
        assert _error_of(response)["code"] == "AUTH_REQUIRED"


# ============================================================================
# 场景 2：类型/状态/归属守卫
# ============================================================================


class TestAnalyzeGuards:
    def test_generate_task_rejected_409(self, client, token):
        """generate 任务触发 analyze → 409（固定脱敏文案，只含类型语义）。"""
        task_id = _create_task(
            client, token, task_type="generate", prompt=ANALYZE_PROMPT
        ).get_json()["data"]["task_id"]
        upload = _upload(client, token, task_id, _default_upload_files())
        assert upload.status_code == 200, upload.get_json()

        response = _analyze(client, token, task_id)
        assert response.status_code == 409
        error = _error_of(response)
        assert error["code"] == "TASK_INVALID_STATE"
        assert error["message"] == ANALYZE_FOR_GENERATE_MESSAGE

    def test_created_without_files_409(self, client, token):
        """未上传文件（created 态）→ 状态机 409（files_received 前置）。"""
        task_id = _create_task(client, token).get_json()["data"]["task_id"]
        response = _analyze(client, token, task_id)
        assert response.status_code == 409
        error = _error_of(response)
        assert error["code"] == "TASK_INVALID_STATE"
        assert error["details"] == {"current_status": "created", "target_status": "analyzing"}

    def test_missing_task_404(self, client, token):
        response = _analyze(client, token, "0" * 32)
        assert response.status_code == 404
        assert _error_of(response)["code"] == "TASK_NOT_FOUND"

    def test_other_users_task_403(self, client, token, tasks_app):
        task_id = _prepared_task(client, token)
        bob_client = tasks_app.test_client()
        bob_token = bob_client.post(
            "/api/auth/register", json={"login_name": BOB, "password": PASSWORD}
        ).get_json()["data"]["token"]

        response = _analyze(bob_client, bob_token, task_id)
        assert response.status_code == 403
        assert _error_of(response)["code"] == "FORBIDDEN"


# ============================================================================
# 场景 3：声明校验（目标表 / 来源一一对应 / Schema 版本）
# ============================================================================


class TestAnalyzeDeclarationValidation:
    def test_target_not_uploaded_400(self, client, token):
        """目标表缺失（只上传了来源）→ 400 TARGET_FILE_REQUIRED（target_not_found）。"""
        task_id = _prepared_task(
            client, token, files=[(SOURCE_FILE_NAME, "text/plain", SOURCE_FILE_TEXT.encode())]
        )
        response = _analyze(client, token, task_id)
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "TARGET_FILE_REQUIRED"
        assert error["details"]["reason"] == "target_not_found"
        assert error["details"]["target_file_name"] == TARGET_FILE_NAME

    def test_target_not_xlsx_400(self, client, token):
        """声明 txt 文件为目标表 → 400 TARGET_FILE_REQUIRED（target_not_xlsx）。"""
        task_id = _prepared_task(
            client,
            token,
            files=[
                ("目标表.txt", "text/plain", TARGET_FILE_BYTES),
                (SOURCE_FILE_NAME, "text/plain", SOURCE_FILE_TEXT.encode()),
            ],
        )
        response = _analyze(
            client, token, task_id, body=_analyze_body(target_file_name="目标表.txt")
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "TARGET_FILE_REQUIRED"
        assert error["details"]["reason"] == "target_not_xlsx"

    def test_target_name_ambiguous_400(self, client, token):
        """两份同名目标表 → 400 INVALID_REQUEST（target_name_ambiguous）。"""
        task_id = _prepared_task(
            client,
            token,
            files=[
                (TARGET_FILE_NAME, TARGET_XLSX_MIME, TARGET_FILE_BYTES),
                (TARGET_FILE_NAME, TARGET_XLSX_MIME, b"PK\x03\x04duplicate-name-bytes"),
                (SOURCE_FILE_NAME, "text/plain", SOURCE_FILE_TEXT.encode()),
            ],
        )
        response = _analyze(client, token, task_id)
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"]["reason"] == "target_name_ambiguous"

    def test_source_underdeclared_400(self, client, token):
        """来源声明少一份（暂存有 2 份来源只声明 1 份）→ 400 SOURCE_FILE_REQUIRED。"""
        task_id = _prepared_task(
            client,
            token,
            files=[
                (TARGET_FILE_NAME, TARGET_XLSX_MIME, TARGET_FILE_BYTES),
                (SOURCE_FILE_NAME, "text/plain", SOURCE_FILE_TEXT.encode()),
                ("成绩单.txt", "text/plain", "绩点 3.8".encode()),
            ],
        )
        response = _analyze(client, token, task_id)
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "SOURCE_FILE_REQUIRED"
        assert error["details"]["reason"] == "undeclared_staged_files"
        assert error["details"]["unexpected"] == ["成绩单.txt"]

    def test_source_declared_not_found_400(self, client, token):
        """声明的来源不在暂存中 → 400 SOURCE_FILE_REQUIRED（缺失净化文件名列表）。"""
        task_id = _prepared_task(client, token)
        response = _analyze(
            client,
            token,
            task_id,
            body=_analyze_body(sources=[{"source_id": "src-1", "file_name": "不存在的材料.txt"}]),
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "SOURCE_FILE_REQUIRED"
        assert error["details"]["reason"] == "declared_source_not_found"
        assert error["details"]["missing"] == ["不存在的材料.txt"]

    def test_output_schema_version_mismatch_400(self, client, token):
        """output_schema_version 与冻结值不符 → 400 FORM_SCHEMA_INVALID。"""
        task_id = _prepared_task(client, token)
        response = _analyze(
            client, token, task_id, body=_analyze_body(output_schema_version="analysis-output-v0")
        )
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "FORM_SCHEMA_INVALID"
        assert error["details"]["reason"] == "unsupported_output_schema"

    def test_structurally_invalid_form_schema_400_sanitized(self, client, token):
        """结构非法 form_schema → 400 INVALID_REQUEST（固定脱敏文案，不回显提交值）。"""
        task_id = _prepared_task(client, token)
        forged = dict(FORM_SCHEMA)
        forged["fields"] = []  # min_length=1 违例：模型层拒绝
        response = _analyze(client, token, task_id, body=_analyze_body(form_schema=forged))
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == CODE_INVALID_REQUEST
        assert error["message"] == SANITIZED_REQUEST_MESSAGE


# ============================================================================
# 场景 4：prompt 指纹比对（填表选填口径）
# ============================================================================


class TestAnalyzePromptFingerprint:
    def test_prompt_mismatch_400(self, client, token):
        """创建时存了指纹，analyze 提交不同提示词 → 400（reason=prompt_mismatch）。"""
        task_id = _prepared_task(client, token, prompt=ANALYZE_PROMPT)
        response = _analyze(client, token, task_id, body=_analyze_body(prompt=ANALYZE_PROMPT_ALT))
        assert response.status_code == 400
        error = _error_of(response)
        assert error["code"] == "INVALID_REQUEST"
        assert error["message"] == PROMPT_MISMATCH_MESSAGE
        assert error["details"]["reason"] == "prompt_mismatch"
        # 负向断言：提示词原文绝不进入错误响应（固定脱敏文案契约）
        assert ANALYZE_PROMPT_ALT not in json.dumps(response.get_json())

    def test_prompt_on_task_without_fingerprint_400(self, client, token):
        """任务创建未携带提示词（prompt_hash=None），analyze 却提交了 → 400。"""
        task_id = _prepared_task(client, token)  # 未携带 prompt
        response = _analyze(client, token, task_id, body=_analyze_body(prompt=ANALYZE_PROMPT))
        assert response.status_code == 400
        error = _error_of(response)
        assert error["details"]["reason"] == "prompt_mismatch"
        assert ANALYZE_PROMPT not in json.dumps(response.get_json())


# ============================================================================
# 场景 5：幂等受理
# ============================================================================


class TestAnalyzeIdempotency:
    def test_retrigger_while_running_same_payload(self, client, token, tasks_app):
        """analyzing 且执行器在跑 → 重复触发幂等返回同一 202 载荷。

        步骤 8 起用真实执行服务 + 挂起执行器（进入 run 后不推进）：第一次
        触发受理并保持"在跑"，第二次触发命中幂等分支直接返回同一载荷——
        不再需要假执行服务（is_running 由真实线程池判定）。
        """
        hanging = HangingAnalysisRunner()
        tasks_app.config["TASKS_ANALYSIS_RUNNER"] = hanging
        try:
            task_id = _prepared_task(client, token)
            first = _analyze(client, token, task_id)
            assert first.status_code == 202, first.get_json()
            assert hanging.entered.wait(timeout=10), "执行体应已进入 run"

            second = _analyze(client, token, task_id)
            assert second.status_code == 202, second.get_json()
            assert second.get_json()["data"] == first.get_json()["data"]

            # 在跑判定的确定性证据：幂等分支短路后不再触达执行器（run 只进入一次）
            assert len(hanging.contexts) == 1
            status = client.get(f"/api/tasks/{task_id}", headers=_auth(token)).get_json()["data"]
            assert status["status"] == "analyzing"
        finally:
            hanging.release.set()
