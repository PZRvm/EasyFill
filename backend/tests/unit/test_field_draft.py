"""field-draft 冻结契约形状测试（风险字段 AI 草稿批次步骤 1）。

只锁形状与上限（受理/仲裁/执行段的端点行为矩阵在实现步骤扩展本文件）。
"""

import pytest
from pydantic import ValidationError

from src.api.tasks.schema.field_draft import (
    FIELD_DRAFT_MAX_TEXT_LENGTH,
    FieldDraftAcceptedData,
    FieldDraftRequest,
    FieldDraftResultData,
)


class TestFieldDraftRequest:
    def test_minimal_valid_request(self):
        """最小合法请求：只带 field_id（约束均可空——客户端 Form Schema 可能没有）。"""
        parsed = FieldDraftRequest.model_validate({"field_id": "field-信息汇总-A2"})
        assert parsed.field_id == "field-信息汇总-A2"
        assert parsed.max_length is None
        assert parsed.data_type is None
        assert parsed.generative is None

    def test_full_request_with_constraints(self):
        """完整约束形状：max_length/data_type/generative 全携带。"""
        parsed = FieldDraftRequest.model_validate(
            {
                "field_id": "field-申请表-B16",
                "max_length": 300,
                "data_type": "string",
                "generative": True,
            }
        )
        assert parsed.max_length == 300
        assert parsed.data_type == "string"
        assert parsed.generative is True

    @pytest.mark.parametrize(
        "payload",
        [
            # extra=forbid：多余键拒绝（防请求形状漂移）
            {"field_id": "f1", "instruction": "帮我写得漂亮点"},
            # field_id 空串 / 超长
            {"field_id": ""},
            {"field_id": "f" * 65},
            # max_length 越界（1—2000 与 DEC-005 同源）
            {"field_id": "f1", "max_length": 0},
            {"field_id": "f1", "max_length": FIELD_DRAFT_MAX_TEXT_LENGTH + 1},
            # data_type 取值域外
            {"field_id": "f1", "data_type": "text"},
        ],
    )
    def test_invalid_shapes_rejected(self, payload):
        with pytest.raises(ValidationError):
            FieldDraftRequest.model_validate(payload)


class TestFieldDraftAcceptedData:
    def test_valid_accepted_payload(self):
        parsed = FieldDraftAcceptedData.model_validate(
            {
                "task_id": "t-1",
                "field_id": "f-1",
                "request_id": "req-1",
                "stream_path": "/api/tasks/t-1/events",
            }
        )
        assert parsed.stream_path.endswith("/events")

    def test_extra_keys_rejected(self):
        with pytest.raises(ValidationError):
            FieldDraftAcceptedData.model_validate(
                {
                    "task_id": "t-1",
                    "field_id": "f-1",
                    "request_id": "req-1",
                    "stream_path": "/api/tasks/t-1/events",
                    "status": "analyzing",
                }
            )


class TestFieldDraftResultData:
    def test_valid_result_bounds(self):
        parsed = FieldDraftResultData.model_validate(
            {"task_id": "t-1", "field_id": "f-1", "draft_text": "依据材料的草稿"}
        )
        assert parsed.draft_text == "依据材料的草稿"

    def test_empty_and_oversize_draft_rejected(self):
        """draft_text 1..2000：空草稿与超限草稿都拒绝（零产出与越界同非法）。"""
        base = {"task_id": "t-1", "field_id": "f-1"}
        with pytest.raises(ValidationError):
            FieldDraftResultData.model_validate({**base, "draft_text": ""})
        with pytest.raises(ValidationError):
            FieldDraftResultData.model_validate(
                {**base, "draft_text": "x" * (FIELD_DRAFT_MAX_TEXT_LENGTH + 1)}
            )
