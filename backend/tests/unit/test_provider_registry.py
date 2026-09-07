"""Provider Registry 单元测试：检查链、激活审计、失败回滚、绑定与临时文件生命周期。

覆盖（阶段 5 步骤 7 验收口径）：
- 检查链按 config → health → auth → structured output → direct context 固定顺序
  执行，任一步失败即短路；
- 激活：成功写 provider_config 激活行 + activate 审计；检查链失败不写任何行；
  激活后复核失败回滚到上一激活行 + rollback 审计（上一个可用配置永不覆盖）；
- 任务 Binding 四元组固定与 resolve 校验（漂移 → PROVIDER_TASK_BINDING_UNAVAILABLE）；
- 临时文件状态机：pending → deleted / failed(可重试) → deleted、终态不可回退；
- School 占位 Provider 无法通过检查链（NotImplemented 短路）；
- is_active 三值语义（2026-09-04 MySQL 基线冻结）：激活=True、失活/历史=NULL，
  (provider_id, is_active) 唯一索引忽略 NULL——activate→停用→再 activate
  全周期不违反唯一约束；
- 同 Provider 版本漂移后重复激活（2026-09-07 修复回归）：激活行切换必须
  "先腾位（旧行置 NULL 并 flush）、后占位（新行置 TRUE）"，与主键序无关，
  否则按主键序 flush 时瞬时双 TRUE 行撞 uq_provider_config_active。

测试环境：每用例独立 MySQL schema（mysql_schema fixture，create_all 建表，
与迁移链同构），探针 Provider 注入 Registry 构造缝，零网络调用。
"""

from collections.abc import Iterator
from datetime import datetime
from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from src.agent.providers.base import (
    LLMProvider,
    ProviderCapabilities,
    ProviderCheckResult,
    ProviderDescriptor,
    ProviderFileRef,
)
from src.agent.providers.file_lifecycle import (
    TemporaryFileLifecycleError,
    TemporaryFileManager,
)
from src.agent.providers.mock import MOCK_DISPLAY_NAME, MockProvider
from src.agent.providers.registry import (
    AUDIT_OK,
    CHECK_CHAIN,
    ProviderBinding,
    ProviderRegistry,
    build_default_providers,
    normalize_provider_error,
)
from src.agent.providers.school import SchoolProvider
from src.config import TestConfig as _TestConfig
from src.errors import (
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import (
    ModelBase,
    ProviderActivationAudit,
    ProviderConfig,
    ProviderTemporaryFile,
)
from src.persistence.repositories import (
    ProviderActivationAuditRepository,
    ProviderTemporaryFileRepository,
    RemoteTaskRepository,
    UserAccountRepository,
)

# 固定测试时钟：审计/检查时间确定性
FIXED_NOW = datetime(2026, 9, 3, 12, 0, 0)

# 主键字典序极值（合法 uuid4 形状：版本位 4、变体位 8）：用于把
# provider_config 旧行/新行的 flush 排序钉死——SQLAlchemy 单元工作按主键
# 升序下发 UPDATE，随机 uuid4 下"新行排在旧行之前"约一半概率命中，
# 钉死极值后可确定性复现按主键序 flush 引发的唯一索引瞬时冲突。
MAX_SORTING_CONFIG_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff"
MIN_SORTING_CONFIG_ID = "00000000-0000-4000-8000-000000000000"


class ProbeProvider:
    """受控探针 Provider：记录检查链调用顺序，支持按步注入失败与占位未实现。"""

    def __init__(
        self,
        provider_id: str = "probe",
        *,
        failing_steps: frozenset[str] = frozenset(),
        not_implemented_steps: frozenset[str] = frozenset(),
        health_pass_calls: int = 10**9,
        delete_error: EasyFillError | None = None,
    ) -> None:
        self.provider_id = provider_id
        self.calls: list[str] = []
        self.failing_steps = failing_steps
        self.not_implemented_steps = not_implemented_steps
        self.health_pass_calls = health_pass_calls
        self.delete_error = delete_error
        self._health_calls = 0
        self.deleted_files: list[str] = []

    # ---- 描述符 -------------------------------------------------------------

    def descriptor(self) -> ProviderDescriptor:
        return ProviderDescriptor(
            provider_id=self.provider_id,
            display_name=f"探针 {self.provider_id}",
            adapter_version="probe-1",
            capability_version="probe-cap-1",
            model_id="probe-model",
            capabilities=ProviderCapabilities(
                structured_output=True,
                text_input=True,
                image_input=False,
                native_file_input=False,
                supported_mime_types=["text/plain"],
                max_context=1_000,
                max_output=100,
                context_unit="token",
                supports_cancellation=False,
                supports_temporary_file_delete=True,
                auth_modes=["api_key"],
            ),
        )

    # ---- 检查链 -------------------------------------------------------------

    def _step(self, name: str) -> ProviderCheckResult:
        self.calls.append(name)
        if name in self.not_implemented_steps:
            raise NotImplementedError("探针未实现该步")
        base = {"provider_id": self.provider_id, "checked_at": FIXED_NOW}
        if name == "health_check":
            self._health_calls += 1
            # health_pass_calls 之后的健康检查返回不可用（模拟激活后复核失败）
            if self._health_calls > self.health_pass_calls or "health_check" in self.failing_steps:
                return ProviderCheckResult.model_validate(
                    {**base, "config_valid": True, "health": "unavailable"}
                )
        if name in self.failing_steps:
            failing: dict[str, object] = {**base, "config_valid": True}
            if name == "validate_config":
                failing["config_valid"] = False
            elif name == "auth_check":
                failing["auth_status"] = "invalid"
            elif name == "structured_output_check":
                failing["structured_output_valid"] = False
            else:
                failing["direct_context_valid"] = False
            return ProviderCheckResult.model_validate(failing)
        passing = {
            "config_valid": True,
            "health": "healthy",
            "auth_status": "valid",
            "structured_output_valid": True,
            "direct_context_valid": True,
        }
        return ProviderCheckResult.model_validate({**base, **passing})

    def validate_config(self) -> ProviderCheckResult:
        return self._step("validate_config")

    def health_check(self) -> ProviderCheckResult:
        return self._step("health_check")

    def auth_check(self) -> ProviderCheckResult:
        return self._step("auth_check")

    def structured_output_check(self) -> ProviderCheckResult:
        return self._step("structured_output_check")

    def direct_context_check(self) -> ProviderCheckResult:
        return self._step("direct_context_check")

    # ---- 行为方法（生命周期测试用） -----------------------------------------

    def prepare_file(self, file_input) -> ProviderFileRef:
        return ProviderFileRef(
            provider_file_id=f"probe-{file_input.content_hash[:8]}",
            content_hash=file_input.content_hash,
        )

    def structured_generate(self, *, operation, payload, response_schema):
        raise NotImplementedError("探针不生成")

    def cancel(self, request_id: str) -> None:
        raise NotImplementedError("探针不支持取消")

    def delete_temporary_file(self, file_id: str) -> None:
        if self.delete_error is not None:
            raise self.delete_error
        self.deleted_files.append(file_id)


class DriftingProbeProvider(ProbeProvider):
    """可制造版本漂移的探针：descriptor.model_id 可在两次激活之间切换。

    等价于真实场景中 EASYFILL_BAILIAN_MODEL_ID 变更导致描述符漂移
    （2026-09-06 阶段 7 Apifox 同步实测的触发条件）：Registry 按
    (adapter_version, capability_version, model_id) 判定同 Provider 版本
    漂移，走"插入新行 + 切换激活"路径。经构造缝注入漂移语义，保持本
    文件零网络调用的测试口径。
    """

    def __init__(self, provider_id: str = "probe", *, model_id: str = "probe-model-v1") -> None:
        super().__init__(provider_id)
        self.current_model_id = model_id

    def drift_model_id(self, model_id: str) -> None:
        """切换描述符模型 ID，制造下一次激活的版本漂移。"""
        self.current_model_id = model_id

    def descriptor(self) -> ProviderDescriptor:
        return super().descriptor().model_copy(update={"model_id": self.current_model_id})


@pytest.fixture()
def session_factory(mysql_schema: str) -> Iterator[sessionmaker[Session]]:
    """独立 MySQL 库（mysql_schema fixture 建删，create_all 建表与迁移链同构）。

    用例结束先 dispose 连接池，再由 mysql_schema 的 finally DROP SCHEMA 回收库。
    """
    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    factory = create_session_factory(engine)
    yield factory
    engine.dispose()


def _registry(
    session_factory: sessionmaker[Session],
    providers: dict[str, LLMProvider] | None = None,
) -> ProviderRegistry:
    """构造被测 Registry；providers 缺省为 mock + 探针 + school。"""
    if providers is None:
        providers = {"mock": MockProvider(), "probe": ProbeProvider(), "school": SchoolProvider()}
    return ProviderRegistry(
        session_factory,
        config=_TestConfig(),
        providers=providers,
        now_fn=lambda: FIXED_NOW,
    )


def _audit_rows(session_factory: sessionmaker[Session]) -> list[ProviderActivationAudit]:
    with session_factory() as session:
        return list(session.scalars(select(ProviderActivationAudit)))


def _config_rows(session_factory: sessionmaker[Session]) -> list[ProviderConfig]:
    with session_factory() as session:
        return list(session.scalars(select(ProviderConfig)))


class TestCheckChain:
    def test_chain_runs_in_frozen_order(self, session_factory):
        probe = ProbeProvider()
        registry = _registry(session_factory, {"probe": probe})
        results = registry.run_check_chain("probe")
        assert probe.calls == [name for name, _ in CHECK_CHAIN]
        assert len(results) == len(CHECK_CHAIN)
        assert all(result.error is None for result in results)

    def test_chain_short_circuits_on_config_failure(self, session_factory):
        probe = ProbeProvider(failing_steps={"validate_config"})
        registry = _registry(session_factory, {"probe": probe})
        results = registry.run_check_chain("probe")
        # config 失败后不再执行后续检查
        assert probe.calls == ["validate_config"]
        assert results[-1].config_valid is False

    @pytest.mark.parametrize(
        ("failing_step", "expected_marker"),
        [
            ("validate_config", "CONFIG_INVALID"),
            ("health_check", "HEALTH_FAILED"),
            ("auth_check", "AUTH_FAILED"),
            ("structured_output_check", "STRUCTURED_OUTPUT_FAILED"),
            ("direct_context_check", "DIRECT_CONTEXT_FAILED"),
        ],
    )
    def test_chain_failure_marker_mapping(self, session_factory, failing_step, expected_marker):
        probe = ProbeProvider(failing_steps={failing_step})
        registry = _registry(session_factory, {"probe": probe})
        results = registry.run_check_chain("probe")
        assert registry._chain_failure_code(results) == expected_marker

    def test_school_placeholder_short_circuits_not_implemented(self, session_factory):
        registry = _registry(session_factory, {"school": SchoolProvider()})
        results = registry.run_check_chain("school")
        # 占位 Provider：第一步即未实现，检查链立刻短路
        assert len(results) == 1
        assert results[0].error is not None
        assert results[0].error.code == "CONFIG_INVALID"

    def test_verify_appends_audit_with_result_code(self, session_factory):
        registry = _registry(session_factory)
        last = registry.verify("mock", operator="tester")
        assert last.direct_context_valid is True
        rows = _audit_rows(session_factory)
        assert len(rows) == 1
        assert rows[0].action == "verify"
        assert rows[0].operator == "tester"
        assert rows[0].result_code == AUDIT_OK


class TestActivation:
    def test_activate_writes_active_row_and_audit(self, session_factory):
        registry = _registry(session_factory)
        status = registry.activate("mock", operator="tester")
        # 激活状态可读：mock 的脱敏快照（健康/认证来自检查链结论）
        assert status.provider_id == "mock"
        assert status.health == "healthy"
        assert status.auth_status == "valid"
        # 配置行：激活 + 能力快照 + 无 Secret 引用（mock 无凭据）
        rows = _config_rows(session_factory)
        assert len(rows) == 1
        assert rows[0].is_active is True
        assert rows[0].provider_id == "mock"
        assert rows[0].secret_ref is None
        assert rows[0].capability_snapshot_json["max_context"] == 32_000
        # checked_at 由仓储以北京墙钟写入（真实时间戳，非注入时钟）
        assert rows[0].checked_at is not None
        # 审计：activate / OK
        audits = _audit_rows(session_factory)
        assert [(row.action, row.result_code) for row in audits] == [("activate", AUDIT_OK)]
        assert audits[0].new_version is not None

    def test_check_failure_keeps_previous_active_config(self, session_factory):
        registry = _registry(session_factory)
        registry.activate("mock", operator="tester")
        # 探针健康检查失败：激活被拒，mock 的激活行保持不变
        broken = _registry(
            session_factory,
            {"mock": MockProvider(), "probe": ProbeProvider(failing_steps={"health_check"})},
        )
        with pytest.raises(EasyFillError) as excinfo:
            broken.activate("probe", operator="tester")
        assert excinfo.value.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
        assert excinfo.value.details == {"check": "HEALTH_FAILED"}
        # mock 仍是唯一激活行；失败激活没有留下任何 probe 配置行
        rows = _config_rows(session_factory)
        assert len(rows) == 1 and rows[0].provider_id == "mock" and rows[0].is_active
        audits = _audit_rows(session_factory)
        assert ("activate", "HEALTH_FAILED") in [(row.action, row.result_code) for row in audits]

    def test_post_activate_verify_failure_rolls_back(self, session_factory):
        registry = _registry(session_factory)
        registry.activate("mock", operator="tester")
        # 探针：检查链健康通过（第 1 次），激活后复核失败（第 2 次）→ 回滚
        flaky = ProbeProvider(health_pass_calls=1)
        flaky_registry = _registry(session_factory, {"mock": MockProvider(), "probe": flaky})
        with pytest.raises(EasyFillError) as excinfo:
            flaky_registry.activate("probe", operator="tester")
        assert excinfo.value.details == {"check": "POST_ACTIVATE_VERIFY_FAILED"}
        # 回滚结果：mock 恢复激活，探针行停用（is_active=NULL，历史行语义），rollback 审计就位
        rows = _config_rows(session_factory)
        active_rows = [row for row in rows if row.is_active is True]
        assert len(active_rows) == 1 and active_rows[0].provider_id == "mock"
        probe_rows = [row for row in rows if row.provider_id == "probe"]
        assert probe_rows and all(row.is_active is None for row in probe_rows)
        audits = _audit_rows(session_factory)
        actions = [(row.action, row.result_code) for row in audits]
        assert ("activate", AUDIT_OK) in actions
        assert ("rollback", "POST_ACTIVATE_VERIFY_FAILED") in actions
        assert flaky_registry.get_active_status().provider_id == "mock"

    def test_activate_unknown_provider_rejected(self, session_factory):
        registry = _registry(session_factory)
        with pytest.raises(EasyFillError) as excinfo:
            registry.activate("nonexistent")
        assert excinfo.value.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
        assert _config_rows(session_factory) == []

    def test_repeated_activation_same_version_reuses_row(self, session_factory):
        registry = _registry(session_factory)
        registry.activate("mock")
        registry.activate("mock")
        # 同版本重复激活复用当前行：历史行不膨胀，全局仍单激活
        mock_rows = [row for row in _config_rows(session_factory) if row.provider_id == "mock"]
        assert len(mock_rows) == 1 and mock_rows[0].is_active

    def test_reactivation_after_deactivation_keeps_unique_index(self, session_factory):
        """MySQL 唯一索引复验：activate→停用→再 activate 全周期不违反唯一约束。

        失活行置 NULL（(provider_id, is_active) 唯一索引忽略 NULL），同一
        Provider 可积累多条历史行，同时全局至多保留一条激活行（is_active=1）；
        若失活写 False，第二条历史行即撞唯一索引——本用例同时回归该语义。
        """
        registry = _registry(session_factory)
        registry.activate("mock", operator="tester")
        # 切换到探针：mock 激活行停用（is_active=NULL），probe 成为唯一激活行
        registry.activate("probe", operator="tester")
        rows = _config_rows(session_factory)
        assert [row.provider_id for row in rows if row.is_active is True] == ["probe"]
        mock_history = [row for row in rows if row.provider_id == "mock"]
        assert len(mock_history) == 1 and mock_history[0].is_active is None

        # 再激活 mock：写入新激活行（历史行保持 NULL），唯一索引零冲突
        registry.activate("mock", operator="tester")
        rows = _config_rows(session_factory)
        active_rows = [row for row in rows if row.is_active is True]
        assert len(active_rows) == 1 and active_rows[0].provider_id == "mock"
        mock_rows = [row for row in rows if row.provider_id == "mock"]
        assert len(mock_rows) == 2  # 一条 NULL 历史行 + 一条激活行
        assert all(row.is_active is None for row in mock_rows if row.id != active_rows[0].id)

    def test_repeated_activation_after_version_drift_keeps_unique_index(
        self, session_factory, monkeypatch
    ):
        """版本漂移后重复激活同 Provider：先腾位后占位，不撞 uq_provider_config_active。

        缺陷背景（2026-09-07 审查裁决二）：_switch_active_row 对旧行 set_inactive
        与新行 set_active 的两条 UPDATE 攒到 commit 时由 SQLAlchemy 单元工作
        按主键序统一 flush——新行主键字典序在旧行之前时，"SET is_active=TRUE"
        先于旧行"SET is_active=NULL"下发，MySQL 逐语句即时校验唯一索引
        (provider_id, is_active)，瞬时出现两行 (provider_id, TRUE) 即撞
        uq_provider_config_active（IntegrityError）。本用例把旧行/新行主键
        钉死为字典序最大/最小，使新行必然先 flush，修复前稳定复现。
        """
        probe = DriftingProbeProvider()
        registry = _registry(session_factory, {"probe": probe})
        # 钉死两次插入的 provider_config 主键：旧行取字典序最大、漂移后的
        # 新行取最小——新行 UPDATE 必然先于旧行 UPDATE 被 flush。
        # 注意 CallableColumnDefault 会把零参可调用包装成单参（ctx）形式，
        # 替换 arg 时必须保持单参签名
        config_ids = iter((MAX_SORTING_CONFIG_ID, MIN_SORTING_CONFIG_ID))
        monkeypatch.setattr(
            ProviderConfig.__table__.columns["id"].default, "arg", lambda ctx: next(config_ids)
        )
        registry.activate("probe", operator="tester")
        # 版本漂移（model_id 切换）后重复激活同 Provider：插入新行并切换激活
        probe.drift_model_id("probe-model-v2")
        status = registry.activate("probe", operator="tester")

        # 激活成功且全局至多一条激活行，新行承载漂移后的模型 ID
        assert status.provider_id == "probe"
        assert status.model_id == "probe-model-v2"
        rows = _config_rows(session_factory)
        active_rows = [row for row in rows if row.is_active is True]
        assert len(active_rows) == 1
        assert active_rows[0].model_id == "probe-model-v2"
        # 旧行保留为历史行（is_active=NULL，永不写 False），历史行恰好一条
        assert len(rows) == 2
        assert all(row.is_active is None for row in rows if row.id != active_rows[0].id)
        # 审计：两次 activate 均成功落账
        audits = [row for row in _audit_rows(session_factory) if row.action == "activate"]
        assert [row.result_code for row in audits] == [AUDIT_OK, AUDIT_OK]

    def test_post_activate_verify_failure_rollback_after_version_drift(
        self, session_factory, monkeypatch
    ):
        """版本漂移激活失败后的回滚：先腾位后占位，回滚事务不撞唯一索引（审查 R1）。

        与 _switch_active_row 同型的缺陷残留在 _rollback_activation：回滚事务
        在单事务内 set_inactive(新行) → set_active(上一激活行)，两条 UPDATE 同样
        攒到 commit 按主键序下发——上一激活行（同 Provider 历史行）主键序在坏行
        之前时，恢复行的 is_active=TRUE 先于坏行 is_active=NULL 下发，瞬时双
        TRUE 撞 uq_provider_config_active：本应 503 的激活失败以 500 收场、回滚
        失败、坏激活行保持生效（违背"上一可用配置始终未被覆盖"）。本用例把上一
        行主键钉死为最大、漂移坏行为最小，使恢复行必然先 flush，修复前稳定复现。
        """
        probe = DriftingProbeProvider(model_id="probe-model-v1")
        # 主键钉死（两次插入共用）：上一激活行取字典序最小、漂移坏行取最大——
        # 回滚时按主键序 flush，恢复行的 is_active=TRUE 必然先于坏行的
        # is_active=NULL 下发（此时坏行仍为 TRUE），修复前稳定撞唯一索引
        config_ids = iter((MIN_SORTING_CONFIG_ID, MAX_SORTING_CONFIG_ID))
        monkeypatch.setattr(
            ProviderConfig.__table__.columns["id"].default, "arg", lambda ctx: next(config_ids)
        )
        registry = _registry(session_factory, {"probe": probe})
        # 第一轮激活成功（旧行，主键最小）；此后把探针切为"复核失败"——健康检查
        # 调用计数：第一轮检查链(1)+第一轮激活后复核(2)均通过，第二轮检查链(3)
        # 也须通过，第二轮激活后复核(4)才失败——确保失败点落在激活后复核而非
        # 检查链（否则是 HEALTH_FAILED 阻断，走不到回滚路径）
        registry.activate("probe", operator="tester")
        probe.health_pass_calls = 3
        probe.drift_model_id("probe-model-v2")

        # 激活后复核失败 → 回滚；修复前回滚事务自身撞 1062（500），修复后按原
        # 契约返回 503 绑定不可用（与既有回滚用例同口径断言）
        with pytest.raises(EasyFillError) as excinfo:
            registry.activate("probe", operator="tester")
        assert excinfo.value.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
        assert excinfo.value.details == {"check": "POST_ACTIVATE_VERIFY_FAILED"}

        # 回滚结果：上一激活行（v1）恢复且全局至多一条激活行；坏行停用为历史行
        rows = _config_rows(session_factory)
        active_rows = [row for row in rows if row.is_active is True]
        assert len(active_rows) == 1
        assert active_rows[0].model_id == "probe-model-v1"
        bad_rows = [row for row in rows if row.model_id == "probe-model-v2"]
        assert bad_rows and all(row.is_active is None for row in bad_rows)
        # rollback 审计就位
        audits = [row for row in _audit_rows(session_factory) if row.action == "rollback"]
        assert [row.result_code for row in audits] == ["POST_ACTIVATE_VERIFY_FAILED"]

    def test_bailian_activation_without_key_fails_at_config(self, session_factory):
        # 未配置百炼 Key：config 检查失败，激活被拒且不落配置行
        providers = build_default_providers(_TestConfig())
        registry = ProviderRegistry(session_factory, config=_TestConfig(), providers=providers)
        with pytest.raises(EasyFillError) as excinfo:
            registry.activate("bailian")
        assert excinfo.value.details == {"check": "CONFIG_INVALID"}
        assert _config_rows(session_factory) == []

    def test_school_activation_rejected_as_not_implemented(self, session_factory):
        registry = _registry(session_factory)
        with pytest.raises(EasyFillError):
            registry.activate("school")
        assert _config_rows(session_factory) == []


class TestBinding:
    def test_build_binding_freezes_four_tuple(self, session_factory):
        registry = _registry(session_factory)
        binding = registry.build_binding("mock")
        assert isinstance(binding, ProviderBinding)
        assert binding.as_dict() == {
            "provider_id": "mock",
            "model_id": "easyfill-direct-mock-v1",
            "adapter_version": "1.0.0",
            "capability_version": "direct-context-v1",
        }

    def test_resolve_binding_returns_provider(self, session_factory):
        registry = _registry(session_factory)
        binding = registry.build_binding("mock")
        provider = registry.resolve_binding(binding)
        assert provider.descriptor().provider_id == "mock"

    def test_resolve_binding_version_drift_rejected(self, session_factory):
        registry = _registry(session_factory)
        binding = ProviderBinding(
            provider_id="mock",
            model_id="easyfill-direct-mock-v1",
            adapter_version="0.9.0",  # 与当前适配器版本漂移
            capability_version="direct-context-v1",
        )
        with pytest.raises(EasyFillError) as excinfo:
            registry.resolve_binding(binding)
        assert excinfo.value.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
        assert excinfo.value.status_code == 503

    def test_resolve_binding_unknown_provider_rejected(self, session_factory):
        registry = _registry(session_factory)
        with pytest.raises(EasyFillError):
            registry.resolve_binding(ProviderBinding("ghost", "m", "a", "c"))


class TestActiveStatusRead:
    def test_no_active_config_returns_none(self, session_factory):
        assert _registry(session_factory).get_active_status() is None

    def test_registered_provider_ids_stable_order(self, session_factory):
        providers = build_default_providers(_TestConfig())
        assert list(providers.keys()) == ["mock", "bailian", "school"]

    def test_active_status_prefers_registered_descriptor(self, session_factory):
        registry = _registry(session_factory)
        registry.activate("mock")
        status = registry.get_active_status()
        assert status is not None
        # 展示名与能力来自注册表描述符；健康/认证/时间来自配置行
        assert status.display_name == MOCK_DISPLAY_NAME
        assert status.capabilities.max_context == 32_000


class TestTemporaryFileLifecycle:
    """临时文件登记/清理状态机：pending → deleted / failed → deleted（重试）。"""

    def _manager(self, session_factory: sessionmaker[Session]) -> TemporaryFileManager:
        repository = ProviderTemporaryFileRepository(session_factory)
        return TemporaryFileManager(repository, session_factory, now_fn=lambda: FIXED_NOW)

    def _remote_task_id(self, session_factory: sessionmaker[Session]) -> str:
        """创建真实 user + remote_task 行：临时文件表对任务有外键约束。

        登录名加随机后缀：同一用例内登记多条临时文件时各建一个任务，
        避免命中 user_account.login_name 唯一约束。
        """
        users = UserAccountRepository(session_factory)
        tasks = RemoteTaskRepository(session_factory)
        user = users.create(
            login_name=f"probe-user-{uuid4().hex[:8]}", password_hash="hashed-placeholder"
        )
        return tasks.create(
            user_id=user.id,
            client_task_id="client-1",
            provider_id="mock",
            model_id="easyfill-direct-mock-v1",
            adapter_version="1.0.0",
            capability_version="direct-context-v1",
            file_set_hash="a" * 64,
        ).id

    def _register_file(
        self,
        session_factory: sessionmaker[Session],
        manager: TemporaryFileManager,
        *,
        file_id: str = "pf-1",
    ):
        return manager.register(
            remote_task_id=self._remote_task_id(session_factory),
            analysis_version=1,
            provider_id="mock",
            file_ref=ProviderFileRef(provider_file_id=file_id, content_hash="d" * 64),
            source_id="source-1",
        )

    def _record(self, session_factory: sessionmaker[Session], record_id: str):
        with session_factory() as session:
            return session.get(ProviderTemporaryFile, record_id)

    def test_register_then_cleanup_success(self, session_factory):
        manager = self._manager(session_factory)
        record = self._register_file(session_factory, manager)
        assert record.cleanup_status == "pending"
        # Mock Provider 删除幂等成功 → deleted 终态
        outcome = manager.cleanup(record, provider=MockProvider())
        assert outcome == "deleted"
        assert self._record(session_factory, record.id).cleanup_status == "deleted"

    def test_cleanup_failure_enters_retryable_failed_state(self, session_factory):
        manager = self._manager(session_factory)
        record = self._register_file(session_factory, manager, file_id="pf-stuck")
        failing = ProbeProvider(
            delete_error=EasyFillError(
                CODE_PROVIDER_TIMEOUT, "删除超时", status_code=504, retryable=True
            )
        )
        outcome = manager.cleanup(record, provider=failing)
        assert outcome == "failed"
        stored = self._record(session_factory, record.id)
        assert stored.cleanup_status == "failed"
        assert stored.cleanup_error_code == CODE_PROVIDER_TIMEOUT
        # 运维重试：换可用的 Provider 再清理 → 成功转 deleted
        assert manager.cleanup(stored, provider=MockProvider()) == "deleted"
        assert self._record(session_factory, record.id).cleanup_status == "deleted"

    def test_terminal_states_reject_further_transitions(self, session_factory):
        manager = self._manager(session_factory)
        record = self._register_file(session_factory, manager)
        manager.mark_deleted(record.id)
        with pytest.raises(TemporaryFileLifecycleError):
            manager.mark_failed(record.id, cleanup_error_code="LATER")
        with pytest.raises(TemporaryFileLifecycleError):
            manager.mark_expired(record.id)
        # expired 同为终态
        expired = self._register_file(session_factory, manager, file_id="pf-2")
        manager.mark_expired(expired.id)
        with pytest.raises(TemporaryFileLifecycleError):
            manager.mark_deleted(expired.id)

    def test_cleanup_on_terminal_record_is_rejected(self, session_factory):
        manager = self._manager(session_factory)
        record = self._register_file(session_factory, manager)
        manager.mark_deleted(record.id)
        with pytest.raises(TemporaryFileLifecycleError):
            manager.cleanup(record, provider=MockProvider())

    def test_missing_record_returns_false(self, session_factory):
        manager = self._manager(session_factory)
        assert manager.mark_deleted("00000000-0000-0000-0000-000000000000") is False


class TestAuditAppendOnly:
    def test_activation_writes_audit_via_append_only_repository(self, session_factory):
        registry = _registry(session_factory)
        registry.activate("mock", operator="tester")
        # 审计行只增不改：仓储上不存在 update/delete（集成测试守卫的单元侧重影）
        repository = ProviderActivationAuditRepository(session_factory)
        assert not hasattr(repository, "update")
        assert not hasattr(repository, "delete")


class TestNormalizeProviderError:
    def test_easyfill_error_passthrough(self):
        original = EasyFillError(CODE_PROVIDER_INVALID_OUTPUT, "原始", status_code=502)
        assert normalize_provider_error(original) is original

    def test_timeout_error_normalized_retryable(self):
        normalized = normalize_provider_error(TimeoutError())
        assert normalized.code == CODE_PROVIDER_TIMEOUT
        assert normalized.retryable is True

    def test_unknown_error_normalized_to_binding_unavailable(self):
        normalized = normalize_provider_error(ValueError("意外错误"))
        assert normalized.code == CODE_PROVIDER_TASK_BINDING_UNAVAILABLE
        # 原始异常文本不透出到对外文案
        assert "意外错误" not in normalized.message
