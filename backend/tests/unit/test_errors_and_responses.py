"""errors / responses 单元测试：信封构造形状与 EasyFillError 载荷映射。"""

import pytest

from src.errors import EasyFillError, http_status_error, internal_error
from src.schemas.responses import (
    ApiError,
    ApiResponse,
    build_error_envelope,
    build_success_envelope,
    generate_request_id,
)


class TestEnvelopeConstruction:
    def test_success_envelope_shape(self):
        payload = build_success_envelope({"ok": True}, "req_abc")

        assert payload == {"data": {"ok": True}, "error": None, "request_id": "req_abc"}

    def test_error_envelope_has_exact_three_error_fields(self):
        payload = build_error_envelope(
            ApiError(code="NOT_FOUND", message="请求的资源不存在"), "req_abc"
        )

        # §11 契约：错误对象只输出 code/message/retryable，details 为空不出现
        assert payload == {
            "data": None,
            "error": {"code": "NOT_FOUND", "message": "请求的资源不存在", "retryable": False},
            "request_id": "req_abc",
        }

    def test_error_envelope_keeps_details_when_present(self):
        payload = build_error_envelope(
            ApiError(code="X_CODE", message="m", retryable=True, details={"foo": 1}),
            "req_abc",
        )

        assert payload["error"]["details"] == {"foo": 1}
        assert payload["error"]["retryable"] is True

    def test_envelope_model_validates_wire_shape(self):
        body = build_success_envelope([1, 2], "req_1")

        envelope = ApiResponse.model_validate(body)

        assert envelope.request_id == "req_1"
        assert envelope.data == [1, 2]
        assert envelope.error is None


class TestEasyFillError:
    def test_carries_code_message_retryable_details(self):
        error = EasyFillError(
            "CONTEXT_CHECK_FAILED",
            "上下文检查失败",
            retryable=True,
            details={"k": "v"},
        )

        assert error.code == "CONTEXT_CHECK_FAILED"
        assert error.message == "上下文检查失败"
        assert error.retryable is True
        assert error.details == {"k": "v"}
        assert error.status_code == 400  # 默认状态码

    def test_to_api_error_maps_all_fields(self):
        error = EasyFillError("FORBIDDEN", "无权访问", status_code=403)

        api_error = error.to_api_error()

        assert isinstance(api_error, ApiError)
        assert api_error.code == "FORBIDDEN"
        assert api_error.message == "无权访问"
        assert api_error.retryable is False
        assert api_error.details is None


class TestHttpErrorFactories:
    @pytest.mark.parametrize(
        ("status_code", "expected_code"),
        [
            (400, "INVALID_REQUEST"),
            (404, "NOT_FOUND"),
            (405, "METHOD_NOT_ALLOWED"),
            (429, "REQUEST_FAILED"),
        ],
    )
    def test_http_status_error_code_mapping(self, status_code, expected_code):
        api_error = http_status_error(status_code)

        assert api_error.code == expected_code
        assert api_error.retryable is False
        assert api_error.message  # 固定文案非空

    def test_internal_error_is_sanitized_constant(self):
        api_error = internal_error()

        assert api_error.code == "INTERNAL_ERROR"
        assert api_error.retryable is True
        assert api_error.message == "服务器内部错误，请稍后重试"
        assert "Traceback" not in api_error.message


class TestGenerateRequestId:
    def test_prefix_and_uniqueness(self):
        first = generate_request_id()
        second = generate_request_id()

        assert first.startswith("req_")
        assert second.startswith("req_")
        assert first != second
