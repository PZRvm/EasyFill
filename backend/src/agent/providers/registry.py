"""Provider Registry：配置加载、检查链、激活/回滚、任务绑定与临时文件调度。

权威来源：backend-structure §7 Provider Registry 职责清单。本模块负责：

1. 从服务端配置加载适配器（``build_default_providers``：mock 恒注册、bailian
   恒注册但凭据未配置时检查链拒绝、school 占位），不接受 Renderer 任意 URL；
2. 执行 ``config → health → auth → structured output → direct context`` 检查链
   （前一步失败即短路），检查结果统一为 ProviderCheckResult；
3. 激活流程（spec §4.12）：检查链全过 → 单事务切换 provider_config 激活行
   （跨 Provider 全局至多一行激活，由 Registry 事务保证；旧激活行保留为
   "上一个可用配置"，is_active=NULL——MySQL 唯一索引 (provider_id, is_active)
   忽略 NULL，历史行可多条共存而激活行至多一条，故失活永不写 False）；
   激活后复核失败时回滚到上一激活行
   并追加 rollback 审计——失败永不覆盖上一个可用配置；
4. 为任务固定 Provider Binding 四元组（provider/model/adapter/capability），
   解绑校验失败统一 PROVIDER_TASK_BINDING_UNAVAILABLE；
5. 统一容量/文件/超时/限流/认证/非法输出错误映射（各 Provider 内部已归一为
   骨架 §11 启用码，Registry 透传并对未归一异常兜底）；
6. 临时文件生命周期调度（TemporaryFileManager 组装，供工作流消费）。

审计约定：provider_activation_audit 只追加，result_code 使用本模块冻结的
内部标记（OK / CONFIG_INVALID / HEALTH_FAILED / AUTH_FAILED /
STRUCTURED_OUTPUT_FAILED / DIRECT_CONTEXT_FAILED / POST_ACTIVATE_VERIFY_FAILED），
均为脱敏结果码，不含凭据与错误正文。
"""

import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session, sessionmaker

from src.agent.providers.auth.api_key import ApiKeyMaterial
from src.agent.providers.bailian import BailianProvider
from src.agent.providers.base import (
    LLMProvider,
    ProviderCapabilities,
    ProviderCheckResult,
    ProviderDescriptor,
)
from src.agent.providers.file_lifecycle import TemporaryFileManager
from src.agent.providers.mock import MockProvider
from src.agent.providers.school import SchoolProvider
from src.config import BaseConfig
from src.errors import (
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)
from src.persistence.db import with_transaction
from src.persistence.models import ProviderConfig, beijing_now
from src.persistence.repositories import (
    ProviderActivationAuditRepository,
    ProviderConfigRepository,
    ProviderTemporaryFileRepository,
)

_logger = logging.getLogger(__name__)

# 检查链固定顺序（骨架 §7 / spec §4.12 激活流程前五步）：方法名 + 审计失败标记
CHECK_CHAIN: tuple[tuple[str, str], ...] = (
    ("validate_config", "CONFIG_INVALID"),
    ("health_check", "HEALTH_FAILED"),
    ("auth_check", "AUTH_FAILED"),
    ("structured_output_check", "STRUCTURED_OUTPUT_FAILED"),
    ("direct_context_check", "DIRECT_CONTEXT_FAILED"),
)

# 审计结果码（脱敏内部标记，非 HTTP 错误码）
AUDIT_OK = "OK"
AUDIT_POST_ACTIVATE_VERIFY_FAILED = "POST_ACTIVATE_VERIFY_FAILED"

# 激活失败与绑定不可用的对外固定文案（不透出内部步骤细节与厂商文本）
ACTIVATION_FAILED_MESSAGE = "Provider 激活失败，已保留上一个可用配置"
BINDING_UNAVAILABLE_MESSAGE = "Provider 绑定不可用：Provider 未注册或能力版本不一致"
UNKNOWN_PROVIDER_MESSAGE = "未知 Provider：{provider_id}"


@dataclass(frozen=True)
class ProviderBinding:
    """任务 Provider Binding 四元组：任务创建后固定，不可变更。"""

    provider_id: str
    model_id: str
    adapter_version: str
    capability_version: str

    def as_dict(self) -> dict[str, str]:
        """导出为检查点/落库可用的扁平字典（键与 remote_task 绑定列一一对应）。"""
        return {
            "provider_id": self.provider_id,
            "model_id": self.model_id,
            "adapter_version": self.adapter_version,
            "capability_version": self.capability_version,
        }


@dataclass(frozen=True)
class ActiveProviderStatus:
    """当前激活 Provider 的脱敏状态快照（/api/provider/status 与 CLI 的数据源）。"""

    provider_id: str
    display_name: str
    model_id: str
    adapter_version: str
    capability_version: str
    health: str
    auth_status: str
    checked_at: datetime | None
    capabilities: ProviderCapabilities


def build_default_providers(config: BaseConfig) -> dict[str, LLMProvider]:
    """从服务端配置构建内建适配器集合（不发起任何网络请求）。

    - mock：恒注册（本地确定性实现，测试与演示兜底）；
    - bailian：恒注册（凭据未配置时 validate_config 拒绝，激活链自然失败）；
    - school：占位注册（声明位，行为未实现）。
    """
    return {
        "mock": MockProvider(),
        # 模型 ID 经环境变量可配（EASYFILL_BAILIAN_MODEL_ID）：qwen3.6+ 系列为
        # 原生多模态，视觉通道无需换 Provider 只需换模型。
        "bailian": BailianProvider(
            ApiKeyMaterial.from_config(config),
            model_id=config.BAILIAN_MODEL_ID or None,
        ),
        "school": SchoolProvider(),
    }


def normalize_provider_error(error: Exception) -> EasyFillError:
    """Provider 调用异常的统一兜底归一（骨架 §7"统一错误"职责）。

    已归一的 EasyFillError 原样透传；超时类异常补归 PROVIDER_TIMEOUT；
    其余未知异常保守归一为绑定不可用，避免未归一异常穿透到用户侧。
    日志只记异常类型名，不含正文与凭据。
    """
    if isinstance(error, EasyFillError):
        return error
    if isinstance(error, TimeoutError):
        return EasyFillError(
            CODE_PROVIDER_TIMEOUT, "Provider 响应超时，请稍后重试", status_code=504, retryable=True
        )
    _logger.warning("Provider 调用出现未归一异常（%s）", type(error).__name__)
    return EasyFillError(
        CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
        "Provider 暂时无法服务该请求",
        status_code=503,
        retryable=False,
    )


class ProviderRegistry:
    """Provider 注册表：适配器加载、检查链、激活/回滚与绑定固定。"""

    def __init__(
        self,
        session_factory: sessionmaker[Session],
        *,
        config: BaseConfig,
        providers: Mapping[str, LLMProvider] | None = None,
        now_fn: Callable[[], datetime] = beijing_now,
    ) -> None:
        """providers 为测试注入缝：默认经 build_default_providers 从配置构建。"""
        self._session_factory = session_factory
        self._config = config
        self._providers: dict[str, LLMProvider] = (
            dict(providers) if providers is not None else build_default_providers(config)
        )
        self._now_fn = now_fn
        self._configs = ProviderConfigRepository(session_factory)
        self._audits = ProviderActivationAuditRepository(session_factory)
        self._temporary_files = ProviderTemporaryFileRepository(session_factory)
        self._lifecycle = TemporaryFileManager(self._temporary_files, session_factory)

    # ---- 适配器访问 ---------------------------------------------------------

    @property
    def lifecycle(self) -> TemporaryFileManager:
        """临时文件生命周期编排器（工作流消费入口）。"""
        return self._lifecycle

    def registered_provider_ids(self) -> list[str]:
        """内建适配器清单（注册顺序稳定，供 CLI/状态展示）。"""
        return list(self._providers.keys())

    def get_provider(self, provider_id: str) -> LLMProvider:
        """取适配器实例；未注册抛绑定不可用（该 Provider 无法服务任何任务）。"""
        provider = self._providers.get(provider_id)
        if provider is None:
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                UNKNOWN_PROVIDER_MESSAGE.format(provider_id=provider_id),
                status_code=503,
                retryable=False,
            )
        return provider

    # ---- 检查链 -------------------------------------------------------------

    def run_check_chain(self, provider_id: str) -> list[ProviderCheckResult]:
        """按固定顺序执行检查链；任一步失败即短路（返回已执行的结果前缀）。

        - 检查方法抛 EasyFillError（Provider 已归一的业务错误）→ 转为该步失败
          结果并短路；
        - 抛 NotImplementedError（占位 Provider）→ 记该步失败并短路；
        - 结果位自身不达标（如 config_valid=False、health=unavailable、
          auth_status=invalid/expired、structured_output_valid=False）同样短路；
        - 其余异常视为适配器缺陷：原样抛出（全局 500 兜底），不做静默吞并。
        """
        provider = self.get_provider(provider_id)
        results: list[ProviderCheckResult] = []
        for method_name, _marker in CHECK_CHAIN:
            try:
                result = getattr(provider, method_name)()
            except NotImplementedError:
                results.append(self._failed_result(provider_id, method_name))
                break
            except EasyFillError as error:
                results.append(
                    ProviderCheckResult(
                        provider_id=provider_id,
                        checked_at=self._now_fn(),
                        error={
                            "code": error.code,
                            "message": error.message,
                            "retryable": error.retryable,
                        },
                    )
                )
                break
            results.append(result)
            if self._result_failed(method_name, result):
                break
        return results

    def _failed_result(self, provider_id: str, method_name: str) -> ProviderCheckResult:
        """占位 Provider（NotImplementedError）的检查失败结果。"""
        marker = dict(CHECK_CHAIN)[method_name]
        return ProviderCheckResult(
            provider_id=provider_id,
            checked_at=self._now_fn(),
            error={
                "code": marker,
                "message": "该 Provider 检查链未实现（占位）",
                "retryable": False,
            },
        )

    @staticmethod
    def _result_failed(method_name: str, result: ProviderCheckResult) -> bool:
        """按检查步骤判定结果位是否不达标（与审计标记一一对应）。"""
        if result.error is not None:
            return True
        if method_name == "validate_config":
            return not result.config_valid
        if method_name == "health_check":
            return result.health == "unavailable"
        if method_name == "auth_check":
            return result.auth_status in ("invalid", "expired")
        if method_name == "structured_output_check":
            return not result.structured_output_valid
        if method_name == "direct_context_check":
            return not result.direct_context_valid
        return False

    @staticmethod
    def _chain_failure_code(results: list[ProviderCheckResult]) -> str:
        """从检查链结果前缀提取首个失败步骤的审计标记（全过返回 AUDIT_OK）。"""
        for index, result in enumerate(results):
            method_name, marker = CHECK_CHAIN[index]
            if ProviderRegistry._result_failed(method_name, result):
                return marker
        return AUDIT_OK

    def verify(self, provider_id: str, *, operator: str = "registry") -> ProviderCheckResult:
        """执行完整检查链并追加 verify 审计；返回最后一个检查结果。"""
        results = self.run_check_chain(provider_id)
        self._audits.append(
            provider_id=provider_id,
            action="verify",
            operator=operator,
            result_code=self._chain_failure_code(results),
        )
        return results[-1]

    # ---- 激活 / 回滚 --------------------------------------------------------

    def activate(self, provider_id: str, *, operator: str = "registry") -> ActiveProviderStatus:
        """激活 Provider：检查链全过 → 单事务切换激活行 → 激活后复核。

        失败语义（骨架 §7"切换失败时回滚"）：
        - 检查链失败：不写任何配置行，追加 activate 失败审计，抛绑定不可用；
        - 激活后复核失败：恢复上一激活行（独立回滚事务），追加 rollback 审计，
          同样抛绑定不可用——上一个可用配置始终未被覆盖。
        """
        provider = self.get_provider(provider_id)
        descriptor = provider.descriptor()
        results = self.run_check_chain(provider_id)
        failure_code = self._chain_failure_code(results)
        if failure_code != AUDIT_OK:
            self._audits.append(
                provider_id=provider_id,
                action="activate",
                operator=operator,
                result_code=failure_code,
                new_version=self._version_digest(descriptor),
            )
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                ACTIVATION_FAILED_MESSAGE,
                status_code=503,
                retryable=False,
                details={"check": failure_code},
            )

        # 切换前快照当前激活行：跨 Provider 全局只保留一行激活，回滚时整体恢复
        previous_rows = self._configs.list_active()
        previous_ids = [row.id for row in previous_rows]
        previous_digest = (
            f"{previous_rows[0].adapter_version}+{previous_rows[0].capability_version}"
            if previous_rows
            else None
        )
        new_row_id = self._switch_active_row(provider_id, descriptor, results)
        self._audits.append(
            provider_id=provider_id,
            action="activate",
            operator=operator,
            result_code=AUDIT_OK,
            old_version=previous_digest,
            new_version=self._version_digest(descriptor),
        )

        # 激活后复核：健康回探失败则回滚到上一激活行（无上一行则仅停用新行）
        try:
            recheck = provider.health_check()
        except EasyFillError as error:
            self._rollback_activation(
                provider_id, previous_ids, new_row_id, operator, AUDIT_POST_ACTIVATE_VERIFY_FAILED
            )
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                ACTIVATION_FAILED_MESSAGE,
                status_code=503,
                retryable=False,
                details={"check": AUDIT_POST_ACTIVATE_VERIFY_FAILED},
            ) from error
        if recheck.health == "unavailable":
            self._rollback_activation(
                provider_id, previous_ids, new_row_id, operator, AUDIT_POST_ACTIVATE_VERIFY_FAILED
            )
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                ACTIVATION_FAILED_MESSAGE,
                status_code=503,
                retryable=False,
                details={"check": AUDIT_POST_ACTIVATE_VERIFY_FAILED},
            )
        status = self.get_active_status()
        assert status is not None, "激活事务已提交，激活状态必须可读"
        return status

    def _switch_active_row(
        self, provider_id: str, descriptor: ProviderDescriptor, results: list[ProviderCheckResult]
    ) -> str:
        """单事务完成激活行切换：复用同版本行或插入新行，旧激活行全部停用。

        返回新激活行 ID。事务边界由 with_transaction 保证：任一写失败整体
        回滚，不会出现"旧行已停用、新行未激活"的空窗。

        flush 时序约定（2026-09-07 修复，同 Provider 版本漂移重复激活撞
        uq_provider_config_active）：必须"先腾位、后占位"——旧激活行
        set_inactive 后立即 session.flush() 把 UPDATE is_active=NULL 下发到
        数据库，再 set_active 新行。否则两条 UPDATE 会攒到 commit 时由
        SQLAlchemy 单元工作按主键升序统一 flush：新行主键字典序在旧行
        之前时，"SET is_active=TRUE"先于旧行"SET is_active=NULL"执行，而
        MySQL 唯一索引是逐语句即时校验（无 PostgreSQL 式延迟约束），
        瞬时出现两行 (provider_id, TRUE) 即撞索引报 1062。显式 flush 把
        腾位固化在占位之前，正确性与主键序无关。
        """
        with self._session_factory() as session, with_transaction(session):
            existing = self._configs.find_active(provider_id, session=session)
            if (
                existing is not None
                and existing.adapter_version == descriptor.adapter_version
                and existing.capability_version == descriptor.capability_version
                and existing.model_id == descriptor.model_id
            ):
                # 同版本重复激活：复用当前行，仅刷新探针状态，避免历史行膨胀
                new_row_id = existing.id
            else:
                new_row = self._configs.save(
                    provider_id=provider_id,
                    adapter_version=descriptor.adapter_version,
                    capability_version=descriptor.capability_version,
                    model_id=descriptor.model_id,
                    service_config_json=self._service_config_snapshot(),
                    secret_ref=self._secret_ref_for(provider_id),
                    capability_snapshot_json=descriptor.capabilities.model_dump(),
                    session=session,
                )
                new_row_id = new_row.id
            for row in self._configs.list_active(session=session):
                self._configs.set_inactive(row.id, session=session)
            # 先腾位：立即下发旧行 UPDATE is_active=NULL（同版本复用路径下
            # 旧行即新行，先置 NULL 再置 TRUE 亦安全——同一事务内可见）。
            # 缺少这次 flush 时腾位与占位的执行顺序交由主键序决定，见上
            session.flush()
            # 后占位：新行 UPDATE is_active=TRUE 此时旧行已让出唯一索引位
            last = results[-1]
            self._configs.set_active(
                new_row_id,
                health_status=last.health if last.health != "unknown" else "healthy",
                auth_status=last.auth_status if last.auth_status != "unknown" else "valid",
                session=session,
            )
        return new_row_id

    def _rollback_activation(
        self,
        provider_id: str,
        previous_ids: list[str],
        new_row_id: str,
        operator: str,
        failure_code: str,
    ) -> None:
        """激活后复核失败的回滚：停用新行、恢复上一激活行，并追加 rollback 审计。

        先腾位后占位（与 _switch_active_row 同型修复，审查 R1）：set_inactive 的
        UPDATE 必须先 flush 下发——否则两条 UPDATE 攒到 commit 按主键序下发，
        上一激活行同 Provider 且主键序在新行之前时，恢复行的 is_active=TRUE 会
        先于新行的 is_active=NULL 落库，瞬时双 TRUE 撞 uq_provider_config_active，
        回滚自身以 1062 失败、坏激活行保持生效（违背"上一可用配置始终未被覆盖"）。
        """
        with self._session_factory() as session, with_transaction(session):
            self._configs.set_inactive(new_row_id, session=session)
            session.flush()
            for row_id in previous_ids:
                self._configs.set_active(
                    row_id, health_status="unknown", auth_status="unknown", session=session
                )
        self._audits.append(
            provider_id=provider_id,
            action="rollback",
            operator=operator,
            result_code=failure_code,
        )
        _logger.warning("Provider 激活后复核失败已回滚：%s（%s）", provider_id, failure_code)

    # ---- 激活状态读取 -------------------------------------------------------

    def get_active_status(self) -> ActiveProviderStatus | None:
        """读取当前激活 Provider 的脱敏状态快照。

        - 无激活配置行 → None（CLI/路由据此回落"未配置"骨架）；
        - 表尚未建（未执行迁移的空库）→ 同样视为未配置：数据库不可读属部署
          问题，状态端点如实呈现"未配置"而不是 500。
        """
        try:
            active_rows = self._configs.list_active()
        except SQLAlchemyError as error:
            _logger.warning("读取激活 Provider 配置失败（%s）", type(error).__name__)
            return None
        if not active_rows:
            return None
        return self._status_from_row(active_rows[0])

    def list_active_summaries(self) -> list[ActiveProviderStatus]:
        """列出全部激活配置行快照（CLI list 数据源；正常至多一行）。"""
        try:
            rows = self._configs.list_active()
        except SQLAlchemyError as error:
            _logger.warning("读取 Provider 配置失败（%s）", type(error).__name__)
            return []
        return [self._status_from_row(row) for row in rows]

    def _status_from_row(self, row: ProviderConfig) -> ActiveProviderStatus:
        """由配置行 + 注册表描述符构造脱敏快照（描述符优先，缺省回退占位能力）。"""
        provider = self._providers.get(row.provider_id)
        descriptor = provider.descriptor() if provider is not None else None
        capabilities = (
            descriptor.capabilities
            if descriptor is not None
            else ProviderCapabilities(
                # 历史行（适配器已下线）：能力未定稿占位，保证状态端点不抛错
                structured_output=False,
                text_input=False,
                image_input=False,
                native_file_input=False,
                context_unit="token",
            )
        )
        return ActiveProviderStatus(
            provider_id=row.provider_id,
            display_name=descriptor.display_name if descriptor is not None else row.provider_id,
            model_id=row.model_id,
            adapter_version=row.adapter_version,
            capability_version=row.capability_version,
            health=row.health_status,
            auth_status=row.auth_status,
            checked_at=row.checked_at,
            capabilities=capabilities,
        )

    # ---- 任务绑定 -----------------------------------------------------------

    def build_binding(self, provider_id: str) -> ProviderBinding:
        """为任务固定 Provider Binding 四元组（取自适配器描述符的单一来源）。"""
        descriptor = self.get_provider(provider_id).descriptor()
        return ProviderBinding(
            provider_id=descriptor.provider_id,
            model_id=descriptor.model_id,
            adapter_version=descriptor.adapter_version,
            capability_version=descriptor.capability_version,
        )

    def resolve_binding(self, binding: ProviderBinding) -> LLMProvider:
        """按绑定四元组解析适配器；未注册或版本漂移统一绑定不可用（503）。"""
        provider = self._providers.get(binding.provider_id)
        if provider is None:
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                BINDING_UNAVAILABLE_MESSAGE,
                status_code=503,
                retryable=False,
            )
        descriptor = provider.descriptor()
        current = ProviderBinding(
            provider_id=descriptor.provider_id,
            model_id=descriptor.model_id,
            adapter_version=descriptor.adapter_version,
            capability_version=descriptor.capability_version,
        )
        if current.as_dict() != binding.as_dict():
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                BINDING_UNAVAILABLE_MESSAGE,
                status_code=503,
                retryable=False,
            )
        return provider

    # ---- 内部工具 -----------------------------------------------------------

    def _service_config_snapshot(self) -> dict[str, Any]:
        """非敏感服务配置快照（落 provider_config.service_config_json）。"""
        return {"source": "registry", "env": self._config.ENV_NAME}

    def _secret_ref_for(self, provider_id: str) -> str | None:
        """Provider 的 Secret 引用名（只存引用不存值；mock/school 无凭据）。"""
        if provider_id == "bailian":
            return ApiKeyMaterial.from_config(self._config).secret_ref
        return None

    @staticmethod
    def _version_digest(descriptor: ProviderDescriptor) -> str:
        """审计用版本摘要：适配器与能力版本组合（模型列注释约定）。"""
        return f"{descriptor.adapter_version}+{descriptor.capability_version}"
