"""Provider 抽象与适配（Registry、Mock、百炼、School 占位）。

聚合导出：工作流与 API 层只从本包入口导入（不深入内部文件），契约出口见
backend-structure §7 与本包 base.py。
"""

from src.agent.providers.auth.api_key import ApiKeyMaterial
from src.agent.providers.base import (
    LLMProvider,
    ProviderCapabilities,
    ProviderCheckResult,
    ProviderDescriptor,
    ProviderFileRef,
    WholeFileInput,
)
from src.agent.providers.registry import (
    ActiveProviderStatus,
    ProviderBinding,
    ProviderRegistry,
    build_default_providers,
    normalize_provider_error,
)

__all__ = [
    "ActiveProviderStatus",
    "ApiKeyMaterial",
    "LLMProvider",
    "ProviderBinding",
    "ProviderCapabilities",
    "ProviderCheckResult",
    "ProviderDescriptor",
    "ProviderFileRef",
    "ProviderRegistry",
    "WholeFileInput",
    "build_default_providers",
    "normalize_provider_error",
]
