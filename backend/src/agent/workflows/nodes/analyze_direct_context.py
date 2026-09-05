"""节点 3' analyze_direct_context：填表分析分支的唯一模型调用节点【阶段 6 步骤 5】。

职责（backend-structure §5 填表分叉 + §11A-6 冻结契约）：
- 整个填表分析分支只有本节点接触 Provider 模型调用（与生成分支的
  generate_output 同位）：Provider 实例由节点 1 按任务 Binding 解析并缓存到
  运行上下文，本节点经 ``structured_generate(operation="analyze", ...)`` 调用；
- 载荷契约（冻结形状，与 Mock 分析分支只读不改的口径逐字段一致）：
  ``{task_id, analysis_version, prompt, form_schema: FormSchemaData.model_dump(),
  target: {file_name, content}, sources: [{source_id, file_name, content}],
  images?: [{file_name, data_url}]}``——target.content 为目标表经既有 MarkItDown
  xlsx 适配产出的完整可读表示（ADP-004 口径），sources 按声明顺序携带来源
  适配正文；images 分片镜像 generate_output 的组装法（顶层图片在前、各文档
  嵌入图/页图随后，受 MAX_TOTAL_IMAGE_BYTES 总载荷护栏约束，被弃图片如实
  标注"实际未附上"）；
- adapted 文件分派：节点 2 对暂存全量适配（目标表与来源混在同一整批），
  本节点按 ``target_file_name`` 与声明来源的 file_name 把 adapted_files 分派
  为 target（恰一份，多零皆属上游校验失败）与 sources（按声明顺序排列）；
- 模型输出经 ``analysis_validation.validate_analysis_output`` 独立校验器复核
  （字段集合一致、四状态语义、来源归属、可解析性），产出
  ``AnalysisResultData`` 结构化决策——校验失败统一归一 PROVIDER_INVALID_OUTPUT
  （retryable，同输入可重试），本节点原样透传。

安全规则：prompt 原文、目标表与来源的适配正文、图片字节只随本载荷进入
Provider 请求栈（Mock 为进程内实现、百炼为 HTTPS 请求体），禁入 captured /
检查点摘要 / 日志——守卫包装器已把 analysis_result 一并排除出 captured，
检查点只经 runner 的白名单构造器落库（决策快照来自校验器产物）。

本文件另承载分析版产物校验工厂 ``build_validate_analysis_output_node``：共用
节点 4 的生成工厂断言 Markdown（生成专属耦合），分析分支需要自己的校验工厂
（analysis_result 非空 + 信封一致性）；``nodes/validate_model_output.py`` 在本
步骤的文件白名单之外（禁改），故与 analyze 节点同文件承载，文件边界待步骤 8
按需收敛。

填表流不发布 delta（结构化决策无逐字渲染语义）：本节点不消费 event_sink，
保持非流式 ``structured_generate`` 调用。
"""

import base64
from collections.abc import Sequence
from typing import Any

from src.agent.adaptation.embedded_images import (
    MAX_EMBEDDED_IMAGE_BYTES,
    MAX_TOTAL_IMAGE_BYTES,
)
from src.agent.adaptation.markitdown_adapter import AdaptedFile
from src.agent.workflows.analysis_validation import (
    ANALYSIS_OUTPUT_INVALID_MESSAGE,
    validate_analysis_output,
)
from src.agent.workflows.state import (
    NODE_ANALYZE_DIRECT_CONTEXT,
    NODE_VALIDATE_MODEL_OUTPUT,
    AnalysisRunContext,
)
from src.api.tasks.schema.analysis import AnalysisModelOutput, AnalysisResultData
from src.errors import (
    CODE_CONTEXT_CHECK_FAILED,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    EasyFillError,
)

# Provider 解析缺失的固定脱敏文案（正常编排不可达，防御编排缺陷）
PROVIDER_MISSING_MESSAGE = "填表任务绑定的 Provider 当前不可用，请重新创建任务"

# adapted 分派失败的固定脱敏文案（受理层已保证唯一匹配，此处为防线二；
# details 只含 reason 与数字，无文件名无正文）
ADAPTED_DISPATCH_MESSAGE = "填表分析输入与任务声明不一致，请重试分析"

# 顶层图片文件进入多模态分片的 MIME 前缀判定（与 generate_output 同口径）
_IMAGE_MIME_PREFIX = "image/"


def _total_budget_note(image_names: list[str]) -> str:
    """总载荷护栏丢弃图片时的诚实标注行（与 generate_output 同格式的本文件副本）。

    取舍：generate_output._total_budget_note 是模块私有且该文件本步骤禁改，
    无法提取公共函数；两处均为固定文案，此处以注释锚定同源关系，格式漂移
    由 generate_output 的既有载荷测试持续锁住生成侧，分析侧同口径复用。
    """
    joined = "、".join(image_names)
    return f"（说明：因请求总载荷上限，以下图片实际未附上：{joined}）"


def _dispatch_adapted_files(
    adapted_files: Sequence[AdaptedFile],
    target_file_name: str,
    declared_sources: Sequence[Any],
) -> tuple[AdaptedFile, list[AdaptedFile]]:
    """把节点 2 的全量适配产物分派为目标表与来源清单。

    - 目标表：file_name 等于 target_file_name 的适配产物必须恰一份（0 份或
      多份均为上游校验失守——受理层已做暂存唯一匹配校验，此处为防线二）；
    - 来源：按声明顺序逐个取 file_name 对应的适配产物，缺失或重名同样视为
      上游失守（受理层已做一一对应校验）；
    - 失败统一归一 CONTEXT_CHECK_FAILED（复核失去基准，如实阻断），details
      只含 reason 与计数，不含文件名与正文。
    """

    by_name: dict[str, list[AdaptedFile]] = {}
    for item in adapted_files:
        by_name.setdefault(item.file_name, []).append(item)

    target_entries = by_name.get(target_file_name, [])
    if len(target_entries) != 1:
        raise EasyFillError(
            CODE_CONTEXT_CHECK_FAILED,
            ADAPTED_DISPATCH_MESSAGE,
            status_code=400,
            retryable=False,
            details={
                "reason": "target_dispatch_invalid",
                "node": NODE_ANALYZE_DIRECT_CONTEXT,
                "target_match_count": len(target_entries),
            },
        )

    source_entries: list[AdaptedFile] = []
    for declaration in declared_sources:
        entries = by_name.get(declaration.file_name, [])
        if len(entries) != 1:
            raise EasyFillError(
                CODE_CONTEXT_CHECK_FAILED,
                ADAPTED_DISPATCH_MESSAGE,
                status_code=400,
                retryable=False,
                details={
                    "reason": "source_dispatch_invalid",
                    "node": NODE_ANALYZE_DIRECT_CONTEXT,
                    "source_match_count": len(entries),
                },
            )
        source_entries.append(entries[0])
    return target_entries[0], source_entries


def build_analyze_direct_context_node(ctx: AnalysisRunContext):
    """构造 analyze_direct_context 节点：组装冻结载荷并调用唯一模型出口。"""

    def node(state: dict[str, Any]) -> dict[str, Any]:
        provider = ctx.provider
        if provider is None:
            # 防御：节点 1 未解析 Provider 即到达本节点属编排缺陷
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                PROVIDER_MISSING_MESSAGE,
                status_code=503,
                retryable=False,
                details={"node": NODE_ANALYZE_DIRECT_CONTEXT},
            )

        # 1) adapted 分派：目标表恰一份 + 来源按声明顺序（裁决 2）
        target_adapted, source_adapted = _dispatch_adapted_files(
            state.get("adapted_files", []),
            ctx.target_file_name,
            ctx.declared_sources,
        )

        # 2) 冻结载荷：Form Schema 白名单 + 目标表完整适配表示 + 全部来源正文。
        # 正文与提示词只进入 Provider 请求栈，出栈即回收（不写日志/检查点）
        payload: dict[str, Any] = {
            "task_id": ctx.context.task_id,
            "analysis_version": ctx.context.analysis_version,
            # 提示词原文：填表选填，空串表示未携带（Mock 只读不改）
            "prompt": ctx.context.prompt,
            "form_schema": ctx.form_schema.model_dump(),
            "target": {
                "file_name": target_adapted.file_name,
                "content": target_adapted.text,
            },
            "sources": [
                {
                    "source_id": declaration.source_id,
                    "file_name": adapted.file_name,
                    "content": adapted.text,
                }
                for declaration, adapted in zip(ctx.declared_sources, source_adapted, strict=True)
            ],
        }

        # 3) images 分片：镜像 generate_output 的组装法（裁决 1）——顶层图片
        # （声明序）在前、各文档嵌入图/页图随后（target → 来源声明序）。
        # 单图护栏复用适配层常量（超限保持占位文本，模型感知文件存在但读不到
        # 内容）；总载荷护栏按上述顺序累计原图字节，将超上限的尾部图片不进
        # 分片，且被弃图片必须让模型知道"实际未附上"（诚实口径）。
        image_parts: list[dict[str, str]] = []
        attached_image_bytes = 0
        dropped_top_level_names: list[str] = []
        for record in state.get("source_files", []):
            mime = getattr(record, "mime_type", "")
            if not mime.startswith(_IMAGE_MIME_PREFIX):
                continue
            if record.file_name == ctx.target_file_name:
                # 防御：目标表必须为 xlsx（受理层校验），图片条目不可能是目标；
                # 该过滤在正常路径为空操作，仅防编排缺陷下的角色错配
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
        # 嵌入图/页图分片：holders 与 payload 的 content 载体一一对应（target
        # 在首位、来源随后），被总护栏丢弃的嵌入图在所属文档 content 末尾
        # 追加改口标注（占位符已承诺"已随请求附上"，不能假装模型看得见）
        documents: list[AdaptedFile] = [target_adapted, *source_adapted]
        content_holders: list[dict[str, Any]] = [payload["target"], *payload["sources"]]
        for document, holder in zip(documents, content_holders, strict=True):
            dropped_names: list[str] = []
            for image in getattr(document, "embedded_images", ()):
                size = len(image.data)
                if size > MAX_EMBEDDED_IMAGE_BYTES:
                    continue
                part_name = f"{document.file_name}#{image.file_name}"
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
                holder["content"] += "\n" + _total_budget_note(dropped_names)
        # 顶层被弃图的标注：统一追加到最后一个来源 content 末尾（与生成同
        # 口径）；分析载荷来源恒非空（SOURCE_FILE_REQUIRED 受理已保证），
        # 防御性判空保持与生成一致的静默语义
        if dropped_top_level_names and payload["sources"]:
            payload["sources"][-1]["content"] += "\n" + _total_budget_note(dropped_top_level_names)
        if image_parts:
            payload["images"] = image_parts

        # 4) 唯一模型调用（同输入违规时单次重试）：operation="analyze"，
        # response_schema 为冻结的 AnalysisModelOutput（Provider 侧已把超时归一
        # PROVIDER_TIMEOUT、结构化校验失败归一 PROVIDER_INVALID_OUTPUT，本节点
        # 原样透传）。与生成节点同款信任口径：返回模型即所传 response_schema 实例。
        # 【阶段 6 实测教训，2026-09-06】qwen 对条件性契约（Confirmed 必须带声明
        # 来源）单次遵从率约五成——校验器判定 retryable 的违规先同输入重采样
        # 一次（重新掷骰），二次仍违规则按原口径失败；不可重试错误不重试。
        model_output = provider.structured_generate(
            operation="analyze",
            payload=payload,
            response_schema=AnalysisModelOutput,
        )
        try:
            validate_analysis_output(
                ctx.form_schema,
                ctx.declared_sources,
                model_output,
                task_id=ctx.context.task_id,
                analysis_version=ctx.context.analysis_version,
            )
        except EasyFillError as violation:
            if not violation.retryable:
                raise
            model_output = provider.structured_generate(
                operation="analyze",
                payload=payload,
                response_schema=AnalysisModelOutput,
            )

        # 5) 独立校验器复核：字段集合/四状态语义/来源归属/可解析性全量规则，
        # 通过则派生 AnalysisResultData（status=analyzed 的结构化决策载荷）
        result = validate_analysis_output(
            ctx.form_schema,
            ctx.declared_sources,
            model_output,
            task_id=ctx.context.task_id,
            analysis_version=ctx.context.analysis_version,
        )
        return {"analysis_result": result}

    return node


def build_validate_analysis_output_node(ctx: AnalysisRunContext):
    """构造分析版 validate_model_output 节点：决策载荷的最后一道闸口。

    与生成版工厂的分工：重校验（字段集合/状态语义/来源归属/可解析性）已在
    analyze 节点经 ``validate_analysis_output`` 执行，本闸口只做终态复核：
    1. analysis_result 就位且字段数 ≥1（缺产物/空决策视为 Provider 非法输出）；
    2. 信封一致性自检：task_id 与 analysis_version 必须与执行上下文一致
       （构造即一致——校验器信封参数由 analyze 节点显式提供，复核是防未来
       改动破坏口径的自检位，与生成版 artifact_meta 复核同一手法）。

    通过则无增量返回（决策载荷已在 state.analysis_result，检查点由 runner
    的白名单构造器落库）；失败统一 PROVIDER_INVALID_OUTPUT，details 只含
    reason 与数字。
    """

    def node(state: dict[str, Any]) -> dict[str, Any]:
        result = state.get("analysis_result")
        if not isinstance(result, AnalysisResultData) or not result.fields:
            field_count = len(result.fields) if isinstance(result, AnalysisResultData) else 0
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                ANALYSIS_OUTPUT_INVALID_MESSAGE,
                status_code=502,
                retryable=False,
                details={
                    "reason": "analysis_result_empty",
                    "node": NODE_VALIDATE_MODEL_OUTPUT,
                    "field_count": field_count,
                },
            )
        if (
            result.task_id != ctx.context.task_id
            or result.analysis_version != ctx.context.analysis_version
        ):
            raise EasyFillError(
                CODE_PROVIDER_INVALID_OUTPUT,
                ANALYSIS_OUTPUT_INVALID_MESSAGE,
                status_code=502,
                retryable=False,
                details={
                    "reason": "analysis_envelope_mismatch",
                    "node": NODE_VALIDATE_MODEL_OUTPUT,
                },
            )
        return {}

    return node
