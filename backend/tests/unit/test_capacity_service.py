"""capacity_service 单元测试：容量精算判定与预算明细契约。

计划步骤 6 要求的四场景：刚好超限（422 且 details 数字正确）、恰好达标
（通过，余量为 0 或正）、Provider 上限变化（同输入不同上限判定翻转）、
无法计算（能力缺失等归一 CONTEXT_CHECK_FAILED）。

测试替身只实现容量精算消费的最小字段（鸭子类型对齐 AdaptedFileLike /
ProviderCapabilityLike），不 import 同波次未完成的 agent/adaptation 与
agent/providers 模块。
"""

from dataclasses import dataclass, field

import pytest
from pydantic import ValidationError

from src.api.tasks.schema.budget import CapacityBudget, FileTokenUsage
from src.api.tasks.service.capacity_service import (
    CAPACITY_EXCEEDED_MESSAGE,
    CHARS_PER_TOKEN,
    CONTEXT_CHECK_FAILED_MESSAGE,
    build_capacity_budget,
    estimate_tokens,
    evaluate_capacity,
)
from src.errors import (
    CODE_CONTEXT_CAPACITY_EXCEEDED,
    CODE_CONTEXT_CHECK_FAILED,
    EasyFillError,
)


@dataclass
class AdaptedFile:
    """步骤 5 AdaptedFile 的测试替身：file_name / adapted_text / content_hash。"""

    file_name: str
    adapted_text: str
    content_hash: str


@dataclass
class Capability:
    """步骤 7 ProviderDescriptor 能力面的测试替身（整数 token 同一计量单位）。"""

    max_context: int | None = None
    max_output: int | None = None
    safety_margin: int | None = None
    # 故意预置一个多余字段：证明服务只读取能力三字段，不依赖 Descriptor 其余形状
    unrelated: dict[str, int] = field(default_factory=dict)


def _two_files() -> list[AdaptedFile]:
    """固定输入：40 字符(10 token) + 80 字符(20 token)，总输入 30 token。"""
    return [
        AdaptedFile(file_name="a.txt", adapted_text="甲" * 40, content_hash="hash-a"),
        AdaptedFile(file_name="b.txt", adapted_text="乙" * 80, content_hash="hash-b"),
    ]


class TestTokenEstimation:
    """估算口径：字符数/4 向上取整，空文本 0，非空至少 1。"""

    @pytest.mark.parametrize(
        ("text", "expected"),
        [
            ("", 0),
            ("a", 1),  # 1 字符向上取整为 1
            ("a" * 4, 1),  # 恰好整除
            ("a" * 5, 2),  # 余 1 向上取整
            ("中文" * 20, 10),  # len() 按码点计数，中英文同口径
        ],
    )
    def test_chars_divided_by_four_ceiling(self, text: str, expected: int):
        assert estimate_tokens(text) == expected

    def test_basis_constant_is_four(self):
        # 口径常量冻结为 4：变更即契约变更，需同步骨架与契约测试
        assert CHARS_PER_TOKEN == 4


class TestExactlyAtLimit:
    """恰好达标：总需求 == 上限时通过，余量恰为 0。"""

    def test_passes_with_zero_remaining(self):
        # 总需求 = 30 输入 + 50 预留输出 + 20 安全余量 = 100，上限同为 100
        budget = evaluate_capacity(
            adapted_files=_two_files(),
            capabilities=Capability(max_context=100, max_output=50, safety_margin=20),
        )

        assert isinstance(budget, CapacityBudget)
        assert budget.passed is True
        assert budget.remaining_tokens == 0
        assert budget.file_count == 2
        assert budget.total_input_tokens == 30
        assert budget.reserved_output_tokens == 50
        assert budget.safety_margin_tokens == 20
        assert budget.total_required_tokens == 100
        assert budget.context_limit_tokens == 100

    def test_per_file_usage_detail(self):
        budget = evaluate_capacity(
            adapted_files=_two_files(),
            capabilities=Capability(max_context=200, max_output=50, safety_margin=20),
        )

        first, second = budget.files
        assert (first.file_name, first.content_hash) == ("a.txt", "hash-a")
        assert first.character_count == 40
        assert first.estimated_tokens == 10
        assert (second.file_name, second.content_hash) == ("b.txt", "hash-b")
        assert second.character_count == 80
        assert second.estimated_tokens == 20


class TestJustOverLimit:
    """刚好超限：抛 422 业务异常，details 携带正确预算摘要数字。"""

    def test_raises_422_with_exact_details(self):
        # 同输入上限降为 99：总需求 100 超出 1
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(
                adapted_files=_two_files(),
                capabilities=Capability(max_context=99, max_output=50, safety_margin=20),
            )

        error = exc_info.value
        assert error.code == CODE_CONTEXT_CAPACITY_EXCEEDED
        assert error.status_code == 422
        assert error.retryable is False
        # 文案与 backend-structure.md §11 样例逐字一致
        assert (
            error.message
            == CAPACITY_EXCEEDED_MESSAGE
            == ("当前材料超出模型一次处理容量，请调整材料后重试")
        )
        assert error.details == {
            "file_count": 2,
            "total_input_tokens": 30,
            "reserved_output_tokens": 50,
            "safety_margin_tokens": 20,
            "total_required_tokens": 100,
            "context_limit_tokens": 99,
            "remaining_tokens": -1,
            "exceeded_tokens": 1,
        }

    def test_build_entry_returns_budget_without_raising(self):
        # 纯精算入口：超限只落 passed=False 明细，不抛容量异常（供端点聚合展示）
        budget = build_capacity_budget(
            adapted_files=_two_files(),
            capabilities=Capability(max_context=99, max_output=50, safety_margin=20),
        )

        assert budget.passed is False
        assert budget.remaining_tokens == -1


class TestProviderLimitFlip:
    """Provider 上限变化：同一输入，仅切换上限即翻转判定。"""

    def test_same_input_flips_verdict_with_limit(self):
        files = _two_files()

        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(
                adapted_files=files,
                capabilities=Capability(max_context=99, max_output=50, safety_margin=20),
            )
        assert exc_info.value.code == CODE_CONTEXT_CAPACITY_EXCEEDED
        assert exc_info.value.details["exceeded_tokens"] == 1

        budget = evaluate_capacity(
            adapted_files=files,
            capabilities=Capability(max_context=100, max_output=50, safety_margin=20),
        )
        assert budget.passed is True
        assert budget.remaining_tokens == 0
        # 除上限与余量外，两次精算的其余明细完全一致（确定性口径）
        assert budget.total_input_tokens == exc_info.value.details["total_input_tokens"]
        assert budget.total_required_tokens == exc_info.value.details["total_required_tokens"]


class TestUncomputableInput:
    """无法计算：能力缺失/非法与输入不完整归一 CONTEXT_CHECK_FAILED(400)。"""

    def _assert_check_failed(self, error: EasyFillError) -> None:
        assert error.code == CODE_CONTEXT_CHECK_FAILED
        assert error.status_code == 400
        assert error.retryable is False
        assert error.message == CONTEXT_CHECK_FAILED_MESSAGE

    def test_capabilities_none(self):
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(adapted_files=_two_files(), capabilities=None)

        self._assert_check_failed(exc_info.value)

    def test_capability_attribute_none(self):
        # 步骤 7 前的占位 Descriptor 可能以 None 声明未就绪能力：不得放行
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(
                adapted_files=_two_files(),
                capabilities=Capability(max_context=None, max_output=50, safety_margin=20),
            )

        self._assert_check_failed(exc_info.value)

    def test_capability_attribute_missing(self):
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(adapted_files=_two_files(), capabilities=object())

        self._assert_check_failed(exc_info.value)

    @pytest.mark.parametrize("max_context", [0, -1000])
    def test_capability_limit_out_of_range(self, max_context: int):
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(
                adapted_files=_two_files(),
                capabilities=Capability(max_context=max_context, max_output=50, safety_margin=20),
            )

        self._assert_check_failed(exc_info.value)

    @pytest.mark.parametrize(
        "capability",
        [
            Capability(max_context="1000", max_output=50, safety_margin=20),
            Capability(max_context=1000, max_output=-1, safety_margin=20),
            Capability(max_context=1000, max_output=50, safety_margin=-5),
        ],
        ids=["limit-not-int", "negative-output", "negative-margin"],
    )
    def test_capability_invalid_values(self, capability: Capability):
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(adapted_files=_two_files(), capabilities=capability)

        self._assert_check_failed(exc_info.value)

    def test_empty_file_set(self):
        # §6 校验项"来源文件至少一份"：空集合没有实际内容可精算
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(
                adapted_files=[],
                capabilities=Capability(max_context=100, max_output=50, safety_margin=20),
            )

        self._assert_check_failed(exc_info.value)

    def test_adapted_text_empty(self):
        # 步骤 5 completeness 契约保证非空；空产出到达此处视为上游失守
        files = [AdaptedFile(file_name="a.txt", adapted_text="", content_hash="hash-a")]

        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(
                adapted_files=files,
                capabilities=Capability(max_context=100, max_output=50, safety_margin=20),
            )

        self._assert_check_failed(exc_info.value)

    def test_adapted_file_attribute_missing(self):
        with pytest.raises(EasyFillError) as exc_info:
            evaluate_capacity(
                adapted_files=[object()],  # type: ignore[list-item]
                capabilities=Capability(max_context=100, max_output=50, safety_margin=20),
            )

        self._assert_check_failed(exc_info.value)

    def test_build_entry_shares_check_failed_semantics(self):
        # 纯精算入口同样无法计算时归一 CHECK_FAILED，不得静默产出误导性预算
        with pytest.raises(EasyFillError) as exc_info:
            build_capacity_budget(adapted_files=_two_files(), capabilities=None)

        self._assert_check_failed(exc_info.value)


class TestBudgetSchema:
    """预算明细模型：extra=forbid 与蛇形字段冻结。"""

    def test_budget_field_names_frozen_snake_case(self):
        assert set(CapacityBudget.model_fields) == {
            "files",
            "file_count",
            "total_input_tokens",
            "reserved_output_tokens",
            "safety_margin_tokens",
            "context_limit_tokens",
            "total_required_tokens",
            "remaining_tokens",
            "passed",
        }

    def test_file_usage_field_names_frozen_snake_case(self):
        assert set(FileTokenUsage.model_fields) == {
            "file_name",
            "content_hash",
            "character_count",
            "estimated_tokens",
        }

    def test_budget_rejects_unknown_fields(self):
        with pytest.raises(ValidationError):
            CapacityBudget.model_validate(
                {
                    "files": [],
                    "file_count": 0,
                    "total_input_tokens": 0,
                    "reserved_output_tokens": 0,
                    "safety_margin_tokens": 0,
                    "context_limit_tokens": 1,
                    "total_required_tokens": 0,
                    "remaining_tokens": 1,
                    "passed": True,
                    "unexpected": 1,
                }
            )

    def test_file_usage_rejects_unknown_fields(self):
        with pytest.raises(ValidationError):
            FileTokenUsage.model_validate(
                {
                    "file_name": "a.txt",
                    "content_hash": "hash-a",
                    "character_count": 40,
                    "estimated_tokens": 10,
                    "estimatedUnits": 10,
                }
            )

    def test_service_output_dump_matches_wire_shape(self):
        # 服务返回的模型可安全 model_dump 为后续 capacity-check 端点的 data 载荷
        budget = evaluate_capacity(
            adapted_files=_two_files(),
            capabilities=Capability(max_context=100, max_output=50, safety_margin=20),
        )

        payload = budget.model_dump()

        assert payload["file_count"] == 2
        assert payload["files"][0] == {
            "file_name": "a.txt",
            "content_hash": "hash-a",
            "character_count": 40,
            "estimated_tokens": 10,
        }
        assert payload["passed"] is True
        assert payload["remaining_tokens"] == 0
