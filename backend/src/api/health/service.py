"""health 模块业务编排：依赖项健康探针。

当前探针集合只有数据库连通性：经 persistence/db.py 的 engine/session 工厂取会话
并执行 SELECT 1（分层约束：api 层不得直接调用 create_engine，SQLAlchemy 对象的
创建统一收拢在 persistence 层；SELECT 1 是计划步骤 5 明确授权的探针语句）。

失败语义：任一探针不可达即抛 HEALTH_CHECK_FAILED（HTTP 503、retryable=true），
对外文案固定脱敏，不含数据库驱动器路径与异常原文（原文只进服务端日志）。
"""

import logging
import threading
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.orm import Session, sessionmaker

from src.api.health.schema import HealthData
from src.errors import CODE_HEALTH_CHECK_FAILED, EasyFillError
from src.persistence.db import (
    create_database_engine,
    create_session_factory,
    resolve_database_path,
)

# 对外固定脱敏文案：无路径、无异常原文，契约测试直接断言该值
HEALTH_CHECK_FAILED_MESSAGE = "健康检查失败：服务依赖暂不可用，请稍后重试"

# 探针失败的服务端日志：只记录异常类型名（异常原文可能含库文件路径，
# 按"凭据与路径不进日志"的从严口径也不落入常规日志）
_logger = logging.getLogger(__name__)

# 进程级 session 工厂缓存：键为解析后的数据库路径字符串。
# 健康检查可能被高频轮询，避免每次请求重建 engine；SQLite 路径在进程运行期
# 不变，缓存只增不减；测试使用互不相同的临时路径，经 reset_probe_cache() 清理。
_session_factory_cache: dict[str, sessionmaker[Session]] = {}
_cache_lock = threading.Lock()


def _session_factory_for(database_path: str | Path | None) -> sessionmaker[Session]:
    """取指定数据库路径对应的会话工厂；缓存未命中时经 persistence 工厂创建。

    database_path 为空时回退 persistence/db.py 的解析链（显式传入 > 环境变量 >
    默认值）；正常请求路径下 router 传入 app.config["DATABASE_PATH"]，
    保证应用配置（TestConfig 强制临时库等语义）是唯一事实来源。
    """
    resolved = Path(database_path) if database_path else resolve_database_path()
    key = str(resolved)
    with _cache_lock:
        factory = _session_factory_cache.get(key)
        if factory is None:
            # engine 创建统一委托 persistence/db.py（含父目录创建与外键 PRAGMA）
            factory = create_session_factory(create_database_engine(resolved))
            _session_factory_cache[key] = factory
    return factory


def reset_probe_cache() -> None:
    """清空进程级会话工厂缓存并释放底层连接：仅供测试隔离使用。

    先逐个 dispose 缓存中的 engine 再清空字典，避免临时库文件被残留连接
    锁住（Windows 下会阻止临时目录清理）。
    """
    with _cache_lock:
        for factory in _session_factory_cache.values():
            engine = factory.kw.get("bind")
            if engine is not None:
                engine.dispose()
        _session_factory_cache.clear()


def check_health(database_path: str | Path | None = None) -> dict[str, object]:
    """执行全部健康探针并返回成功载荷；任一失败抛 503 业务异常。

    载荷经 HealthData 模型构造后导出，保证与 schema.py 的形状/取值域单一来源。
    """
    checks = {"database": _probe_database(database_path)}
    # 全部探针通过才到达此处（失败在探针内直接抛 HEALTH_CHECK_FAILED）
    return HealthData.model_validate({"status": "ok", "checks": checks}).model_dump()


def _probe_database(database_path: str | Path | None) -> str:
    """数据库连通探针：经会话执行 SELECT 1，通过返回 "ok"，否则抛 503 业务异常。

    只验证连通性，不触碰业务表——空库（尚未执行 Alembic 迁移）同样视为健康。
    捕获范围刻意放宽到 Exception，且 factory 获取必须在 try 内：engine 创建
    （父目录不可写）、连接打开（路径非法/被占用）与语句执行（驱动错误）都属
    "数据库不可达"语义，统一归一为同一错误码后由 app.py 错误处理器转为 503 信封。
    """
    try:
        factory = _session_factory_for(database_path)
        with factory() as session:
            session.execute(text("SELECT 1"))
    except Exception as error:
        # 仅记录异常类型供排查；异常链保留在服务端（from error），对外信封脱敏
        _logger.warning("健康检查数据库探针失败：%s", type(error).__name__)
        raise EasyFillError(
            CODE_HEALTH_CHECK_FAILED,
            HEALTH_CHECK_FAILED_MESSAGE,
            status_code=503,
            retryable=True,
        ) from error
    return "ok"
