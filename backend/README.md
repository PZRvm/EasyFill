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


## Docker 本机部署

在仓库根目录执行以下命令，要求 Docker Engine 已启动且 Docker Compose 支持 `env_file.required`（Compose 2.24.0+）。本机已有 `backend/.env` 时直接复用，首次配置时复制样例：

```bash
# 已有 .env 时保留原文件，避免覆盖密钥与开发配置。
cp -n backend/.env.example backend/.env
```

在 `backend/.env` 填写非空 `EASYFILL_SECRET_KEY`、有效 `EASYFILL_BAILIAN_API_KEY`，并设置 `EASYFILL_BAILIAN_MODEL_ID=qwen3.8-flash`。密钥不写入命令、Git、截图或验收记录；`EASYFILL_SECRET_KEY` 应保持稳定，改动会使已经签发的 JWT 失效。镜像通过 `.dockerignore` 排除 `.env` 及其变体、虚拟环境与任务数据；配置只由 Compose 的 `env_file` 注入容器运行环境，服务以非 root 用户运行。

```bash
docker compose config --quiet
docker compose up -d --build
docker compose ps
curl --fail http://127.0.0.1:5555/api/health
curl --fail http://127.0.0.1:5555/api/provider/status
```

`up -d` 返回表示容器已启动；首次迁移和百炼激活仍需等待，可用 `docker compose ps` 确认两个服务都为 `healthy`。使用 `config --quiet` 检查语法；普通 `docker compose config` 会展开运行环境，禁止把完整输出贴入日志、聊天或验收文档。

| 使用场景 | 后端地址 / 端口 | MySQL 地址 / 端口 |
|---|---|---|
| 本地开发，保持既有配置 | `http://127.0.0.1:5000` | 宿主 `127.0.0.1:3306` |
| 从宿主访问 Docker | `http://127.0.0.1:5555` → 容器 8000 | `127.0.0.1:3406` → 容器 3306 |
| Docker 服务之间 | 后端监听 8000 | `db:3306` |

Docker 端口默认仅绑定 `127.0.0.1`。客户端默认服务器地址仍为开发地址 5000，连接 Docker 时在设置页保存 `http://127.0.0.1:5555`，切换后重新登录。首次启动尚无可用会话时，也可在 `frontend/` 下用 `EASYFILL_FLASK_BASE_URL=http://127.0.0.1:5555 npm run dev` 指定服务；环境变量优先于持久设置。Docker 不修改开发端口或客户端默认值。

如默认端口已占用，在每次 Compose 操作的 shell 环境中指定覆盖值：

```bash
MYSQL_HOST_PORT=13406 BACKEND_HOST_PORT=15555 docker compose up -d --build
```

覆盖只改变宿主映射；客户端相应连接 15555，容器间数据库仍走 `db:3306`。Compose 的 `environment` 固定覆盖 `backend/.env` 中的开发 `EASYFILL_DATABASE_URL`，容器使用专用应用账号连接自己的 MySQL `easyfill` 库，不连接宿主 3306。Compose 中的 MySQL 应用密码与初始化 root 密码是公开的本机演示配置，禁止用于公开生产部署。MySQL 初始化变量仅在首次空卷时生效，已有卷改密码需要另行执行数据库密码变更。

### 数据与启动行为

首次使用全新卷时，MySQL 创建独立空库，入口依次执行配置校验、应用账号连接重试（约 60 秒上限）、`alembic upgrade head`、Provider 激活，再运行 `waitress-serve --threads=8 --port=8000 src.app:app`。配置、数据库等待或迁移失败会停止后端；Provider 激活失败仅记录脱敏告警，保留 HTTP 服务供排障。

这里的迁移只创建或升级表结构。宿主旧库的用户、任务和检查点不会自动复制，旧账号需在 Docker 服务重新注册；旧库保持原状。Electron 的 SQLite、本地资料库与任务文件仍由客户端管理，不随 MySQL 容器化迁移。旧库导入应另行安排备份、停写窗口、校验和回滚，本部署不执行搬迁。

MySQL 数据与后端任务暂存分别保存在项目作用域的 `easyfill-mysql-data`、`easyfill-backend-tmp` 命名卷中，不挂载宿主旧数据库目录。正常停止并移除容器时保留卷，下一次启动继续使用原数据：

```bash
docker compose down
docker compose up -d
```

**删除数据的操作：** `docker compose down -v` 会删除本栈命名卷中的账号、任务与暂存文件，无法靠重新构建镜像恢复。只有确认已备份且要清空本 Docker 环境时才使用；日常停止不要加 `-v`。

### 模型配置与重激活

启动脚本比较 Provider、模型、适配器和能力版本四元组：一致则跳过，否则通过既有 Registry 完整检查链激活；失败保留上一可用配置。`/api/provider/status` 中的健康与认证状态是最后一次激活检查的历史快照，跳过激活不代表已经重新检查当前网络或 Key。`/api/health` 只探测数据库连通，也不代表模型可用；完整验收还需真实任务成功。

修改 `backend/.env` 的模型或 Key 后，重新创建后端容器以读取新环境；仅执行 `docker compose restart backend` 不更新环境。随后可强制重跑激活检查链，同模型换 Key 时也适用：

```bash
docker compose up -d --force-recreate backend
docker compose exec backend python docker/activate_provider.py --force
```

手动激活工具只组合配置、数据库工厂和 Registry，不导入 Flask 应用，不触发应用启动恢复钩子。正常后端进程重启仍会将遗留 `generating/analyzing` 任务按既有恢复规则置为失败；请等待运行中任务完成后再重建服务。历史任务的模型绑定不会随当前配置改写。

### 排障与验收

```bash
docker compose ps
docker compose logs --tail=100 db backend
docker compose exec backend python -m alembic current
```

- `.env` 缺失：先在仓库根配置 `backend/.env`；Compose 会拒绝缺失的必需文件。
- 后端提示部署配置无效：检查非空 `EASYFILL_SECRET_KEY`；不要通过删除密钥校验绕过。
- 端口占用：按上面的 shell 环境覆盖映射，开发后端仍使用 5000。
- 数据库等待超时或迁移失败：查看 `db` 健康与迁移日志，核对卷是否来自本项目；不要把容器 DSN 改为宿主旧库作为临时修复。
- 后端 healthy 但模型不可用：检查 Provider 状态、容器出网与百炼配置，再执行 `--force`；状态快照为 healthy 时仍需实际任务验证。
- 改密钥后旧登录失效：JWT Secret 变化会使旧 Token 无效，重新登录；仅换百炼 Key 不要求改 JWT Secret。
- Compose 不识别 `env_file.required`：使用支持该语法的 Docker Compose 版本，再执行 `config --quiet` 验证。

接口验收入口为 Apifox 项目 **EasyFill（8789115）/ main → 自动化测试 →《Docker部署验收-5555健康鉴权与任务隔离》（8907197）**，选择环境 **《Docker本机验收（后端5555）》（50003755）** 运行。场景 URL 固定为 5555，覆盖健康、Provider、随机注册、登录、任务创建、查询、取消与登出；基线为 8 请求、19 断言全部通过。场景只使用独立 Docker 测试数据，Token 为运行时局部变量，不保存响应详情。真实百炼生成、SSE、重启后 Token 和卷持久化的操作及证据见[Docker 逐波验收记录](../notes/accept/20261028223550-后端Docker化部署开发计划/)。
