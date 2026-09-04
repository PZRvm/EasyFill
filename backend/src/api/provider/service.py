"""provider 模块业务编排：Provider Registry 的状态读取与脱敏载荷构造。

阶段 5 步骤 7 真实化：
- ``load_active_status`` 经 Registry 读取 provider_config 激活行（结构化快照，
  CLI 与路由共用；数据库未初始化/无激活行 → None，如实呈现"未配置"）；
- ``get_provider_status`` 构造 spec §4.12 脱敏子集载荷：无激活配置时保持
  阶段 3 冻结的最小四字段骨架（既有契约测试的精确字段集不变），有激活
  配置时增量输出 adapterVersion/capabilityVersion/modelId/checkedAt/
  capabilities（脱敏：无 authModes、无凭据引用、无 Secret）。

Registry/会话工厂按数据库 DSN 进程级缓存（对齐 health 模块探针缓存模式），
测试经 reset_provider_registry_cache() 清理。
"""

import threading

from sqlalchemy.orm import Session, sessionmaker

from src.agent.providers.registry import ActiveProviderStatus, ProviderRegistry
from src.config import BaseConfig, DevConfig
from src.persistence.db import create_database_engine, create_session_factory

# 占位固定值（阶段 3 冻结契约）：未配置骨架四字段，契约测试直接断言这些值
UNCONFIGURED_PROVIDER_ID = "unconfigured"
UNKNOWN_HEALTH = "unknown"
UNKNOWN_AUTH_STATUS = "unknown"
UNCONFIGURED_DISPLAY_NAME = "未配置"

# 进程级会话工厂缓存：键为数据库 DSN 字符串（对齐 health 探针缓存模式；
# 测试使用互不相同的 DSN，经 reset_provider_registry_cache() 清理）。
# Registry 对象本身轻量（适配器构造无 IO），按请求组装、复用缓存的工厂。
_session_factory_cache: dict[str, sessionmaker[Session]] = {}
_cache_lock = threading.Lock()


def _session_factory_for(database_url: str | None) -> sessionmaker[Session]:
    """取指定数据库 DSN 的会话工厂；缓存未命中时经 persistence 工厂创建。

    database_url 为空时显式抛错（诚实性原则：无本地文件库回退）；
    engine 创建统一委托 persistence/db.py（连接池探活/回收）。
    """
    if not database_url:
        raise RuntimeError(
            "数据库 DSN 未配置：请复制 backend/.env.example 为 .env 并设置 "
            "EASYFILL_DATABASE_URL（mysql+pymysql://...），服务端无本地文件库回退"
        )
    key = database_url
    with _cache_lock:
        factory = _session_factory_cache.get(key)
        if factory is None:
            factory = create_session_factory(create_database_engine(key))
            _session_factory_cache[key] = factory
        return factory


def _registry_for(database_url: str | None, config: BaseConfig | None) -> ProviderRegistry:
    """组装 Registry：复用缓存会话工厂。

    config 缺省以 DevConfig 兜底（对齐 `flask --app src.app` 的默认配置语义；
    仅影响百炼适配器的 Key 读取位——状态读取路径不使用凭据，数据库 DSN
    始终以调用方显式传入的 app.config 值为唯一事实来源）。
    """
    return ProviderRegistry(
        _session_factory_for(database_url), config=config if config is not None else DevConfig()
    )


def reset_provider_registry_cache() -> None:
    """清空进程级会话工厂缓存并释放底层连接：仅供测试隔离使用。"""
    with _cache_lock:
        for factory in _session_factory_cache.values():
            engine = factory.kw.get("bind")
            if engine is not None:
                engine.dispose()
        _session_factory_cache.clear()


def load_active_status(
    database_url: str | None = None,
    *,
    config: BaseConfig | None = None,
) -> ActiveProviderStatus | None:
    """读取当前激活 Provider 的结构化状态快照；未配置/库未初始化返回 None。"""
    return _registry_for(database_url, config).get_active_status()


def load_active_summaries(
    database_url: str | None = None,
    *,
    config: BaseConfig | None = None,
) -> list[ActiveProviderStatus]:
    """列出全部激活配置行快照（CLI list 数据源）；库未初始化返回空列表。"""
    return _registry_for(database_url, config).list_active_summaries()


def get_provider_status(
    database_url: str | None = None,
    *,
    config: BaseConfig | None = None,
) -> dict[str, object]:
    """构造 /api/provider/status 载荷：未配置骨架或激活 Provider 脱敏子集。"""
    active = load_active_status(database_url, config=config)
    if active is None:
        # 未配置：保持阶段 3 冻结的最小四字段骨架（既有契约断言不变）
        return {
            "providerId": UNCONFIGURED_PROVIDER_ID,
            "displayName": UNCONFIGURED_DISPLAY_NAME,
            "health": UNKNOWN_HEALTH,
            "authStatus": UNKNOWN_AUTH_STATUS,
        }
    capabilities = active.capabilities
    return {
        "providerId": active.provider_id,
        "displayName": active.display_name,
        "health": active.health,
        "authStatus": active.auth_status,
        "adapterVersion": active.adapter_version,
        "capabilityVersion": active.capability_version,
        "modelId": active.model_id,
        "checkedAt": active.checked_at.isoformat() if active.checked_at else None,
        # 能力子集为 camelCase；刻意不含 contextUnit（其值域字面量 "token" 与
        # 凭据字样黑名单冲突，见 schema.ProviderCapabilitiesData 的脱敏说明）
        "capabilities": {
            "structuredOutput": capabilities.structured_output,
            "textInput": capabilities.text_input,
            "imageInput": capabilities.image_input,
            "nativeFileInput": capabilities.native_file_input,
            "supportedMimeTypes": capabilities.supported_mime_types,
            "maxFilesPerRequest": capabilities.max_files_per_request,
            "maxFileBytes": capabilities.max_file_bytes,
            "maxContext": capabilities.max_context,
            "maxOutput": capabilities.max_output,
            "supportsCancellation": capabilities.supports_cancellation,
            "supportsTemporaryFileDelete": capabilities.supports_temporary_file_delete,
        },
    }
