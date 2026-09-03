"""tasks 模块路由层：任务创建、文件上传、容量复核、生成、状态与取消六端点。

分层约束（backend-structure §4）：router 只做路由、载荷/鉴权守卫与请求态
解析（数据库路径、Provider 快照、request_id、GenerationRunner 注入缝），
业务编排全部委托 task_service；全部端点挂 ``require_auth``（缺失/过期
Token → 401，由 auth 模块守卫）。

请求体解析使用固定脱敏文案：pydantic 校验错误会回显输入原值，而任务
请求体携带提示词原文——绝不能让原文出现在错误响应里。
"""

from typing import Any

from flask import Blueprint, current_app, g, jsonify, request
from pydantic import BaseModel, ValidationError

from src.api.auth import require_auth
from src.api.auth.service import session_factory_for
from src.api.tasks.schema.budget import CapacityBudget
from src.api.tasks.schema.generation import GenerateTriggerData, GenerationResultData
from src.api.tasks.schema.task_io import (
    FilesUploadedData,
    TaskCancelledData,
    TaskCreateData,
    TaskCreatedData,
    TaskStatusData,
)
from src.api.tasks.service.task_service import (
    ProviderRuntime,
    TaskService,
    resolve_provider_runtime,
)
from src.errors import CODE_INVALID_REQUEST, EasyFillError
from src.schemas.responses import build_success_envelope

# 请求体非法的固定脱敏文案（不回显任何提交值）
INVALID_TASK_REQUEST_MESSAGE = "请求参数无效：任务参数不符合要求"

# 挂 /api 前缀：路由注册为 /tasks...，最终 URL 与 spec §4.10 冻结口径一致
tasks_blueprint = Blueprint("tasks", __name__, url_prefix="/api")


def _parse_json_body[M: BaseModel](model: type[M]) -> M:
    """解析 JSON 请求体并经 pydantic 模型校验（extra="forbid" 拒绝多余键）。

    固定脱敏文案的原因见模块 docstring：提示词原文绝不进入错误响应。
    """
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise EasyFillError(
            CODE_INVALID_REQUEST, "请求参数无效：请求体必须是 JSON 对象", status_code=400
        )
    try:
        return model.model_validate(payload)
    except ValidationError as error:
        raise EasyFillError(
            CODE_INVALID_REQUEST, INVALID_TASK_REQUEST_MESSAGE, status_code=400
        ) from error


def _build_task_service() -> TaskService:
    """按请求组装 TaskService：会话工厂走应用配置，执行器支持应用级注入缝。

    ``TASKS_GENERATION_RUNNER`` 应用配置键是测试/后续步骤的注入点：
    未配置时 generate 惰性使用默认 Mock 执行器（步骤 8 以 LangGraph 实现
    经同一键替换注入）。
    """
    runner = current_app.config.get("TASKS_GENERATION_RUNNER")
    return TaskService(session_factory_for(current_app.config.get("DATABASE_PATH")), runner=runner)


def _provider_runtime() -> ProviderRuntime:
    """解析当前 Provider 运行时快照（Binding + 能力；无激活配置回退 Mock）。"""
    return resolve_provider_runtime(current_app.config.get("DATABASE_PATH"))


def _extract_multipart_uploads() -> list[tuple[str, str, bytes]]:
    """解析 multipart 整批上传（字段名 files，多文件）为 (文件名, MIME, 字节)。

    只做解析不做校验：整批校验（数量/大小/MIME/空文件）统一在 service 的
    validate_upload_batch 完成，保证"任一失败整批拒绝"的原子语义单一出口。
    """
    uploads: list[tuple[str, str, bytes]] = []
    for storage in request.files.getlist("files"):
        # mimetype 缺失时 Werkzeug 已按扩展名猜测；仍为空交由 MIME 白名单拒绝
        mime_type = storage.mimetype or ""
        uploads.append((storage.filename or "", mime_type, storage.read()))
    return uploads


def _json_ok(payload: Any) -> tuple[Any, int]:
    """统一成功信封出口（200；错误路径由 app.py 错误处理器统一转信封）。"""
    return jsonify(build_success_envelope(payload, g.request_id)), 200


@tasks_blueprint.post("/tasks")
@require_auth
def create_task():
    """创建远程任务（generate 必带 prompt；指纹幂等）：成功输出任务载荷信封。"""
    data = _parse_json_body(TaskCreateData)
    payload = _build_task_service().create_task(
        g.user_id,
        client_task_id=data.client_task_id,
        task_type=data.task_type,
        file_set_hash=data.file_set_hash,
        prompt=data.prompt,
        runtime=_provider_runtime(),
    )
    TaskCreatedData.model_validate(payload)
    return _json_ok(payload)


@tasks_blueprint.post("/tasks/<task_id>/files")
@require_auth
def upload_task_files(task_id: str):
    """整批上传来源文件（multipart，字段 files）：全部通过才接收，任一失败整批 400。"""
    payload = _build_task_service().upload_files(
        g.user_id,
        task_id,
        uploads=_extract_multipart_uploads(),
        runtime=_provider_runtime(),
    )
    FilesUploadedData.model_validate(payload)
    return _json_ok(payload)


@tasks_blueprint.post("/tasks/<task_id>/capacity-check")
@require_auth
def check_task_capacity(task_id: str):
    """容量复核：基于逐文件即时适配产物精算；超限 422 且任务停失败态。"""
    payload = _build_task_service().check_capacity(g.user_id, task_id, runtime=_provider_runtime())
    CapacityBudget.model_validate(payload)
    return _json_ok(payload)


@tasks_blueprint.post("/tasks/<task_id>/generate")
@require_auth
def trigger_task_generation(task_id: str):
    """触发生成：仅 generate 任务、prompt 指纹须一致；成功响应含 Markdown。"""
    data = _parse_json_body(GenerateTriggerData)
    payload = _build_task_service().trigger_generation(
        g.user_id, task_id, prompt=data.prompt, request_id=g.request_id
    )
    GenerationResultData.model_validate(payload)
    return _json_ok(payload)


@tasks_blueprint.get("/tasks/<task_id>")
@require_auth
def get_task_status(task_id: str):
    """获取任务脱敏状态视图（状态/错误码/版本/指纹/绑定四元组）。"""
    payload = _build_task_service().get_status(g.user_id, task_id)
    TaskStatusData.model_validate(payload)
    return _json_ok(payload)


@tasks_blueprint.post("/tasks/<task_id>/cancel")
@require_auth
def cancel_task(task_id: str):
    """取消任务：任意状态可取消（completed → 409；cancelled 幂等）。"""
    payload = _build_task_service().cancel_task(g.user_id, task_id)
    TaskCancelledData.model_validate(payload)
    return _json_ok(payload)
