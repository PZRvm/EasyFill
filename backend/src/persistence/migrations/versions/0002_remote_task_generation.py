"""生成任务与任务提示词：remote_task 增 task_type / prompt_hash 两列。

依据 docs/architecture/database-design.md §3.9（字段定义见 §3.4 字段表）：
- task_type：任务类型 form_fill / generate，非空且 server_default 'form_fill'
  ——v1 既有行迁移时整体回填为填表任务；服务端 LangGraph 工作流按其分叉
  （生成任务跳过 Form Schema 构建、字段决策与人工审核暂停节点）；
- prompt_hash：任务提示词 SHA-256 指纹（hex 定长 64 字符），可空；与
  file_set_hash 共同构成 Analysis Version 的输入指纹对，用于重试幂等与
  版本一致性校验。服务端不保存提示词原文（数据最小化，database-design §8）。

本迁移是阶段 4【3.9 重排】约定的唯一服务端结构变更点，阶段 5—9 零结构变更。
本阶段仅交付结构，两列的写入方随阶段 5/6 鉴权与任务 API 落地。

SQLite 的 ALTER 能力受限，沿用 0001 惯例以 op.batch_alter_table 模式变更
（env.py 已全局开启 render_as_batch，且迁移连接已关闭外键，重建被引用表安全）。

Revision ID: 0002
Revises: 0001
Create Date: 2026-09-03
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0002"
down_revision: str | None = "0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("remote_task") as batch_op:
        # 任务类型：server_default 让 v1 既有行回填 form_fill（填表），
        # 保证非空约束在含旧数据的库上可直接落地
        batch_op.add_column(
            sa.Column(
                "task_type",
                sa.String(length=20),
                nullable=False,
                server_default="form_fill",
            )
        )
        # 提示词指纹：生成任务必填、填表任务有提示词则记录（值域约束由应用层校验）
        batch_op.add_column(sa.Column("prompt_hash", sa.String(length=64), nullable=True))


def downgrade() -> None:
    # 对称回滚：移除 0002 新增两列，v1 结构与其余数据原样保留
    with op.batch_alter_table("remote_task") as batch_op:
        batch_op.drop_column("prompt_hash")
        batch_op.drop_column("task_type")
