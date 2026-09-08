"""服务端仓储层：7 张 MVP 表的最小读写面与事务边界。

分层定位（backend-structure.md §4 Persistence 层）：
- 只负责用户、远程任务、Provider 绑定、最小检查点与审计的读写；
- 不保存长期资料库、客户端绝对路径或完整敏感日志（由模型层测试守卫）。

阶段边界：
- 本阶段仓储无业务消费者——`/api/health` 只做 `SELECT 1` 连通探针，
  不经过本模块；接口形状为阶段 4 服务层（事务边界的真正归属方）预留，
  方法命名与各表职责一一对应（创建/查询/签发/撤销/登记/流转/追加）。

提交纪律（集成测试守卫）：
- 写操作一律经 `db.with_transaction` 助手提交，本模块不存在任何直接
  提交调用，保证异常路径半写不落库；
- 写方法支持传入外部已开启事务的 Session 以组合多表写入（阶段 4
  服务层的单事务多表模式），此时提交/回滚完全由调用方自己的
  `with_transaction` 决定，仓储不越权；
- `provider_activation_audit` 只追加：仓储不提供更新/删除方法。
"""

from collections.abc import Collection, Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.orm import Session, sessionmaker

from src.persistence.db import with_transaction
from src.persistence.models import (
    AuthSession,
    ProviderActivationAudit,
    ProviderConfig,
    ProviderTemporaryFile,
    RemoteTask,
    UserAccount,
    WorkflowCheckpoint,
    beijing_now,
    new_uuid,
)

# provider_temporary_file 清理状态值域（与模型列注释一致）
CLEANUP_STATUSES: frozenset[str] = frozenset({"pending", "deleted", "expired", "failed"})
# provider_activation_audit 操作类型值域（与模型列注释一致）
AUDIT_ACTIONS: frozenset[str] = frozenset({"verify", "activate", "rollback"})


class _Repository:
    """仓储公共基类：统一会话来源与提交纪律。

    构造时注入会话工厂（db.create_session_factory 产物）。写方法默认
    自开会话并经 with_transaction 提交；调用方传入外部 Session 时复用
    调用方事务，仓储在此路径只做数据操作，不提交、不回滚。
    """

    def __init__(self, session_factory: sessionmaker[Session]) -> None:
        self._session_factory = session_factory

    @contextmanager
    def _session_scope(self, session: Session | None, *, write: bool) -> Iterator[Session]:
        """取工作会话：外部传入则复用其事务；否则自开（写模式包事务助手）。"""
        if session is not None:
            yield session
            return
        with self._session_factory() as owned:
            if write:
                with with_transaction(owned):
                    yield owned
            else:
                yield owned


class UserAccountRepository(_Repository):
    """user_account 读写面：账户创建与按登录名查询（阶段 4 鉴权消费）。"""

    def create(
        self,
        *,
        login_name: str,
        password_hash: str,
        status: str = "active",
        session: Session | None = None,
    ) -> UserAccount:
        """创建用户账户；登录名唯一，重复创建由唯一约束拒绝（IntegrityError）。"""
        account = UserAccount(
            login_name=login_name,
            password_hash=password_hash,
            status=status,
        )
        with self._session_scope(session, write=True) as active_session:
            active_session.add(account)
            # flush 让应用层默认值（主键/时间戳）在事务内立即可读
            active_session.flush()
        return account

    def find_by_login_name(
        self, login_name: str, *, session: Session | None = None
    ) -> UserAccount | None:
        """按登录名查询账户；不存在返回 None。"""
        with self._session_scope(session, write=False) as active_session:
            return active_session.scalar(
                select(UserAccount).where(UserAccount.login_name == login_name)
            )


class AuthSessionRepository(_Repository):
    """auth_session 读写面：会话签发与撤销记录（明文 Token 绝不入库）。"""

    def issue(
        self,
        *,
        token_id: str,
        user_id: str,
        expires_at: datetime,
        session_version: int = 1,
        session: Session | None = None,
    ) -> AuthSession:
        """签发会话记录。

        token_id 是 Token 标识（如 JWT jti），不是 Token 本体；user_id
        必须已存在，否则被外键约束拒绝（IntegrityError）。
        """
        record = AuthSession(
            token_id=token_id,
            user_id=user_id,
            session_version=session_version,
            expires_at=expires_at,
        )
        with self._session_scope(session, write=True) as active_session:
            active_session.add(record)
            active_session.flush()
        return record

    def revoke(self, token_id: str, *, session: Session | None = None) -> bool:
        """撤销记录：为未撤销的会话补写 revoked_at；幂等。

        返回 False 表示 token_id 不存在；已撤销的会话重复撤销返回 True
        且不重复改写时间。
        """
        with self._session_scope(session, write=True) as active_session:
            record = active_session.get(AuthSession, token_id)
            if record is None:
                return False
            if record.revoked_at is None:
                record.revoked_at = beijing_now()
        return True


class RemoteTaskRepository(_Repository):
    """remote_task 读写面：任务创建、按用户/按 id 查询与状态流转。

    Provider Binding 四元组在创建时写入后即固定（模型注释约定），
    仓储刻意不提供绑定变更方法。

    阶段 5 步骤 4 增量（零结构变更，消费 0002 迁移既有列）：
    - ``create`` 增加 task_type / prompt_hash 参数（默认值向后兼容既有调用）；
    - ``find_by_id`` / ``find_by_client_task`` 支撑按 id 读取与创建幂等判定——
      所有权过滤（他人任务 FORBIDDEN / 不存在 NOT_FOUND）由服务层守卫，
      仓储保持通用读面；
    - ``update_status`` / ``restart_version`` 支撑状态机流转与"同一客户端任务
      指纹变化 → 新 Analysis Version"的重跑语义；状态方向合法性由服务层
      状态机（纯函数转移表）校验，仓储只负责写入。
    """

    def create(
        self,
        *,
        user_id: str,
        client_task_id: str,
        provider_id: str,
        model_id: str,
        adapter_version: str,
        capability_version: str,
        file_set_hash: str,
        analysis_version: int = 1,
        status: str = "created",
        task_type: str = "form_fill",
        prompt_hash: str | None = None,
        session: Session | None = None,
    ) -> RemoteTask:
        """创建远程任务；user_id 不存在时被外键约束拒绝。

        task_type / prompt_hash 消费 0002 迁移既有列；prompt_hash 只允许
        SHA-256 指纹（提示词原文绝不入库，由服务层保证）。
        """
        task = RemoteTask(
            user_id=user_id,
            client_task_id=client_task_id,
            status=status,
            analysis_version=analysis_version,
            task_type=task_type,
            prompt_hash=prompt_hash,
            provider_id=provider_id,
            model_id=model_id,
            adapter_version=adapter_version,
            capability_version=capability_version,
            file_set_hash=file_set_hash,
        )
        with self._session_scope(session, write=True) as active_session:
            active_session.add(task)
            active_session.flush()
        return task

    def list_by_user(self, user_id: str, *, session: Session | None = None) -> list[RemoteTask]:
        """按用户查询全部任务（所有权过滤的查询面），按创建时间升序返回。"""
        with self._session_scope(session, write=False) as active_session:
            return list(
                active_session.scalars(
                    select(RemoteTask)
                    .where(RemoteTask.user_id == user_id)
                    .order_by(RemoteTask.created_at, RemoteTask.id)
                )
            )

    def find_by_id(self, task_id: str, *, session: Session | None = None) -> RemoteTask | None:
        """按主键读取任务；不存在返回 None。

        不过滤 user_id——"他人任务 → FORBIDDEN / 不存在 → NOT_FOUND"的区分
        判定由服务层执行（两步：先查存在性、再比对 user_id）。
        """
        with self._session_scope(session, write=False) as active_session:
            return active_session.get(RemoteTask, task_id)

    def find_by_client_task(
        self,
        user_id: str,
        client_task_id: str,
        *,
        session: Session | None = None,
    ) -> RemoteTask | None:
        """按（用户，客户端任务）定位最近一条远程任务（幂等判定输入）。

        (user_id, client_task_id) 索引非唯一（模型注释约定允许重新绑定），
        这里取创建时间最新的一条作为幂等/重跑基准。
        """
        with self._session_scope(session, write=False) as active_session:
            return active_session.scalar(
                select(RemoteTask)
                .where(
                    RemoteTask.user_id == user_id,
                    RemoteTask.client_task_id == client_task_id,
                )
                .order_by(RemoteTask.created_at.desc(), RemoteTask.id.desc())
                .limit(1)
            )

    def update_status(
        self,
        task_id: str,
        *,
        status: str,
        error_code: str | None = None,
        session: Session | None = None,
    ) -> RemoteTask | None:
        """写入状态流转结果，并整体覆盖 error_code（None 即清除）。

        状态方向合法性由服务层状态机先行校验，本方法不做值域判断；
        任务不存在返回 None（调用方按 NOT_FOUND 归一）。
        """
        with self._session_scope(session, write=True) as active_session:
            task = active_session.get(RemoteTask, task_id)
            if task is None:
                return None
            task.status = status
            task.error_code = error_code
        return task

    def restart_version(
        self,
        task_id: str,
        *,
        file_set_hash: str,
        prompt_hash: str | None,
        analysis_version: int,
        provider_id: str,
        model_id: str,
        adapter_version: str,
        capability_version: str,
        session: Session | None = None,
    ) -> RemoteTask | None:
        """同一客户端任务的新 Analysis Version 起点（"重新提问"重跑语义）。

        输入指纹对（file_set_hash / prompt_hash）整体重写、状态回 created、
        error_code 清空；Provider Binding 按当前激活状态重新固定（新版本
        允许换绑到最新可用 Provider）。旧版本产物由客户端 task_artifact
        保留，服务端无版本历史行（零结构变更纪律）。
        """
        with self._session_scope(session, write=True) as active_session:
            task = active_session.get(RemoteTask, task_id)
            if task is None:
                return None
            task.file_set_hash = file_set_hash
            task.prompt_hash = prompt_hash
            task.analysis_version = analysis_version
            task.provider_id = provider_id
            task.model_id = model_id
            task.adapter_version = adapter_version
            task.capability_version = capability_version
            task.status = "created"
            task.error_code = None
        return task

    def fail_all_generating(
        self, *, error_code: str, session: Session | None = None
    ) -> list[RemoteTask]:
        """批量把遗留 generating 任务置 failed（服务重启恢复专用，SSE 批次步骤 6）。

        语义与边界：
        - 只命中 ``status = 'generating'`` 的行——进程崩溃/重启后执行线程已
          不存在，这些任务永远无法自行到达终态，恢复为 failed(GENERATION_
          INTERRUPTED) 后可经任务重建（restart_version）重跑全链路；
        - 状态值 "generating"/"failed" 是 task_service 状态机的冻结值域：
          本模块被 task_service 依赖（导入方向 task_service → repositories），
          不能反向 import 常量，故以字面量 + 注释锚定（与模型列注释同口径）；
        - ORM 逐行改属性、事务内一次提交（调用方自开 session 时由调用方事务
          决定提交）：不用裸 UPDATE 语句，保证返回的行对象携带恢复方补写
          检查点所需的全部字段（analysis_version / Binding 四元组）；
        - 不做状态机方向校验（恢复路径的当前值已由 WHERE 语义锁定为
          generating → failed，属状态机合法迁移），也不触碰其他状态的任务。
        """
        with self._session_scope(session, write=True) as active_session:
            interrupted = list(
                active_session.scalars(select(RemoteTask).where(RemoteTask.status == "generating"))
            )
            for task in interrupted:
                task.status = "failed"
                task.error_code = error_code
        return interrupted

    def fail_all_analyzing(
        self, *, error_code: str, session: Session | None = None
    ) -> list[RemoteTask]:
        """批量把遗留 analyzing 任务置 failed（服务重启恢复专用，阶段 6 步骤 8）。

        与 ``fail_all_generating`` 同语义：填表分析同样在进程内后台线程执行，
        进程消亡后遗留的 analyzing 行无法自行到达终态。调用方（启动恢复钩子）
        会对"该版本已有 analyzed 检查点"的行做二次纠正（改判 analyzed——
        决策已权威落库可恢复），其余补 failed@interrupted 检查点后可经任务
        重建重跑。状态字面量锚定口径与 fail_all_generating 相同（导入方向
        约束，不反向 import task_service 常量）。
        """
        with self._session_scope(session, write=True) as active_session:
            interrupted = list(
                active_session.scalars(select(RemoteTask).where(RemoteTask.status == "analyzing"))
            )
            for task in interrupted:
                task.status = "failed"
                task.error_code = error_code
        return interrupted


class WorkflowCheckpointRepository(_Repository):
    """workflow_checkpoint 读写面：检查点保存与按任务版本读取。

    只保存恢复必需的结构化状态；同一（任务、分析版本、序号）的
    重复保存由唯一约束拒绝，仓储不做覆盖更新。
    """

    def save(
        self,
        *,
        remote_task_id: str,
        analysis_version: int,
        version: int,
        workflow_state: str,
        field_decisions_json: dict[str, Any] | None = None,
        user_input_json: dict[str, Any] | None = None,
        provider_binding_json: dict[str, Any] | None = None,
        request_summary_json: dict[str, Any] | None = None,
        session: Session | None = None,
    ) -> WorkflowCheckpoint:
        """保存一个检查点（纯插入语义）。"""
        checkpoint = WorkflowCheckpoint(
            remote_task_id=remote_task_id,
            analysis_version=analysis_version,
            version=version,
            workflow_state=workflow_state,
            field_decisions_json=field_decisions_json,
            user_input_json=user_input_json,
            provider_binding_json=provider_binding_json,
            request_summary_json=request_summary_json,
        )
        with self._session_scope(session, write=True) as active_session:
            active_session.add(checkpoint)
            active_session.flush()
        return checkpoint

    def list_by_task_version(
        self,
        remote_task_id: str,
        analysis_version: int,
        *,
        session: Session | None = None,
    ) -> list[WorkflowCheckpoint]:
        """按（任务，分析版本）读取检查点，按序号升序（恢复时按序重放）。"""
        with self._session_scope(session, write=False) as active_session:
            return list(
                active_session.scalars(
                    select(WorkflowCheckpoint)
                    .where(
                        WorkflowCheckpoint.remote_task_id == remote_task_id,
                        WorkflowCheckpoint.analysis_version == analysis_version,
                    )
                    .order_by(WorkflowCheckpoint.version)
                )
            )


class ProviderTemporaryFileRepository(_Repository):
    """provider_temporary_file 读写面：临时对象登记与清理状态流转。"""

    def register(
        self,
        *,
        remote_task_id: str,
        analysis_version: int,
        provider_id: str,
        provider_file_id: str,
        content_hash: str,
        expires_at: datetime,
        source_id: str | None = None,
        is_target: bool = False,
        session: Session | None = None,
    ) -> ProviderTemporaryFile:
        """登记一个 Provider 临时对象（并发安全：撞唯一约束按复用语义收敛）。

        （任务、分析版本、provider_file_id）三元组唯一。并发重传下两个事务
        同时 INSERT 同一三元组时，MySQL ``ON DUPLICATE KEY UPDATE`` 自赋值
        空转保证后者不抛 IntegrityError（审查 R2：复用判定与 INSERT 的
        TOCTOU 窗口），落库后回读三元组行——命中冲突时返回首写方行。
        服务端引擎自 2026-09-04 起锁定 MySQL，方言写法不引入可移植性负担。
        """
        record_id = new_uuid()
        with self._session_scope(session, write=True) as active_session:
            insert_stmt = (
                mysql_insert(ProviderTemporaryFile)
                .values(
                    id=record_id,
                    remote_task_id=remote_task_id,
                    analysis_version=analysis_version,
                    provider_id=provider_id,
                    provider_file_id=provider_file_id,
                    source_id=source_id,
                    is_target=is_target,
                    content_hash=content_hash,
                    expires_at=expires_at,
                )
                # 自赋值空转：冲突时保留首写方行内容，仅保证行存在
                .on_duplicate_key_update(provider_file_id=provider_file_id)
            )
            active_session.execute(insert_stmt)
            persisted = active_session.scalar(
                select(ProviderTemporaryFile).where(
                    ProviderTemporaryFile.remote_task_id == remote_task_id,
                    ProviderTemporaryFile.analysis_version == analysis_version,
                    ProviderTemporaryFile.provider_file_id == provider_file_id,
                )
            )
        assert persisted is not None, "ON DUPLICATE KEY INSERT 后回读必命中"
        return persisted

    def list_by_task(
        self, remote_task_id: str, *, session: Session | None = None
    ) -> list[ProviderTemporaryFile]:
        """按任务读取全部登记行（含终态），按创建顺序稳定返回。

        阶段 8 步骤 4 消费面：任务终态清理（逐行收口）与 GET 状态脱敏摘要
        组装；只读通用查询面，不做所有权过滤（服务层守卫）。
        """
        with self._session_scope(session, write=False) as active_session:
            return list(
                active_session.scalars(
                    select(ProviderTemporaryFile)
                    .where(ProviderTemporaryFile.remote_task_id == remote_task_id)
                    .order_by(ProviderTemporaryFile.created_at, ProviderTemporaryFile.id)
                )
            )

    def list_sweepable(
        self, *, now: datetime, session: Session | None = None
    ) -> list[ProviderTemporaryFile]:
        """读取过期扫描候选：cleanup_status ∈ {pending, failed} 且 expires_at ≤ now。

        阶段 8 步骤 4 消费面：服务启动过期扫描（backend-structure §8 冻结
        口径——failed 行随每轮扫描自动重试；未超期行零触碰）。状态值域以
        字面量锚定（与模型列注释同口径），按创建顺序稳定处理。
        """
        with self._session_scope(session, write=False) as active_session:
            return list(
                active_session.scalars(
                    select(ProviderTemporaryFile)
                    .where(
                        ProviderTemporaryFile.cleanup_status.in_(("pending", "failed")),
                        ProviderTemporaryFile.expires_at <= now,
                    )
                    .order_by(ProviderTemporaryFile.created_at, ProviderTemporaryFile.id)
                )
            )

    def transition_cleanup_status(
        self,
        record_id: str,
        *,
        cleanup_status: str,
        cleanup_error_code: str | None = None,
        allowed_sources: Collection[str] | None = None,
        session: Session | None = None,
    ) -> bool:
        """清理状态流转（pending -> deleted/expired/failed）。

        审查 R1 加固：``allowed_sources`` 非空时方向校验与写入收敛为同一条
        条件 UPDATE（``WHERE cleanup_status IN (:sources)``）——读后写前的
        并发流转使 UPDATE 落空（0 行命中）时返回 False（按 skipped 收敛，
        绝不覆盖他人结果，"终态不回退"不变量在数据库层闭合）。缺省 None
        保持无条件写入（调用方自行保证方向，兼容既有直连调用）。

        状态值域外抛 ValueError（调用方事务将整体回滚）；登记不存在
        返回 False；清理失败场景可附带脱敏错误码。
        """
        if cleanup_status not in CLEANUP_STATUSES:
            raise ValueError(f"非法清理状态 {cleanup_status!r}，允许值：{sorted(CLEANUP_STATUSES)}")
        with self._session_scope(session, write=True) as active_session:
            statement = (
                update(ProviderTemporaryFile)
                .where(ProviderTemporaryFile.id == record_id)
                .values(cleanup_status=cleanup_status, cleanup_error_code=cleanup_error_code)
            )
            if allowed_sources is not None:
                statement = statement.where(
                    ProviderTemporaryFile.cleanup_status.in_(tuple(allowed_sources))
                )
            result = active_session.execute(statement)
            return bool(result.rowcount)


class ProviderConfigRepository(_Repository):
    """provider_config 读写面：激活配置读取 + Registry 激活切换写路径。

    写路径约束（阶段 5 步骤 7 增量，供 Provider Registry 消费）：
    - ``save`` 只插入历史行（is_active=None），激活位由 set_active/set_inactive
      显式流转，保证"当前 + 上一个可用配置"历史行语义；
    - is_active 三值语义（2026-09-04 MySQL 基线冻结）：激活=True、历史/停用
      =NULL（永不写 False）。理由：(provider_id, is_active) 唯一索引在 MySQL
      下忽略 NULL，历史行可无限共存而激活行至多一条；
    - 读取端以 IS TRUE 语义判定（``is_(True)`` 天然排除 NULL 历史行，
      不能用与 None 等值的条件改写）；
    - Secret 只存引用（secret_ref 环境变量名），绝不存值（模型层约束）；
    - 跨 Provider 单激活（全局至多一行 is_active=True）由 Registry 事务保证。
    """

    def find_active(
        self, provider_id: str, *, session: Session | None = None
    ) -> ProviderConfig | None:
        """读取指定 Provider 当前激活的配置行；未激活或未知 Provider 返回 None。"""
        with self._session_scope(session, write=False) as active_session:
            return active_session.scalar(
                select(ProviderConfig).where(
                    ProviderConfig.provider_id == provider_id,
                    ProviderConfig.is_active.is_(True),
                )
            )

    def list_active(self, *, session: Session | None = None) -> list[ProviderConfig]:
        """读取全部激活配置行（跨 Provider；正常至多一行），按创建时间升序。"""
        with self._session_scope(session, write=False) as active_session:
            return list(
                active_session.scalars(
                    select(ProviderConfig)
                    .where(ProviderConfig.is_active.is_(True))
                    .order_by(ProviderConfig.created_at, ProviderConfig.id)
                )
            )

    def save(
        self,
        *,
        provider_id: str,
        adapter_version: str,
        capability_version: str,
        model_id: str,
        service_config_json: dict[str, Any] | None = None,
        secret_ref: str | None = None,
        capability_snapshot_json: dict[str, Any] | None = None,
        session: Session | None = None,
    ) -> ProviderConfig:
        """插入一条历史配置行（is_active=NULL）；激活由 set_active 显式流转。

        NULL 而非 False：MySQL 唯一索引 (provider_id, is_active) 忽略 NULL，
        同一 Provider 的历史行可多条共存，不影响激活行唯一性。
        """
        record = ProviderConfig(
            provider_id=provider_id,
            adapter_version=adapter_version,
            capability_version=capability_version,
            model_id=model_id,
            service_config_json=service_config_json,
            secret_ref=secret_ref,
            capability_snapshot_json=capability_snapshot_json,
            health_status="unknown",
            auth_status="unknown",
            is_active=None,
        )
        with self._session_scope(session, write=True) as active_session:
            active_session.add(record)
            active_session.flush()
        return record

    def set_active(
        self,
        record_id: str,
        *,
        health_status: str,
        auth_status: str,
        session: Session | None = None,
    ) -> bool:
        """激活配置行并写入最近探针状态与检查时间；记录不存在返回 False。"""
        with self._session_scope(session, write=True) as active_session:
            record = active_session.get(ProviderConfig, record_id)
            if record is None:
                return False
            record.is_active = True
            record.health_status = health_status
            record.auth_status = auth_status
            record.checked_at = beijing_now()
        return True

    def set_inactive(self, record_id: str, *, session: Session | None = None) -> bool:
        """停用配置行（置 is_active=NULL 保留为历史/上一可用配置）。

        刻意写 NULL 而非 False：False 行会占用 (provider_id, is_active) 唯一
        索引的取值位，第二条 False 历史行即违反唯一约束；NULL 行被 MySQL
        唯一索引忽略，历史行可无限累积。记录不存在返回 False。
        """
        with self._session_scope(session, write=True) as active_session:
            record = active_session.get(ProviderConfig, record_id)
            if record is None:
                return False
            record.is_active = None
        return True


class ProviderActivationAuditRepository(_Repository):
    """provider_activation_audit 只追加仓储。

    刻意只提供 append 方法、不提供更新/删除方法，保证审计记录不可
    篡改（集成测试断言仓储上不存在 update/delete）。
    """

    def append(
        self,
        *,
        provider_id: str,
        action: str,
        operator: str,
        result_code: str,
        old_version: str | None = None,
        new_version: str | None = None,
        session: Session | None = None,
    ) -> ProviderActivationAudit:
        """追加一条激活审计记录；action 值域外直接拒绝（ValueError）。"""
        if action not in AUDIT_ACTIONS:
            raise ValueError(f"非法审计动作 {action!r}，允许值：{sorted(AUDIT_ACTIONS)}")
        entry = ProviderActivationAudit(
            provider_id=provider_id,
            action=action,
            operator=operator,
            old_version=old_version,
            new_version=new_version,
            result_code=result_code,
        )
        with self._session_scope(session, write=True) as active_session:
            active_session.add(entry)
            active_session.flush()
        return entry
