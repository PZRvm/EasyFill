"""仅 Electron E2E 装载的真实 Flask 工厂：隔离库、测试 Provider 和 HTTP 故障。"""

import json
import os
from pathlib import Path

from flask import request

from src.agent.providers import registry
from src.agent.providers.mock import MockProvider
from src.api.auth import service as auth_service
from src.app import create_app
from src.errors import EasyFillError


def create_test_app():
    """保留真实工作流/持久化/鉴权，只在服务端注入可控 Provider 节奏与错误。"""
    # 注册表的既有 providers 工厂缝只在本测试进程覆写，生产入口不读取此文件。
    registry.build_default_providers = lambda config: {
        "mock": MockProvider(stream_chunk_delay_seconds=0.12)
    }
    app = create_app()
    control = Path(os.environ["EASYFILL_E2E_CONTROL_PATH"])
    upload_failure_consumed = False

    @app.before_request
    def inject_http_failure():
        nonlocal upload_failure_consumed
        faults = json.loads(control.read_text())
        if not faults:
            # 故障清零 = 新用例开始（beforeEach 重置）：顺手清空鉴权限流窗口。
            # 单文件 E2E 会登录 12+ 次，撞生产 10 次/60 秒阈值产生 429 噪声；
            # 限流不是被测行为，仅在本测试工厂内失效（生产代码零改动）。
            with auth_service._rate_lock:
                auth_service._rate_buckets.clear()
        if not faults.get("uploadReadFailureOnce"):
            upload_failure_consumed = False
        if faults.get("expireTaskToken") and request.path.startswith("/api/tasks"):
            raise EasyFillError("AUTH_TOKEN_EXPIRED", "登录状态已失效，请重新登录", status_code=401)
        if faults.get("uploadReadFailureOnce") and request.path.endswith("/files") and request.method == "POST" and not upload_failure_consumed:
            upload_failure_consumed = True
            # 对齐生产语义（backend completeness.py：FILE_UNREADABLE 不可重试）——
            # retryable 会被客户端有限重试吞掉一次性故障，错误到不了界面。
            raise EasyFillError("FILE_UNREADABLE", "无法读取来源文件，请移除后重试", status_code=400, retryable=False, details={"file_name": "成绩单.pdf"})
        if faults.get("rejectAnalysis") and request.path.endswith("/analyze"):
            raise EasyFillError("PROVIDER_CONTEXT_REJECTED", "Provider 实际拒绝了完整文件集合", status_code=400, retryable=True)

    @app.after_request
    def inject_provider_health(response):
        faults = json.loads(control.read_text())
        if faults.get("providerUnavailable") and request.path == "/api/provider/status" and response.is_json:
            payload = response.get_json()
            payload["data"]["health"] = "unavailable"
            response.set_data(json.dumps(payload))
        return response

    return app
