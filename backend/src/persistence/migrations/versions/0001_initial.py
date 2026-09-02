"""初始迁移：创建 7 张 MVP 服务端表。

依据 docs/architecture/database-design.md §3 与 backend/src/persistence/models.py：
user_account、auth_session、remote_task、workflow_checkpoint、
provider_temporary_file、provider_config、provider_activation_audit。
provider_user_grant 属校级 API 阶段预留，本迁移不建表。

注意：SQLite 的 ALTER 能力受限，后续表结构变更必须以
op.batch_alter_table 模式编写（env.py 已全局开启 render_as_batch）。

Revision ID: 0001
Revises:
Create Date: 2026-09-02
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # 用户账户：登录名唯一，密码只存哈希
    op.create_table(
        "user_account",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("login_name", sa.String(length=80), nullable=False),
        sa.Column("password_hash", sa.String(length=255), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_user_account")),
        sa.UniqueConstraint("login_name", name=op.f("uq_user_account_login_name")),
    )
    # 会话记录：只存 Token 标识与生命周期，无明文 Token 列
    op.create_table(
        "auth_session",
        sa.Column("token_id", sa.String(length=64), nullable=False),
        sa.Column("user_id", sa.String(length=36), nullable=False),
        sa.Column("session_version", sa.Integer(), nullable=False),
        sa.Column("issued_at", sa.DateTime(), nullable=False),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
        sa.Column("revoked_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["user_account.id"],
            name=op.f("fk_auth_session_user_account_user_id"),
        ),
        sa.PrimaryKeyConstraint("token_id", name=op.f("pk_auth_session")),
    )
    op.create_index(op.f("ix_auth_session_user_id"), "auth_session", ["user_id"], unique=False)
    op.create_index(
        op.f("ix_auth_session_expires_at"), "auth_session", ["expires_at"], unique=False
    )
    # 远程任务：Provider Binding 创建后固定，无客户端路径列
    op.create_table(
        "remote_task",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("user_id", sa.String(length=36), nullable=False),
        sa.Column("client_task_id", sa.String(length=36), nullable=False),
        sa.Column("status", sa.String(length=40), nullable=False),
        sa.Column("analysis_version", sa.Integer(), nullable=False),
        sa.Column("provider_id", sa.String(length=64), nullable=False),
        sa.Column("model_id", sa.String(length=64), nullable=False),
        sa.Column("adapter_version", sa.String(length=64), nullable=False),
        sa.Column("capability_version", sa.String(length=64), nullable=False),
        sa.Column("file_set_hash", sa.String(length=64), nullable=False),
        sa.Column("error_code", sa.String(length=64), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["user_account.id"],
            name=op.f("fk_remote_task_user_account_user_id"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_remote_task")),
    )
    op.create_index(op.f("ix_remote_task_user_id"), "remote_task", ["user_id"], unique=False)
    op.create_index(
        "ix_remote_task_user_client",
        "remote_task",
        ["user_id", "client_task_id"],
        unique=False,
    )
    # 工作流检查点：最小结构化恢复状态，(任务, 版本, 序号) 唯一
    op.create_table(
        "workflow_checkpoint",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("remote_task_id", sa.String(length=36), nullable=False),
        sa.Column("analysis_version", sa.Integer(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("workflow_state", sa.String(length=40), nullable=False),
        sa.Column("field_decisions_json", sa.JSON(), nullable=True),
        sa.Column("user_input_json", sa.JSON(), nullable=True),
        sa.Column("provider_binding_json", sa.JSON(), nullable=True),
        sa.Column("request_summary_json", sa.JSON(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ["remote_task_id"],
            ["remote_task.id"],
            name=op.f("fk_workflow_checkpoint_remote_task_remote_task_id"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_workflow_checkpoint")),
        sa.UniqueConstraint(
            "remote_task_id",
            "analysis_version",
            "version",
            name="uq_workflow_checkpoint_task_version_step",
        ),
    )
    # Provider 临时文件登记：(任务, 版本, Provider 文件) 三元组唯一
    op.create_table(
        "provider_temporary_file",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("remote_task_id", sa.String(length=36), nullable=False),
        sa.Column("analysis_version", sa.Integer(), nullable=False),
        sa.Column("provider_id", sa.String(length=64), nullable=False),
        sa.Column("provider_file_id", sa.String(length=128), nullable=False),
        sa.Column("source_id", sa.String(length=64), nullable=True),
        sa.Column("is_target", sa.Boolean(), nullable=False),
        sa.Column("content_hash", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
        sa.Column("cleanup_status", sa.String(length=20), nullable=False),
        sa.Column("cleanup_error_code", sa.String(length=64), nullable=True),
        sa.ForeignKeyConstraint(
            ["remote_task_id"],
            ["remote_task.id"],
            name=op.f("fk_provider_temporary_file_remote_task_remote_task_id"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_provider_temporary_file")),
        sa.UniqueConstraint(
            "remote_task_id",
            "analysis_version",
            "provider_file_id",
            name="uq_provider_temporary_file_task_version_file",
        ),
    )
    op.create_index(
        op.f("ix_provider_temporary_file_expires_at"),
        "provider_temporary_file",
        ["expires_at"],
        unique=False,
    )
    # Provider 配置：历史行共存，激活项由部分唯一索引限制为至多一个
    op.create_table(
        "provider_config",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("provider_id", sa.String(length=64), nullable=False),
        sa.Column("adapter_version", sa.String(length=64), nullable=False),
        sa.Column("capability_version", sa.String(length=64), nullable=False),
        sa.Column("model_id", sa.String(length=64), nullable=False),
        sa.Column("service_config_json", sa.JSON(), nullable=True),
        sa.Column("secret_ref", sa.String(length=255), nullable=True),
        sa.Column("capability_snapshot_json", sa.JSON(), nullable=True),
        sa.Column("health_status", sa.String(length=20), nullable=False),
        sa.Column("auth_status", sa.String(length=20), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("checked_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_provider_config")),
    )
    op.create_index(
        op.f("ix_provider_config_provider_id"), "provider_config", ["provider_id"], unique=False
    )
    op.create_index(
        "uq_provider_config_active_provider",
        "provider_config",
        ["provider_id"],
        unique=True,
        sqlite_where=sa.text("is_active = 1"),
    )
    # 激活审计：只追加，无 updated_at
    op.create_table(
        "provider_activation_audit",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("provider_id", sa.String(length=64), nullable=False),
        sa.Column("action", sa.String(length=20), nullable=False),
        sa.Column("operator", sa.String(length=80), nullable=False),
        sa.Column("old_version", sa.String(length=64), nullable=True),
        sa.Column("new_version", sa.String(length=64), nullable=True),
        sa.Column("result_code", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_provider_activation_audit")),
    )
    op.create_index(
        op.f("ix_provider_activation_audit_provider_id"),
        "provider_activation_audit",
        ["provider_id"],
        unique=False,
    )


def downgrade() -> None:
    # 逆序删表：先子后父，避免外键约束（连接已开启 foreign_keys=ON）阻塞
    op.drop_index(
        op.f("ix_provider_activation_audit_provider_id"),
        table_name="provider_activation_audit",
    )
    op.drop_table("provider_activation_audit")
    op.drop_index("uq_provider_config_active_provider", table_name="provider_config")
    op.drop_index(op.f("ix_provider_config_provider_id"), table_name="provider_config")
    op.drop_table("provider_config")
    op.drop_index(
        op.f("ix_provider_temporary_file_expires_at"),
        table_name="provider_temporary_file",
    )
    op.drop_table("provider_temporary_file")
    op.drop_table("workflow_checkpoint")
    op.drop_index("ix_remote_task_user_client", table_name="remote_task")
    op.drop_index(op.f("ix_remote_task_user_id"), table_name="remote_task")
    op.drop_table("remote_task")
    op.drop_index(op.f("ix_auth_session_expires_at"), table_name="auth_session")
    op.drop_index(op.f("ix_auth_session_user_id"), table_name="auth_session")
    op.drop_table("auth_session")
    op.drop_table("user_account")
