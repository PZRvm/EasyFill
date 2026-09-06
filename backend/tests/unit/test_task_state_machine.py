"""任务状态机单元测试：纯函数转移表的方向校验冻结（阶段 5 步骤 4，阶段 6 步骤 4 扩展）。

覆盖：
- 转移表逐条方向断言（主链前进、重传自环/回退、终态封闭、填表分支）；
- 非法迁移统一 409 TASK_INVALID_STATE（details 携带当前/目标状态）；
- 未知状态（含历史脏数据形态）一律按非法迁移拒绝；
- 取消语义：任意状态可取消、completed 拒绝 409、cancelled 幂等成功。
"""

import pytest

from src.api.tasks.service import task_service as svc
from src.errors import CODE_TASK_INVALID_STATE, EasyFillError

# 生成主链冻结口径（容量复核已移除）：created → files_received → generating → completed/failed
MAIN_CHAIN = (
    (svc.STATUS_CREATED, svc.STATUS_FILES_RECEIVED),
    (svc.STATUS_FILES_RECEIVED, svc.STATUS_GENERATING),
    (svc.STATUS_GENERATING, svc.STATUS_COMPLETED),
    (svc.STATUS_GENERATING, svc.STATUS_FAILED),
)

# 填表分支（阶段 6 步骤 4 + 阶段 7 步骤 3）：files_received → analyzing →
# analyzed/failed，analyzed 经 resume 收口 completed（阶段 7 唯一新增前进边）
FORM_FILL_CHAIN = (
    (svc.STATUS_FILES_RECEIVED, svc.STATUS_ANALYZING),
    (svc.STATUS_ANALYZING, svc.STATUS_ANALYZED),
    (svc.STATUS_ANALYZING, svc.STATUS_FAILED),
    (svc.STATUS_ANALYZED, svc.STATUS_COMPLETED),
)

# 显式允许的旁路迁移：各操作态可取消 + 材料调整重传（自环）
SIDE_TRANSITIONS = (
    (svc.STATUS_CREATED, svc.STATUS_CANCELLED),
    (svc.STATUS_FILES_RECEIVED, svc.STATUS_CANCELLED),
    (svc.STATUS_FILES_RECEIVED, svc.STATUS_FILES_RECEIVED),
    (svc.STATUS_GENERATING, svc.STATUS_CANCELLED),
    (svc.STATUS_ANALYZING, svc.STATUS_CANCELLED),
    (svc.STATUS_ANALYZED, svc.STATUS_CANCELLED),
    (svc.STATUS_FAILED, svc.STATUS_CANCELLED),
)


class TestTransitionTableFrozen:
    """转移表内容冻结：增删任何边都是契约变更，需同步计划与骨架文档。"""

    def test_table_matches_frozen_edges_exactly(self):
        expected = {
            svc.STATUS_CREATED: frozenset({svc.STATUS_FILES_RECEIVED, svc.STATUS_CANCELLED}),
            svc.STATUS_FILES_RECEIVED: frozenset(
                {
                    svc.STATUS_GENERATING,
                    svc.STATUS_ANALYZING,
                    svc.STATUS_FILES_RECEIVED,
                    svc.STATUS_CANCELLED,
                }
            ),
            svc.STATUS_GENERATING: frozenset(
                {svc.STATUS_COMPLETED, svc.STATUS_FAILED, svc.STATUS_CANCELLED}
            ),
            svc.STATUS_ANALYZING: frozenset(
                {svc.STATUS_ANALYZED, svc.STATUS_FAILED, svc.STATUS_CANCELLED}
            ),
            svc.STATUS_ANALYZED: frozenset({svc.STATUS_COMPLETED, svc.STATUS_CANCELLED}),
            svc.STATUS_COMPLETED: frozenset(),
            svc.STATUS_FAILED: frozenset({svc.STATUS_CANCELLED}),
            svc.STATUS_CANCELLED: frozenset(),
        }
        assert svc.ALLOWED_TRANSITIONS == expected

    def test_status_domain_has_eight_values(self):
        # 状态值域恰为 8 态（阶段 6 增 analyzing/analyzed），与转移表键完全一致
        assert svc.TASK_STATUSES == frozenset(svc.ALLOWED_TRANSITIONS)
        assert len(svc.TASK_STATUSES) == 8

    @pytest.mark.parametrize(("current", "target"), MAIN_CHAIN + FORM_FILL_CHAIN + SIDE_TRANSITIONS)
    def test_allowed_edges_pass(self, current: str, target: str):
        assert svc.can_transition(current, target) is True
        assert svc.ensure_transition(current, target) == target

    def test_all_disallowed_edges_rejected(self):
        # 全量笛卡尔积里，除冻结边以外全部非法（穷举防漏测）
        allowed = {
            (current, target)
            for current, targets in svc.ALLOWED_TRANSITIONS.items()
            for target in targets
        }
        all_pairs = {
            (current, target) for current in svc.TASK_STATUSES for target in svc.TASK_STATUSES
        }
        for current, target in sorted(all_pairs - allowed):
            assert svc.can_transition(current, target) is False


class TestIllegalTransitionError:
    """非法迁移：统一 409 TASK_INVALID_STATE，details 只含状态名。"""

    def test_backward_transition_rejected(self):
        # completed 不可回退到 generating（终态封闭）
        with pytest.raises(EasyFillError) as exc_info:
            svc.ensure_transition(svc.STATUS_COMPLETED, svc.STATUS_GENERATING)

        error = exc_info.value
        assert error.code == CODE_TASK_INVALID_STATE
        assert error.status_code == 409
        assert error.retryable is False
        assert error.message == svc.TASK_INVALID_STATE_MESSAGE
        assert error.details == {
            "current_status": svc.STATUS_COMPLETED,
            "target_status": svc.STATUS_GENERATING,
        }

    def test_created_cannot_jump_to_generating(self):
        # 跳级前进（未上传文件）同样非法
        assert svc.can_transition(svc.STATUS_CREATED, svc.STATUS_GENERATING) is False
        with pytest.raises(EasyFillError):
            svc.ensure_transition(svc.STATUS_CREATED, svc.STATUS_GENERATING)

    @pytest.mark.parametrize("current", ["", "unknown", "CREATED", "files-received", "生成中"])
    def test_unknown_status_rejected(self, current: str):
        # 未知/漂移状态一律拒绝：宁可阻断也不带未知状态推进工作流
        assert svc.can_transition(current, svc.STATUS_FILES_RECEIVED) is False
        with pytest.raises(EasyFillError) as exc_info:
            svc.ensure_transition(current, svc.STATUS_FILES_RECEIVED)

        assert exc_info.value.code == CODE_TASK_INVALID_STATE
        assert exc_info.value.status_code == 409

    def test_unknown_target_rejected(self):
        with pytest.raises(EasyFillError):
            svc.ensure_transition(svc.STATUS_CREATED, "vanished")


class TestCancelSemantics:
    """取消方向校验：任意态可取消（completed 除外），cancelled 幂等。"""

    @pytest.mark.parametrize(
        "current",
        [
            svc.STATUS_CREATED,
            svc.STATUS_FILES_RECEIVED,
            svc.STATUS_GENERATING,
            svc.STATUS_ANALYZING,
            svc.STATUS_ANALYZED,
            svc.STATUS_FAILED,
            svc.STATUS_CANCELLED,
        ],
    )
    def test_cancel_allowed_from_any_non_completed(self, current: str):
        assert svc.ensure_cancel_transition(current) == svc.STATUS_CANCELLED

    def test_analyzed_is_non_terminal_pause_point(self):
        # analyzed 是非终态暂停点：唯一前进边是 resume 收口 completed（阶段 7
        # 步骤 3 落地），取消照旧；analyzing 重复受理（自环）非法——幂等语义
        # 由 trigger 层的"执行器在跑"判定处理，不经状态机
        assert svc.ALLOWED_TRANSITIONS[svc.STATUS_ANALYZED] == frozenset(
            {svc.STATUS_COMPLETED, svc.STATUS_CANCELLED}
        )
        assert svc.can_transition(svc.STATUS_ANALYZED, svc.STATUS_COMPLETED) is True
        assert svc.can_transition(svc.STATUS_ANALYZED, svc.STATUS_ANALYZING) is False
        assert svc.can_transition(svc.STATUS_ANALYZING, svc.STATUS_ANALYZING) is False

    def test_cancel_completed_rejected_with_409(self):
        with pytest.raises(EasyFillError) as exc_info:
            svc.ensure_cancel_transition(svc.STATUS_COMPLETED)

        error = exc_info.value
        assert error.code == CODE_TASK_INVALID_STATE
        assert error.status_code == 409
        assert error.details == {
            "current_status": svc.STATUS_COMPLETED,
            "target_status": svc.STATUS_CANCELLED,
        }

    @pytest.mark.parametrize("current", ["", "running", "paused"])
    def test_cancel_unknown_status_rejected(self, current: str):
        with pytest.raises(EasyFillError):
            svc.ensure_cancel_transition(current)
