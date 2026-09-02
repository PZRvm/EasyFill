"""两库表结构边界单元测试（步骤 8）：表名交集为空与服务端无原始密钥值列。

客户端 15 表清单来源说明（按计划步骤 8 任务 3 的"二选一"取迁移文件）：
提取自前端初始迁移 frontend/src/main/database/migrations/001-initial-schema.ts
的全部 CREATE TABLE 语句——该文件是客户端 SQLite 的唯一 DDL 事实来源（与
docs/database/er-diagram.md 客户端图交叉核对一致）。本清单以常量固化，
客户端表结构变更时需同步更新此常量并保持 15 表口径（阶段 1—2.5 冻结）。

配套断言的位置说明（步骤 3 已落地、步骤 8 复跑确认覆盖）：
- "无客户端路径列"扫描断言：tests/integration/test_models.py::test_no_client_path_columns
  （对全部服务端模型列名扫描 path / local_ref 令牌）；
- 迁移产出表集合 = 模型元数据：tests/integration/test_migrations.py。
"""

import re

from src.persistence.models import MVP_TABLE_NAMES, ModelBase

# 客户端（Electron 本地 SQLite）15 张业务表名常量；来源见模块 docstring
CLIENT_TABLE_NAMES: frozenset[str] = frozenset(
    {
        "fill_task",
        "task_file",
        "analysis_version",
        "form_schema",
        "form_field",
        "field_decision",
        "field_candidate",
        "source_reference",
        "user_action",
        "validation_issue",
        "task_artifact",
        "task_event",
        "library_entry",
        "library_tag",
        "library_entry_tag",
    }
)


class TestTwoDatabaseTableBoundary:
    def test_client_table_list_is_frozen_at_fifteen(self):
        # 冻结契约：客户端业务表恰为 15 张且无重复（frozenset 已保证唯一）
        assert len(CLIENT_TABLE_NAMES) == 15

    def test_no_shared_table_names_between_client_and_server(self):
        # 两库边界核心断言：客户端 15 表与服务端 7 表（MVP 常量）交集为空，
        # 即零共享表——只允许经用户/任务标识做逻辑关联（database-design §1 原则）
        assert CLIENT_TABLE_NAMES & set(MVP_TABLE_NAMES) == set()

    def test_no_shared_table_names_against_model_metadata(self):
        # 以模型元数据再核一遍：即使常量与实现漂移，ORM 元数据层也不允许出现
        # 与客户端同名的业务表（防"文档一套、建表另一套"）
        assert CLIENT_TABLE_NAMES & set(ModelBase.metadata.tables) == set()

    def test_server_table_constant_matches_model_metadata(self):
        # 服务端常量与模型元数据一致：恰好 7 张 MVP 表（provider_user_grant 预留不建）
        assert set(MVP_TABLE_NAMES) == set(ModelBase.metadata.tables)
        assert len(MVP_TABLE_NAMES) == 7


class TestNoRawSecretColumns:
    def test_provider_config_only_keeps_secret_reference_column(self):
        # Provider Key 边界（本阶段可落地的结构性断言）：provider_config 只允许
        # secret_ref 引用列（环境变量名/密钥库键名），不得出现 api_key/token/
        # password 等原始密钥值承载列——真实 Provider Key 只能经环境与 .env 读取
        # （阶段 4 接入，与 SECRET_KEY 同源规则）；user_account.password_hash 是
        # 声明过的强哈希列，不属于本断言范围
        columns = set(ModelBase.metadata.tables["provider_config"].columns.keys())
        raw_secret_columns = {
            name
            for name in columns
            if re.search(r"api_key|apikey|token|password", name)
            or (name.startswith("secret") and name != "secret_ref")
        }

        assert raw_secret_columns == set(), f"发现疑似原始密钥值列: {raw_secret_columns}"
        # 唯一 Secret 相关列必须是引用列
        assert "secret_ref" in columns
