"""节点 4 generate_output：唯一模型调用节点（LLMProvider.structured_generate）。

职责（骨架 §5"Analyze Direct Context 是唯一主模型分析节点"）：
- 整个生成分支只有本节点接触 Provider 模型调用；调用经注册表按任务
  Binding 解析出的 Provider 实例（节点 1 已缓存到运行上下文）；
- 载荷契约（冻结，2026-09-04 终验修订；2026-09 多模态扩展）：``{task_id,
  analysis_version, prompt, sources:[{file_name, content}], images?:
  [{file_name, data_url}]}``——content 为适配后完整正文；图片内容无法由
  文本承载，统一以 base64 data URL 进入 images 分片，由多模态 Provider
  （qwen3.6+，image_url 内容分片）随请求送入模型，纯文本 Provider 忽略
  images。images 条目命名同源口径【2026-09 嵌入图批次 + xlsx/PDF 页图批次】：
  - 顶层图片文件（image/* 来源）：条目名用原文件名；
  - 文档内嵌图片（adapted_files[].embedded_images）：条目名用"文档名#媒体名"
    ——与适配文本中 [图片k：文档名#媒体名，…] 占位符同源对应（同一份提取
    结果驱动两侧命名），模型可据占位符定位分片；超限字节不进分片，占位符
    已在适配层如实标注"未附上"。embedded_images 的内嵌媒体标识按来源分型：
  - xlsx 嵌入图【2026-09 xlsx/PDF 批次】：媒体名取 xl/media/<名>（如
    image1.png），条目名"工作簿名#媒体名"，与占位符
    [图片k：工作簿名#媒体名，…] 同源；
  - PDF 页图【2026-09 xlsx/PDF 批次】：渲染页 file_name 为"第N页.png"
    （页码 1 起始），条目名"{pdf名}#第N页.png"，与占位符
    [图片N：{pdf名}#第N页.png，…] 同源——纯扫描件与大幅图片页的视觉通道。
  - 总载荷护栏：全部图片按声明序（顶层图在前、各文档嵌入图/页图随后）累计
    原图字节，累计将超 MAX_TOTAL_IMAGE_BYTES 的尾部图片不进分片；被弃嵌入
    图以"实际未附上"标注追加到所属文档 content 末尾（占位符已承诺"已随请求
    附上"，必须如实改口），被弃顶层图统一标注到最后一个来源（无来源则静默）。
  提示词原文与图片字节只随本载荷进入 Provider 请求栈——Mock 为进程内实现、
  百炼为 HTTPS 请求体，均不落任何服务端持久层；
- 响应 Schema 只声明 ``markdown`` 字段（原文模式：Provider 直接返回完整
  Markdown 正文）；Provider 侧已把超时归一 PROVIDER_TIMEOUT、结构化校验
  失败归一 PROVIDER_INVALID_OUTPUT，本节点原样透传；
- 流式分支【SSE 流式改造批次步骤 4】：运行上下文注入 ``event_sink`` 时改走
  ``structured_generate_stream``——载荷（sources/images 冻结契约）零变更，
  逐 delta 原文转发 sink 后以 final 事件（已过 Schema 校验）为权威产物继续
  既有产出路径。安全口径：delta 原文与 prompt/markdown 同列只经 sink 出栈，
  ``captured`` 只记字数（``delta_character_count``）；sink 抛异常只告警不
  阻断（坏 sink 不能毁掉任务）。sink 为 None 时保持非流式调用不变；
- chunk 间协作取消【SSE 流式改造批次步骤 6】：模型调用进行中的取消无法靠
  节点边界守卫发现（守卫只在节点执行前后检查），流式分支在 chunk 之间按
  时间片节流读 ``remote_task.status``——已 cancelled 即抛
  ``GenerationCancelledError`` 中止。该信号从节点内部抛出，经
  LangGraphGenerationRunner.run 的取消分支完成与节点边界中止完全等价的
  清理登记（Provider 取消面登记 request_id + ``cancelled@generate_output``
  检查点）。取消检查刻意放在 delta 转发之前：不向事件流投放"取消已生效
  之后"的增量（进度不撒谎）；且不经过 ``_forward_delta`` 的吞错防御——
  协作取消是控制信号而非消费方业务异常，绝不能被"坏 sink 不阻断"红线吞掉。

产物正文的校验不在本节点（职责分离）：空/超长/元数据一致性由节点 5
validate_model_output 阻断。
"""

import base64
import logging
import time
from collections.abc import Callable
from typing import Any

from pydantic import BaseModel

from src.agent.adaptation.embedded_images import (
    MAX_EMBEDDED_IMAGE_BYTES,
    MAX_TOTAL_IMAGE_BYTES,
)
from src.agent.providers.base import StreamDelta, StreamFinal
from src.agent.workflows.state import NODE_GENERATE_OUTPUT, WorkflowRunContext
from src.api.tasks.service.task_service import STATUS_CANCELLED
from src.errors import (
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    EasyFillError,
)

_logger = logging.getLogger(__name__)

# Provider 解析缺失的固定脱敏文案（正常编排不可达，防御编排缺陷）
PROVIDER_MISSING_MESSAGE = "生成任务绑定的 Provider 当前不可用，请重新创建任务"

# 流式输出未按协议以 final 收尾的固定脱敏文案（Provider 契约缺陷防御）
STREAM_FINAL_MISSING_MESSAGE = "生成模型流式输出缺少有效的终态结果"

# chunk 间取消检查的时间片节流窗口（秒）【SSE 步骤 6】。
# 取舍：按主键读任务行单次开销很小，但真实流式每秒可到几十上百 chunk，
# 逐 chunk 查库会把数据库往返放大两个数量级；折中每 0.5 秒最多查一次——
# 取消检测延迟上界 = 节流窗口 + 下一个 chunk 到达间隔，对人工取消交互足够
# 即时，数据库负载收敛为每任务每秒至多 2 次主键读。首个事件前必查一次
# （窗口从 0 起算），保证短流也能至少完成一次取消检查。测试经 monkeypatch
# 置 0 获得逐 chunk 确定性、置大值锁定节流语义。
CANCEL_CHECK_INTERVAL_SECONDS = 0.5


def _forward_delta(sink: Callable[[str, dict[str, Any]], None], task_id: str, text: str) -> None:
    """转发单条 delta 到事件出口；出口异常只记告警不阻断生成。

    一个坏 sink 不能毁掉任务（计划 §5 步骤 4 红线）：单条转发失败后继续
    消费后续增量，产物以 Provider final 为准，不受出口影响。
    """
    try:
        sink("delta", {"text": text})
    except Exception:
        # 日志只记任务定位信息，不含增量原文（与 prompt 同列的安全口径）
        _logger.warning("生成 delta 事件出口异常，已跳过该条转发：task=%s", task_id)


def _raise_if_cancelled_between_chunks(ctx: WorkflowRunContext) -> None:
    """chunk 间协作取消检查【SSE 步骤 6】：任务已置 cancelled 则中止流式消费。

    与 graph.py 节点边界守卫的 ``_raise_if_cancelled`` 同语义（按主键读
    ``remote_task.status``，仅判 cancelled 一个值），但检查点在流式消费循环
    内——补齐"模型调用进行中无法中断"的现状缺口。抛出的
    ``GenerationCancelledError`` 沿节点调用栈向上穿透，由 runner 的取消
    分支完成 Provider 取消面登记与 cancelled 检查点，等价于节点边界中止。

    延迟导入取消异常类的原因：graph.py 模块级导入本模块（组装图时取节点
    工厂），顶层反向导入会形成 graph → generate_output → graph 的导入环；
    函数内导入只在运行期解析，无环（与 generation_execution.is_generation_cancelled
    同一手法）。
    """
    from src.agent.workflows.graph import GenerationCancelledError

    task = ctx.tasks.find_by_id(ctx.context.task_id)
    if task is not None and task.status == STATUS_CANCELLED:
        raise GenerationCancelledError()


# 顶层图片文件进入多模态分片的 MIME 前缀判定（image/*）。护栏常量不在此
# 另立副本——单图上限与总载荷上限统一复用适配层 embedded_images 模块的
# MAX_EMBEDDED_IMAGE_BYTES（7MB 口径，base64 膨胀 4/3 后须低于 OpenAI 兼容
# 端点 10MB 单图限制）与 MAX_TOTAL_IMAGE_BYTES（原图合计 20MB 口径，防多图
# 叠加经 base64 膨胀后撑爆请求体）。超限图保持占位/占位符文本，模型感知
# 文件存在但读不到内容——与不做 OCR 的诚实口径一致。
_IMAGE_MIME_PREFIX = "image/"


def _total_budget_note(image_names: list[str]) -> str:
    """生成总载荷护栏丢弃图片时的诚实标注行（单行，不含前导换行）。

    适配文本占位符已承诺"已随请求附上"，被总护栏丢弃的图片必须就地改口——
    名单沿用与占位符同源的命名（文档名#媒体名 / 顶层原文件名），顿号连接，
    模型可据名回查到那条"承诺落空"的占位符。
    """
    joined = "、".join(image_names)
    return f"（说明：因请求总载荷上限，以下图片实际未附上：{joined}）"


class WorkflowMarkdownResult(BaseModel):
    """structured_generate 的响应 Schema：仅声明 markdown 字段（原文模式）。"""

    markdown: str


def build_generate_output_node(ctx: WorkflowRunContext):
    """构造 generate_output 节点：组装冻结载荷并调用唯一模型出口。"""

    def node(state: dict[str, Any]) -> dict[str, Any]:
        provider = ctx.provider
        if provider is None:
            # 防御：节点 1 未解析 Provider 即到达本节点属编排缺陷
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                PROVIDER_MISSING_MESSAGE,
                status_code=503,
                retryable=False,
                details={"node": NODE_GENERATE_OUTPUT},
            )
        # 冻结载荷：来源逐文件携带适配后完整正文（content）——"完整或不提交"是
        # 产品第一原则，真实 Provider 必须收到材料内容才能生成（终验曾发现仅传
        # 文件名导致百炼输出与材料无关，Mock 确定性回显掩盖了该缺陷）。content
        # 为可变副本：仅当总载荷护栏丢弃图片时才在末尾追加"实际未附上"标注，
        # 未发生丢弃时与适配正文逐字一致（零影响）。
        payload: dict[str, Any] = {
            "task_id": ctx.context.task_id,
            "analysis_version": ctx.context.analysis_version,
            # 提示词与来源正文只进入 Provider 请求栈，出栈即回收（不写日志/检查点）
            "prompt": ctx.context.prompt,
            "sources": [
                {"file_name": item.file_name, "content": item.text}
                for item in state.get("adapted_files", [])
            ],
        }
        # 图片来源的多模态分片【2026-09】：按文件名回查节点 1 产出的原始字节视图
        # （图片适配只产出占位文本，像素内容只能从这里拿），base64 编码为 data URL。
        # 单图护栏：超过单图上限的保持占位文本（不进 images），Provider 收到的
        # 正文如实声明"内容未进入上下文"。
        # 总载荷护栏（审查 R2）：按声明序（顶层图在前、各文档嵌入图随后）累计
        # 原图字节，累计将超 MAX_TOTAL_IMAGE_BYTES 的尾部图片不再进分片——防
        # 多图叠加经 base64 膨胀 4/3 后撑爆请求体；被弃图片须让模型知道实际
        # 未附上（占位符承诺"已随请求附上"，不能假装模型看得见）。
        image_parts: list[dict[str, str]] = []
        attached_image_bytes = 0
        # 顶层图片的占位文本只声明"未做 OCR 提取"、不承诺附上，被总护栏丢弃时
        # 无自身条目可就地改口——先收集，循环后统一追加到最后一个来源 content。
        dropped_top_level_names: list[str] = []
        for record in state.get("source_files", []):
            mime = getattr(record, "mime_type", "")
            if not mime.startswith(_IMAGE_MIME_PREFIX):
                continue
            size = len(record.content)
            if size > MAX_EMBEDDED_IMAGE_BYTES:
                continue
            if attached_image_bytes + size > MAX_TOTAL_IMAGE_BYTES:
                dropped_top_level_names.append(record.file_name)
                continue
            attached_image_bytes += size
            image_parts.append(
                {
                    "file_name": record.file_name,
                    "data_url": (
                        f"data:{mime};base64," + base64.b64encode(record.content).decode("ascii")
                    ),
                }
            )
        # 文档内嵌图片分片【2026-09 嵌入图批次】：docx 适配提取的嵌入图并入同一
        # images 通道，条目名"文档名#媒体名"与适配文本占位符 [图片k：…] 同源对齐
        # （命名由同一份提取结果驱动，模型可据占位符定位分片）。字节上限复用
        # 适配层常量做防御兜底——提取器已按同一常量拦截，此处防的是消费面口径
        # 漂移；被单图护栏跳过的图在适配文本中已如实标注"未附上"，被总护栏
        # 丢弃的则在所属文档 content 末尾追加改口标注（诚实口径）。
        for index, adapted in enumerate(state.get("adapted_files", [])):
            dropped_names: list[str] = []
            for image in getattr(adapted, "embedded_images", ()):
                size = len(image.data)
                if size > MAX_EMBEDDED_IMAGE_BYTES:
                    continue
                part_name = f"{adapted.file_name}#{image.file_name}"
                if attached_image_bytes + size > MAX_TOTAL_IMAGE_BYTES:
                    dropped_names.append(part_name)
                    continue
                attached_image_bytes += size
                image_parts.append(
                    {
                        "file_name": part_name,
                        "data_url": (
                            f"data:{image.mime_type};base64,"
                            + base64.b64encode(image.data).decode("ascii")
                        ),
                    }
                )
            if dropped_names:
                payload["sources"][index]["content"] += "\n" + _total_budget_note(dropped_names)
        # 顶层被弃图的标注取舍：追加到 prompt 之后不合适（提示词承载用户意图，
        # 不是载荷说明），统一追加到最后一个来源的 content 末尾；若无任何来源
        # 则忽略标注——顶层图占位文本本就未承诺"已随请求附上"，模型感知不到
        # 承诺，静默丢弃不破坏"完整或不提交"的诚实口径，也避免凭空造来源条目。
        if dropped_top_level_names and payload["sources"]:
            payload["sources"][-1]["content"] += "\n" + _total_budget_note(dropped_top_level_names)
        if image_parts:
            payload["images"] = image_parts
        sink = ctx.event_sink
        if sink is None:
            # 无事件消费方：保持既有非流式调用路径（载荷与产物逐字节不变）
            result = provider.structured_generate(
                operation="generate",
                payload=payload,
                response_schema=WorkflowMarkdownResult,
            )
            return {"markdown": result.markdown}
        # 流式分支【SSE 步骤 4】：逐 delta 原文转发 sink，final 事件（Provider
        # 侧已按 response_schema 校验）作为权威产物继续既有产出路径——载荷
        # 组装在上文零变更，本分支只替换模型调用方式
        final: BaseModel | None = None
        delta_character_count = 0
        # chunk 间取消检查的节流窗口起点【SSE 步骤 6】：0 表示首个事件前必查
        # 一次（短流兜底）；窗口值在循环内按模块常量实时读取，测试可 monkeypatch
        next_cancel_check_at = 0.0
        stream = provider.structured_generate_stream(
            operation="generate",
            payload=payload,
            response_schema=WorkflowMarkdownResult,
        )
        try:
            for event in stream:
                # 取消检查先于本 chunk 的任何转发：已取消的任务不再向事件流
                # 投放新增量；节流窗口外的第一个 chunk 触发一次主键读
                now = time.monotonic()
                if now >= next_cancel_check_at:
                    _raise_if_cancelled_between_chunks(ctx)
                    next_cancel_check_at = now + CANCEL_CHECK_INTERVAL_SECONDS
                if isinstance(event, StreamFinal):
                    final = event.result
                    continue
                if not isinstance(event, StreamDelta):
                    # 防御：协议事件只有 delta|final 两种，未知形状不转发
                    continue
                delta_character_count += len(event.text)
                _forward_delta(sink, ctx.context.task_id, event.text)
        finally:
            # 中止（取消信号/异常）或耗尽后显式关闭上游流：生成器在 yield 挂起点
            # 收到 GeneratorExit，Provider 侧的 with 块（httpx.Client.stream）随即
            # 关闭 HTTP 响应与连接——确定性释放，不依赖 GC 回收时机。协议类型是
            # Iterator（不承诺 close），故按鸭子类型防御获取。
            close_stream = getattr(stream, "close", None)
            if close_stream is not None:
                close_stream()
        if not isinstance(final, WorkflowMarkdownResult):
            # 防御：流未以 final 收尾（或 final 形状与 Schema 不符）——与
            # Provider 侧校验失败同口径归一 PROVIDER_INVALID_OUTPUT
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                STREAM_FINAL_MISSING_MESSAGE,
                status_code=502,
                retryable=False,
                details={"node": NODE_GENERATE_OUTPUT, "reason": "stream_final_missing"},
            )
        # 安全口径：delta 原文与 prompt/markdown/adapted_files 同列禁入 captured
        # （检查点摘要的潜在来源），摘要只记字数元信息
        ctx.captured["delta_character_count"] = delta_character_count
        return {"markdown": final.markdown}

    return node
