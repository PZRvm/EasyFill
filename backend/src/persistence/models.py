"""服务端数据库 SQLAlchemy 模型（7 张 MVP 表）。

权威表结构来源：docs/architecture/database-design.md §3；本文件与
src/persistence/migrations/versions/ 下的迁移链（当前 head 0002）必须保持一致
（迁移以测试核对）。

安全约定（集成测试守卫）：
- 任何表不得出现保存客户端绝对路径的列（无 path / local_ref 类字段）；
- auth_session 只保存 Token 标识与会话版本，绝不保存明文 Token；
- 时间列统一中国标准时间（Asia/Shanghai，UTC+8；由 beijing_now() 生成 naive 北京墙钟）；
- provider_user_grant 属校级 API 阶段预留，MVP 不建表。
"""

from datetime import datetime
from typing import Any
from uuid import uuid4
from zoneinfo import ZoneInfo

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    String,
    UniqueConstraint,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

# 中国标准时区（全库时间口径：北京墙钟 naive 落库，2026-09-03 裁决）
_CN_TZ = ZoneInfo("Asia/Shanghai")


def beijing_now() -> datetime:
    """当前中国标准时间（naive 北京墙钟）。SQLite 不保留时区信息，全库统一以 CST naive 落库。"""
    return datetime.now(_CN_TZ).replace(tzinfo=None)


def new_uuid() -> str:
    """生成 36 位 UUID 字符串，作为应用层主键默认值。"""
    return str(uuid4())


# 统一约束命名约定：让迁移中的约束名稳定可预测，便于精确回滚
NAMING_CONVENTION: dict[str, str] = {
    "ix": "ix_%(table_name)s_%(column_0_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "fk": "fk_%(table_name)s_%(referred_table_name)s_%(column_0_name)s",
    "pk": "pk_%(table_name)s",
}


class ModelBase(DeclarativeBase):
    """全部服务端模型的声明基类，携带统一约束命名约定。"""

    metadata = MetaData(naming_convention=NAMING_CONVENTION)


class UserAccount(ModelBase):
    """用户账户表：登录名唯一，密码只存强哈希（算法阶段 4 定稿）。"""

    __tablename__ = "user_account"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    # 唯一登录名或邮箱
    login_name: Mapped[str] = mapped_column(String(80), unique=True)
    # 强哈希 + 随机盐的密码哈希；不存明文
    password_hash: Mapped[str] = mapped_column(String(255))
    # 账户状态：active/disabled（值域随阶段 4 鉴权定稿）
    status: Mapped[str] = mapped_column(String(20), default="active")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=beijing_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=beijing_now, onupdate=beijing_now
    )


class AuthSession(ModelBase):
    """会话记录表：只保存 Token 标识与生命周期，绝不保存明文 Token。

    登出以 revoked_at 记录撤销；全局失效通过提升用户侧会话版本实现。
    """

    __tablename__ = "auth_session"

    # Token 标识（如 JWT jti），不是 Token 本体
    token_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(36), ForeignKey("user_account.id"), index=True)
    # 会话版本：提升后旧 Token 全部失效
    session_version: Mapped[int] = mapped_column(Integer, default=1)
    issued_at: Mapped[datetime] = mapped_column(DateTime, default=beijing_now)
    # 过期时间建索引，供过期清理扫描
    expires_at: Mapped[datetime] = mapped_column(DateTime, index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime)


class RemoteTask(ModelBase):
    """远程任务表：任务创建后固定 Provider Binding；不保存客户端绝对路径。

    client_task_id 与客户端库 fill_task.id 仅做逻辑关联（两库零跨库外键）。
    """

    __tablename__ = "remote_task"
    __table_args__ = (
        # (用户, 客户端任务) 复合索引加速按客户端任务定位远程绑定；
        # 刻意非唯一——客户端任务删除远程记录后允许重新绑定
        Index("ix_remote_task_user_client", "user_id", "client_task_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    user_id: Mapped[str] = mapped_column(String(36), ForeignKey("user_account.id"), index=True)
    # 客户端任务 ID（客户端 fill_task.id），仅逻辑关联
    client_task_id: Mapped[str] = mapped_column(String(36))
    # 工作流状态；枚举值随阶段 4 LangGraph 工作流定稿，初始为 created
    status: Mapped[str] = mapped_column(String(40), default="created")
    # 当前 Analysis Version
    analysis_version: Mapped[int] = mapped_column(Integer, default=1)
    # 任务类型 form_fill / generate：服务端工作流分叉依据（生成任务跳过 Form
    # Schema 构建、字段决策与人工审核暂停节点）；默认 form_fill 兼容 v1 既有数据
    # 【0002 迁移新增，database-design §3.9】
    task_type: Mapped[str] = mapped_column(String(20), default="form_fill")
    # 任务提示词 SHA-256 指纹（hex 定长 64 字符）：与 file_set_hash 构成 Analysis
    # Version 的输入指纹对，用于重试幂等校验；服务端不存提示词原文（数据最小化）
    # 【0002 迁移新增，database-design §3.9】
    prompt_hash: Mapped[str | None] = mapped_column(String(64))
    # Provider Binding 四元组：任务创建后不可变更
    provider_id: Mapped[str] = mapped_column(String(64))
    model_id: Mapped[str] = mapped_column(String(64))
    adapter_version: Mapped[str] = mapped_column(String(64))
    capability_version: Mapped[str] = mapped_column(String(64))
    # 文件集合 SHA-256 摘要（hex 定长 64 字符）
    file_set_hash: Mapped[str] = mapped_column(String(64))
    # 脱敏错误码；不保存错误正文
    error_code: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=beijing_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=beijing_now, onupdate=beijing_now
    )


class WorkflowCheckpoint(ModelBase):
    """工作流检查点表：只保存恢复所需的最小结构化状态。

    完整文件正文禁止写入任何 JSON 列（数据最小化原则，见 database-design §3.4）。
    """

    __tablename__ = "workflow_checkpoint"
    __table_args__ = (
        # 同一任务版本下检查点按序号唯一，防止恢复点重复登记
        UniqueConstraint(
            "remote_task_id",
            "analysis_version",
            "version",
            name="uq_workflow_checkpoint_task_version_step",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    remote_task_id: Mapped[str] = mapped_column(String(36), ForeignKey("remote_task.id"))
    analysis_version: Mapped[int] = mapped_column(Integer)
    # 检查点递增序号
    version: Mapped[int] = mapped_column(Integer, default=1)
    # 恢复点工作流状态
    workflow_state: Mapped[str] = mapped_column(String(40))
    # 字段决策最小结构化快照
    field_decisions_json: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    # 人工审核阶段的用户输入
    user_input_json: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    # Provider Binding 快照（provider/model/adapter/capability），恢复时校验一致性
    provider_binding_json: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    # 请求摘要：请求 ID、用量、耗时等脱敏字段
    request_summary_json: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=beijing_now)


class ProviderTemporaryFile(ModelBase):
    """Provider 临时文件登记表：任务级引用与清理状态；不保存客户端路径。"""

    __tablename__ = "provider_temporary_file"
    __table_args__ = (
        # 同一任务版本内 Provider 文件对象唯一，防止重复登记同一临时对象
        UniqueConstraint(
            "remote_task_id",
            "analysis_version",
            "provider_file_id",
            name="uq_provider_temporary_file_task_version_file",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    remote_task_id: Mapped[str] = mapped_column(String(36), ForeignKey("remote_task.id"))
    analysis_version: Mapped[int] = mapped_column(Integer)
    provider_id: Mapped[str] = mapped_column(String(64))
    # Provider 侧临时对象 ID（敏感标识，不进普通日志）
    provider_file_id: Mapped[str] = mapped_column(String(128))
    # 对应任务来源文件 source_id；目标表登记时为空
    source_id: Mapped[str | None] = mapped_column(String(64))
    # 是否目标表文件
    is_target: Mapped[bool] = mapped_column(Boolean, default=False)
    # 文件一致性 Hash
    content_hash: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=beijing_now)
    # 预计过期时间建索引，供清理扫描
    expires_at: Mapped[datetime] = mapped_column(DateTime, index=True)
    # 清理状态：pending/deleted/expired/failed
    cleanup_status: Mapped[str] = mapped_column(String(20), default="pending")
    # 清理失败时的脱敏错误码
    cleanup_error_code: Mapped[str | None] = mapped_column(String(64))


class ProviderConfig(ModelBase):
    """Provider 配置表：保留历史配置行（当前 + 上一个可用），激活项靠 is_active 标记。

    is_active 三值语义（2026-09-04 MySQL 基线冻结）：True=当前激活行、
    NULL=历史/停用行——写入端永不落 False。理由：(provider_id, is_active)
    唯一索引在 MySQL 下忽略 NULL，同一 Provider 可积累任意多条历史行而
    激活行至多一条；读取端一律以 IS NOT NULL / IS TRUE 语义判定，
    Python 侧注意 `is None` 与 False 的条件区分（False 行已不存在）。

    Secret 只存引用（环境变量名/密钥库键名），绝不存值。
    """

    __tablename__ = "provider_config"
    __table_args__ = (
        # 同一 Provider 至多一个激活配置：MySQL 唯一索引忽略 NULL，
        # 历史行（is_active=NULL）不受约束，(provider_id, 1) 至多一条
        Index("uq_provider_config_active", "provider_id", "is_active", unique=True),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    provider_id: Mapped[str] = mapped_column(String(64), index=True)
    adapter_version: Mapped[str] = mapped_column(String(64))
    capability_version: Mapped[str] = mapped_column(String(64))
    model_id: Mapped[str] = mapped_column(String(64))
    # 非敏感服务配置（基地址、超时等）
    service_config_json: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    # Secret 引用（环境变量名/密钥库键名）；绝不保存 Secret 值
    secret_ref: Mapped[str | None] = mapped_column(String(255))
    # 能力快照：上下文上限、MIME、文件数限制等
    capability_snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    # 健康/认证状态：unknown 起步，值域随 Provider Registry 定稿
    health_status: Mapped[str] = mapped_column(String(20), default="unknown")
    auth_status: Mapped[str] = mapped_column(String(20), default="unknown")
    # 激活位：True=当前激活；NULL=历史/停用行（应用层默认 None，库无 server default）
    is_active: Mapped[bool | None] = mapped_column(Boolean, default=None)
    # 最近一次健康/认证检查时间
    checked_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=beijing_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=beijing_now, onupdate=beijing_now
    )


class ProviderActivationAudit(ModelBase):
    """Provider 激活审计表：只追加（无 updated_at、仓储不提供更新方法），结果脱敏。"""

    __tablename__ = "provider_activation_audit"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    provider_id: Mapped[str] = mapped_column(String(64), index=True)
    # 操作类型：verify/activate/rollback
    action: Mapped[str] = mapped_column(String(20))
    # 操作者（管理员账号标识）
    operator: Mapped[str] = mapped_column(String(80))
    # 旧/新版本摘要（适配器与能力版本组合）
    old_version: Mapped[str | None] = mapped_column(String(64))
    new_version: Mapped[str | None] = mapped_column(String(64))
    # 脱敏结果码；不保存明文凭据或错误正文
    result_code: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=beijing_now)


# MVP 服务端表清单（provider_user_grant 属校级阶段预留，不在此列）
MVP_TABLE_NAMES: tuple[str, ...] = (
    "user_account",
    "auth_session",
    "remote_task",
    "workflow_checkpoint",
    "provider_temporary_file",
    "provider_config",
    "provider_activation_audit",
)
