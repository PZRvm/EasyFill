<div align="center">

# EasyFill（易填通）

**让每一个填写结果，都能回到可信来源。**

面向高校学生与教师的桌面端智能填表工具：把目标 Excel 和全部来源材料交给大模型一次联合分析，
每一个填写建议都带来源、可审核、可追溯，最终生成一份新的 Excel。

Electron · React 19 · TypeScript · Flask · LangGraph · MySQL 8 · 阿里云百炼

</div>

## 演示视频

<p align="center">
  <a href="docs/demo/easyfill-demo.mp4">
    <img src="docs/demo/easyfill-demo-poster.png" alt="点击播放 EasyFill 演示视频" />
  </a>
  <br />
  <sub>点击图片播放完整演示（71 秒，带步骤字幕）。真实应用 + Docker 部署的后端 + 真实模型录制，仅剪短了模型等待时间。</sub>
</p>

<!-- 想让视频在 README 中直接内嵌播放：在 github.com 网页端编辑本文件，把 docs/demo/easyfill-demo.mp4
     拖入编辑框，再用生成的 user-attachments 链接替换上方图片即可（网页端上传才能内嵌，命令行做不到）。 -->

### 流程速览（12 秒加速剪辑）

![EasyFill 填表流程速览](docs/demo/easyfill-demo.gif)

> 演示中的人物、院校与号码均为虚构合成数据，样例文件与生成脚本见 [`docs/demo/`](docs/demo/)。

## 为什么可信

直接让大模型"帮忙填表"最大的顾虑是编造和无法核对。EasyFill 的产品原则是：**AI 只给建议，人掌握最终值，每个值都能回到来源。**

- **完整上下文，不做截断**：目标表与全部来源材料完整进入同一次模型请求；超出模型容量时阻止分析并提示调整材料，不摘要、不抽样、不做检索式截断。
- **四类字段状态**：`已确认`（有来源）、`AI 推断`、`信息缺失`、`多源冲突`。后三类必须人工处理，任务才能进入填写审核。
- **写入白名单**：由目标表识别出的 Form Schema 决定哪些单元格可以写入，其余区域一律不碰；结果写入新文件，原始模板保持不变。
- **写入后确定性校验**：检查必填、格式、长度、逻辑（如日期倒挂）以及读回一致性，问题进入报告而不是被静默忽略。

## 核心功能

| 模块 | 能力 |
| --- | --- |
| 填表任务 | 一张目标 `.xlsx` + 多份来源材料（PDF / Word / Excel / TXT / PNG / JPG）；可附加任务提示词；修改输入后重新执行会产生新的分析版本 |
| 模型联合分析 | 阿里云百炼 OpenAI 兼容端点（当前 `qwen3.8-flash`，支持图片输入）；结构化输出经服务端校验通过后才成为字段决策 |
| 风险字段处理 | 冲突候选选择、缺失字段人工补充或生成 AI 草稿、推断建议接受 / 编辑 / 保持为空；每条建议都可打开来源抽屉查看文件、位置与摘录 |
| 填写审核 | 逐字段核对最终值与来源；覆盖已有值、选填留空需要显式确认后才能生成 |
| 生成与校验 | 写入新的 Excel 工作簿；校验器输出错误与警告；结果页展示填写完成率、来源覆盖率与真实产物预览 |
| 版本与历史 | 分析版本记录与版本说明、两个版本并排对比、产物按版本累积、导出任意版本 |
| 生成任务 | 基于任务提示词与材料生成 Markdown，SSE 实时预览，支持取消与断线恢复 |
| 资料库 | 仅保存元数据（名称、描述、标签）的本地资料管理；创建任务时主动选择，才会作为来源材料参与分析 |
| 账户与部署 | JWT 登录；Flask + MySQL 后端可用 Docker 一键部署 |

## 工作流程

```mermaid
flowchart LR
    A[选择目标表与来源材料] --> B[模型联合分析]
    B --> C{字段状态}
    C -->|已确认| E[填写审核]
    C -->|冲突 / 缺失 / 推断| D[风险字段处理]
    D --> E
    E --> F[生成新的 Excel<br/>校验 · 预览 · 导出]
```

## 界面一览

| 新建填表任务：目标表、来源材料与提示词 | 风险字段处理：打开来源抽屉核对依据 |
| --- | --- |
| <img src="docs/demo/screenshots/01-task-create.jpg" alt="新建填表任务" /> | <img src="docs/demo/screenshots/02-risk-fields.jpg" alt="风险字段处理与来源抽屉" /> |
| **填写审核：最终值与来源逐项可追溯** | **填写结果：指标、校验与真实 Excel 预览** |
| <img src="docs/demo/screenshots/03-review.jpg" alt="填写审核" /> | <img src="docs/demo/screenshots/04-result.jpg" alt="填写结果" /> |

## 快速开始

### 环境要求

- Node.js ≥ 22.12（仓库 `.nvmrc` 固定为 22.20.0，可用 `nvm use` 切换）
- Python ≥ 3.12（本地开发后端时需要）
- Docker 与 Docker Compose ≥ 2.24（Docker 部署后端时需要；Docker Desktop、OrbStack 均可）
- 一个阿里云百炼 API Key

### 方式一：Docker 部署后端（推荐）

1. 配置服务端环境变量。`backend/.env` 只保存在本机，已被 `.gitignore` 与 `.dockerignore` 排除，**绝不会进入仓库或镜像**。

   ```bash
   cp -n backend/.env.example backend/.env
   ```

   编辑 `backend/.env`，至少填写：

   | 变量 | 说明 |
   | --- | --- |
   | `EASYFILL_SECRET_KEY` | JWT 签名密钥，建议 32 字节以上随机串；Docker 部署下留空会拒绝启动 |
   | `EASYFILL_BAILIAN_API_KEY` | 阿里云百炼 API Key，仅服务端使用 |
   | `EASYFILL_BAILIAN_MODEL_ID` | 目标模型，当前为 `qwen3.8-flash` |

   容器内的数据库连接由 Compose 固定注入，`EASYFILL_DATABASE_URL` 仍用于本地开发。

2. 构建并启动（后端 `127.0.0.1:5555`，MySQL `127.0.0.1:3406`，均只绑定本机回环地址）。

   ```bash
   docker compose up -d --build
   docker compose ps                      # 等待 db 与 backend 均为 healthy
   curl --fail http://127.0.0.1:5555/api/health
   curl --fail http://127.0.0.1:5555/api/provider/status
   ```

3. 启动桌面客户端并连接 Docker 后端。首次启动时在登录页点击「创建账户」注册，然后新建填表任务。

   ```bash
   cd frontend
   npm install
   EASYFILL_FLASK_BASE_URL=http://127.0.0.1:5555 npm run dev
   ```

   也可以先 `npm run dev` 再到「系统设置」页把服务器地址改为 `http://127.0.0.1:5555`。

### 方式二：本地开发

```bash
# 后端：Flask + MySQL（需要本机可用的 MySQL 8.x，端口 3306）
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
cp -n .env.example .env                 # 填写密钥、百炼 Key 与本机 MySQL DSN
set -a && source .env && set +a
python -m alembic upgrade head          # 迁移只读 shell 环境，需先显式加载 .env
python -m flask --app src.app run --host 127.0.0.1 --port 5000

# 前端：Electron（另开一个终端）
cd frontend
npm install
npm run dev                             # 默认连接 http://127.0.0.1:5000
```

### 用示例数据走一遍

[`docs/demo/sample-data/`](docs/demo/sample-data/) 提供一套虚构的「奖学金申请」样例，覆盖了产品要处理的三类风险：

| 文件 | 角色 | 设计点 |
| --- | --- | --- |
| `奖学金申请表.xlsx` | 目标表 | 17 个待填字段，含必填项、长度约束与两处长文本区 |
| `个人简历.docx` | 来源材料 | 出生年月写成了 `2004年5月`（笔误） |
| `学籍成绩单.pdf` | 来源材料 | 出生年月为 `2003年11月` → 与简历**冲突** |
| `获奖证书.png` | 来源材料 | 图片类来源，验证多模态识读 |
| `社会实践说明.txt` | 来源材料 | 为个人简介提供归纳素材 |

操作步骤：新建填表任务 → 选择目标工作簿 `奖学金申请表.xlsx` → 添加其余 4 份来源材料 → 粘贴下方提示词 → 勾选发送确认 → 开始分析。

> 请根据所选材料填写奖学金申请表。客观信息以材料为依据，发现不一致时标明冲突，缺失内容不要编造。个人简介可依据已有经历简要整理，供我审核后确认。

通常可以看到：「出生年月」被判为多源冲突，「奖学金发放银行卡号」被判为信息缺失（任何材料里都没有），「个人简介」为 AI 推断。模型输出具有不确定性，实际状态以当次结果为准。

## 架构概览

```mermaid
flowchart LR
    subgraph Desktop[Electron 桌面端]
        R[Renderer<br/>React 界面] -->|window.easyfill| P[Preload<br/>类型化 IPC 白名单]
        P --> M[Main<br/>本地文件 · SQLite · Excel 写入 · 校验]
    end
    M -->|HTTP + SSE| API[Flask 后端<br/>鉴权 · 任务编排 · 临时文件台账]
    API --> W[LangGraph 工作流<br/>文件适配 · 分析 · 生成]
    W --> LLM[阿里云百炼]
    API --> DB[(MySQL)]
```

- **桌面端**负责安全地选择和保存文件、构建 Form Schema、承载人工审核、写入新的 Excel 并保存产物；Renderer 不直接访问 Node.js、文件、数据库或 Flask。
- **后端**负责 JWT 鉴权、远程任务登记、分析与生成编排、Provider 适配和服务端临时文件生命周期。所有模型调用都只发生在后端。
- **不做的事**：不建设个人知识库，不生成向量索引或 RAG 检索，任务结果不回写为跨任务知识。

## 安全与隐私

- **密钥只在服务端**：百炼 Key 与 JWT 密钥仅通过 `backend/.env` 注入后端进程，客户端永远拿不到；`.env` 及其变体被 Git 与 Docker 构建上下文双重排除。
- **Electron 安全边界**：`contextIsolation` 与 `sandbox` 开启，Renderer 无 Node 集成；Preload 只暴露固定的类型化方法，IPC 出入参均做运行时校验。
- **发送前确认**：勾选确认后，材料才会上传到自己的后端并交给配置的 AI 服务；不做静默上传。
- **数据边界**：任务文件副本、本地数据库与产物保存在本机；服务端临时文件有台账，任务结束或删除后清理。
- **不改原件**：原始 Excel 保持不变，结果始终写入新文件。

## 测试与质量

| 范围 | 命令 | 覆盖 |
| --- | --- | --- |
| 前端 | `npm run typecheck` / `npm run lint` | Main、Preload、Renderer 类型检查与 ESLint |
| 前端 | `npm test` | Vitest + Testing Library 单元与集成测试 |
| 前端 | `npm run test:e2e` | Playwright 启动真实 Electron，对接真实 Flask 与隔离 MySQL schema 的核心链路 |
| 后端 | `ruff check .` / `ruff format --check .` | 静态检查与格式 |
| 后端 | `pytest` | 单元、契约与集成测试，每个用例使用独立 MySQL schema |

自动化测试使用后端自带的确定性测试 Provider，不依赖真实模型；真实模型验收单独留证。前端 E2E 的前置条件见 [`frontend/README.md`](frontend/README.md)。

## 项目结构

```text
EasyFill/
├── frontend/               Electron 桌面端（electron-vite）
│   ├── src/main/           窗口、IPC、本地存储、Excel 写入与校验
│   ├── src/preload/        类型化 IPC 白名单桥接
│   ├── src/renderer/       React 界面
│   ├── src/shared/         DTO、常量与 Zod 契约
│   └── tests/e2e/          Playwright 端到端测试
├── backend/                Flask 后端
│   ├── src/agent/          文件适配、LangGraph 工作流、Provider 适配
│   ├── src/api/            HTTP 路由与 Schema
│   ├── src/persistence/    SQLAlchemy 持久层
│   ├── docker/             容器入口与 Provider 激活脚本
│   └── tests/              pytest
├── docs/                   需求、设计规格、架构说明与演示材料
└── docker-compose.yml      后端 + MySQL 一键部署
```

## 文档

| 文档 | 说明 |
| --- | --- |
| [产品需求文档](docs/PRD.md) | 产品定位、直接上下文业务流程、边界和验收标准 |
| [MVP 功能清单](docs/MVP功能清单.md) | MVP 功能范围与明确不做的能力 |
| [MVP 设计规格](docs/spec-design-easyfill-mvp.md) | DTO、HTTP / Preload 接口、Provider 契约、验收和测试策略 |
| [项目开发进度](docs/process.md) | 已完成历史、范围重构状态和下一阶段工作 |
| [开发阶段计划](docs/development/development-stages.md) | 从前端契约调整到直接上下文联调的阶段安排 |
| [前端界面草图](docs/design/20260815152246-前端界面草图.md) | 任务附件、审核、报告等页面和状态 |
| [分阶段开发路线](docs/steps/README.md) | 累计交付阶段的入口与完成门禁 |
| [前端项目骨架说明](docs/architecture/frontend-structure.md) | Electron 三进程、任务文件、上下文准备、Preload API 和安全约束 |
| [后端项目骨架说明](docs/architecture/backend-structure.md) | Flask 分层、直接上下文分析、Provider、临时文件边界与 Docker 部署契约 |
| [数据库说明](docs/architecture/database-design.md) | 本地任务附件、字段结果、产物版本及后端最小状态 |
| [接口文档](docs/api/README.md) | HTTP 接口清单 |

## 当前阶段与已知限制

- 阶段 8（校验、报告、历史与清理）已完成，阶段 9 联调进行中，进度见[项目开发进度](docs/process.md)。
- 一次只处理一张目标 `.xlsx`，不支持目标 DOCX / PDF 与多目标表并行。
- 当前接入的 AI 服务为阿里云百炼；校内或其他 OpenAI 兼容服务的适配位已预留，尚未实现。
- 真实模型的输出偶发不符合结构约束（例如返回空结果或多余字段），此时任务会以 `PROVIDER_INVALID_OUTPUT` 失败且不可直接重试，需要修改任务提示词或调整材料后重新执行。

## 开发贡献

提交前请在 `frontend/` 与 `backend/` 分别运行全部质量检查；提交包含 `frontend/` 改动时，`pre-commit` Hook 会自动执行 `npm run lint`。目录约定、编码风格与安全规则见 [`AGENTS.md`](AGENTS.md)，Pull Request 需说明变更范围、验证命令与关联需求。
