"""tasks 模块路由层：任务创建、文件上传、生成/分析触发、人工审核提交收口、SSE 事件流、状态与取消。

分层约束（backend-structure §4）：router 只做路由、载荷/鉴权守卫与请求态
解析（数据库 DSN、Provider 快照、request_id、GenerationRunner/
AnalysisRunner 注入缝），业务编排全部委托 task_service；全部端点挂
``require_auth``（缺失/过期 Token → 401，由 auth 模块守卫）。

请求体解析使用固定脱敏文案：pydantic 校验错误会回显输入原值，而任务
请求体携带提示词原文——绝不能让原文出现在错误响应里。

SSE 端点（GET /tasks/<id>/events，SSE 批次步骤 5）：事件流转发只读总线
不写状态——任务终态的单一事实源是数据库；流的任何不可续传场景都收敛为
``error(GENERATION_INTERRUPTED)`` 后关流（计划 §3.3）。
"""

import json
from collections.abc import Iterator
from typing import Any

from flask import Blueprint, Response, current_app, g, jsonify, request, stream_with_context
from pydantic import BaseModel, ValidationError

from src.api.auth import require_auth
from src.api.auth.service import session_factory_for
from src.api.tasks.schema.analysis import AnalysisAcceptedData, AnalyzeTriggerData
from src.api.tasks.schema.field_draft import FieldDraftAcceptedData, FieldDraftRequest
from src.api.tasks.schema.generation import GenerateTriggerData, GenerationAcceptedData
from src.api.tasks.schema.resume import ResumeAcceptedData, ResumeTriggerData
from src.api.tasks.schema.task_io import (
    FilesUploadedData,
    TaskCancelledData,
    TaskCreateData,
    TaskCreatedData,
    TaskStatusData,
)
from src.api.tasks.service.generation_execution import (
    GENERATION_EXECUTION_EXTENSION_KEY,
    GenerationEvent,
    GenerationExecutionService,
)
from src.api.tasks.service.task_service import (
    ProviderRuntime,
    TaskService,
    resolve_provider_runtime,
)
from src.errors import (
    CODE_GENERATION_INTERRUPTED,
    CODE_INVALID_REQUEST,
    EasyFillError,
)
from src.schemas.responses import build_success_envelope

# 请求体非法的固定脱敏文案（不回显任何提交值）
INVALID_TASK_REQUEST_MESSAGE = "请求参数无效：任务参数不符合要求"

# field-draft 的 request 表单域缺失的固定文案（请求形状问题，亦不回显提交值）
FIELD_DRAFT_REQUEST_REQUIRED_MESSAGE = "请求参数无效：必须携带 request 表单域"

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

    - ``TASKS_GENERATION_RUNNER`` / ``TASKS_ANALYSIS_RUNNER`` 应用配置键是
      测试/后续步骤的注入点：未配置时 generate 惰性使用默认 Mock 执行器
      （步骤 8 以 LangGraph 实现经同一键替换注入），analyze 在阶段 6 步骤 4
      只受理不执行（步骤 8 消费注入的 AnalysisRunner 组装执行体）；
    - 生成执行服务取 app.extensions 的进程级单例（create_app 创建，SSE 流式
      改造批次步骤 2）：TaskService 每请求构造，执行器表/总线表必须进程级
      共享，幂等受理才有单一事实源。
    """
    runner = current_app.config.get("TASKS_GENERATION_RUNNER")
    analysis_runner = current_app.config.get("TASKS_ANALYSIS_RUNNER")
    execution = current_app.extensions.get(GENERATION_EXECUTION_EXTENSION_KEY)
    return TaskService(
        session_factory_for(current_app.config.get("DATABASE_URL")),
        runner=runner,
        execution=execution,
        analysis_runner=analysis_runner,
    )


def _provider_runtime() -> ProviderRuntime:
    """解析当前 Provider 运行时快照（Binding + 能力；无激活配置回退 Mock）。"""
    return resolve_provider_runtime(current_app.config.get("DATABASE_URL"))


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


def _parse_field_draft_request() -> FieldDraftRequest:
    """解析 field-draft 的 multipart ``request`` 表单域（FieldDraftRequest JSON 串）。

    - 域缺失 → 400（请求形状问题）；非法 JSON / 非 JSON 对象 / 形状不符 →
      400 INVALID_REQUEST（固定脱敏文案，不回显提交值——与 JSON 请求体同
      纪律，multipart 域同样可能携带用户可控文本）。
    """
    raw = request.form.get("request")
    if raw is None:
        raise EasyFillError(
            CODE_INVALID_REQUEST, FIELD_DRAFT_REQUEST_REQUIRED_MESSAGE, status_code=400
        )
    try:
        parsed = json.loads(raw)
    except ValueError as error:
        raise EasyFillError(
            CODE_INVALID_REQUEST, INVALID_TASK_REQUEST_MESSAGE, status_code=400
        ) from error
    if not isinstance(parsed, dict):
        raise EasyFillError(CODE_INVALID_REQUEST, INVALID_TASK_REQUEST_MESSAGE, status_code=400)
    try:
        return FieldDraftRequest.model_validate(parsed)
    except ValidationError as error:
        raise EasyFillError(
            CODE_INVALID_REQUEST, INVALID_TASK_REQUEST_MESSAGE, status_code=400
        ) from error


def _json_ok(payload: Any, *, status: int = 200) -> tuple[Any, int]:
    """统一成功信封出口（默认 200；generate 受理返回 202——SSE 批次步骤 2）。

    错误路径由 app.py 错误处理器统一转信封，不经本出口。
    """
    return jsonify(build_success_envelope(payload, g.request_id)), status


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


# 容量复核端点（POST /tasks/<task_id>/capacity-check）已按产品决策移除
# （2026-09：1M 上下文模型下容量门禁不再有意义，图片类材料也无法估算），
# 上传完成后客户端直接调用 generate。


@tasks_blueprint.post("/tasks/<task_id>/generate")
@require_auth
def trigger_task_generation(task_id: str):
    """触发生成（202 受理）：执行体在 easyfill-gen 后台线程运行。

    仅 generate 任务、prompt 指纹须一致；受理载荷为 GenerationAcceptedData
    （stream_path 指向 SSE 事件流端点），产物 Markdown 改由 done 事件携带。
    """
    data = _parse_json_body(GenerateTriggerData)
    payload = _build_task_service().trigger_generation(
        g.user_id, task_id, prompt=data.prompt, request_id=g.request_id
    )
    GenerationAcceptedData.model_validate(payload)
    return _json_ok(payload, status=202)


@tasks_blueprint.post("/tasks/<task_id>/analyze")
@require_auth
def trigger_task_analysis(task_id: str):
    """触发填表分析（202 受理，阶段 6 步骤 4）：仅 form_fill 任务。

    请求体经 AnalyzeTriggerData 复核（form_schema 结构、来源声明、目标互斥
    等模型层规则）；service 完成状态机/声明/prompt 指纹校验后置 analyzing。
    后台执行段与 SSE 事件在阶段 6 步骤 8 落地，本波次受理后任务停留在
    analyzing（计划内过渡态）；受理载荷为 AnalysisAcceptedData（stream_path
    指向 SSE 事件流端点），字段决策届时改由 done 事件携带。请求体含提示词
    原文，pydantic 校验失败沿用固定脱敏文案（INVALID_TASK_REQUEST_MESSAGE），
    不回显任何提交值。
    """
    data = _parse_json_body(AnalyzeTriggerData)
    payload = _build_task_service().trigger_analysis(
        g.user_id,
        task_id,
        form_schema=data.form_schema,
        target_file_name=data.target_file_name,
        sources=data.sources,
        prompt=data.prompt,
        request_id=g.request_id,
        output_schema_version=data.output_schema_version,
    )
    AnalysisAcceptedData.model_validate(payload)
    return _json_ok(payload, status=202)


@tasks_blueprint.post("/tasks/<task_id>/field-draft")
@require_auth
def trigger_task_field_draft(task_id: str):
    """触发字段草稿生成（202 受理 + SSE 流式，风险字段 AI 草稿批次步骤 2）。

    multipart 双域：``files``（来源材料副本——analyzed 后服务端零留存，材料
    过境即弃）+ ``request``（FieldDraftRequest 的 JSON 串，域缺失 → 400、
    非法 JSON / 形状不符 → 400 固定脱敏文案，不回显提交值）。仅 form_fill +
    analyzed 任务；同字段在跑幂等 202、异字段在跑 409（仲裁 reason=
    field_draft_in_progress）。受理载荷为 FieldDraftAcceptedData（stream_path
    指向既有 SSE 事件流端点），草稿增量与最终文本改由 delta/done 事件携带，
    任务状态零迁移（analyzed 恒保持）。
    """
    data = _parse_field_draft_request()
    payload = _build_task_service().field_draft(
        g.user_id,
        task_id,
        request=data,
        uploads=_extract_multipart_uploads(),
        runtime=_provider_runtime(),
        request_id=g.request_id,
    )
    FieldDraftAcceptedData.model_validate(payload)
    return _json_ok(payload, status=202)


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


@tasks_blueprint.post("/tasks/<task_id>/resume")
@require_auth
def resume_task(task_id: str):
    """提交人工审核结果并收口任务（阶段 7 步骤 3）：analyzed|completed → completed。

    请求体经 ResumeTriggerData 复核（extra=forbid、DEC-005 上限、field_id
    唯一）；归属（404/403）/类型/状态/版本守卫与字段集合复核在 service 层
    执行——版本与字段集合一律对该版本 analyzed 检查点复核，不信任客户端
    自述。请求体携带字段最终值，pydantic 校验失败沿用固定脱敏文案
    （INVALID_TASK_REQUEST_MESSAGE），不回显任何提交值。成功 200 +
    ResumeAcceptedData；幂等口径：重复相同 resume → 同一 200 零写入，
    completed 携新输入再确认 → append 新 resumed 检查点仍 200。
    """
    data = _parse_json_body(ResumeTriggerData)
    payload = _build_task_service().resume_task(
        g.user_id, task_id, payload=data, request_id=g.request_id
    )
    ResumeAcceptedData.model_validate(payload)
    return _json_ok(payload)


# ============================================================================
# SSE 事件流端点（GET /tasks/<task_id>/events，SSE 批次步骤 5）
# ============================================================================

# 无新事件期间的心跳间隔（秒）：注释行 `: ping` 保活，客户端据此检测死连接
# （计划 §3.3 冻结 15s；测试经应用配置 TASKS_SSE_HEARTBEAT_SECONDS 缩短）
SSE_HEARTBEAT_SECONDS = 15.0

# 任务终态集合（与 task_service 状态常量同值；不 import 以免路由层耦合服务层内部表）
_SSE_TERMINAL_TASK_STATUSES = frozenset({"completed", "failed", "cancelled"})

# 终态事件类型（发送后即关流；与 generation_execution._TERMINAL_EVENT_TYPES 同口径）
_SSE_TERMINAL_EVENT_TYPES = frozenset({"done", "error", "cancelled"})

# GENERATION_INTERRUPTED 的固定对外文案（缓冲淘汰/越界/无流可续传时使用）
GENERATION_INTERRUPTED_MESSAGE = "生成事件流已中断，请重新触发生成"


def _sse_frame(record: GenerationEvent, *, replayed: bool = False) -> str:
    """把总线事件编码为一帧 SSE 文本（event/id/data 三行 + 空行终结）。

    - data 用 ``ensure_ascii=False``：中文增量必须原样传输，不得转义成 \\uXXXX；
    - 回放批次中的 meta 事件覆写 ``replayed=True``（订阅时事件已在缓冲——
      缓冲内出生期固定 False 是总线校验口径，投递期属性由本层负责，步骤 2
      代码注释声明的约定在此兑现）。
    """
    data = dict(record.data)
    if replayed and record.event == "meta":
        data["replayed"] = True
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    return f"event: {record.event}\nid: {record.seq}\ndata: {payload}\n\n"


def _sse_interrupted_frame(seq: int) -> str:
    """构造合成的 error(GENERATION_INTERRUPTED) 帧（不可续传时关流前的最后一帧）。

    id 取客户端已到达的最后 seq（无则 0），保证客户端重连时 Last-Event-ID
    语义不被伪造的事件打乱。
    """
    envelope = EasyFillError(
        CODE_GENERATION_INTERRUPTED,
        GENERATION_INTERRUPTED_MESSAGE,
        status_code=503,
        retryable=True,
    ).to_api_error()
    payload = json.dumps(
        {"error": envelope.model_dump(exclude_none=True), "last_seq": seq},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return f"event: error\nid: {seq}\ndata: {payload}\n\n"


def _parse_last_event_id(raw_header: str | None) -> int:
    """解析 Last-Event-ID 请求头为游标 seq；缺失或非纯数字按未携带处理（0）。

    非数字值不按越界报错——那等于惩罚客户端的琐碎 bug，从 0 全量重放更宽容
    （客户端按 seq 去重，重放安全）。
    """
    if not raw_header:
        return 0
    stripped = raw_header.strip()
    return int(stripped) if stripped.isdigit() else 0


def _generation_event_stream(
    service: TaskService,
    execution: GenerationExecutionService,
    *,
    task_id: str,
    last_event_id: int,
    heartbeat_seconds: float,
) -> Iterator[str]:
    """SSE 生成器：归属已校验后的事件流转发（回放 → 实时 → 心跳 → 终态关流）。

    线程模型：本生成器在 Werkzeug 响应线程迭代，事件来自 easyfill-gen 执行
    线程发布的总线缓冲——全部经总线的 Condition 原语同步，无共享可变状态。

    不可续传的收敛口径（一律 error(GENERATION_INTERRUPTED) 后关流）：
    - Last-Event-ID 越界（大于总线最后 seq，客户端声称了未来事件）；
    - Last-Event-ID 落入已淘汰区间（缓冲最旧 seq 大于 游标+1，重放有空洞）；
    - 任务已是终态且进程内无总线（服务重启后缓冲不可恢复）。
    """
    cursor = last_event_id
    bus = execution.bus_for(task_id)
    if bus is None:
        # 任务已是终态且无总线：重启后遗留的终态行，缓冲不可恢复
        status_payload = service.get_status(g.user_id, task_id)
        if status_payload["status"] in _SSE_TERMINAL_TASK_STATUSES:
            yield _sse_interrupted_frame(cursor)
            return
        # 未触发先订阅：等待触发受理（心跳保活；等待期内任务若被置为终态
        # ——如重启恢复钩子——按中断关流，避免无限空等）
        while bus is None:
            bus = execution.wait_for_bus(task_id, timeout=heartbeat_seconds)
            if bus is not None:
                break
            yield ": ping\n\n"
            status_payload = service.get_status(g.user_id, task_id)
            if status_payload["status"] in _SSE_TERMINAL_TASK_STATUSES:
                yield _sse_interrupted_frame(cursor)
                return

    # Last-Event-ID 校验（有总线才谈得上越界/空洞）
    if cursor > bus.last_seq or (cursor > 0 and bus.oldest_seq > cursor + 1):
        yield _sse_interrupted_frame(max(cursor, 0))
        return

    # 订阅即回放：缓冲内事件一次性发出（meta 标记 replayed；首条起游标推进）
    for record in bus.events_since(cursor):
        yield _sse_frame(record, replayed=True)
        cursor = record.seq
        if record.event in _SSE_TERMINAL_EVENT_TYPES:
            return

    # 实时转发：条件等待新事件，超时发心跳注释行（不占 seq）
    while True:
        batch = bus.wait_for_events(cursor, timeout=heartbeat_seconds)
        if not batch:
            yield ": ping\n\n"
            continue
        for record in batch:
            yield _sse_frame(record)
            cursor = record.seq
            if record.event in _SSE_TERMINAL_EVENT_TYPES:
                return


@tasks_blueprint.get("/tasks/<task_id>/events")
@require_auth
def stream_task_generation_events(task_id: str):
    """SSE 事件流：订阅生成任务的 meta/status/delta/done/error/cancelled 事件。

    归属校验发生在开流之前（复用 get_status 的 _owned_task 守卫：不存在 404、
    他人任务 403，走统一错误信封而非流式响应）；此后流内只读总线、不写状态。
    响应头禁用代理缓冲（X-Accel-Buffering）与缓存，保证增量逐块到达客户端。
    """
    service = _build_task_service()
    # 归属守卫（404/403 经统一错误处理器返回普通 JSON 响应，不开流）
    service.get_status(g.user_id, task_id)
    execution = current_app.extensions.get(GENERATION_EXECUTION_EXTENSION_KEY)
    if not isinstance(execution, GenerationExecutionService):
        raise EasyFillError(
            CODE_GENERATION_INTERRUPTED,
            GENERATION_INTERRUPTED_MESSAGE,
            status_code=503,
            retryable=True,
        )
    heartbeat_seconds = float(
        current_app.config.get("TASKS_SSE_HEARTBEAT_SECONDS", SSE_HEARTBEAT_SECONDS)
    )
    last_event_id = _parse_last_event_id(request.headers.get("Last-Event-ID"))
    generator = _generation_event_stream(
        service,
        execution,
        task_id=task_id,
        last_event_id=last_event_id,
        heartbeat_seconds=heartbeat_seconds,
    )
    response = Response(stream_with_context(generator), mimetype="text/event-stream")
    response.headers["Cache-Control"] = "no-cache"
    response.headers["X-Accel-Buffering"] = "no"
    return response
