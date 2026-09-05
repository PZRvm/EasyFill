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
  失败归一 PROVIDER_INVALID_OUTPUT，本节点原样透传。

产物正文的校验不在本节点（职责分离）：空/超长/元数据一致性由节点 5
validate_model_output 阻断。
"""

import base64
from typing import Any

from pydantic import BaseModel

from src.agent.adaptation.embedded_images import (
    MAX_EMBEDDED_IMAGE_BYTES,
    MAX_TOTAL_IMAGE_BYTES,
)
from src.agent.workflows.state import NODE_GENERATE_OUTPUT, WorkflowRunContext
from src.errors import CODE_PROVIDER_TASK_BINDING_UNAVAILABLE, EasyFillError

# Provider 解析缺失的固定脱敏文案（正常编排不可达，防御编排缺陷）
PROVIDER_MISSING_MESSAGE = "生成任务绑定的 Provider 当前不可用，请重新创建任务"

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
        result = provider.structured_generate(
            operation="generate",
            payload=payload,
            response_schema=WorkflowMarkdownResult,
        )
        return {"markdown": result.markdown}

    return node
