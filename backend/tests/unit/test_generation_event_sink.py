"""工作流事件出口（event_sink）编排单测（SSE 流式改造批次步骤 4）。

聚焦 graph 守卫包装器的 status 发布钩子（不依赖数据库/真实节点工厂）：
- 真实到达节点才发布：取消检查通过后、节点函数调用前发布；
- 取消中止不发布（节点并未真实到达，进度不撒谎）；
- 坏 sink 不阻断节点执行（出口异常只告警）；
- 节点名 → phase 映射与冻结契约 GenerationStreamPhase 四节点枚举一致。
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Any

import pytest

from src.agent.workflows.graph import (
    _NODE_STATUS_PHASES,
    GenerationCancelledError,
    _wrap_with_cancel_guard,
)
from src.agent.workflows.state import GENERATION_NODE_ORDER, WorkflowRunContext
from src.api.tasks.schema.generation import GenerationStreamPhase, GenerationStreamStatus
from src.api.tasks.service.task_service import STATUS_CANCELLED, GenerationContext


class _SpySink:
    """记录全部调用的间谍事件出口（调用序即发布序）。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def __call__(self, event: str, data: dict[str, Any]) -> None:
        self.calls.append((event, dict(data)))


class _TaskRow:
    """remote_task 替身：仅暴露守卫取消检查消费的 status 字段。"""

    def __init__(self, status: str) -> None:
        self.status = status


class _FakeTaskRepository:
    """按构造返回固定任务行的仓储替身（None = 任务不可见 = 未取消）。"""

    def __init__(self, task: _TaskRow | None) -> None:
        self._task = task

    def find_by_id(self, task_id: str) -> _TaskRow | None:
        return self._task


def _context(tasks: Any, sink: Any = None) -> WorkflowRunContext:
    """构造仅满足守卫包装器消费面的运行上下文（依赖以哑元填充）。"""
    return WorkflowRunContext(
        context=GenerationContext(
            task_id="task-1",
            task_type="generate",
            analysis_version=1,
            prompt="提示词",
            provider_binding={},
            request_id="req_sink",
        ),
        declared_files=(),
        session_factory=object(),  # type: ignore[arg-type]
        registry=object(),  # type: ignore[arg-type]
        file_store=object(),  # type: ignore[arg-type]
        tasks=tasks,  # type: ignore[arg-type]
        checkpoints=object(),  # type: ignore[arg-type]
        event_sink=sink,
    )


def _assert_status_precedes_node(node_name: str, expected_phase: str) -> None:
    """单节点断言体：status 发布必须先于节点函数执行（独立函数避免循环闭包）。"""
    order: list[str] = []
    sink_payloads: list[dict[str, Any]] = []

    def _sink(event: str, data: dict[str, Any]) -> None:
        assert event == "status"
        sink_payloads.append(dict(data))
        order.append("status")

    def _node(state: dict[str, Any]) -> dict[str, Any]:
        order.append("node")
        return {}

    ctx = _context(_FakeTaskRepository(None), sink=_sink)
    wrapped = _wrap_with_cancel_guard(ctx, node_name, _node)
    wrapped({})

    # 发布先于节点函数执行（真实到达才发布，且不晚于节点开始）
    assert order == ["status", "node"]
    assert len(sink_payloads) == 1
    # 载荷过冻结模型校验，started_at 为服务端时钟 ISO-8601
    status = GenerationStreamStatus.model_validate(sink_payloads[0])
    assert status.phase == expected_phase
    datetime.fromisoformat(status.started_at)


def test_status_published_before_node_execution_for_every_node():
    """四节点各自在节点函数真实执行前发布 status（先 status 后节点标记）。"""
    for node_name, expected_phase in _NODE_STATUS_PHASES.items():
        _assert_status_precedes_node(node_name, expected_phase)


def test_cancelled_task_publishes_no_status():
    """取消中止不发布：守卫在节点函数前抛取消信号，事件流不出现该节点 status。"""
    sink = _SpySink()
    ctx = _context(_FakeTaskRepository(_TaskRow(STATUS_CANCELLED)), sink=sink)

    def _must_not_run(state: dict[str, Any]) -> dict[str, Any]:
        raise AssertionError("已取消的任务不应执行节点函数")

    wrapped = _wrap_with_cancel_guard(ctx, "verify_task_files", _must_not_run)

    with pytest.raises(GenerationCancelledError):
        wrapped({})
    assert sink.calls == []


def test_bad_sink_does_not_block_node_execution(caplog):
    """坏 sink 不毁任务：status 出口异常只记告警，节点照常执行并返回增量。"""

    def _bad_sink(event: str, data: dict[str, Any]) -> None:
        raise RuntimeError("sink down")

    ctx = _context(_FakeTaskRepository(None), sink=_bad_sink)

    def _node(state: dict[str, Any]) -> dict[str, Any]:
        return {"artifact_meta": {"content_hash": "0" * 64, "character_count": 1}}

    wrapped = _wrap_with_cancel_guard(ctx, "validate_model_output", _node)

    with caplog.at_level(logging.WARNING, logger="src.agent.workflows.graph"):
        updates = wrapped({})

    assert updates == {
        "artifact_meta": {"content_hash": "0" * 64, "character_count": 1},
        "current_node": "validate_model_output",
    }
    warnings = [record for record in caplog.records if record.levelno == logging.WARNING]
    assert any("status 事件出口异常" in record.getMessage() for record in warnings)


def test_node_phase_mapping_matches_frozen_contract():
    """映射完备性：生成节点全覆盖、phase 值与冻结契约 GenerationStreamPhase 一致。

    【阶段 6】phase 枚举扩入 analyze_output（填表分析节点），映射表改为覆盖
    生成与填表两分支的全部节点——生成节点序是映射键的子集（两分支共用节点
    1/2/4，模型调用节点分叉），值集与冻结枚举仍逐一相等。
    """
    assert set(GENERATION_NODE_ORDER) <= set(_NODE_STATUS_PHASES)
    # Literal 取值域经 typing.get_args 提取（冻结契约的单一事实源）
    from typing import get_args

    assert set(_NODE_STATUS_PHASES.values()) == set(get_args(GenerationStreamPhase))
