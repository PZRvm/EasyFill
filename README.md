<div align="center">

<img src="docs/assets/easyfill-icon.png" alt="EasyFill 图标" width="128" />

<h1>EasyFill（易填通）</h1>

<p><strong>让每一个填写结果，都能回到可信来源。</strong></p>

<p>面向高校学生与教师的桌面端智能填表工具<br />
大学生创新创业训练计划（大创）项目</p>

<p>
  <img src="https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white" alt="Electron" />
  <img src="https://img.shields.io/badge/React-61DAFB?logo=react&logoColor=black" alt="React" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Flask-000000?logo=flask&logoColor=white" alt="Flask" />
  <img src="https://img.shields.io/badge/MySQL-4479A1?logo=mysql&logoColor=white" alt="MySQL" />
  <img src="https://img.shields.io/badge/LangGraph-1C3C3C" alt="LangGraph" />
  <img src="https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white" alt="Docker" />
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT" />
</p>

</div>

## 项目简介

奖学金申请、创新项目申报、课程材料统计……在高校里，填表往往意味着从成绩单、简历、证书等多份材料里反复查找信息，再逐格录入指定表格，还要提防填错、遗漏和材料之间的口径冲突。

EasyFill 把这件事交给大模型完成一次**联合分析**：用户选择一张目标 Excel 和若干来源材料，系统给出每个字段的填写建议及其来源，用户处理风险字段、逐项审核后，生成一份新的 Excel。

直接让 AI「帮忙填表」最大的顾虑是编造和无法核对，因此本项目的核心设计是：**AI 只给建议，人掌握最终值，每个值都能回到来源。**

- **完整上下文，不做截断**：目标表与全部来源材料完整进入同一次模型请求；超出模型容量时阻止分析并提示调整材料，不摘要、不抽样。
- **四类字段状态**：`已确认`（有来源）、`AI 推断`、`信息缺失`、`多源冲突`。后三类必须人工处理，任务才能进入填写审核。
- **写入白名单**：由目标表识别出的 Form Schema 决定哪些单元格可以写入，其余区域一律不碰；结果写入新文件，原始模板保持不变。
- **写入后确定性校验**：检查必填、格式、长度、逻辑（如日期倒挂）以及读回一致性，问题进入报告而不是被静默忽略。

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

> 演示中的人物、院校与号码均为虚构合成数据，样例文件见 [`docs/demo/`](docs/demo/)。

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

## 部署与运行

### 环境要求

- **Docker 与 Docker Compose ≥ 2.24**（Docker Desktop、OrbStack 均可）——用于一键部署后端
- **Node.js ≥ 22.12**（仓库 `.nvmrc` 固定为 22.20.0，可用 `nvm use` 切换）——运行桌面客户端
- **Python ≥ 3.12**（仅本地开发后端时需要）
- **一个阿里云百炼 API Key**（在[阿里云百炼控制台](https://bailian.console.aliyun.com/)创建）

### 方式一：Docker 部署后端（推荐）

**第 1 步：配置服务端环境变量。** `backend/.env` 只保存在本机，已被 `.gitignore` 与 `.dockerignore` 排除，不会进入仓库或镜像。

```bash
cp -n backend/.env.example backend/.env
```

编辑 `backend/.env`，至少填写：

| 变量 | 说明 |
| --- | --- |
| `EASYFILL_SECRET_KEY` | JWT 签名密钥，建议 32 字节以上随机串；Docker 部署下留空会拒绝启动 |
| `EASYFILL_BAILIAN_API_KEY` | 阿里云百炼 API Key，仅服务端使用 |
| `EASYFILL_BAILIAN_MODEL_ID` | 目标模型，当前为 `qwen3.8-flash` |

**第 2 步：构建并启动。** 后端发布在 `127.0.0.1:5555`，MySQL 在 `127.0.0.1:3406`，均只绑定本机回环地址。首次启动会自动建库、执行数据库迁移并激活模型服务。

```bash
docker compose up -d --build
docker compose ps                                # 等待 db 与 backend 均为 healthy
curl --fail http://127.0.0.1:5555/api/health     # 返回 "status": "ok" 即部署成功
```

**第 3 步：启动桌面客户端。**

```bash
cd frontend
npm install
EASYFILL_FLASK_BASE_URL=http://127.0.0.1:5555 npm run dev
```

也可以直接 `npm run dev`，再到应用内的「系统设置」页把服务器地址改为 `http://127.0.0.1:5555`。

**第 4 步：注册并开始使用。** 在登录页点击「创建账户」注册，然后点击「新建填表任务」：选择目标 Excel → 添加来源材料 → 勾选发送确认 → 开始分析。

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

### 用示例数据体验

[`docs/demo/sample-data/`](docs/demo/sample-data/) 提供一套虚构的「奖学金申请」样例，覆盖了产品要处理的三类风险：

| 文件 | 角色 | 设计点 |
| --- | --- | --- |
| `奖学金申请表.xlsx` | 目标表 | 17 个待填字段，含必填项、长度约束与两处长文本区 |
| `个人简历.docx` | 来源材料 | 出生年月写成了 `2004年5月`（笔误） |
| `学籍成绩单.pdf` | 来源材料 | 出生年月为 `2003年11月` → 与简历**冲突** |
| `获奖证书.png` | 来源材料 | 图片类来源，验证多模态识读 |
| `社会实践说明.txt` | 来源材料 | 为个人简介提供归纳素材 |

新建填表任务 → 选择目标工作簿 `奖学金申请表.xlsx` → 添加其余 4 份来源材料 → 粘贴下方提示词 → 勾选发送确认 → 开始分析。

> 请根据所选材料填写奖学金申请表。客观信息以材料为依据，发现不一致时标明冲突，缺失内容不要编造。个人简介可依据已有经历简要整理，供我审核后确认。

通常可以看到：「出生年月」被判为多源冲突，「奖学金发放银行卡号」被判为信息缺失（任何材料里都没有），「个人简介」为 AI 推断。模型输出具有不确定性，实际状态以当次结果为准。

## 技术架构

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

| 层 | 技术选型 | 职责 |
| --- | --- | --- |
| 桌面端 | Electron、React 19、TypeScript、styled-components、better-sqlite3、ExcelJS、Zod | 安全地选择和保存文件、构建 Form Schema、承载人工审核、写入新的 Excel 并保存产物 |
| 后端 | Flask、SQLAlchemy、Alembic、LangGraph、MarkItDown、PyJWT、waitress | JWT 鉴权、远程任务登记、分析与生成编排、Provider 适配、服务端临时文件生命周期 |
| 模型 | 阿里云百炼（OpenAI 兼容端点） | 目标表与全部材料的联合分析、Markdown 生成；所有模型调用只发生在后端 |
| 数据 | MySQL 8（InnoDB / utf8mb4） | 账户、远程任务、分析检查点与 Provider 绑定；本地任务数据保存在客户端 SQLite |

- **桌面端**：Renderer 不直接访问 Node.js、文件、数据库或 Flask，所有能力经 Preload 的类型化 IPC 白名单提供。
- **后端**：不建设个人知识库，不生成向量索引或 RAG 检索，任务结果不回写为跨任务知识。
- **Provider 可替换**：模型调用经统一 Provider 接口，适配层集中封装鉴权、能力声明与错误归一。

## 安全与隐私

- **密钥只在服务端**：百炼 Key 与 JWT 密钥仅通过 `backend/.env` 注入后端进程，客户端永远拿不到。
- **Electron 安全边界**：`contextIsolation` 与 `sandbox` 开启，Renderer 无 Node 集成；IPC 出入参均做运行时校验。
- **发送前确认**：勾选确认后，材料才会上传到自己的后端并交给配置的 AI 服务。
- **数据边界**：任务文件副本、本地数据库与产物保存在本机；服务端临时文件有台账，任务结束或删除后清理。
- **不改原件**：原始 Excel 保持不变，结果始终写入新文件。

## 测试

| 范围 | 命令 | 规模 |
| --- | --- | --- |
| 前端单元与集成测试 | `npm test`（Vitest + Testing Library） | 77 个文件 · 929 个用例 |
| 前端端到端测试 | `npm run test:e2e`（Playwright 启动真实 Electron） | 25 个用例 |
| 前端静态检查 | `npm run typecheck`、`npm run lint` | Main / Preload / Renderer 全量类型检查 |
| 后端测试 | `pytest`（每个用例独立 MySQL schema） | 751 个用例 |
| 后端静态检查 | `ruff check .`、`ruff format --check .` | — |

自动化测试使用后端自带的确定性测试 Provider，不依赖真实模型；真实模型验收单独记录。前端命令在 `frontend/` 下执行，后端命令在 `backend/` 下激活虚拟环境后执行。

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

## 路线图

- macOS / Windows 安装包发布
- 接入校内或其他 OpenAI 兼容的模型服务

## 已知限制

- 一次只处理一张目标 `.xlsx`，不支持目标 DOCX / PDF 与多目标表并行。
- 真实模型的输出偶发不符合结构约束（例如返回空结果或多余字段），此时任务会以 `PROVIDER_INVALID_OUTPUT` 失败，需要修改任务提示词或调整材料后重新执行。

## 参与开发

```bash
cd frontend && npm run typecheck && npm run lint && npm test && npm run test:e2e && npm run build
cd backend  && ruff check . && ruff format --check . && pytest
```

提交包含 `frontend/` 改动时，`pre-commit` Hook 会自动执行 `npm run lint`。目录约定、编码风格与安全规则见 [`AGENTS.md`](AGENTS.md)。

## 许可证

本项目基于 [MIT License](LICENSE) 开源，可自由使用、修改与分发，请保留版权声明与许可声明。
