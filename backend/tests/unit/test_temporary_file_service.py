"""temporary_file_service 单元测试：登记派生与替换语义、清理幂等、过期扫描与启动钩子顺序。

覆盖（计划 §5 步骤 4 验收）：
- 登记：provider_file_id 派生规则（文件名#指纹前 16 位，含文件名带 '#' 的
  反解无歧义）、TTL 24h 锚定、重传整批替换语义（复用行不撞唯一约束、
  退出批次的旧非终态行收口 deleted）；
- cleanup_task：台账行 deleted + 物理暂存清理（真实 TaskFileStore 磁盘
  目录被删）、幂等重复清理零副作用、单行物理清理失败该行 failed 不中断
  批次（重试成功转 deleted）、未归一异常归一 INTERNAL_ERROR 脱敏码；
- sweep_expired：TTL 过期 → expired；未超期行零触碰；物理清理失败 →
  failed（脱敏错误码）→ 重试成功 → expired；选择与收口之间时钟回拨
  （理论少见）→ deleted；终态行跳过；
- 启动钩子顺序：任务恢复钩子先于过期扫描（契约核对第 4 条冻结顺序），
  TESTING 配置两钩子同口径跳过；
- 失败路径暂存留存语义（盘点结论）：generate 执行段失败立即收口——任务
  failed、台账行 deleted、物理暂存清空（失败重试经任务重建，不消费旧暂存）。

测试环境：每用例独立 MySQL schema（create_all 与迁移链同构）；物理清理经
RecordingStore / 真实 TaskFileStore 注入，时钟经 now_fn 注入确定性时间。
"""

import json
import logging
from collections.abc import Iterator
from datetime import datetime, timedelta

import pytest
from sqlalchemy.orm import Session, sessionmaker

import src.app as app_module
from src.agent.providers.mock import MockProvider
from src.agent.providers.registry import ProviderBinding
from src.api.tasks.service.generation_execution import GenerationExecutionService
from src.api.tasks.service.task_service import (
    GenerationContext,
    GenerationOutput,
    ProviderRuntime,
    TaskFileStore,
    TaskService,
)
from src.api.tasks.service.temporary_file_service import (
    CleanupOutcome,
    StagedFileEntry,
    SweepOutcome,
    TemporaryFileService,
    derive_provider_file_id,
    file_name_from_provider_file_id,
)
from src.app import create_app
from src.errors import (
    CODE_FILE_UNREADABLE,
    CODE_INTERNAL_ERROR,
    CODE_PROVIDER_TIMEOUT,
    EasyFillError,
)
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import ModelBase
from src.persistence.repositories import (
    ProviderTemporaryFileRepository,
    RemoteTaskRepository,
    UserAccountRepository,
)

# 固定测试时钟：登记/扫描时间确定性（与 test_provider_registry 同风格）
FIXED_NOW = datetime(2026, 9, 7, 12, 0, 0)
TTL = timedelta(hours=24)

# 测试任务输入（非任何真实数据）
PROMPT = "请基于来源材料生成一份单元测试产物"
FILE_SET_HASH = "a" * 64


class RecordingStore:
    """物理清理替身：记录 remove 调用；fail_always 全失败或按调用序号（1 起）注入异常。"""

    def __init__(
        self,
        failures_at: frozenset[int] = frozenset(),
        error: Exception | None = None,
        *,
        fail_always: bool = False,
    ):
        self.calls: list[str] = []
        self._failures_at = failures_at
        self._fail_always = fail_always
        self._error = error or RuntimeError("注入的物理清理失败")

    def remove(self, task_id: str) -> None:
        self.calls.append(task_id)
        if self._fail_always or len(self.calls) in self._failures_at:
            raise self._error


class MutableClock:
    """确定性时钟：按序吐出预设时间（耗尽后重复末值），记录全部调用。"""

    def __init__(self, *times: datetime) -> None:
        assert times, "MutableClock 至少需要一个预设时间"
        self._times = list(times)
        self.calls: list[datetime] = []

    def __call__(self) -> datetime:
        value = self._times.pop(0) if len(self._times) > 1 else self._times[0]
        self.calls.append(value)
        return value


class FailingGenerationRunner:
    """总是失败的生成执行器：复现 generate 执行段失败收口路径。"""

    def __init__(self, error: EasyFillError) -> None:
        self._error = error

    def run(self, context: GenerationContext, adapted_files) -> GenerationOutput:
        raise self._error


@pytest.fixture
def session_factory(mysql_schema: str) -> Iterator[sessionmaker[Session]]:
    """独立 MySQL 库（create_all 建表与迁移链同构），用例结束释放连接池。"""
    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    factory = create_session_factory(engine)
    yield factory
    engine.dispose()


@pytest.fixture
def execution() -> Iterator[GenerationExecutionService]:
    """进程级执行服务的用例级替身；teardown 等待收尾防后台线程跨用例触库。"""
    executor = GenerationExecutionService()
    yield executor
    executor.shutdown(wait=True)


def _make_task(
    session_factory: sessionmaker[Session], *, login_suffix: str = "1"
) -> tuple[str, int]:
    """创建真实 user + remote_task 行（临时文件表对任务有外键约束）。

    返回 (task_id, analysis_version)；任务固定 Mock Binding（与生产兜底口径同源）。
    """
    descriptor = MockProvider().descriptor()
    user = UserAccountRepository(session_factory).create(
        login_name=f"tmpfile-user-{login_suffix}", password_hash="hashed-placeholder"
    )
    task = RemoteTaskRepository(session_factory).create(
        user_id=user.id,
        client_task_id=f"client-{login_suffix}",
        provider_id=descriptor.provider_id,
        model_id=descriptor.model_id,
        adapter_version=descriptor.adapter_version,
        capability_version=descriptor.capability_version,
        file_set_hash=FILE_SET_HASH,
    )
    return task.id, task.analysis_version


def _entry(name: str, hash_hex: str, **overrides: object) -> StagedFileEntry:
    """构造登记输入（content_hash 形状取 64 位 hex 测试值；可覆写声明角色）。"""
    fields: dict[str, object] = {"file_name": name, "content_hash": hash_hex * 64}
    fields.update(overrides)
    return StagedFileEntry(**fields)  # type: ignore[arg-type]


def _rows_by_file_name(
    session_factory: sessionmaker[Session], task_id: str
) -> dict[str, tuple[str, str | None]]:
    """按文件名索引台账行，返回 (cleanup_status, cleanup_error_code)。"""
    rows = ProviderTemporaryFileRepository(session_factory).list_by_task(task_id)
    return {
        file_name_from_provider_file_id(row.provider_file_id): (
            row.cleanup_status,
            row.cleanup_error_code,
        )
        for row in rows
    }


class TestRegisterTaskFiles:
    def test_register_derives_provider_file_id_and_ttl(self, session_factory):
        """登记派生：file_name#指纹前 16 位、TTL 24h、默认 pending。"""
        task_id, version = _make_task(session_factory)
        service = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: FIXED_NOW
        )
        registered = service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("材料.txt", "a"), _entry("目标表.xlsx", "b", is_target=True)],
        )
        assert registered == 2
        rows = {
            row.provider_file_id: row
            for row in ProviderTemporaryFileRepository(session_factory).list_by_task(task_id)
        }
        assert set(rows) == {"材料.txt#" + "a" * 16, "目标表.xlsx#" + "b" * 16}
        for row in rows.values():
            assert row.cleanup_status == "pending"
            assert row.expires_at == FIXED_NOW + TTL
            assert row.analysis_version == version
            assert row.provider_id == "mock"
        # 声明角色按登记入账（is_target 供 GET 摘要脱敏呈现）
        assert rows["目标表.xlsx#" + "b" * 16].is_target is True

    def test_reupload_replaces_batch_rows(self, session_factory):
        """重传整批替换语义：复用行不撞唯一约束、退出批次旧行收口 deleted。"""
        task_id, version = _make_task(session_factory)
        service = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: FIXED_NOW
        )
        service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("旧材料.txt", "a"), _entry("保留.txt", "b")],
        )
        later = FIXED_NOW + timedelta(hours=2)
        service = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: later
        )
        service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("保留.txt", "b"), _entry("新材料.txt", "c")],
        )
        rows = _rows_by_file_name(session_factory, task_id)
        # 复用行保持 pending（expires_at 锚定首次登记）、退出行 deleted、新行 pending
        assert rows["保留.txt"] == ("pending", None)
        assert rows["旧材料.txt"] == ("deleted", None)
        assert rows["新材料.txt"] == ("pending", None)
        repository = ProviderTemporaryFileRepository(session_factory)
        kept = [
            row
            for row in repository.list_by_task(task_id)
            if row.provider_file_id.startswith("保留.txt#")
        ]
        assert len(kept) == 1 and kept[0].expires_at == FIXED_NOW + TTL

    def test_file_name_with_hash_separator_round_trips(self, session_factory):
        """文件名含 '#'：派生与反解按最后一个 '#' 切分，摘要文件名无损。"""
        assert derive_provider_file_id("复#件.txt", "d" * 64) == "复#件.txt#" + "d" * 16
        assert file_name_from_provider_file_id("复#件.txt#" + "d" * 16) == "复#件.txt"

        task_id, version = _make_task(session_factory)
        service = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: FIXED_NOW
        )
        service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("复#件.txt", "d")],
        )
        summaries = service.list_summaries(task_id)
        assert [item["file_name"] for item in summaries] == ["复#件.txt"]
        # 脱敏负向：摘要序列化后不含内容指纹前缀值与 provider_file_id 组合
        assert "d" * 16 not in json.dumps(summaries, ensure_ascii=False)


class TestCleanupTask:
    def test_cleanup_marks_deleted_and_clears_staging(self, session_factory, tmp_path):
        """终态清理：台账行 deleted + 真实 TaskFileStore 内存与磁盘目录清空。"""
        task_id, version = _make_task(session_factory)
        # 内存预算置 1：文件必下沉磁盘，构造"磁盘兜底目录存在"的物理形态
        store = TaskFileStore(tmp_path / "task-files", memory_budget_bytes=1)
        store.store(task_id, [("材料.txt", "text/plain", "内容".encode())])
        service = TemporaryFileService(session_factory, file_store=store, now_fn=lambda: FIXED_NOW)
        service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("材料.txt", "a")],
        )
        assert (tmp_path / "task-files" / task_id).exists()

        outcome = service.cleanup_task(task_id)

        assert outcome == CleanupOutcome(deleted=1)
        assert _rows_by_file_name(session_factory, task_id) == {"材料.txt": ("deleted", None)}
        assert store.load(task_id) == []
        assert not (tmp_path / "task-files" / task_id).exists()

    def test_cleanup_idempotent_zero_side_effects(self, session_factory):
        """幂等重复清理零副作用：第二次调用台账行不变、结果计数为空。"""
        task_id, version = _make_task(session_factory)
        service = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: FIXED_NOW
        )
        service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("材料.txt", "a")],
        )
        first = service.cleanup_task(task_id)
        second = service.cleanup_task(task_id)
        assert first == CleanupOutcome(deleted=1)
        # 终态行被跳过：无任何状态改写（skipped 也不产生——无非终态行直接短路）
        assert second == CleanupOutcome()
        assert _rows_by_file_name(session_factory, task_id) == {"材料.txt": ("deleted", None)}

    def test_single_row_failure_does_not_break_batch_then_retry(self, session_factory):
        """单行物理清理失败：该行 failed（脱敏错误码）不中断批次，重试成功转 deleted。

        行处理顺序按（created_at, id）稳定但受 uuid 影响，失败落在哪一行不做
        假设——断言恰一行 failed、另一行 deleted（批次未中断）。
        """
        task_id, version = _make_task(session_factory)
        store = RecordingStore(
            failures_at={1},
            error=EasyFillError(CODE_FILE_UNREADABLE, "清理失败", status_code=400, retryable=False),
        )
        service = TemporaryFileService(session_factory, file_store=store, now_fn=lambda: FIXED_NOW)
        service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("材料一.txt", "a"), _entry("材料二.txt", "b")],
        )

        outcome = service.cleanup_task(task_id)

        assert outcome == CleanupOutcome(deleted=1, failed=1)
        assert sorted(_rows_by_file_name(session_factory, task_id).values()) == [
            ("deleted", None),
            ("failed", CODE_FILE_UNREADABLE),
        ]

        # 重试（物理清理恢复可用）：failed → deleted（状态机合法迁移）
        retry = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: FIXED_NOW
        )
        assert retry.cleanup_task(task_id) == CleanupOutcome(deleted=1)
        assert set(_rows_by_file_name(session_factory, task_id).values()) == {("deleted", None)}

    def test_unnormalized_failure_marks_internal_error_code(self, session_factory):
        """未归一异常保守归一：cleanup_error_code 落 INTERNAL_ERROR 脱敏码。"""
        task_id, version = _make_task(session_factory)
        service = TemporaryFileService(
            session_factory,
            file_store=RecordingStore(failures_at={1}, error=RuntimeError("意外")),
            now_fn=lambda: FIXED_NOW,
        )
        service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("材料.txt", "a")],
        )
        assert service.cleanup_task(task_id) == CleanupOutcome(failed=1)
        assert _rows_by_file_name(session_factory, task_id)["材料.txt"] == (
            "failed",
            CODE_INTERNAL_ERROR,
        )

    def test_cleanup_without_rows_still_removes_staging(self, session_factory):
        """无台账行（未上传即取消等）：物理清理语义仍执行一次（幂等）。"""
        task_id, _ = _make_task(session_factory)
        store = RecordingStore()
        service = TemporaryFileService(session_factory, file_store=store, now_fn=lambda: FIXED_NOW)
        assert service.cleanup_task(task_id) == CleanupOutcome()
        assert store.calls == [task_id]


class TestSweepExpired:
    def _register(self, session_factory, task_id: str, version: int) -> None:
        """按固定时钟登记单文件行（expires_at = FIXED_NOW + 24h）。"""
        TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: FIXED_NOW
        ).register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[_entry("材料.txt", "a")],
        )

    def test_expired_pending_row_swept_to_expired(self, session_factory):
        """TTL 过期扫描：超期 pending 行物理清理成功 → expired 终态。"""
        task_id, version = _make_task(session_factory)
        self._register(session_factory, task_id, version)

        clock = MutableClock(FIXED_NOW + TTL + timedelta(hours=1))
        outcome = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=clock
        ).sweep_expired()

        assert outcome == SweepOutcome(selected=1, expired=1)
        assert _rows_by_file_name(session_factory, task_id) == {"材料.txt": ("expired", None)}

    def test_unexpired_rows_not_touched(self, session_factory):
        """未超期行零触碰：TTL 内扫描不选中（活跃任务暂存不受影响）。"""
        task_id, version = _make_task(session_factory)
        self._register(session_factory, task_id, version)
        store = RecordingStore()

        outcome = TemporaryFileService(
            session_factory, file_store=store, now_fn=lambda: FIXED_NOW + timedelta(hours=1)
        ).sweep_expired()

        assert outcome == SweepOutcome()
        assert store.calls == []
        assert _rows_by_file_name(session_factory, task_id) == {"材料.txt": ("pending", None)}

    def test_sweep_failure_marks_failed_then_retry_succeeds(self, session_factory):
        """清理失败注入 → failed（脱敏码）→ 下轮扫描重试成功 → expired（仍超期）。"""
        task_id, version = _make_task(session_factory)
        self._register(session_factory, task_id, version)
        after_expiry = FIXED_NOW + TTL + timedelta(hours=1)

        failing = TemporaryFileService(
            session_factory,
            file_store=RecordingStore(
                fail_always=True,
                error=EasyFillError(
                    CODE_PROVIDER_TIMEOUT, "清理超时", status_code=504, retryable=True
                ),
            ),
            now_fn=lambda: after_expiry,
        )
        assert failing.sweep_expired() == SweepOutcome(selected=1, failed=1)
        assert _rows_by_file_name(session_factory, task_id) == {
            "材料.txt": ("failed", CODE_PROVIDER_TIMEOUT)
        }

        # failed 行随下轮扫描自动重试：物理清理恢复 → 仍超期 → expired
        retried = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: after_expiry
        )
        assert retried.sweep_expired() == SweepOutcome(selected=1, expired=1)
        assert _rows_by_file_name(session_factory, task_id) == {"材料.txt": ("expired", None)}

    def test_sweep_success_with_clock_regression_marks_deleted(self, session_factory):
        """理论少见分支：选择与收口之间时钟回拨（未超期）→ deleted 而非 expired。"""
        task_id, version = _make_task(session_factory)
        self._register(session_factory, task_id, version)

        # 第 1 次调用（候选选择）在超期时点，第 2 次（收口复核）回拨到 TTL 内
        clock = MutableClock(FIXED_NOW + TTL + timedelta(hours=1), FIXED_NOW + timedelta(hours=1))
        outcome = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=clock
        ).sweep_expired()

        assert outcome == SweepOutcome(selected=1, deleted=1)
        assert _rows_by_file_name(session_factory, task_id) == {"材料.txt": ("deleted", None)}

    def test_terminal_rows_skipped_by_sweep(self, session_factory):
        """终态行不参与扫描：已 deleted 的行零触碰，仅 pending 超期行被收口。"""
        swept_id, swept_version = _make_task(session_factory, login_suffix="1")
        done_id, done_version = _make_task(session_factory, login_suffix="2")
        self._register(session_factory, swept_id, swept_version)
        self._register(session_factory, done_id, done_version)
        after_expiry = FIXED_NOW + TTL + timedelta(hours=1)

        # done 任务先行终态清理（行 deleted）
        TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: FIXED_NOW
        ).cleanup_task(done_id)

        outcome = TemporaryFileService(
            session_factory, file_store=RecordingStore(), now_fn=lambda: after_expiry
        ).sweep_expired()

        assert outcome == SweepOutcome(selected=1, expired=1)
        assert _rows_by_file_name(session_factory, done_id) == {"材料.txt": ("deleted", None)}
        assert _rows_by_file_name(session_factory, swept_id) == {"材料.txt": ("expired", None)}


class TestStartupHookOrder:
    """启动钩子顺序（契约核对第 4 条）：恢复钩子先于过期扫描，TESTING 同口径跳过。"""

    def test_testing_config_skips_both_hooks(self, mysql_test_config, monkeypatch):
        """TestConfig（TESTING=True、无显式开关）：恢复与扫描均不执行。"""
        calls: list[str] = []
        monkeypatch.setattr(
            app_module, "recover_interrupted_generations", lambda url: calls.append("recover") or 0
        )
        monkeypatch.setattr(
            app_module,
            "sweep_expired",
            lambda url, *, file_store: calls.append("sweep") or SweepOutcome(),
        )
        create_app(mysql_test_config)
        assert calls == []

    def test_recovery_hook_runs_before_sweep(self, mysql_test_config, monkeypatch):
        """显式开关启用：任务恢复钩子先于临时文件过期扫描（顺序冻结）。"""
        calls: list[str] = []
        monkeypatch.setattr(
            app_module, "recover_interrupted_generations", lambda url: calls.append("recover") or 0
        )
        monkeypatch.setattr(
            app_module,
            "sweep_expired",
            lambda url, *, file_store: calls.append("sweep") or SweepOutcome(),
        )
        config = mysql_test_config
        config.RUN_STARTUP_GENERATION_RECOVERY = True
        create_app(config)
        assert calls == ["recover", "sweep"]

    def test_sweep_failure_does_not_block_startup(self, mysql_test_config, monkeypatch, caplog):
        """尽力而为：扫描自身抛错只记警告不阻断启动（create_app 正常返回）。"""

        def _boom(url, *, file_store):
            raise RuntimeError("扫描注入失败")

        monkeypatch.setattr(app_module, "recover_interrupted_generations", lambda url: 0)
        monkeypatch.setattr(app_module, "sweep_expired", _boom)
        config = mysql_test_config
        config.RUN_STARTUP_GENERATION_RECOVERY = True
        with caplog.at_level(logging.WARNING):
            application = create_app(config)
        assert application is not None
        assert any("启动扫描过期临时文件失败" in record.message for record in caplog.records)


class TestFailureRetentionSemantics:
    """失败路径暂存留存语义（阶段 8 步骤 4 盘点结论）。

    generate/analyze 执行段失败立即落终态 failed 并收口清理：失败重试经任务
    重建（restart_version 新 Analysis Version 重新上传）不消费旧暂存；analyzed
    暂停（阶段 6.5 裁决）与字段草稿（材料过境）均不依赖暂存——不存在
    "非终态失败暂停需保留暂存"的场景，台账行在清理点如实流转。
    """

    def test_failed_generation_cleans_ledger_and_staging(
        self, session_factory, tmp_path, execution
    ):
        # 独立用户 + 经 TaskService 创建的 generate 任务（完整生产链路形态）
        user = UserAccountRepository(session_factory).create(
            login_name="tmpfile-fail-user", password_hash="hashed-placeholder"
        )
        descriptor = MockProvider().descriptor()
        runtime = ProviderRuntime(
            binding=ProviderBinding(
                provider_id=descriptor.provider_id,
                model_id=descriptor.model_id,
                adapter_version=descriptor.adapter_version,
                capability_version=descriptor.capability_version,
            ),
            capabilities=descriptor.capabilities,
        )
        store = TaskFileStore(tmp_path / "task-files")
        failing = FailingGenerationRunner(
            EasyFillError(CODE_PROVIDER_TIMEOUT, "生成超时", status_code=504, retryable=True)
        )
        service = TaskService(
            session_factory, file_store=store, runner=failing, execution=execution
        )

        created = service.create_task(
            user.id,
            client_task_id="client-fail",
            task_type="generate",
            file_set_hash=FILE_SET_HASH,
            prompt=PROMPT,
            runtime=runtime,
        )
        task_id = created["task_id"]
        service.upload_files(
            user.id,
            task_id,
            uploads=[("材料.txt", "text/plain", "正文".encode())],
            runtime=runtime,
        )
        accepted = service.trigger_generation(
            user.id, task_id, prompt=PROMPT, request_id="req-unit"
        )
        assert accepted["status"] == "generating"
        terminal = execution.wait_for_terminal(task_id, timeout=10)
        assert terminal is not None and terminal.event == "error"

        # 失败收口三断言：任务 failed、台账行 deleted、物理暂存清空
        task = RemoteTaskRepository(session_factory).find_by_id(task_id)
        assert task is not None and task.status == "failed"
        assert set(_rows_by_file_name(session_factory, task_id).values()) == {("deleted", None)}
        assert store.load(task_id) == []


class TestReviewHardening:
    """审查 R1/R2/R3 加固用例（阶段 8 修复轮，2026-09-08）。"""

    def test_r1_conditional_update_never_overwrites_terminal(self, session_factory):
        """R1：条件 UPDATE 落空返回 False——终态行不被过期源态条件覆盖。"""
        repo = ProviderTemporaryFileRepository(session_factory)
        task_id, version = _make_task(session_factory)
        row = repo.register(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            provider_file_id="f#abc",
            content_hash="a" * 64,
            expires_at=datetime(2026, 9, 8, 12, 0, 0),
        )
        assert repo.transition_cleanup_status(
            row.id, cleanup_status="deleted", allowed_sources=("pending",)
        )
        # 模拟并发窗口：读侧看到 pending、写侧行已终态——源态条件 UPDATE 落空
        assert (
            repo.transition_cleanup_status(
                row.id, cleanup_status="failed", allowed_sources=("pending",)
            )
            is False
        )
        with session_factory() as session:
            fresh = session.get(
                __import__(
                    "src.persistence.models", fromlist=["ProviderTemporaryFile"]
                ).ProviderTemporaryFile,
                row.id,
            )
            assert fresh.cleanup_status == "deleted", "终态不回退不变量在数据库层闭合"

    def test_r2_duplicate_register_converges_to_reuse(self, session_factory):
        """R2：同一三元组二次登记按复用语义收敛（不抛 IntegrityError）。"""
        repo = ProviderTemporaryFileRepository(session_factory)
        task_id, version = _make_task(session_factory, login_suffix="r2")
        common = dict(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            provider_file_id="dup#key",
            content_hash="b" * 64,
            expires_at=datetime(2026, 9, 8, 13, 0, 0),
        )
        first = repo.register(**common)
        second = repo.register(**common)
        assert second.id == first.id, "冲突命中返回首写方行"
        assert repo.list_by_task(task_id)[0].provider_file_id == "dup#key"

    def test_r3_cleanup_collects_straggler_rows_registered_after_snapshot(
        self, session_factory, monkeypatch
    ):
        """R3 兜底复查：快照后并发达成的登记行在本次清理内一并收口。"""
        task_id, version = _make_task(session_factory, login_suffix="r3")
        service = TemporaryFileService(
            session_factory, file_store=RecordingStore(failures_at=set())
        )
        repo = service._repository
        row_a = repo.register(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            provider_file_id="a#snap",
            content_hash="c" * 64,
            expires_at=datetime(2026, 9, 8, 14, 0, 0),
        )
        repo.register(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            provider_file_id="b#late",
            content_hash="d" * 64,
            expires_at=datetime(2026, 9, 8, 14, 0, 0),
        )
        # 第一次快照只见 A；第二次（兜底复查）看到 A(已删) + 迟到的 B
        real_list = repo.list_by_task

        def staged_list(task_id_arg, **kwargs):
            nonlocal staged_first
            rows = real_list(task_id_arg, **kwargs)
            if staged_first:
                staged_first = False
                return [row for row in rows if row.id == row_a.id]
            return rows

        staged_first = True
        monkeypatch.setattr(service._repository, "list_by_task", staged_list)
        outcome = service.cleanup_task(task_id)
        assert outcome.deleted == 2, "迟到行在兜底复查中一并收口 deleted"
        monkeypatch.undo()
        statuses = {row.provider_file_id: row.cleanup_status for row in real_list(task_id)}
        assert statuses["a#snap"] == "deleted"
        assert statuses["b#late"] == "deleted"

    def test_r3_terminal_task_late_registration_skipped_and_store_cleaned(self, session_factory):
        """R3 迟到登记门：终态任务的上传登记零行落库且物理暂存被清理。"""
        task_id, version = _make_task(session_factory, login_suffix="r3b")
        store = RecordingStore(failures_at=set())
        service = TemporaryFileService(session_factory, file_store=store)
        # 任务置 cancelled（终态）：迟到上传按门跳过登记
        RemoteTaskRepository(session_factory).update_status(task_id, status="cancelled")
        registered = service.register_task_files(
            remote_task_id=task_id,
            analysis_version=version,
            provider_id="mock",
            files=[StagedFileEntry(file_name="材料.txt", content_hash="e" * 64)],
        )
        assert registered == 0
        assert service._repository.list_by_task(task_id) == []
        assert task_id in store.calls, "迟到上传写入的物理暂存一并清理"
