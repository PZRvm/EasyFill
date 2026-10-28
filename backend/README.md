# EasyFill Flask Backend

EasyFill 后端基于 Flask + SQLAlchemy 2.x + Alembic，负责鉴权（JWT 会话）、远程任务登记与分析/生成编排（LangGraph 工作流）、Provider 适配（阿里云百炼 OpenAI 兼容端点，含多模态）与服务端临时文件台账。数据库为 **MySQL 8.x**（InnoDB / utf8mb4 / PyMySQL）；分层与边界详见[后端项目骨架说明](../docs/architecture/backend-structure.md)。

## 安装（Python 虚拟环境）

要求 Python 3.12+。仓库约定目录名为 `backend/.venv`；**本机当前实际环境是 `backend/venv`**（二者等价，前端 E2E 解释器会按 `.venv` → `venv` 顺序自动探测，也可用 `EASYFILL_E2E_PYTHON` 显式指定）。不要使用全局 Python 或全局 `flask` 命令：

```bash
cd backend
python3 -m venv .venv            # 或 venv，与仓库既有环境保持一致
source .venv/bin/activate        # 本机既有环境：source venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
```

## 配置

复制 `.env.example` 为 `.env` 并填写（秘密不入库、不打印）：

- `EASYFILL_DATABASE_URL`：MySQL DSN（`mysql+pymysql://…`）。
- `EASYFILL_SECRET_KEY`：JWT 签名密钥。
- `EASYFILL_BAILIAN_API_KEY` / `EASYFILL_BAILIAN_MODEL_ID`：百炼凭据与目标模型（当前 `qwen3.8-flash`）。

应用入口（`flask --app src.app`）经 `src/config.py` 自动加载 `.env`；**Alembic 迁移不自动加载**，运行迁移前须显式导出环境变量。

## 数据库迁移

```bash
cd backend
set -a && source .env && set +a      # 显式加载 .env（迁移脚本只读 shell 环境）
venv/bin/python -m alembic upgrade head
```

迁移目标 DSN 解析优先级：`-x db=<DSN>` > 环境变量 `EASYFILL_DATABASE_URL`。

## 启动与质量检查

开发入口（在 `backend/` 下，激活 venv 或使用 `venv/bin/python` 前缀；**不要调用全局 `flask`**）：

```bash
venv/bin/python -m flask --app src.app run --host 127.0.0.1 --port 5000
```

生产入口：`waitress-serve --port=8000 src.app:app`（SSE 长连接占用 worker，按并发上调 `--threads`）。

质量检查（激活 venv 后）：

```bash
ruff check .
ruff format --check .
pytest
```

## 模型状态核对与 Provider 激活

客户端设置页展示的 Provider / 模型 / 健康 / 认证状态全部来自状态接口，**不要用改前端常量"修复"模型显示**：

```bash
curl -s http://127.0.0.1:5000/api/provider/status
```

期望返回 `providerId=bailian`、`modelId` 与 `.env` 的 `EASYFILL_BAILIAN_MODEL_ID` 一致、`health=healthy`、`authStatus=valid`。若 `.env` 改了模型而状态接口仍返回旧模型，原因是运行进程持有旧环境或数据库激活快照未更新：先重启进程，再走**既有 Registry 检查链**重新激活（含探活、版本四元组与失败回滚，禁止直接 SQL 改模型列）：

```bash
cd backend && set -a && source .env && set +a
venv/bin/python - <<'PY'
from src.agent.providers.registry import ProviderRegistry
from src.config import DevConfig
from src.persistence.db import create_database_engine, create_session_factory
import os
factory = create_session_factory(create_database_engine(os.environ["EASYFILL_DATABASE_URL"]))
ProviderRegistry(factory, config=DevConfig()).activate("bailian", operator="ops")
PY
```

注意：修改 `.env` 的模型 ID 后，激活快照与运行进程都要更新才会反映到状态接口；历史任务的 Provider / 模型绑定按任务执行时事实保留，不随激活切换改写。

## 前端联调

客户端通过设置页的"服务器地址"连接本服务（默认 `http://127.0.0.1:5000`）。前端 E2E 使用独立端口与随机隔离 MySQL schema（凭据经 `EASYFILL_TEST_MYSQL_URL` 提供，不读取本目录 `.env` 中的生产 DSN），详见[前端 README](../frontend/README.md)。
