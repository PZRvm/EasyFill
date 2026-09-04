"""task_service 单元测试：创建幂等、文件暂存、容量流转、生成编排与守卫。

不依赖 Flask 应用上下文：service 依赖全部显式注入（每用例独立 MySQL schema
的会话工厂、TaskFileStore 指向 tmp_path、FakeGenerationRunner）；ProviderRuntime
走真实解析链（空 schema 无激活行 → Mock 兜底口径）。

安全断言约定（计划步骤 4 验收）：
- 提示词原文不出现在任何表行（remote_task 全列扫描负向断言）；
- 暂存磁盘目录只含 <task_id>/<序号>.bin，不出现用户文件名与路径成分；
- 全链路后模型元数据表集合仍为 7 张 MVP 表（零结构变更守卫）。
"""

import hashlib
import json
from collections.abc import Iterator
from pathlib import Path

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from src.api.tasks.service import task_service as svc
from src.api.tasks.service.task_service import (
    CapacityCapability,
    GenerationContext,
    GenerationOutput,
    ProviderRuntime,
    TaskFileStore,
    TaskService,
    build_artifact_meta,
    hash_prompt,
)
from src.errors import (
    CODE_CONTEXT_CAPACITY_EXCEEDED,
    CODE_FILE_UNREADABLE,
    CODE_FILE_UNSUPPORTED,
    CODE_FORBIDDEN,
    CODE_INVALID_REQUEST,
    CODE_PROVIDER_INVALID_OUTPUT,
    CODE_PROVIDER_TIMEOUT,
    CODE_TASK_INVALID_STATE,
    CODE_TASK_NOT_FOUND,
    EasyFillError,
)
from src.persistence.db import create_database_engine, create_session_factory
from src.persistence.models import MVP_TABLE_NAMES, ModelBase, RemoteTask
from src.persistence.repositories import UserAccountRepository

# 固定测试输入（非任何真实数据）
FILE_SET_HASH = "a" * 64
FILE_SET_HASH_ALT = "b" * 64
PROMPT = "请基于来源材料生成一份奖学金申请说明"
PROMPT_ALT = "请基于来源材料生成一份实习报告"
CLIENT_TASK_ID = "client-task-0001"


class FakeGenerationRunner:
    """测试注入的生成执行器：记录调用上下文，可注入失败与非法产物。"""

    def __init__(
        self,
        *,
        markdown: str = "# 生成结果\n\n确定性测试产物。",
        fail_with: EasyFillError | None = None,
        bad_meta: bool = False,
    ) -> None:
        self._markdown = markdown
        self._fail_with = fail_with
        self._bad_meta = bad_meta
        self.contexts: list[GenerationContext] = []
        self.adapted_names: list[list[str]] = []

    def run(self, context: GenerationContext, adapted_files) -> GenerationOutput:
        self.contexts.append(context)
        self.adapted_names.append([file.file_name for file in adapted_files])
        if self._fail_with is not None:
            raise self._fail_with
        meta = build_artifact_meta(self._markdown)
        if self._bad_meta:
            # 构造与正文不一致的元数据：验证服务层一致性复核归一 502
            meta = meta.model_copy(update={"character_count": meta.character_count + 1})
        return GenerationOutput(markdown=self._markdown, artifact_meta=meta)


def _txt(name: str, text: str) -> tuple[str, str, bytes]:
    """构造 text/plain 上传三元组 (file_name, mime, bytes)。"""
    return (name, "text/plain", text.encode("utf-8"))


@pytest.fixture
def session_factory(mysql_schema: str) -> Iterator[sessionmaker[Session]]:
    """每用例独立 MySQL schema（create_all 建全部 MVP 表），用例结束释放连接池。"""
    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    factory = create_session_factory(engine)
    yield factory
    engine.dispose()


@pytest.fixture
def file_store(tmp_path: Path) -> TaskFileStore:
    """磁盘兜底指向测试临时目录：绝不触碰 backend/data/。"""
    return TaskFileStore(tmp_path / "task-files")


@pytest.fixture
def runtime(mysql_schema: str) -> ProviderRuntime:
    """真实解析链的 Mock 兜底口径：空 schema（未建表）无激活行 → Mock Provider。

    未建表时 Registry 读取按 SQLAlchemyError 归一为"未配置"，与部署空库的
    兜底语义一致（原 SQLite 时代指向不存在的库文件路径，MySQL 版指向空 schema）。
    """
    return svc.resolve_provider_runtime(mysql_schema)


def test_resolve_runtime_with_active_provider_row(mysql_schema: str) -> None:
    """回归（波次 5 检查点修复）：存在激活 Provider 行时解析不得抛 AttributeError。

    E2E 真实链路曾因在 ProviderCapabilities 上误调用 Descriptor 专属方法
    is_capability_finalized() 而 500——空库路径测不到该分支，本用例先经
    Registry 真实激活 Mock 再走 resolve_provider_runtime 全链。
    """
    from src.agent.providers.mock import MockProvider
    from src.agent.providers.registry import ProviderRegistry, build_default_providers
    from src.config import DevConfig

    engine = create_database_engine(mysql_schema)
    ModelBase.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, class_=Session, expire_on_commit=False)

    config = DevConfig()
    registry = ProviderRegistry(factory, config=config, providers=build_default_providers(config))
    registry.activate(str(MockProvider().descriptor().provider_id), operator="regression")

    # resolve 走 provider.service 的进程级缓存工厂（按 DSN 键控），与生产路径同源
    resolved = svc.resolve_provider_runtime(mysql_schema)
    assert resolved.binding.provider_id == "mock"
    assert resolved.capabilities.max_context > 0
    assert resolved.capabilities.max_output > 0
    engine.dispose()


@pytest.fixture
def service(
    session_factory: sessionmaker[Session],
    file_store: TaskFileStore,
) -> TaskService:
    """被测服务：默认无 runner 注入（generate 用例自行构造带 Fake 的实例）。"""
    return TaskService(session_factory, file_store=file_store)


def _create_user(factory: sessionmaker[Session], login_name: str = "alice") -> str:
    """建一个真实用户行（remote_task 外键守卫需要）。"""
    return UserAccountRepository(factory).create(login_name=login_name, password_hash="hashed").id


def _created(service: TaskService, user_id: str, **overrides) -> dict:
    """创建生成任务的便捷封装（默认带提示词）。"""
    params = {
        "client_task_id": CLIENT_TASK_ID,
        "task_type": "generate",
        "file_set_hash": FILE_SET_HASH,
        "prompt": PROMPT,
        "runtime": None,
    }
    params.update(overrides)
    runtime = params.pop("runtime")
    return service.create_task(user_id, **params, runtime=runtime)


def _user(service: TaskService, login_name: str = "alice") -> str:
    """经被测服务共享的同一临时库创建用户行（remote_task 外键守卫需要）。"""
    return _create_user(service._tasks._session_factory, login_name)


def _dump_remote_tasks(factory: sessionmaker[Session]) -> str:
    """remote_task 全部行的全列序列化（负向断言的扫描面）。"""
    with factory() as session:
        rows = session.scalars(select(RemoteTask)).all()
        payload = [
            {column: getattr(row, column) for column in row.__table__.columns.keys()}
            for row in rows
        ]
    return json.dumps(payload, ensure_ascii=False, default=str)


# ============================================================================
# 提示词指纹
# ============================================================================


class TestPromptHashing:
    def test_hash_is_trimmed_sha256_hex(self):
        expected = hashlib.sha256(PROMPT.encode("utf-8")).hexdigest()
        # 首尾空白差异不构成新指纹（trim 口径与创建/generate 共用）
        assert hash_prompt(PROMPT) == expected
        assert hash_prompt(f"  \n{PROMPT}\t ") == expected

    def test_hash_is_64_hex_chars(self):
        digest = hash_prompt(PROMPT)
        assert len(digest) == 64
        int(digest, 16)  # 纯 hex 校验（非 hex 会抛 ValueError）


# ============================================================================
# TaskFileStore
# ============================================================================


class TestTaskFileStore:
    def test_store_and_load_roundtrip_preserves_order(self, file_store: TaskFileStore):
        first = _txt("a.txt", "第一份")
        second = _txt("b.txt", "第二份")

        file_store.store("task-1", [first, second])
        loaded = file_store.load("task-1")

        assert [(f.file_name, f.mime_type, f.content) for f in loaded] == [first, second]

    def test_store_replaces_previous_batch(self, file_store: TaskFileStore):
        file_store.store("task-1", [_txt("old.txt", "旧批次")])
        replacement = [_txt("new.txt", "新批次")]

        file_store.store("task-1", replacement)

        assert [f.file_name for f in file_store.load("task-1")] == ["new.txt"]

    def test_remove_clears_memory_and_disk(self, file_store: TaskFileStore, tmp_path: Path):
        # 预算压到 1 字节：强制全部文件下沉磁盘，验证 remove 连磁盘一起清
        store = TaskFileStore(tmp_path / "tiny", memory_budget_bytes=1)
        store.store("task-1", [_txt("a.txt", "内容")])
        assert (tmp_path / "tiny" / "task-1").exists()

        store.remove("task-1")

        assert store.load("task-1") == []
        assert not (tmp_path / "tiny" / "task-1").exists()

    def test_disk_fallback_keeps_user_file_name_out_of_disk(
        self, file_store: TaskFileStore, tmp_path: Path
    ):
        # 内存预算 1 字节：文件必然下沉磁盘；磁盘只允许 <task_id>/<序号>.bin
        store = TaskFileStore(tmp_path / "fallback", memory_budget_bytes=1)
        store.store("0b1b2c3d-0000-4000-8000-000000000001", [_txt("机密材料.txt", "内容")])

        task_dir = tmp_path / "fallback" / "0b1b2c3d-0000-4000-8000-000000000001"
        disk_names = [path.name for path in task_dir.iterdir()]
        assert disk_names == ["000000.bin"]  # 纯序号命名，无用户文件名
        # 读回仍能恢复原文件名与字节（元数据常驻内存）
        loaded = store.load("0b1b2c3d-0000-4000-8000-000000000001")
        assert loaded[0].file_name == "机密材料.txt"
        assert loaded[0].content == "内容".encode()

    def test_load_missing_task_returns_empty(self, file_store: TaskFileStore):
        assert file_store.load("no-such-task") == []

    @pytest.mark.parametrize("bad_id", ["../escape", "a/b", "", "带空格 id", "."])
    def test_invalid_task_id_rejected(self, file_store: TaskFileStore, bad_id: str):
        # task_id 白名单：磁盘目录名只允许 UUID 形字符，杜绝路径注入
        with pytest.raises(ValueError):
            file_store.store(bad_id, [_txt("a.txt", "内容")])

    def test_clear_wipes_all_tasks(self, file_store: TaskFileStore):
        file_store.store("task-1", [_txt("a.txt", "内容")])
        file_store.clear()
        assert file_store.load("task-1") == []


# ============================================================================
# 创建：类型校验 / 幂等 / 重跑版本
# ============================================================================


class TestCreateTask:
    def test_generate_without_prompt_rejected(self, service, runtime):
        user_id = _user(service)

        with pytest.raises(EasyFillError) as exc_info:
            _created(service, user_id, prompt=None, runtime=runtime)

        error = exc_info.value
        assert error.code == CODE_INVALID_REQUEST
        assert error.status_code == 400
        assert error.details == {"reason": "prompt_required"}

    @pytest.mark.parametrize("blank", ["", "   ", "\n\t "])
    def test_generate_with_whitespace_prompt_rejected(self, service, runtime, blank: str):
        user_id = _user(service)

        with pytest.raises(EasyFillError) as exc_info:
            _created(service, user_id, prompt=blank, runtime=runtime)

        assert exc_info.value.code == CODE_INVALID_REQUEST
        assert exc_info.value.details == {"reason": "prompt_required"}

    def test_create_generate_task_persists_hash_not_plaintext(
        self, service, runtime, session_factory
    ):
        user_id = _create_user(session_factory)

        payload = _created(service, user_id, runtime=runtime)

        assert payload["status"] == "created"
        assert payload["task_type"] == "generate"
        assert payload["analysis_version"] == 1
        assert payload["idempotent"] is False
        assert payload["prompt_hash"] == hash_prompt(PROMPT)
        # 负向断言：全部表行的全列序列化中不出现提示词原文
        assert PROMPT not in _dump_remote_tasks(session_factory)

    def test_create_form_fill_without_prompt_has_null_hash(self, service, runtime):
        user_id = _user(service)

        payload = service.create_task(
            user_id,
            client_task_id=CLIENT_TASK_ID,
            task_type="form_fill",
            file_set_hash=FILE_SET_HASH,
            prompt=None,
            runtime=runtime,
        )

        assert payload["task_type"] == "form_fill"
        assert payload["prompt_hash"] is None

    def test_same_fingerprint_retry_is_idempotent(self, service, runtime, session_factory):
        user_id = _create_user(session_factory)

        first = _created(service, user_id, runtime=runtime)
        second = _created(service, user_id, runtime=runtime)

        # 幂等命中：同任务同版本，不新建行
        assert second["task_id"] == first["task_id"]
        assert second["analysis_version"] == 1
        assert second["idempotent"] is True
        with session_factory() as session:
            assert len(session.scalars(select(RemoteTask)).all()) == 1

    def test_changed_fingerprint_reopens_new_version(self, service, runtime, session_factory):
        user_id = _create_user(session_factory)
        first = _created(service, user_id, runtime=runtime)

        # 改提示词（指纹变化）→ 同一任务行重开 v2，状态回 created
        second = _created(service, user_id, prompt=PROMPT_ALT, runtime=runtime)

        assert second["task_id"] == first["task_id"]
        assert second["analysis_version"] == 2
        assert second["idempotent"] is False
        assert second["prompt_hash"] == hash_prompt(PROMPT_ALT)
        with session_factory() as session:
            rows = session.scalars(select(RemoteTask)).all()
            assert len(rows) == 1
            assert rows[0].analysis_version == 2
            assert rows[0].status == "created"

    def test_version_reopen_clears_stale_files(self, service, runtime, file_store):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        file_store.store(task_id, [_txt("old.txt", "旧版本文件")])

        _created(service, user_id, file_set_hash=FILE_SET_HASH_ALT, runtime=runtime)

        # 旧版本暂存文件与新指纹不再对应，重开时立即清空
        assert file_store.load(task_id) == []

    def test_different_client_task_is_separate_row(self, service, runtime, session_factory):
        user_id = _create_user(session_factory)
        _created(service, user_id, runtime=runtime)

        other = _created(service, user_id, client_task_id="client-task-0002", runtime=runtime)

        assert other["idempotent"] is False
        with session_factory() as session:
            assert len(session.scalars(select(RemoteTask)).all()) == 2


# ============================================================================
# 上传：整批校验与原子性
# ============================================================================


class TestUploadFiles:
    def test_upload_happy_path_transitions_to_files_received(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]

        payload = service.upload_files(
            user_id,
            task_id,
            uploads=[_txt("a.txt", "第一份"), _txt("b.txt", "第二份")],
            runtime=runtime,
        )

        assert payload["status"] == "files_received"
        assert payload["file_count"] == 2
        first, second = payload["files"]
        assert first["file_name"] == "a.txt"
        assert first["mime_type"] == "text/plain"
        assert first["size_bytes"] == len("第一份".encode())
        assert first["content_hash"] == hashlib.sha256("第一份".encode()).hexdigest()
        assert second["file_name"] == "b.txt"

    def test_empty_batch_rejected_as_invalid_request(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]

        with pytest.raises(EasyFillError) as exc_info:
            service.upload_files(user_id, task_id, uploads=[], runtime=runtime)

        assert exc_info.value.code == CODE_INVALID_REQUEST
        assert exc_info.value.details == {"reason": "files_required"}

    def test_unsupported_mime_rejected_and_state_unchanged(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]

        with pytest.raises(EasyFillError) as exc_info:
            service.upload_files(
                user_id,
                task_id,
                uploads=[_txt("a.txt", "正常"), ("evil.exe", "application/x-msdownload", b"MZ...")],
                runtime=runtime,
            )

        error = exc_info.value
        assert error.code == CODE_FILE_UNSUPPORTED
        assert error.status_code == 400
        assert error.details == {"file_name": "evil.exe"}
        # 整批原子：任一失败 → 状态不变、批次不留存
        assert service.get_status(user_id, task_id)["status"] == "created"

    def test_file_count_exceeded_rejected(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        # 能力声明收紧为单批 2 份
        strict = ProviderRuntime(
            binding=runtime.binding,
            capabilities=runtime.capabilities.model_copy(update={"max_files_per_request": 2}),
            capacity=runtime.capacity,
        )

        with pytest.raises(EasyFillError) as exc_info:
            service.upload_files(
                user_id,
                task_id,
                uploads=[_txt(f"f{i}.txt", str(i)) for i in range(3)],
                runtime=strict,
            )

        assert exc_info.value.code == CODE_FILE_UNSUPPORTED
        assert exc_info.value.details == {
            "reason": "file_count_exceeded",
            "max_files": 2,
            "file_count": 3,
        }

    def test_single_file_size_exceeded_rejected(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        strict = ProviderRuntime(
            binding=runtime.binding,
            capabilities=runtime.capabilities.model_copy(update={"max_file_bytes": 8}),
            capacity=runtime.capacity,
        )

        with pytest.raises(EasyFillError) as exc_info:
            service.upload_files(
                user_id, task_id, uploads=[_txt("big.txt", "超过八字节的内容")], runtime=strict
            )

        error = exc_info.value
        assert error.code == CODE_FILE_UNSUPPORTED
        assert error.details["file_name"] == "big.txt"
        assert error.details["max_file_bytes"] == 8

    def test_total_batch_size_exceeded_rejected(self, service, runtime, monkeypatch):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        # 服务端累计防线压到 16 字节（仅本用例内生效）
        monkeypatch.setattr(svc, "TASK_UPLOAD_TOTAL_MAX_BYTES", 16)

        with pytest.raises(EasyFillError) as exc_info:
            service.upload_files(
                user_id,
                task_id,
                uploads=[_txt("a.txt", "十个字节十个字节"), _txt("b.txt", "再来十个字节来")],
                runtime=runtime,
            )

        error = exc_info.value
        assert error.code == CODE_FILE_UNSUPPORTED
        assert error.details["reason"] == "total_size_exceeded"
        assert error.details["max_total_bytes"] == 16

    def test_empty_file_rejected_as_unreadable(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]

        with pytest.raises(EasyFillError) as exc_info:
            service.upload_files(
                user_id, task_id, uploads=[("empty.txt", "text/plain", b"")], runtime=runtime
            )

        error = exc_info.value
        assert error.code == CODE_FILE_UNREADABLE
        assert error.details == {"file_name": "empty.txt"}

    def test_upload_after_cancel_rejected_by_state_machine(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.cancel_task(user_id, task_id)

        with pytest.raises(EasyFillError) as exc_info:
            service.upload_files(user_id, task_id, uploads=[_txt("a.txt", "内容")], runtime=runtime)

        assert exc_info.value.code == CODE_TASK_INVALID_STATE
        assert exc_info.value.status_code == 409

    def test_reupload_from_capacity_checked_allowed(self, service, runtime):
        # 容量失败后调整材料的恢复路径：capacity_checked → files_received
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.upload_files(user_id, task_id, uploads=[_txt("a.txt", "内容")], runtime=runtime)
        service.check_capacity(user_id, task_id, runtime=runtime)

        payload = service.upload_files(
            user_id, task_id, uploads=[_txt("a.txt", "替换后的较短内容")], runtime=runtime
        )

        assert payload["status"] == "files_received"


# ============================================================================
# 容量复核
# ============================================================================


class TestCheckCapacity:
    def test_capacity_pass_transitions_and_returns_budget(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.upload_files(user_id, task_id, uploads=[_txt("a.txt", "内容")], runtime=runtime)

        budget = service.check_capacity(user_id, task_id, runtime=runtime)

        assert budget["passed"] is True
        assert budget["file_count"] == 1
        assert budget["files"][0]["file_name"] == "a.txt"
        status = service.get_status(user_id, task_id)
        assert status["status"] == "capacity_checked"
        assert status["error_code"] is None

    def test_capacity_exceeded_stops_at_failed_capacity_state(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.upload_files(
            user_id, task_id, uploads=[_txt("big.txt", "很长" * 400)], runtime=runtime
        )
        # 能力收紧到必然超限：上限 10 / 预留输出 4 / 余量 2
        tiny = ProviderRuntime(
            binding=runtime.binding,
            capabilities=runtime.capabilities,
            capacity=CapacityCapability(max_context=10, max_output=4, safety_margin=2),
        )

        with pytest.raises(EasyFillError) as exc_info:
            service.check_capacity(user_id, task_id, runtime=tiny)

        error = exc_info.value
        assert error.code == CODE_CONTEXT_CAPACITY_EXCEEDED
        assert error.status_code == 422
        assert error.retryable is False
        # 422 details 全部为数字键（不含文件名与正文）
        assert set(error.details) == {
            "file_count",
            "total_input_tokens",
            "reserved_output_tokens",
            "safety_margin_tokens",
            "total_required_tokens",
            "context_limit_tokens",
            "remaining_tokens",
            "exceeded_tokens",
        }
        assert all(isinstance(value, int) for value in error.details.values())
        # 任务停 capacity_checked 失败态，错误码落库
        status = service.get_status(user_id, task_id)
        assert status["status"] == "capacity_checked"
        assert status["error_code"] == CODE_CONTEXT_CAPACITY_EXCEEDED

    def test_capacity_from_created_rejected_by_state_machine(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]

        with pytest.raises(EasyFillError) as exc_info:
            service.check_capacity(user_id, task_id, runtime=runtime)

        assert exc_info.value.code == CODE_TASK_INVALID_STATE

    def test_adapt_failure_keeps_files_received(self, service, runtime):
        # 纯空白文本：MIME 合法但适配产出为空 → FILE_UNREADABLE，状态不动
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.upload_files(
            user_id, task_id, uploads=[("blank.txt", "text/plain", b"   \n\t ")], runtime=runtime
        )

        with pytest.raises(EasyFillError) as exc_info:
            service.check_capacity(user_id, task_id, runtime=runtime)

        assert exc_info.value.code == CODE_FILE_UNREADABLE
        assert exc_info.value.details == {"file_name": "blank.txt"}
        assert service.get_status(user_id, task_id)["status"] == "files_received"


# ============================================================================
# 生成触发
# ============================================================================


class TestTriggerGeneration:
    @staticmethod
    def _prepared(service: TaskService, runtime: ProviderRuntime, user_id: str) -> str:
        """生成前置链路：创建 → 上传 → 容量通过，返回任务 ID（供跨类复用）。"""
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.upload_files(user_id, task_id, uploads=[_txt("a.txt", "材料内容")], runtime=runtime)
        service.check_capacity(user_id, task_id, runtime=runtime)
        return task_id

    def test_generate_happy_path_returns_markdown(self, session_factory, file_store, runtime):
        user_id = _create_user(session_factory)
        runner = FakeGenerationRunner()
        service = TaskService(session_factory, file_store=file_store, runner=runner)
        task_id = self._prepared(service, runtime, user_id)

        payload = service.trigger_generation(
            user_id, task_id, prompt=PROMPT, request_id="req_unit_test"
        )

        assert payload["status"] == "completed"
        assert payload["analysis_version"] == 1
        assert payload["markdown"] == runner._markdown
        expected_hash = hashlib.sha256(payload["markdown"].encode("utf-8")).hexdigest()
        assert payload["artifact_meta"]["content_hash"] == expected_hash
        # 执行器收到了任务上下文与适配产物（提示词原文只在请求栈内传递）
        context = runner.contexts[0]
        assert context.prompt == PROMPT
        assert context.task_id == task_id
        assert context.analysis_version == 1
        assert runner.adapted_names == [["a.txt"]]
        # 生成完成：状态落库、暂存清空
        assert service.get_status(user_id, task_id)["status"] == "completed"
        assert file_store.load(task_id) == []
        # 负向断言：全列扫描无提示词原文
        assert PROMPT not in _dump_remote_tasks(session_factory)

    def test_generate_for_form_fill_task_rejected(self, service, runtime):
        user_id = _user(service)
        task_id = service.create_task(
            user_id,
            client_task_id=CLIENT_TASK_ID,
            task_type="form_fill",
            file_set_hash=FILE_SET_HASH,
            prompt=None,
            runtime=runtime,
        )["task_id"]
        service.upload_files(user_id, task_id, uploads=[_txt("a.txt", "内容")], runtime=runtime)
        service.check_capacity(user_id, task_id, runtime=runtime)

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt="任意提示词", request_id="r")

        error = exc_info.value
        assert error.code == CODE_TASK_INVALID_STATE
        assert error.status_code == 409

    @pytest.mark.parametrize("blank", ["", "   "])
    def test_generate_blank_prompt_rejected(self, service, runtime, blank: str):
        user_id = _user(service)
        task_id = self._prepared(service, runtime, user_id)

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=blank, request_id="r")

        assert exc_info.value.code == CODE_INVALID_REQUEST
        assert exc_info.value.details == {"reason": "prompt_required"}

    def test_generate_prompt_mismatch_rejected(self, service, runtime):
        user_id = _user(service)
        task_id = self._prepared(service, runtime, user_id)

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=PROMPT_ALT, request_id="r")

        error = exc_info.value
        assert error.code == CODE_INVALID_REQUEST
        assert error.details == {"reason": "prompt_mismatch"}

    def test_generate_before_capacity_rejected_by_state_machine(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.upload_files(user_id, task_id, uploads=[_txt("a.txt", "内容")], runtime=runtime)

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        assert exc_info.value.code == CODE_TASK_INVALID_STATE

    def test_generate_blocked_after_capacity_failure(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        service.upload_files(
            user_id, task_id, uploads=[_txt("big.txt", "很长" * 400)], runtime=runtime
        )
        tiny = ProviderRuntime(
            binding=runtime.binding,
            capabilities=runtime.capabilities,
            capacity=CapacityCapability(max_context=10, max_output=4, safety_margin=2),
        )
        with pytest.raises(EasyFillError):
            service.check_capacity(user_id, task_id, runtime=tiny)

        # 容量失败态：模型调用前阻断（状态机 + error_code 双重守卫）
        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        assert exc_info.value.code == CODE_TASK_INVALID_STATE
        assert exc_info.value.status_code == 409

    def test_runner_failure_marks_task_failed(self, session_factory, file_store, runtime):
        user_id = _create_user(session_factory)
        timeout = EasyFillError(
            CODE_PROVIDER_TIMEOUT,
            "AI 服务响应超时，请重试同一输入集",
            status_code=504,
            retryable=True,
        )
        runner = FakeGenerationRunner(fail_with=timeout)
        service = TaskService(session_factory, file_store=file_store, runner=runner)
        task_id = self._prepared(service, runtime, user_id)

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        assert exc_info.value.code == CODE_PROVIDER_TIMEOUT
        status = service.get_status(user_id, task_id)
        assert status["status"] == "failed"
        assert status["error_code"] == CODE_PROVIDER_TIMEOUT

    @pytest.mark.parametrize("bad_output", ["empty", "bad_meta"])
    def test_invalid_runner_output_normalized(
        self, session_factory, file_store, runtime, bad_output
    ):
        user_id = _create_user(session_factory)
        runner = FakeGenerationRunner(
            markdown="   " if bad_output == "empty" else "# 正常产物",
            bad_meta=bad_output == "bad_meta",
        )
        service = TaskService(session_factory, file_store=file_store, runner=runner)
        task_id = self._prepared(service, runtime, user_id)

        with pytest.raises(EasyFillError) as exc_info:
            service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        error = exc_info.value
        assert error.code == CODE_PROVIDER_INVALID_OUTPUT
        assert error.status_code == 502
        status = service.get_status(user_id, task_id)
        assert status["status"] == "failed"
        assert status["error_code"] == CODE_PROVIDER_INVALID_OUTPUT


# ============================================================================
# 取消 / 状态 / 所有权
# ============================================================================


class TestCancelAndGuards:
    def test_cancel_from_created(self, service, runtime, file_store):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]
        file_store.store(task_id, [_txt("a.txt", "内容")])

        payload = service.cancel_task(user_id, task_id)

        assert payload == {"task_id": task_id, "status": "cancelled"}
        assert file_store.load(task_id) == []  # 取消即清暂存

    def test_cancel_completed_rejected(self, session_factory, file_store, runtime):
        user_id = _create_user(session_factory)
        runner = FakeGenerationRunner()
        service = TaskService(session_factory, file_store=file_store, runner=runner)
        task_id = TestTriggerGeneration._prepared(service, runtime, user_id)
        service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        with pytest.raises(EasyFillError) as exc_info:
            service.cancel_task(user_id, task_id)

        assert exc_info.value.code == CODE_TASK_INVALID_STATE
        assert exc_info.value.status_code == 409

    def test_cancel_is_idempotent(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]

        first = service.cancel_task(user_id, task_id)
        second = service.cancel_task(user_id, task_id)

        assert first == second == {"task_id": task_id, "status": "cancelled"}

    def test_foreign_task_forbidden(self, service, runtime):
        alice = _create_user(service._tasks._session_factory, "alice")
        bob = _user(service, "bob")
        task_id = _created(service, alice, runtime=runtime)["task_id"]

        with pytest.raises(EasyFillError) as exc_info:
            service.get_status(bob, task_id)

        error = exc_info.value
        assert error.code == CODE_FORBIDDEN
        assert error.status_code == 403

    def test_unknown_task_not_found(self, service):
        with pytest.raises(EasyFillError) as exc_info:
            service.get_status("u-unknown", "0b1b2c3d-0000-4000-8000-000000000099")

        error = exc_info.value
        assert error.code == CODE_TASK_NOT_FOUND
        assert error.status_code == 404

    def test_status_payload_is_sanitized_view(self, service, runtime):
        user_id = _user(service)
        task_id = _created(service, user_id, runtime=runtime)["task_id"]

        payload = service.get_status(user_id, task_id)

        assert set(payload) == {
            "task_id",
            "client_task_id",
            "status",
            "task_type",
            "analysis_version",
            "error_code",
            "prompt_hash",
            "file_set_hash",
            "provider_binding",
            "created_at",
            "updated_at",
        }
        # 脱敏：状态视图不含提示词原文
        assert PROMPT not in json.dumps(payload, ensure_ascii=False)


# ============================================================================
# 零结构变更守卫
# ============================================================================


class TestZeroSchemaChange:
    def test_full_flow_adds_no_tables(self, session_factory, file_store, runtime):
        # 全链路走完后模型元数据仍是 7 张 MVP 表：TaskFileStore 不落库（无 path 列）
        user_id = _create_user(session_factory)
        runner = FakeGenerationRunner()
        service = TaskService(session_factory, file_store=file_store, runner=runner)
        task_id = TestTriggerGeneration._prepared(service, runtime, user_id)
        service.trigger_generation(user_id, task_id, prompt=PROMPT, request_id="r")

        assert set(ModelBase.metadata.tables) == set(MVP_TABLE_NAMES)
        # remote_task 不存在任何 path 形态列（表边界负向断言）
        columns = set(ModelBase.metadata.tables["remote_task"].columns.keys())
        assert not any("path" in name for name in columns)
