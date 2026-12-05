"""部署用 Provider 激活薄封装：不导入 Flask 应用，避免运维命令触发任务恢复。"""

import argparse
import sys
from pathlib import Path

# 直接执行 docker/ 下脚本时 sys.path[0] 是脚本目录，显式加入后端根目录。
BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from src.agent.providers.registry import ProviderRegistry  # noqa: E402
from src.config import BaseConfig  # noqa: E402
from src.errors import EasyFillError  # noqa: E402
from src.persistence.db import create_database_engine, create_session_factory  # noqa: E402


def activate_provider(registry: ProviderRegistry, *, force: bool = False) -> bool:
    """四元组相同则跳过，否则复用完整激活检查链；force 用于同模型换 Key 后重验。

    返回是否实际激活。跳过只说明数据库已有相同绑定，不声称当前网络/凭据实时可用。
    """
    descriptor = registry.get_provider("bailian").descriptor()
    active = registry.get_active_status()
    expected = (
        descriptor.provider_id,
        descriptor.model_id,
        descriptor.adapter_version,
        descriptor.capability_version,
    )
    actual = (
        (active.provider_id, active.model_id, active.adapter_version, active.capability_version)
        if active is not None
        else None
    )
    if not force and actual == expected:
        print(f"跳过激活：provider=bailian model={descriptor.model_id}（沿用历史检查快照）")
        return False
    status = registry.activate("bailian", operator="docker-entrypoint")
    print(
        f"激活完成：provider={status.provider_id} model={status.model_id} "
        f"health={status.health} auth={status.auth_status}"
    )
    return True


def main(argv: list[str] | None = None) -> int:
    """校验部署配置并释放连接池；异常只输出固定码，避免原始 DSN/凭据泄漏。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--force", action="store_true", help="忽略相同绑定，强制重跑激活检查链")
    args = parser.parse_args(argv)
    engine = None
    try:
        config = BaseConfig()
        config.validate_secret_key()
        config.validate_database_url()
        engine = create_database_engine(config.DATABASE_URL)
        registry = ProviderRegistry(create_session_factory(engine), config=config)
        activate_provider(registry, force=args.force)
    except EasyFillError as error:
        # code 来自冻结的统一错误模型；不要输出 message/details/异常链或供应商原文。
        print(f"激活失败：{error.code}；可修复配置后以 --force 重试", file=sys.stderr)
        return 1
    except Exception:
        print("激活失败：部署配置或数据库不可用，请检查配置后重试", file=sys.stderr)
        return 1
    finally:
        if engine is not None:
            engine.dispose()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
