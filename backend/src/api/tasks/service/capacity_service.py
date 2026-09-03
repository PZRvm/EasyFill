"""tasks 模块容量精算服务：基于适配后实际内容复核 Context Budget。

backend-structure.md §6：后端必须基于逐文件 MarkItDown 适配后的实际内容
精确计算并复核容量，不能只信任客户端元数据粗估。本服务是纯计算层：

- 输入一：逐文件适配产物——步骤 5（agent/adaptation 波次）交付的 AdaptedFile，
  此处以 AdaptedFileLike Protocol 做鸭子类型消费，不 import 未完成模块；
- 输入二：Provider 能力快照——步骤 7 交付的 ProviderDescriptor 的
  max_context / max_output / safety_margin，同样以 Protocol 消费；
- 输出：CapacityBudget 预算明细（逐文件占用、总输入、预留输出、安全余量、
  上限、总需求、余量、判定）。

判定语义（"模型调用前阻断"由调用方在步骤 8 落地，本服务只负责算与抛）：
- 总需求（输入 + 预留输出 + 安全余量）超过上限 → 抛 CONTEXT_CAPACITY_EXCEEDED
  （HTTP 422、retryable=False，details 携带预算摘要数字，不含文件名与正文）；
- 能力缺失、输入不完整等无法完成精算的情形 → CONTEXT_CHECK_FAILED（HTTP 400）。

token 估算口径：字符数 / CHARS_PER_TOKEN(=4) 向上取整的确定性估算——不依赖
分词器，同输入必得同结果，非空文本至少计 1 token；向上取整使整体方向偏保守
（宁可高估提前阻断，不可低估放行后遭遇 Provider 隐含开销，见 spec 风险清单
"本地估算通过但 Provider 拒绝请求"）。客户端 estimatedInputUnits 仅为上传前
展示粗估，本口径才是服务端复核与阻断的唯一依据。
"""

import logging
from collections.abc import Sequence
from typing import Protocol

from src.api.tasks.schema.budget import CapacityBudget, FileTokenUsage
from src.errors import (
    CODE_CONTEXT_CAPACITY_EXCEEDED,
    CODE_CONTEXT_CHECK_FAILED,
    EasyFillError,
)

# token 估算口径常量：1 token ≈ 4 字符（含中英文、空白与换行），契约测试直接断言该值
CHARS_PER_TOKEN = 4

# 对外固定脱敏文案：与 backend-structure.md §11 错误信封样例逐字一致
CAPACITY_EXCEEDED_MESSAGE = "当前材料超出模型一次处理容量，请调整材料后重试"
CONTEXT_CHECK_FAILED_MESSAGE = "上下文容量复核无法完成，请稍后重试"

# 服务端日志：只记录失败原因短语（不含文件名、正文与能力对象细节）
_logger = logging.getLogger(__name__)


class AdaptedFileLike(Protocol):
    """步骤 5 AdaptedFile 的最小消费面：容量精算只依赖这三个字段。"""

    @property
    def file_name(self) -> str: ...

    @property
    def adapted_text(self) -> str: ...

    @property
    def content_hash(self) -> str: ...


class ProviderCapabilityLike(Protocol):
    """步骤 7 ProviderDescriptor 的能力最小消费面（同一计量单位下的整数 token）。"""

    @property
    def max_context(self) -> int: ...

    @property
    def max_output(self) -> int: ...

    @property
    def safety_margin(self) -> int: ...


def estimate_tokens(text: str) -> int:
    """确定性 token 估算：字符数/4 向上取整，空文本计 0。

    口径说明见模块 docstring；本函数是唯一的估算出口，供逐文件估算与
    后续可能的提示词预留扩展复用。
    """
    if not text:
        return 0
    return (len(text) + CHARS_PER_TOKEN - 1) // CHARS_PER_TOKEN


def build_capacity_budget(
    *,
    adapted_files: Sequence[AdaptedFileLike] | None,
    capabilities: ProviderCapabilityLike | None,
) -> CapacityBudget:
    """构造预算明细：纯精算、不因超限抛错；输入不可计算时抛 CHECK_FAILED。

    超限但需要携带明细继续编排的调用方（如 capacity-check 端点聚合展示）
    使用本入口；需要"通过或阻断"语义的调用方使用 evaluate_capacity。
    """
    max_context, max_output, safety_margin = _validated_capabilities(capabilities)
    normalized_files = _normalized_files(adapted_files)

    usages = [
        FileTokenUsage(
            file_name=file_name,
            content_hash=content_hash,
            character_count=len(adapted_text),
            estimated_tokens=estimate_tokens(adapted_text),
        )
        for file_name, adapted_text, content_hash in normalized_files
    ]
    total_input = sum(usage.estimated_tokens for usage in usages)
    total_required = total_input + max_output + safety_margin
    remaining = max_context - total_required
    return CapacityBudget(
        files=usages,
        file_count=len(usages),
        total_input_tokens=total_input,
        reserved_output_tokens=max_output,
        safety_margin_tokens=safety_margin,
        context_limit_tokens=max_context,
        total_required_tokens=total_required,
        remaining_tokens=remaining,
        passed=remaining >= 0,
    )


def evaluate_capacity(
    *,
    adapted_files: Sequence[AdaptedFileLike] | None,
    capabilities: ProviderCapabilityLike | None,
) -> CapacityBudget:
    """容量精算主入口：通过时返回预算明细；超限抛 422 业务异常。

    调用方（步骤 8 工作流 verify_context_budget 节点 / capacity-check 端点）
    收到 CONTEXT_CAPACITY_EXCEEDED 后应将任务停在 capacity_checked 失败态，
    不进入 generating、不产生任何 Provider 调用痕迹——该阻断保证由调用方
    落地，本服务只负责判定与明细。
    """
    budget = build_capacity_budget(adapted_files=adapted_files, capabilities=capabilities)
    if not budget.passed:
        raise EasyFillError(
            CODE_CONTEXT_CAPACITY_EXCEEDED,
            CAPACITY_EXCEEDED_MESSAGE,
            status_code=422,
            retryable=False,
            details=_exceeded_details(budget),
        )
    return budget


def _exceeded_details(budget: CapacityBudget) -> dict[str, int]:
    """构造 422 错误信封的预算摘要：全部为数字，不含文件名、Hash 与正文。"""
    return {
        "file_count": budget.file_count,
        "total_input_tokens": budget.total_input_tokens,
        "reserved_output_tokens": budget.reserved_output_tokens,
        "safety_margin_tokens": budget.safety_margin_tokens,
        "total_required_tokens": budget.total_required_tokens,
        "context_limit_tokens": budget.context_limit_tokens,
        "remaining_tokens": budget.remaining_tokens,
        "exceeded_tokens": -budget.remaining_tokens,
    }


def _uncomputable(reason: str) -> EasyFillError:
    """无法完成精算的统一出口：记录服务端日志并构造 400 业务异常。

    retryable=False：能力缺失/输入不完整属配置或上游数据问题，立即原样
    重试不会成功，不鼓励客户端盲重试。
    """
    _logger.warning("上下文容量复核无法完成：%s", reason)
    return EasyFillError(
        CODE_CONTEXT_CHECK_FAILED,
        CONTEXT_CHECK_FAILED_MESSAGE,
        status_code=400,
        retryable=False,
    )


def _validated_capabilities(
    capabilities: ProviderCapabilityLike | None,
) -> tuple[int, int, int]:
    """读取并校验能力三字段，返回 (max_context, max_output, safety_margin)。

    能力缺失（None / 属性缺失 / 类型非法 / 取值越界）均属"复核无法完成"，
    统一归一 CONTEXT_CHECK_FAILED——不能在能力未知时给出任何"通过"判定。
    """
    if capabilities is None:
        raise _uncomputable("provider capability snapshot is None")

    try:
        raw_capabilities = {
            "max_context": capabilities.max_context,
            "max_output": capabilities.max_output,
            "safety_margin": capabilities.safety_margin,
        }
    except AttributeError as error:
        raise _uncomputable("provider capability attribute missing") from error

    for name, value in raw_capabilities.items():
        # bool 是 int 子类，显式排除：True/False 不是合法的能力取值
        if isinstance(value, bool) or not isinstance(value, int):
            raise _uncomputable(f"provider capability {name} is not int")
    if raw_capabilities["max_context"] < 1:
        raise _uncomputable("provider capability max_context must be >= 1")
    if raw_capabilities["max_output"] < 0 or raw_capabilities["safety_margin"] < 0:
        raise _uncomputable("provider capability max_output/safety_margin must be >= 0")

    return (
        raw_capabilities["max_context"],
        raw_capabilities["max_output"],
        raw_capabilities["safety_margin"],
    )


def _normalized_files(
    adapted_files: Sequence[AdaptedFileLike] | None,
) -> list[tuple[str, str, str]]:
    """逐文件读取并校验适配产物，返回 (file_name, adapted_text, content_hash) 列表。

    防御性校验（正常链路由步骤 5 completeness 保证）：字段缺失/类型不对、
    适配文本为空都意味着复核失去"实际内容"基准，归一 CONTEXT_CHECK_FAILED；
    空文件集对应 §6 校验项"来源文件至少一份"，同样无法完成精算。
    每个属性只读取一次并落元组，避免替身对象的 property 重复求值。
    """
    if not adapted_files:
        raise _uncomputable("adapted file set is empty")

    normalized: list[tuple[str, str, str]] = []
    for adapted in adapted_files:
        try:
            file_name = adapted.file_name
            adapted_text = adapted.adapted_text
            content_hash = adapted.content_hash
        except AttributeError as error:
            raise _uncomputable("adapted file attribute missing") from error

        if not isinstance(file_name, str) or not isinstance(content_hash, str):
            raise _uncomputable("adapted file name/content_hash is not str")
        if not isinstance(adapted_text, str):
            raise _uncomputable("adapted text is not str")
        if not adapted_text:
            raise _uncomputable("adapted text is empty")

        normalized.append((file_name, adapted_text, content_hash))
    return normalized
