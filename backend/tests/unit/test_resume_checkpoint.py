"""resumed 检查点纯度单元测试（阶段 7 步骤 3：user_input_json 首个写入方）。

不依赖 Flask 应用上下文：service 依赖显式注入（每用例独立 MySQL schema 的
会话工厂），analyzed 前置经仓储直接落种子行（任务行 + 该版本 analyzed 决策
检查点），对 TaskService.resume_task 做黑盒驱动后从真实落库视角断言：

- 形状与版本：resumed 检查点 version = 该（任务，分析版本）既有最大序号 +1，
  user_input_json 只含 fields 裸列表 + output 事实两键；
- 纯度（负向断言，对齐分析检查点测试口径）：user_input_json / 日志 /
  request_summary / remote_task 全列都不含字段值、来源正文、提示词与
  markdown 产物语义；
- 幂等与再确认：同载荷重发零写入；改值再确认 append 新行（version+1）；
  字段重排视为等价载荷（规范化比对）。

M1 增补（resume 收口链路审查修复）：
- 崩溃窗口幂等：检查点已落 resumed、状态仍 analyzed（直接经仓储 save 模拟
  单事务化之前的历史半写）时重发同载荷 → 同一返回、零新增检查点行，任务行
  被自愈补收口为 completed；
- 并发同载荷：两个线程经真实 MySQL 并发 resume 同任务同载荷 → 两者均成功
  返回同一收口载荷、检查点恰一行（唯一约束 + 等价短路容错，不裸抛）；
- cancel 交错：请求开始后、写入前任务被并发取消（借 _load_analysis_result
  读缝改库模拟）→ 写事务内重读校验命中 → 409 零写入。
"""

import json
import logging
import threading
from collections.abc import Iterator

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from src.api.tasks.schema.resume import ResumeTriggerData
from src.api.tasks.service.task_service import RESUME_CHECKPOINT_STATE, TaskService
from src.errors import EasyFillError
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase, RemoteTask
from src.persistence.repositories import (
    RemoteTaskRepository,
    UserAccountRepository,
    WorkflowCheckpointRepository,
)

# 固定测试输入（非任何真实数据）
CLIENT_TASK_ID = "client-task-resume-0001"
FILE_SET_HASH = "9" * 64
REQUEST_ID = "req-resume-0001"

# 种子决策快照（合法 AnalysisFieldDecision 裸列表形态：fields 列表直落 JSON 列）
SEED_CHECKPOINT_VERSION = 3
SEED_DECISIONS = [
    {
        "field_id": "field_name",
        "label": "姓名",
        "required": True,
        "status": "Confirmed",
        "proposed_value": "模型建议值",
        "user_modified": False,
        "requires_review": False,
    },
    {
        "field_id": "field_phone",
        "label": "联系电话",
        "required": True,
        "status": "Missing",
        "user_modified": False,
        "requires_review": True,
    },
]

# resume 载荷夹具（用户改写值作为纯度扫描的哨兵字符串）
FINAL_VALUE_NAME = "李四（用户改写哨兵值）"
OUTPUT_FILE_NAME = "汇总表_已填写.xlsx"
OUTPUT_CONTENT_HASH = "12" * 32
# 纯度负向断言的禁入哨兵：来源正文 / 提示词 / markdown 语义
SOURCE_TEXT_SENTINEL = "来源材料正文哨兵"
PROMPT_SENTINEL = "任务提示词哨兵"
MARKDOWN_SENTINEL = "# 生成结果"

# 纯度扫描面：user_input_json 条目允许的键（载荷最小化白名单）
_ALLOWED_FIELD_KEYS = {"field_id", "action", "final_value", "user_modified"}


@pytest.fixture
def session_factory(mysql_schema: str) -> Iterator[sessionmaker[Session]]:
    """每用例独立 MySQL schema（create_all 建全部 MVP 表），用例结束释放连接池。"""
    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    factory = create_session_factory(engine)
    yield factory
    engine.dispose()


@pytest.fixture
def service(session_factory: sessionmaker[Session]) -> TaskService:
    """被测服务：resume 不触碰执行服务/Provider，仅需会话工厂。"""
    return TaskService(session_factory)


@pytest.fixture
def analyzed_seed(session_factory: sessionmaker[Session]) -> tuple[str, str]:
    """analyzed 前置种子：用户 + form_fill 任务行（status=analyzed）+ 该版本
    analyzed 决策检查点（version=3，用于验证 resumed 行按 max+1 递增）。

    返回 (user_id, task_id)。
    """
    user_id = (
        UserAccountRepository(session_factory)
        .create(login_name="resume-alice", password_hash="hashed")
        .id
    )
    tasks = RemoteTaskRepository(session_factory)
    task = tasks.create(
        user_id=user_id,
        client_task_id=CLIENT_TASK_ID,
        provider_id="mock",
        model_id="mock-model",
        adapter_version="adapter-v1",
        capability_version="capability-v1",
        file_set_hash=FILE_SET_HASH,
        task_type="form_fill",
        prompt_hash=None,
    )
    tasks.update_status(task.id, status="analyzed")
    WorkflowCheckpointRepository(session_factory).save(
        remote_task_id=task.id,
        analysis_version=task.analysis_version,
        version=SEED_CHECKPOINT_VERSION,
        workflow_state="analyzed",
        field_decisions_json=list(SEED_DECISIONS),
    )
    return user_id, task.id


def _payload(fields: list[dict] | None = None, **overrides) -> ResumeTriggerData:
    """组装合法 resume 载荷（field_id 集合与种子决策完全一致）。"""
    if fields is None:
        fields = [
            {
                "field_id": "field_name",
                "action": "manual_input",
                "final_value": FINAL_VALUE_NAME,
                "user_modified": True,
            },
            {"field_id": "field_phone", "action": "keep_empty", "user_modified": False},
        ]
    body = {
        "analysis_version": 1,
        "fields": fields,
        "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
    }
    body.update(overrides)
    return ResumeTriggerData.model_validate(body)


def _resume(service: TaskService, user_id: str, task_id: str, payload: ResumeTriggerData):
    return service.resume_task(user_id, task_id, payload=payload, request_id=REQUEST_ID)


def _checkpoints(factory: sessionmaker[Session], task_id: str):
    return WorkflowCheckpointRepository(factory).list_by_task_version(task_id, 1)


def _row_views(rows) -> list[tuple]:
    """检查点行的可比较视图（ORM 对象无值相等，按载荷列取元组）。"""
    return [
        (
            row.version,
            row.workflow_state,
            row.field_decisions_json,
            row.user_input_json,
            row.provider_binding_json,
            row.request_summary_json,
        )
        for row in rows
    ]


def _dump_remote_tasks(factory: sessionmaker[Session]) -> str:
    """remote_task 全部行的全列序列化（负向断言的扫描面）。"""
    with factory() as session:
        rows = session.scalars(select(RemoteTask)).all()
        payload = [
            {column: getattr(row, column) for column in row.__table__.columns.keys()}
            for row in rows
        ]
    return json.dumps(payload, ensure_ascii=False, default=str)


class TestResumedCheckpointShape:
    def test_shape_version_and_task_row_effects(self, service, session_factory, analyzed_seed):
        """resumed 检查点形状与任务收口：version=max+1、user_input_json 白名单键、
        任务行 completed 且 error_code 清空、返回 ResumeAcceptedData 同构载荷。"""
        user_id, task_id = analyzed_seed
        result = _resume(service, user_id, task_id, _payload())

        assert result == {"task_id": task_id, "status": "completed", "analysis_version": 1}

        rows = _checkpoints(session_factory, task_id)
        assert [row.workflow_state for row in rows] == ["analyzed", "resumed"]
        resumed = rows[-1]
        # version 按该（任务，分析版本）既有最大序号 +1（种子 3 → resumed 4）
        assert resumed.version == SEED_CHECKPOINT_VERSION + 1
        assert resumed.analysis_version == 1
        # resumed 行不复制决策快照/Binding（只留用户输入事实）
        assert resumed.field_decisions_json is None
        assert resumed.provider_binding_json is None

        with session_factory() as session:
            task = session.get(RemoteTask, task_id)
            assert task.status == "completed"
            assert task.error_code is None

    def test_user_input_json_purity(self, service, session_factory, analyzed_seed):
        """user_input_json 内容纯度：只含 fields 裸列表 + output 事实，条目键
        白名单受限；来源正文/提示词/决策快照键/markdown 语义一律禁入。"""
        user_id, task_id = analyzed_seed
        _resume(service, user_id, task_id, _payload())

        resumed = _checkpoints(session_factory, task_id)[-1]
        user_input = resumed.user_input_json
        assert set(user_input.keys()) == {"fields", "output"}

        fields = user_input["fields"]
        assert len(fields) == 2
        # fields 按 field_id 排序的规范化形态（幂等比对口径）
        assert [field["field_id"] for field in fields] == ["field_name", "field_phone"]
        for field in fields:
            assert set(field.keys()) <= _ALLOWED_FIELD_KEYS
        assert fields[0]["final_value"] == FINAL_VALUE_NAME
        assert fields[1]["final_value"] is None  # keep_empty 的空值如实为 null

        assert user_input["output"] == {
            "file_name": OUTPUT_FILE_NAME,
            "content_hash": OUTPUT_CONTENT_HASH,
        }

        # 负向断言：载荷最小化——决策快照键/来源正文/提示词/markdown 禁入
        dump = json.dumps(user_input, ensure_ascii=False)
        for forbidden in (
            SOURCE_TEXT_SENTINEL,
            PROMPT_SENTINEL,
            MARKDOWN_SENTINEL,
            "proposed_value",
            "candidates",
            "requires_review",
            "label",
            "sources",
            "markdown",
        ):
            assert forbidden not in dump


class TestResumedCheckpointObservability:
    def test_request_summary_and_log_purity(self, service, session_factory, analyzed_seed, caplog):
        """request_summary 与日志不落字段值：摘要只含 request_id，日志行只含
        标识与计数（字段数以数字出现，值不出现）。"""
        user_id, task_id = analyzed_seed
        with caplog.at_level(logging.INFO, logger="src.api.tasks.service.task_service"):
            _resume(service, user_id, task_id, _payload())

        resumed = _checkpoints(session_factory, task_id)[-1]
        # 请求摘要白名单：只落 request_id，不落字段值/输出事实之外的任何内容
        assert set(resumed.request_summary_json.keys()) == {"request_id"}
        assert resumed.request_summary_json["request_id"] == REQUEST_ID

        # 收口日志存在且只含标识与计数（回归防线：未来有人在日志里加字段值即失败）
        messages = [record.getMessage() for record in caplog.records]
        assert any("resume 收口完成" in message for message in messages)
        for message in messages:
            assert FINAL_VALUE_NAME not in message
            assert OUTPUT_FILE_NAME not in message
            assert SOURCE_TEXT_SENTINEL not in message
            assert PROMPT_SENTINEL not in message

        # remote_task 全列扫描：字段值与哨兵不入任务行
        tasks_dump = _dump_remote_tasks(session_factory)
        for sentinel in (
            FINAL_VALUE_NAME,
            SOURCE_TEXT_SENTINEL,
            PROMPT_SENTINEL,
            MARKDOWN_SENTINEL,
        ):
            assert sentinel not in tasks_dump


class TestResumedCheckpointIdempotency:
    def test_repeat_same_payload_writes_no_new_row(self, service, session_factory, analyzed_seed):
        """幂等：completed + 最近 resumed 检查点与载荷等价 → 同一返回零写入。"""
        user_id, task_id = analyzed_seed
        first = _resume(service, user_id, task_id, _payload())
        rows_after_first = _checkpoints(session_factory, task_id)
        assert len(rows_after_first) == 2

        second = _resume(service, user_id, task_id, _payload())
        assert second == first
        assert _row_views(_checkpoints(session_factory, task_id)) == _row_views(rows_after_first)

    def test_reconfirm_with_new_input_appends_row(self, service, session_factory, analyzed_seed):
        """再确认：completed 携新输入（改值 + 新输出事实）→ append 新 resumed
        行（version 再 +1），任务保持 completed。"""
        user_id, task_id = analyzed_seed
        assert _resume(service, user_id, task_id, _payload())["status"] == "completed"

        reconfirm = _payload(
            fields=[
                {
                    "field_id": "field_name",
                    "action": "manual_input",
                    "final_value": "重开审核后的新值",
                    "user_modified": True,
                },
                {"field_id": "field_phone", "action": "keep_empty", "user_modified": False},
            ],
            output={"file_name": "汇总表_已填写_v2.xlsx", "content_hash": "34" * 32},
        )
        result = _resume(service, user_id, task_id, reconfirm)
        assert result == {"task_id": task_id, "status": "completed", "analysis_version": 1}

        rows = _checkpoints(session_factory, task_id)
        resumed = [row for row in rows if row.workflow_state == RESUME_CHECKPOINT_STATE]
        assert len(resumed) == 2
        assert resumed[0].version == SEED_CHECKPOINT_VERSION + 1
        assert resumed[1].version == SEED_CHECKPOINT_VERSION + 2
        assert resumed[1].user_input_json["output"]["file_name"] == "汇总表_已填写_v2.xlsx"

    def test_reordered_fields_treated_equivalent(self, service, session_factory, analyzed_seed):
        """等价口径：字段顺序重排的同载荷 resume 视为等价 → 幂等零写入。"""
        user_id, task_id = analyzed_seed
        _resume(service, user_id, task_id, _payload())
        rows_after_first = _checkpoints(session_factory, task_id)

        reordered = _payload(
            fields=[
                {"field_id": "field_phone", "action": "keep_empty", "user_modified": False},
                {
                    "field_id": "field_name",
                    "action": "manual_input",
                    "final_value": FINAL_VALUE_NAME,
                    "user_modified": True,
                },
            ]
        )
        _resume(service, user_id, task_id, reordered)
        assert _row_views(_checkpoints(session_factory, task_id)) == _row_views(rows_after_first)


# ============================================================================
# M1 增补：崩溃窗口幂等 / 并发同载荷容错 / cancel 交错防线
# ============================================================================


def _normalized_user_input() -> dict:
    """_payload() 默认载荷经服务端规范化后的存储形态（fields 按 field_id 排序
    的四键条目 + output 事实）——用于经仓储直接落"半写"检查点行。"""
    return {
        "fields": [
            {
                "field_id": "field_name",
                "action": "manual_input",
                "final_value": FINAL_VALUE_NAME,
                "user_modified": True,
            },
            {
                "field_id": "field_phone",
                "action": "keep_empty",
                "final_value": None,
                "user_modified": False,
            },
        ],
        "output": {"file_name": OUTPUT_FILE_NAME, "content_hash": OUTPUT_CONTENT_HASH},
    }


class TestResumeCrashWindowIdempotency:
    def test_half_written_checkpoint_retry_short_circuits(
        self, service, session_factory, analyzed_seed
    ):
        """崩溃窗口幂等（M1-①）：检查点已落 resumed、状态仍 analyzed（直接经
        仓储 save 一个 resumed 检查点，模拟单事务化之前"save 已提交、状态更新
        未提交"的半写）后重发同载荷 resume → 同一返回、不追加检查点行，任务行
        被自愈补收口为 completed（返回载荷的 status=completed 不对库说谎）。"""
        user_id, task_id = analyzed_seed
        WorkflowCheckpointRepository(session_factory).save(
            remote_task_id=task_id,
            analysis_version=1,
            version=SEED_CHECKPOINT_VERSION + 1,
            workflow_state=RESUME_CHECKPOINT_STATE,
            user_input_json=_normalized_user_input(),
        )
        rows_before = _checkpoints(session_factory, task_id)
        assert [row.workflow_state for row in rows_before] == ["analyzed", RESUME_CHECKPOINT_STATE]
        with session_factory() as session:
            assert session.get(RemoteTask, task_id).status == "analyzed"

        result = _resume(service, user_id, task_id, _payload())

        assert result == {"task_id": task_id, "status": "completed", "analysis_version": 1}
        # 幂等：检查点零新增（仍是种子 analyzed 行 + 半写 resumed 行）
        assert _row_views(_checkpoints(session_factory, task_id)) == _row_views(rows_before)
        # 状态自愈：任务行补走 analyzed → completed 收口
        with session_factory() as session:
            assert session.get(RemoteTask, task_id).status == "completed"

    def test_half_written_checkpoint_different_payload_appends(
        self, service, session_factory, analyzed_seed
    ):
        """崩溃窗口 + 新输入：状态仍 analyzed、最近 resumed 检查点与本次载荷
        不等价 → 走普通 append 路径（version 按当前最大序号 +1），单事务内一并
        完成状态收口。"""
        user_id, task_id = analyzed_seed
        WorkflowCheckpointRepository(session_factory).save(
            remote_task_id=task_id,
            analysis_version=1,
            version=SEED_CHECKPOINT_VERSION + 1,
            workflow_state=RESUME_CHECKPOINT_STATE,
            user_input_json=_normalized_user_input(),
        )

        changed = _payload(
            fields=[
                {
                    "field_id": "field_name",
                    "action": "manual_input",
                    "final_value": "崩溃窗口后改的新值",
                    "user_modified": True,
                },
                {"field_id": "field_phone", "action": "keep_empty", "user_modified": False},
            ]
        )
        result = _resume(service, user_id, task_id, changed)
        assert result == {"task_id": task_id, "status": "completed", "analysis_version": 1}

        rows = _checkpoints(session_factory, task_id)
        resumed = [row for row in rows if row.workflow_state == RESUME_CHECKPOINT_STATE]
        assert len(resumed) == 2
        assert resumed[1].version == SEED_CHECKPOINT_VERSION + 2
        with session_factory() as session:
            assert session.get(RemoteTask, task_id).status == "completed"


class TestResumeConcurrentSamePayload:
    def test_concurrent_same_payload_both_succeed_single_row(
        self, service, session_factory, analyzed_seed
    ):
        """并发同载荷（M1-③）：两个线程经真实 MySQL 并发 resume 同任务同载荷 →
        两者均成功返回同一收口载荷（不抛 IntegrityError 裸 500），检查点恰一行
        ——无论并发交错落进"先提交 + 后到者等价短路"还是"两者顺序执行后命中
        幂等短路"，结果保证一致。"""
        user_id, task_id = analyzed_seed
        payload = _payload()
        barrier = threading.Barrier(2)
        results: dict[int, dict] = {}
        errors: dict[int, BaseException] = {}

        def worker() -> None:
            barrier.wait(timeout=10)
            try:
                results[threading.get_ident()] = _resume(service, user_id, task_id, payload)
            except BaseException as error:  # noqa: BLE001 —— 任意异常都收集后统一断言失败
                errors[threading.get_ident()] = error

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        assert not threads[0].is_alive() and not threads[1].is_alive(), "并发线程应在超时内收尾"
        assert not errors, f"并发同载荷 resume 不应抛错：{errors}"

        accepted = {"task_id": task_id, "status": "completed", "analysis_version": 1}
        assert list(results.values()) == [accepted, accepted]

        rows = _checkpoints(session_factory, task_id)
        resumed = [row for row in rows if row.workflow_state == RESUME_CHECKPOINT_STATE]
        assert len(resumed) == 1, "并发同载荷应只落一行 resumed 检查点"
        with session_factory() as session:
            assert session.get(RemoteTask, task_id).status == "completed"


class TestResumeCancelInterleave:
    def test_cancelled_during_request_rejected_409_zero_write(
        self, service, session_factory, analyzed_seed, monkeypatch
    ):
        """cancel 交错（M1-②）：请求开始读入 analyzed 快照后、写事务提交前任务
        被并发取消（借字段复核的 _load_analysis_result 读缝改库，模拟真实交错）
        → 写事务内重读任务行校验命中 → 409 整笔回滚：状态保持 cancelled、无
        resumed 检查点（resume 绝不覆盖已取消任务为 completed）。"""
        user_id, task_id = analyzed_seed
        original_load = TaskService._load_analysis_result

        def cancel_then_load(inner_self, task):
            # 模拟并发 cancel：归属/状态守卫读入快照（analyzed）之后、写事务
            # 之前，经独立会话把任务行流转为 cancelled
            RemoteTaskRepository(session_factory).update_status(task.id, status="cancelled")
            return original_load(inner_self, task)

        monkeypatch.setattr(TaskService, "_load_analysis_result", cancel_then_load)

        with pytest.raises(EasyFillError) as exc_info:
            _resume(service, user_id, task_id, _payload())
        assert exc_info.value.status_code == 409
        assert exc_info.value.code == "TASK_INVALID_STATE"
        assert exc_info.value.details["reason"] == "resume_requires_analyzed_or_completed"
        assert exc_info.value.details["current_status"] == "cancelled"

        # 零写入：状态保持 cancelled、检查点只有种子 analyzed 行
        with session_factory() as session:
            assert session.get(RemoteTask, task_id).status == "cancelled"
        states_after = [row.workflow_state for row in _checkpoints(session_factory, task_id)]
        assert states_after == ["analyzed"]


class TestResumeDuplicateEntryToleranceDeterministic:
    """1062 容错的确定性注入测试（审查 R3）：并发双线程用例交错不定——后到者
    可能顺序命中顶层幂等短路而零执行 except 分支。本组用例 monkeypatch
    WorkflowCheckpointRepository.save 首调抛构造好的 IntegrityError，确定性
    驱动容错分支，不依赖真实竞态时序。"""

    @staticmethod
    def _duplicate_integrity_error() -> IntegrityError:
        """构造 pymysql 1062 语义的 IntegrityError（_is_duplicate_entry_error 判真）。"""
        return IntegrityError(
            "INSERT INTO workflow_checkpoint ...",
            None,
            Exception(
                1062,
                "Duplicate entry 'x' for key 'uq_workflow_checkpoint_task_version_step'",
            ),
        )

    @staticmethod
    def _fk_integrity_error() -> IntegrityError:
        """构造非 1062（外键 1452 语义）的 IntegrityError：必须原样上抛不吞并。"""
        return IntegrityError(
            "INSERT INTO workflow_checkpoint ...",
            None,
            Exception(1452, "Cannot add or update a child row: a foreign key constraint fails"),
        )

    def test_first_save_1062_retry_appends_success(
        self, service, session_factory, analyzed_seed, monkeypatch
    ):
        """首次 save 抛 1062（并发撞号）→ 容错重试第二次成功 → resume 200、
        恰一行 resumed 检查点、状态收口 completed。"""
        user_id, task_id = analyzed_seed
        real_save = WorkflowCheckpointRepository.save
        calls = {"n": 0}

        def flaky_save(inner_self, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                raise self._duplicate_integrity_error()
            return real_save(inner_self, **kwargs)

        monkeypatch.setattr(WorkflowCheckpointRepository, "save", flaky_save)

        result = _resume(service, user_id, task_id, _payload())

        assert result == {"task_id": task_id, "status": "completed", "analysis_version": 1}
        assert calls["n"] == 2, "首次 1062 后应恰好重试一次"
        resumed = [
            row
            for row in _checkpoints(session_factory, task_id)
            if row.workflow_state == RESUME_CHECKPOINT_STATE
        ]
        assert len(resumed) == 1 and resumed[0].version == SEED_CHECKPOINT_VERSION + 1
        with session_factory() as session:
            assert session.get(RemoteTask, task_id).status == "completed"

    def test_first_save_1062_then_equivalent_row_short_circuits(
        self, service, session_factory, analyzed_seed, monkeypatch
    ):
        """1062 后重读发现先提交方已落等价检查点（并发同载荷时序的确定性模拟）
        → 短路收尾 200、零新增检查点行、状态自愈 completed。"""
        user_id, task_id = analyzed_seed
        real_save = WorkflowCheckpointRepository.save
        calls = {"n": 0}

        def flaky_save(inner_self, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                # 模拟"先提交方恰好在我提交前落了等价检查点"：抛 1062 前先把
                # 等价 resumed 行落库（真实并发中由另一事务完成）
                real_save(
                    inner_self,
                    remote_task_id=task_id,
                    analysis_version=1,
                    version=SEED_CHECKPOINT_VERSION + 1,
                    workflow_state=RESUME_CHECKPOINT_STATE,
                    user_input_json=_normalized_user_input(),
                )
                raise self._duplicate_integrity_error()
            return real_save(inner_self, **kwargs)

        monkeypatch.setattr(WorkflowCheckpointRepository, "save", flaky_save)

        result = _resume(service, user_id, task_id, _payload())

        assert result == {"task_id": task_id, "status": "completed", "analysis_version": 1}
        resumed = [
            row
            for row in _checkpoints(session_factory, task_id)
            if row.workflow_state == RESUME_CHECKPOINT_STATE
        ]
        assert len(resumed) == 1, "等价短路后不得追加检查点行"
        assert resumed[0].version == SEED_CHECKPOINT_VERSION + 1
        with session_factory() as session:
            assert session.get(RemoteTask, task_id).status == "completed"

    def test_non_1062_integrity_error_propagates(
        self, service, session_factory, analyzed_seed, monkeypatch
    ):
        """非重复键类完整性异常（外键 1452 语义）→ 原样上抛，不做静默容错。"""
        user_id, task_id = analyzed_seed

        def fk_fail_save(inner_self, **kwargs):
            raise self._fk_integrity_error()

        monkeypatch.setattr(WorkflowCheckpointRepository, "save", fk_fail_save)

        with pytest.raises(IntegrityError) as exc_info:
            _resume(service, user_id, task_id, _payload())
        # 判定函数直接断言：1452 不被判为重复键（容错分支不吞并）
        from src.api.tasks.service.task_service import _is_duplicate_entry_error

        assert not _is_duplicate_entry_error(exc_info.value)
        # 零写入：无 resumed 检查点、状态保持 analyzed
        states_after = [row.workflow_state for row in _checkpoints(session_factory, task_id)]
        assert states_after == ["analyzed"]

    def test_duplicate_1062_three_attempts_exhausted_propagates(
        self, service, session_factory, analyzed_seed, monkeypatch
    ):
        """连续 3 次撞 1062（极端竞态防御上限）→ 如实上抛不无限重试。"""
        user_id, task_id = analyzed_seed
        calls = {"n": 0}

        def always_duplicate_save(inner_self, **kwargs):
            calls["n"] += 1
            raise self._duplicate_integrity_error()

        monkeypatch.setattr(WorkflowCheckpointRepository, "save", always_duplicate_save)

        with pytest.raises(IntegrityError):
            _resume(service, user_id, task_id, _payload())
        assert calls["n"] == 3, "撞号上限 _RESUME_APPEND_MAX_ATTEMPTS=3"
