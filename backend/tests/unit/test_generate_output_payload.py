"""generate_output 节点载荷契约测试（2026-09-04 终验回归）。

真实百炼冒烟曾发现 sources 只传文件名导致模型输出与材料无关（Mock 确定性
回显掩盖缺陷）；本测试用间谍 Provider 锁死载荷必须携带逐文件适配正文。
"""

from __future__ import annotations

from typing import Any

from src.agent.workflows.nodes.generate_output import (
    WorkflowMarkdownResult,
    build_generate_output_node,
)
from src.agent.workflows.state import WorkflowRunContext
from src.api.tasks.service.task_service import GenerationContext


def _run_context(provider: _SpyProvider) -> WorkflowRunContext:
    """构造仅满足 generate_output 节点消费面的运行上下文（依赖以哑元填充）。"""
    ctx = WorkflowRunContext(
        context=GenerationContext(
            task_id="task-1",
            task_type="generate",
            analysis_version=2,
            prompt="请总结材料",
            provider_binding={},
            request_id="req_test",
        ),
        declared_files=(),
        session_factory=object(),  # type: ignore[arg-type]
        registry=object(),  # type: ignore[arg-type]
        file_store=object(),  # type: ignore[arg-type]
        tasks=object(),  # type: ignore[arg-type]
        checkpoints=object(),  # type: ignore[arg-type]
    )
    ctx.provider = provider  # type: ignore[assignment]
    return ctx


class _Adapted:
    """最小适配产物替身（与 AdaptedFile 鸭子契约对齐）。"""

    def __init__(self, file_name: str, text: str) -> None:
        self.file_name = file_name
        self.text = text
        self.content_hash = "0" * 64


class _SpyProvider:
    """记录载荷并回放确定性 markdown 的假 Provider。"""

    def __init__(self) -> None:
        self.captured: dict[str, Any] | None = None

    def structured_generate(self, *, operation, payload, response_schema):
        self.captured = payload
        return WorkflowMarkdownResult(markdown="# ok")


def test_generate_payload_carries_full_adapted_content():
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))

    result = node(
        {
            "adapted_files": [
                _Adapted("材料A.txt", "预算四万五千六百元，工期两个月。"),
                _Adapted("材料B.pdf", "交付物为三个模块。"),
            ]
        }
    )

    assert result == {"markdown": "# ok"}
    captured = provider.captured
    assert captured["prompt"] == "请总结材料"
    assert captured["analysis_version"] == 2
    # 核心：逐文件携带完整适配正文，而非仅文件名
    assert [s["file_name"] for s in captured["sources"]] == ["材料A.txt", "材料B.pdf"]
    assert captured["sources"][0]["content"] == "预算四万五千六百元，工期两个月。"
    assert captured["sources"][1]["content"] == "交付物为三个模块。"


def test_generate_payload_empty_sources_still_valid():
    provider = _SpyProvider()
    build_generate_output_node(_run_context(provider))({})
    assert provider.captured is not None
    assert provider.captured["sources"] == []
