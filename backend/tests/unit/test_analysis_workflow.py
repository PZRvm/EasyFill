"""填表分析工作流单测（阶段 6 步骤 5）：四节点全链路（fake 仓储/注册表驱动）。

覆盖（验收口径）：
- Mock Provider 全链路：LangGraphAnalysisRunner 驱动 verify → adapt →
  analyze_direct_context → validate 四节点，AnalysisOutput.result 四状态覆盖、
  字段集合与 Form Schema 完全一致（Mock 确定性夹具与校验器自洽）；
- 载荷断言（间谍 Provider）：payload 含 form_schema（dump 形状）、target 为
  目标表适配正文（golden xlsx 特征）、sources 按声明顺序携带 content、prompt
  原样透传，response_schema 为冻结的 AnalysisModelOutput；
- analyzed 检查点：field_decisions_json 为字段决策列表（长度=字段数，该列
  首个写入方）、provider_binding_json 四元组快照、request_summary 白名单
  （无 prompt 键）；全部 JSON 列序列化后不含提示词原文与来源正文（负向断言
  用独特标记），决策快照不含来源 content 键；
- 协作取消：预置 cancelled 在首个节点边界中止；分析中取消（第 3 次检查起
  cancelled）在 analyze 节点边界中止并完成 Provider 取消面登记；
- Provider 超时（来源文件名标记）→ PROVIDER_TIMEOUT 透传 + failed@ 前缀；
- 非法模型输出（漏一个 field_id）→ 校验器拦截 PROVIDER_INVALID_OUTPUT
  （reason=field_set_mismatch）+ failed@ 前缀。

夹具口径：不依赖 MySQL——任务仓储/检查点仓储/注册表用进程内替身，文件暂存
用真实 TaskFileStore（tmp_path 磁盘根），目标表用仓库内 golden sample.xlsx。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from src.agent.adaptation.markitdown_adapter import adapt_source_file
from src.agent.providers.mock import MockProvider, build_analysis_fixture
from src.agent.providers.registry import ProviderBinding
from src.agent.workflows.graph import (
    CHECKPOINT_ANALYZED,
    GenerationCancelledError,
    LangGraphAnalysisRunner,
)
from src.api.tasks.schema.analysis import (
    AnalysisModelOutput,
    AnalysisResultData,
    FormFieldData,
    FormSchemaData,
    SourceDeclaration,
)
from src.api.tasks.schema.task_io import TASK_TYPE_FORM_FILL
from src.api.tasks.service.task_service import (
    STATUS_ANALYZING,
    STATUS_CANCELLED,
    AnalysisContext,
    TaskFileStore,
)
from src.errors import (
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)

# ============================================================================
# 测试数据常量（仅测试数据，非任何真实凭据）
# ============================================================================

TASK_ID = "1a2b3c4d-1111-4222-8333-444455556666"
REQUEST_ID = "req_analysis_unit"
TARGET_NAME = "目标表.xlsx"
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

# 负向断言锚点：提示词与来源正文各带独特标记，检查点 JSON 不得出现
PROMPT_MARKER = "PROMPT-MARKER-9f3a"
PROMPT_TEXT = f"请依据来源材料如实填写目标表格（{PROMPT_MARKER}）"
SOURCE_MARKER_1 = "来源一独有标记-SOURCE-ONE-7c1d"
SOURCE_MARKER_2 = "来源二独有标记-SOURCE-TWO-4e8b"

GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"

# 检查点请求摘要的白名单（与 graph._analysis_request_summary 的键集对齐）
_SUMMARY_KEYS = {"request_id", "node", "file_count", "field_count", "error_code", "exception_type"}


# ============================================================================
# 夹具替身：任务仓储 / 检查点仓储 / 注册表 / 间谍 Provider
# ============================================================================


class _TaskRow:
    """remote_task 替身：仅暴露取消检查消费的 status 字段。"""

    def __init__(self, status: str) -> None:
        self.status = status


class _FakeTaskRepository:
    """任务仓储替身（协作取消的注入缝）。

    - status 非 None：恒返回该状态行（预置取消场景）；
    - cancel_after 非 None：前 N 次检查返回 analyzing、之后返回 cancelled
      （模拟分析进行中取消——每节点守卫各查一次，第 N+1 次即中止于对应节点）。
    """

    def __init__(self, status: str | None = None, *, cancel_after: int | None = None) -> None:
        self._status = status
        self._cancel_after = cancel_after
        self.check_count = 0

    def find_by_id(self, task_id: str) -> _TaskRow | None:
        self.check_count += 1
        if self._cancel_after is not None:
            if self.check_count > self._cancel_after:
                return _TaskRow(STATUS_CANCELLED)
            return _TaskRow(STATUS_ANALYZING)
        return None if self._status is None else _TaskRow(self._status)


@dataclass
class _CheckpointRow:
    """检查点行替身：只承载单测断言消费的列。"""

    version: int
    workflow_state: str
    field_decisions_json: Any
    provider_binding_json: Any
    request_summary_json: Any


class _FakeCheckpointRepository:
    """检查点仓储替身：内存累积 save 调用，list_by_task_version 全量升序返回。"""

    def __init__(self) -> None:
        self.rows: list[_CheckpointRow] = []

    def save(
        self,
        *,
        remote_task_id: str,
        analysis_version: int,
        version: int,
        workflow_state: str,
        field_decisions_json: Any = None,
        user_input_json: Any = None,
        provider_binding_json: Any = None,
        request_summary_json: Any = None,
        session: Any = None,
    ) -> _CheckpointRow:
        self.rows.append(
            _CheckpointRow(
                version=version,
                workflow_state=workflow_state,
                field_decisions_json=field_decisions_json,
                provider_binding_json=provider_binding_json,
                request_summary_json=request_summary_json,
            )
        )
        return self.rows[-1]

    def list_by_task_version(
        self, remote_task_id: str, analysis_version: int, *, session: Any = None
    ) -> list[_CheckpointRow]:
        return list(self.rows)


class _FakeRegistry:
    """注册表替身：按真实 resolve_binding 的四元组比对语义返回注入 Provider。"""

    def __init__(self, provider: Any) -> None:
        self._provider = provider

    def resolve_binding(self, binding: ProviderBinding) -> Any:
        descriptor = self._provider.descriptor()
        current = ProviderBinding(
            provider_id=descriptor.provider_id,
            model_id=descriptor.model_id,
            adapter_version=descriptor.adapter_version,
            capability_version=descriptor.capability_version,
        )
        if current.as_dict() != binding.as_dict():
            raise EasyFillError(
                CODE_PROVIDER_TASK_BINDING_UNAVAILABLE,
                "Provider 绑定不可用（测试替身）",
                status_code=503,
                retryable=False,
            )
        return self._provider


class _SpyMockProvider(MockProvider):
    """间谍 Provider：记录 structured_generate 的入参（载荷断言观察口），产物不变。

    载荷经 JSON 往返冻结（防节点后续复用同一 dict 导致断言语料漂移）。
    """

    def __init__(self) -> None:
        super().__init__()
        self.generate_calls: list[tuple[str, dict[str, Any], type]] = []

    def structured_generate(
        self, *, operation: str, payload: dict[str, Any], response_schema: type
    ) -> Any:
        frozen = json.loads(json.dumps(payload, ensure_ascii=False, default=str))
        self.generate_calls.append((operation, frozen, response_schema))
        return super().structured_generate(
            operation=operation, payload=payload, response_schema=response_schema
        )


class _FlakyThenValidProvider(MockProvider):
    """首次产出违规输出的 Provider【阶段 6 重试语义测试】。

    首次调用把 Mock 夹具里首个 Confirmed 字段的 sources 掏空（复现实测
    qwen 的 confirmed_missing_source 违规），第二次起恢复合法产物；
    analyze 节点应对 retryable 违规同输入重采样一次并最终通过。
    """

    def __init__(self) -> None:
        super().__init__()
        self.calls = 0

    def structured_generate(
        self, *, operation: str, payload: dict[str, Any], response_schema: type
    ) -> Any:
        output = super().structured_generate(
            operation=operation, payload=payload, response_schema=response_schema
        )
        self.calls += 1
        if operation != "analyze" or self.calls > 1:
            return output
        for field in output.fields:
            if field.status == "Confirmed":
                field.sources = []
                break
        return output


# ============================================================================
# 链路助手：Form Schema / 上下文 / 暂存 / runner 装配
# ============================================================================


def _form_schema() -> FormSchemaData:
    """五字段 Form Schema（≥4 且含 generative），驱动 Mock 夹具四状态全覆盖。

    Mock 状态分布（按声明顺序）：f_name → Confirmed（首个必填）、f_phone →
    Conflict（第二字段双候选）、f_major → Missing（第三字段）、f_intro →
    Inferred（generative）、f_note → Confirmed（其余）。
    """
    return FormSchemaData(
        workbook_name="个人信息与竞赛成果汇总表.xlsx",
        schema_version="form-schema-v1",
        fields=[
            FormFieldData(
                id="f_name",
                label="姓名",
                sheet="Sheet1",
                target_range="C2",
                data_type="string",
                required=True,
                generative=False,
            ),
            FormFieldData(
                id="f_phone",
                label="联系电话",
                sheet="Sheet1",
                target_range="C3",
                data_type="string",
                required=True,
                generative=False,
            ),
            FormFieldData(
                id="f_major",
                label="专业",
                sheet="Sheet1",
                target_range="C4",
                data_type="string",
                required=True,
                generative=False,
            ),
            FormFieldData(
                id="f_intro",
                label="个人简介",
                sheet="Sheet1",
                target_range="C6",
                data_type="string",
                required=False,
                generative=True,
            ),
            FormFieldData(
                id="f_note",
                label="备注",
                sheet="Sheet1",
                target_range="C7",
                data_type="string",
                required=False,
                generative=False,
            ),
        ],
    )


def _mock_binding() -> dict[str, str]:
    """按 Mock Provider 描述符构造 Binding 四元组（任务固定绑定口径）。"""
    descriptor = MockProvider().descriptor()
    return {
        "provider_id": descriptor.provider_id,
        "model_id": descriptor.model_id,
        "adapter_version": descriptor.adapter_version,
        "capability_version": descriptor.capability_version,
    }


def _analysis_context(
    sources: tuple[SourceDeclaration, ...] | None = None,
    *,
    prompt: str = PROMPT_TEXT,
) -> AnalysisContext:
    """按服务层同口径构造分析执行上下文（直接驱动 runner 时使用）。"""
    declared = sources
    if declared is None:
        declared = (
            SourceDeclaration(source_id="src-resume", file_name="来源一.txt"),
            SourceDeclaration(source_id="src-cert", file_name="来源二.txt"),
        )
    return AnalysisContext(
        task_id=TASK_ID,
        task_type=TASK_TYPE_FORM_FILL,
        analysis_version=1,
        prompt=prompt,
        provider_binding=_mock_binding(),
        request_id=REQUEST_ID,
        form_schema=_form_schema(),
        target_file_name=TARGET_NAME,
        declared_sources=declared,
    )


def _stage_files(
    tmp_path: Path,
    *,
    source_names: tuple[str, str] = ("来源一.txt", "来源二.txt"),
    source_contents: tuple[str, str] = (SOURCE_MARKER_1, SOURCE_MARKER_2),
) -> TaskFileStore:
    """按服务层上传同口径暂存整批文件：golden xlsx 目标 + 两份文本来源。"""
    store = TaskFileStore(disk_root=tmp_path / "task-files")
    xlsx_bytes = (GOLDEN_DIR / "sample.xlsx").read_bytes()
    files: list[tuple[str, str, bytes]] = [(TARGET_NAME, XLSX_MIME, xlsx_bytes)]
    for name, content in zip(source_names, source_contents, strict=True):
        files.append((name, "text/plain", content.encode("utf-8")))
    store.store(TASK_ID, files)
    return store


def _declared_files(store: TaskFileStore) -> list[Any]:
    """按服务层同口径从暂存适配出协议入参（声明侧适配产物）。"""
    return [
        adapt_source_file(file.file_name, file.mime_type, file.content)
        for file in store.load(TASK_ID)
    ]


def _analysis_runner(
    provider: Any,
    store: TaskFileStore,
    *,
    task_status: str | None = None,
    cancel_after: int | None = None,
) -> tuple[LangGraphAnalysisRunner, _FakeCheckpointRepository]:
    """装配单测版分析执行器：fake 仓储/注册表注入缝齐备，跳过数据库基建。"""
    checkpoints = _FakeCheckpointRepository()
    runner = LangGraphAnalysisRunner(
        # database_url 不会被触达（注入缝齐备即跳过惰性建库），仅占位
        database_url="mysql+pymysql://unit-only-unused",
        registry=_FakeRegistry(provider),
        tasks=_FakeTaskRepository(task_status, cancel_after=cancel_after),
        checkpoints=checkpoints,
        file_store=store,
    )
    return runner, checkpoints


def _checkpoint_raw_text(checkpoints: _FakeCheckpointRepository) -> str:
    """全部检查点行的 JSON 原文拼接（负向断言的扫描语料）。"""
    return json.dumps(
        [
            {
                "version": row.version,
                "workflow_state": row.workflow_state,
                "field_decisions_json": row.field_decisions_json,
                "provider_binding_json": row.provider_binding_json,
                "request_summary_json": row.request_summary_json,
            }
            for row in checkpoints.rows
        ],
        ensure_ascii=False,
        default=str,
    )


def _json_keys(value: Any) -> set[str]:
    """递归收集 JSON 结构的全部键名（决策快照不得出现来源 content 键）。"""
    keys: set[str] = set()
    if isinstance(value, dict):
        for key, item in value.items():
            keys.add(key)
            keys |= _json_keys(item)
    elif isinstance(value, list):
        for item in value:
            keys |= _json_keys(item)
    return keys


# ============================================================================
# 场景 1：Mock Provider 全链路（四节点顺序推进）
# ============================================================================


class TestFullChain:
    def test_full_chain_four_statuses_and_field_set(self, tmp_path):
        """四节点全链路：决策四状态覆盖、字段集合与 Form Schema 完全一致。"""
        store = _stage_files(tmp_path)
        runner, checkpoints = _analysis_runner(MockProvider(), store)

        output = runner.run(_analysis_context(), _declared_files(store))

        result = output.result
        assert isinstance(result, AnalysisResultData)
        assert result.status == "analyzed"
        assert result.task_id == TASK_ID
        assert result.analysis_version == 1
        # 字段集合沿 Form Schema 白名单顺序逐一对应（ANL-005）
        assert [field.field_id for field in result.fields] == [
            field.id for field in _form_schema().fields
        ]
        by_id = {field.field_id: field for field in result.fields}
        # Mock 确定性夹具四状态全覆盖
        assert by_id["f_name"].status == "Confirmed"
        assert by_id["f_phone"].status == "Conflict"
        assert by_id["f_major"].status == "Missing"
        assert by_id["f_intro"].status == "Inferred"
        assert by_id["f_note"].status == "Confirmed"
        # requiresReview 映射：非 Confirmed → True；Confirmed 非 generative → False
        assert by_id["f_name"].requires_review is False
        assert by_id["f_note"].requires_review is False
        assert by_id["f_phone"].requires_review is True
        assert by_id["f_major"].requires_review is True
        assert by_id["f_intro"].requires_review is True
        # Conflict 全候选（DEC-002）：candidates 与 alternatives 同源 ≥2
        assert len(by_id["f_phone"].candidates) == 2
        assert by_id["f_phone"].alternatives is not None
        assert len(by_id["f_phone"].alternatives) == 2
        # Confirmed 必有来源（ANL-006）且 source_id 落在声明集合
        assert by_id["f_name"].sources
        declared_ids = {"src-resume", "src-cert"}
        assert all(ref.source_id in declared_ids for ref in by_id["f_name"].sources)
        # 全链路恰落一个终态检查点（analyzed）
        assert [row.workflow_state for row in checkpoints.rows] == [CHECKPOINT_ANALYZED]

    def test_retryable_violation_resampled_once_then_succeeds(self, tmp_path):
        """retryable 违规单次重采样【阶段 6 实测教训】：首次 Confirmed 无来源
        （confirmed_missing_source，retryable=True）→ 同输入第二次调用恢复合法
        → 分析通过且 Provider 恰被调用两次。"""
        store = _stage_files(tmp_path)
        provider = _FlakyThenValidProvider()
        runner, checkpoints = _analysis_runner(provider, store)

        output = runner.run(_analysis_context(), _declared_files(store))

        assert output.result.status == "analyzed"
        assert provider.calls == 2  # 首次违规 + 重采样一次，不再多打
        assert [row.workflow_state for row in checkpoints.rows] == [CHECKPOINT_ANALYZED]


# ============================================================================
# 场景 2：载荷断言（间谍 Provider）
# ============================================================================


class TestPayloadContract:
    def test_payload_carries_target_form_schema_and_sources(self, tmp_path):
        """载荷冻结形状：目标表/Form Schema/全部来源正文/提示词逐一断言。"""
        store = _stage_files(tmp_path)
        provider = _SpyMockProvider()
        runner, _ = _analysis_runner(provider, store)

        runner.run(_analysis_context(), _declared_files(store))

        # 唯一模型调用节点：全链路恰一次调用
        assert len(provider.generate_calls) == 1
        operation, payload, response_schema = provider.generate_calls[0]
        assert operation == "analyze"
        assert response_schema is AnalysisModelOutput
        # 信封与提示词原样透传（原文只进请求栈，检查点负向断言见场景 3）
        assert payload["task_id"] == TASK_ID
        assert payload["analysis_version"] == 1
        assert payload["prompt"] == PROMPT_TEXT
        # form_schema 为 dump 形状（键值与契约模型一致）
        assert payload["form_schema"] == _form_schema().model_dump()
        # target 恰一份：目标表名 + MarkItDown 适配正文（golden xlsx 内容特征）
        assert payload["target"]["file_name"] == TARGET_NAME
        assert payload["target"]["content"].strip()
        assert "报价明细" in payload["target"]["content"]
        # sources 按声明顺序携带 source_id/file_name/content（含全部来源正文）
        assert [entry["source_id"] for entry in payload["sources"]] == [
            "src-resume",
            "src-cert",
        ]
        assert [entry["file_name"] for entry in payload["sources"]] == [
            "来源一.txt",
            "来源二.txt",
        ]
        assert SOURCE_MARKER_1 in payload["sources"][0]["content"]
        assert SOURCE_MARKER_2 in payload["sources"][1]["content"]
        # 纯文本夹具无图片：不携带 images 分片
        assert "images" not in payload


# ============================================================================
# 场景 3：analyzed 检查点（决策快照 + 白名单负向断言）
# ============================================================================


class TestAnalyzedCheckpoint:
    def test_decision_snapshot_and_field_whitelist(self, tmp_path):
        """决策快照落库与安全白名单：无提示词原文、无来源/目标正文。"""
        store = _stage_files(tmp_path)
        runner, checkpoints = _analysis_runner(MockProvider(), store)

        output = runner.run(_analysis_context(), _declared_files(store))

        assert len(checkpoints.rows) == 1
        row = checkpoints.rows[0]
        assert row.version == 1
        assert row.workflow_state == "analyzed"
        # field_decisions_json 只存决策字段列表（长度=字段数；信封由恢复通道补齐）
        decisions = row.field_decisions_json
        assert isinstance(decisions, list)
        assert len(decisions) == len(_form_schema().fields)
        assert [item["field_id"] for item in decisions] == [
            field.id for field in _form_schema().fields
        ]
        # 快照与决策产物逐字段一致（同一校验器产物的落库视图）
        assert decisions == output.result.model_dump()["fields"]
        # 决策快照允许 proposed_value/候选值/来源引用，但不得出现来源 content 键
        keys = _json_keys(decisions)
        assert "content" not in keys
        assert "prompt" not in keys
        # Binding 四元组快照与任务固定绑定一致
        assert row.provider_binding_json == _mock_binding()
        summary = row.request_summary_json
        assert summary["request_id"] == REQUEST_ID
        assert summary["node"] == "validate_model_output"
        assert summary["file_count"] == 3
        assert summary["field_count"] == len(_form_schema().fields)
        # 摘要白名单：无 prompt 键、键集合为冻结白名单子集
        assert "prompt" not in summary
        assert set(summary) <= _SUMMARY_KEYS
        # 负向断言：全部检查点 JSON 不含提示词原文与来源/目标正文标记（决策值允许）
        raw = _checkpoint_raw_text(checkpoints)
        assert PROMPT_TEXT not in raw
        assert PROMPT_MARKER not in raw
        assert SOURCE_MARKER_1 not in raw
        assert SOURCE_MARKER_2 not in raw
        assert "报价明细" not in raw


# ============================================================================
# 场景 4：协作取消（节点边界中止 + Provider 取消面登记）
# ============================================================================


class TestCollaborativeCancellation:
    def test_pre_cancelled_task_aborts_at_first_node(self, tmp_path):
        """预置 cancelled：首个节点边界即中止，检查点 cancelled@ 前缀定位节点。"""
        store = _stage_files(tmp_path)
        runner, checkpoints = _analysis_runner(MockProvider(), store, task_status=STATUS_CANCELLED)

        with pytest.raises(GenerationCancelledError):
            runner.run(_analysis_context(), _declared_files(store))

        assert len(checkpoints.rows) == 1
        assert checkpoints.rows[0].workflow_state == "cancelled@verify_task_files"
        # 取消检查点同样满足负向断言：无提示词原文
        assert PROMPT_MARKER not in _checkpoint_raw_text(checkpoints)

    def test_cancel_during_analysis_aborts_at_analyze_node(self, tmp_path):
        """分析中取消：analyze 节点边界中止 + Provider 取消面登记清理。"""
        store = _stage_files(tmp_path)
        provider = MockProvider()
        # 每节点守卫各查一次：前 2 次（verify/adapt）运行态，第 3 次（analyze）取消
        runner, checkpoints = _analysis_runner(provider, store, cancel_after=2)

        with pytest.raises(GenerationCancelledError):
            runner.run(_analysis_context(), _declared_files(store))

        assert len(checkpoints.rows) == 1
        assert checkpoints.rows[0].workflow_state == "cancelled@analyze_direct_context"
        # Provider 已解析（节点 1 完成）：取消面完成 request_id 登记（清理登记）
        assert provider.cancelled_request_ids == {REQUEST_ID}


# ============================================================================
# 场景 5：失败注入（Provider 超时 / 非法模型输出）
# ============================================================================


class TestFailureInjections:
    def test_provider_timeout_blocks_at_analyze_node(self, tmp_path):
        """来源文件名含"模拟AI超时"标记：PROVIDER_TIMEOUT 透传 + failed@ 前缀。"""
        store = _stage_files(
            tmp_path,
            source_names=("模拟AI超时.txt", "来源二.txt"),
        )
        sources = (
            SourceDeclaration(source_id="src-resume", file_name="模拟AI超时.txt"),
            SourceDeclaration(source_id="src-cert", file_name="来源二.txt"),
        )
        runner, checkpoints = _analysis_runner(MockProvider(), store)

        with pytest.raises(EasyFillError) as exc_info:
            runner.run(_analysis_context(sources), _declared_files(store))

        assert exc_info.value.code == CODE_PROVIDER_TIMEOUT
        assert exc_info.value.status_code == 504
        assert exc_info.value.retryable is True
        # 失败检查点定位唯一模型调用节点；摘要只记错误码
        assert len(checkpoints.rows) == 1
        row = checkpoints.rows[0]
        assert row.workflow_state == "failed@analyze_direct_context"
        assert row.field_decisions_json is None
        assert row.request_summary_json["error_code"] == CODE_PROVIDER_TIMEOUT
        # 失败路径同样满足安全负向断言：无提示词原文、无来源正文
        raw = _checkpoint_raw_text(checkpoints)
        assert PROMPT_MARKER not in raw
        assert SOURCE_MARKER_2 not in raw

    def test_invalid_model_output_blocked_by_validator(self, tmp_path):
        """非法模型输出（漏一个 field_id）：经 validate_analysis_output 拦截。"""

        class MissingFieldMockProvider(MockProvider):
            """Mock 子类：在合法夹具上漏掉最后一个字段（ANL-005 集合不一致）。"""

            def structured_generate(
                self, *, operation: str, payload: dict[str, Any], response_schema: type
            ) -> Any:
                self._raise_injected_failure(payload)
                fixture = build_analysis_fixture(
                    payload.get("form_schema") or {}, payload.get("sources") or []
                )
                fixture["fields"] = fixture["fields"][:-1]
                return response_schema.model_validate(fixture)

        store = _stage_files(tmp_path)
        runner, checkpoints = _analysis_runner(MissingFieldMockProvider(), store)

        with pytest.raises(EasyFillError) as exc_info:
            runner.run(_analysis_context(), _declared_files(store))

        # 校验器拦截：PROVIDER_INVALID_OUTPUT + reason=field_set_mismatch（可重试）
        error = exc_info.value
        assert error.code == CODE_PROVIDER_INVALID_OUTPUT
        assert error.status_code == 502
        assert error.retryable is True
        assert error.details["reason"] == "field_set_mismatch"
        assert "f_note" in error.details["missing"]
        # 校验发生在 analyze 节点内（校验器复核即节点产物的一部分）
        assert len(checkpoints.rows) == 1
        row = checkpoints.rows[0]
        assert row.workflow_state == "failed@analyze_direct_context"
        assert row.field_decisions_json is None
        assert row.request_summary_json["error_code"] == CODE_PROVIDER_INVALID_OUTPUT
