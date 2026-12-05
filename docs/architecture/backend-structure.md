# 后端项目骨架说明

> 版本：2.7（2026-09-04 服务端数据库切换 MySQL 已随迁移批次落地：后端 453 测试与 E2E 14 项全绿、并发插入验收通过；开发库 easyfill_rebuild，详见 database-design §5）
>
> 更新日期：2026-09-03
>
> 范围基准：[PRD 3.3](../PRD.md) 与 [MVP 功能清单 3.3](../MVP功能清单.md)

## 1. 后端职责

Flask 后端负责用户鉴权、任务所有权、来源文件完整内容适配（任务执行时逐文件调用 MarkItDown【3.3 变更】）、Provider 管理、完整任务上下文提交、模型结构化输出校验、人工介入状态和校验编排【容量精确复核已移除，2026-09】。

```text
Electron 任务
├── 一张目标 .xlsx
├── Form Schema
└── 全部来源文档（原始文件）
        ↓ 整批上传（multipart）
Flask API
        ↓ 逐文件 MarkItDown 内容适配【3.3 变更】
        ↓ 完整性复核（基于适配后实际内容；容量复核已移除 2026-09）
Direct-Context Workflow
        ↓
LLM Provider（百炼，后续可替换学校服务）
```

后端明确不负责：

- 任何资料库能力：本地资料库（仅元数据，PRD 3.1）是 Electron 客户端的私有归档，后端不提供资料库接口、不接收资料库文件【3.1 追加】；
- 按文档生成 DocumentUnit 或 Fact；
- 建立 FTS、向量索引、Embedding 或 RAG；
- 把模型结果沉淀为跨任务用户知识；
- 直接扫描客户端文件系统或接受客户端绝对路径。

## 2. 推荐技术栈

- Python 3.12+（本机 3.13.9）
- 依赖管理：venv 虚拟环境 + `requirements.txt` / `requirements-dev.txt`【2026-09-02 裁决】
- Flask：HTTP API 与管理命令
- Pydantic：请求、响应和模型输出校验
- MarkItDown：来源文件完整内容适配（任务执行时逐文件调用，覆盖 PDF/DOCX/XLSX/TXT/图片）【3.3 变更】
- LangGraph：任务状态、有限重试和 Human-in-the-loop
- SQLAlchemy 2.x + Alembic：用户、远程任务、检查点和 Provider 配置建模与迁移【2026-09-04 裁决，已落地】服务端数据库为 **MySQL 8.x**（InnoDB、utf8mb4、PyMySQL 1.2.0 驱动，连接经 `EASYFILL_DATABASE_URL` DSN 注入；测试同引擎独立测试库）——SQLite 整库单写锁无法支撑多客户端并发插入，故弃用；既有迁移的 `batch_alter_table` 写法在 MySQL 方言退化为原生 ALTER，兼容保留
- MySQL 8.x（PyMySQL）：服务端唯一数据库引擎；主键 `CHAR(36)`、时间列 `DATETIME` naive 北京墙钟、JSON 列用原生 `JSON` 类型；客户端仍为 better-sqlite3（Electron 本地单用户库，无并发写问题），两库边界见 database-design §8
- JWT：EasyFill 会话鉴权（PyJWT，HS256；claims 含 sub/token_id/iat/exp）【阶段 5 落地】
- Provider SDK 或受控 HTTP Client：百炼及后续学校服务（阶段 5 裁决：httpx + OpenAI 兼容端点，不引入 dashscope SDK）
- markitdown：来源文件逐文件内容适配（PDF/DOCX/XLSX/TXT/图片 extras）【阶段 5 落地】
- langgraph：任务状态、有限重试和 Human-in-the-loop（阶段 5 仅用 StateGraph 顺序边）【阶段 5 落地】
- waitress：生产启动入口 `waitress-serve --port=8000 src.app:app`（开发入口 `flask --app src.app run`；均为应用工厂同一入口）【阶段 5 落地】
- ruff：lint 与格式化；pytest：单元、契约和集成测试

依赖版本以 `requirements.txt` 的 pip freeze 固化为准，安装时选取适配本机 Python 3.13 的最新稳定版（2026-09 基线：Flask 3.1.3、SQLAlchemy 2.0.52、Alembic 1.19.1、Pydantic 2.13.5、ruff 0.16.5、pytest 9.1.1，均官方支持 Python 3.13）。

LangGraph 只表达任务编排，不增加检索或逐文档事实抽取节点。

## 3. 目录结构

```text
backend/
├── requirements.txt               # 运行时依赖（pip freeze 固化版本）
├── requirements-dev.txt           # 开发依赖（pytest、ruff）
├── ruff.toml                      # lint 与格式化配置（行宽 100）
├── .env.example                   # 环境变量样例（无真实 Secret）
├── alembic.ini
├── data/                          # 任务文件磁盘兜底 tmp/（gitignore）；服务端数据库自 2026-09-04 裁决起为外部 MySQL，不再落本地库文件
├── src/                           # 单一项目，模块直挂 src/，不建 easyfill 包名层【2026-09-02 裁决】
│   ├── app.py
│   ├── config.py
│   ├── errors.py
│   ├── schemas/                   # 仅跨模块共享 Schema（统一响应信封等），模块私有 Schema 不放这里
│   │   └── responses.py
│   ├── api/                       # 按模块纵向切分，每模块固定 router.py + service.py + schema.py 三件套【2026-09-02 裁决】
│   │   ├── health/                # 简单模块示例：三件套文件即可
│   │   │   ├── router.py          # 路由与请求校验（GET /api/health）
│   │   │   ├── service.py         # 模块业务编排（DB 连通探针）
│   │   │   └── schema.py          # 模块请求/响应模型
│   │   ├── provider/
│   │   │   ├── router.py
│   │   │   ├── service.py
│   │   │   └── schema.py
│   │   ├── auth/                  # 阶段 4：service 内容多时由 service.py 升级为 service/ 目录按功能拆分
│   │   │   ├── router.py
│   │   │   ├── service/
│   │   │   │   ├── auth_service.py
│   │   │   │   ├── password.py
│   │   │   │   └── jwt.py
│   │   │   └── schema.py
│   │   └── tasks/                 # 阶段 4：service 与 schema 均升级为目录的完整示例
│   │       ├── router.py
│   │       ├── service/
│   │       │   ├── task_service.py
│   │       │   ├── analysis_service.py
│   │       │   ├── temporary_file_service.py
│   │       │   └── validation_service.py
│   │       └── schema/
│   │           ├── task_file.py
│   │           ├── context_budget.py
│   │           ├── form_schema.py
│   │           ├── direct_analysis.py
│   │           ├── field_decision.py
│   │           └── report.py
│   ├── agent/                     # AI 相关目录统一收拢【2026-09-02 裁决】
│   │   ├── providers/             # LLM Provider 抽象与适配（Registry、Mock、百炼、School）
│   │   │   ├── base.py
│   │   │   ├── registry.py
│   │   │   ├── file_lifecycle.py
│   │   │   ├── auth/
│   │   │   │   ├── api_key.py
│   │   │   │   ├── service_token.py
│   │   │   │   └── delegated_user.py
│   │   │   ├── mock.py
│   │   │   ├── bailian.py
│   │   │   └── school.py
│   │   ├── workflows/             # LangGraph 直接上下文工作流（State、路由与节点）
│   │   │   ├── graph.py
│   │   │   ├── state.py
│   │   │   ├── routing.py
│   │   │   └── nodes/
│   │   │       ├── verify_task_files.py
│   │   │       ├── adapt_source_files.py
│   │   │       ├── verify_context_budget.py
│   │   │       ├── analyze_direct_context.py
│   │   │       ├── validate_model_output.py
│   │   │       ├── await_human_review.py
│   │   │       ├── validate_fill_result.py
│   │   │       └── build_report.py
│   │   └── adaptation/            # MarkItDown 逐文件内容适配
│   │       ├── markitdown_adapter.py
│   │       └── completeness.py
│   ├── commands/
│   │   └── provider.py
│   └── persistence/
│       ├── db.py
│       ├── models.py
│       ├── repositories.py
│       └── migrations/
└── tests/
    ├── unit/
    ├── contract/
    └── integration/

说明：
- `src` 是唯一顶层包（应用入口 `flask --app src.app`）。
- providers、workflows、adaptation 均为 AI 相关能力，统一收纳于 `src/agent/` 之下，阶段 4 起逐模块填充实现。
- `src/api/` 按模块纵向切分：每个模块目录固定包含 `router.py`、`service.py`、`schema.py`；当 `service.py` 或 `schema.py` 内容膨胀时，升级为 `service/`、`schema/` 目录并按功能拆分多个文件（目录内 `__init__.py` 聚合导出，`router.py` 只依赖聚合入口）。
- 跨模块共享的 Schema（统一响应信封等）放顶层 `src/schemas/`，不得放入单一模块；模块间不互相 import 对方内部文件。
```

阶段 5 落地实况（2026-09-04，容量门禁移除后 2026-09-05 修订）：`api/auth/`（三件套 + require_auth 装饰器）与 `api/tasks/`（router + service/task_service + schema/{task_io,generation}）已从占位变为真实实现；`agent/adaptation/`（markitdown_adapter、completeness）、`agent/providers/`（base、registry、mock、bailian、school、file_lifecycle、auth/api_key）与 `agent/workflows/`（state、graph、四节点）全部落地。目录树中 `api/tasks/schema/` 下属填表阶段的 `form_schema.py` 等文件仍为阶段 6 待落形状。容量精算服务（capacity_service.py、schema/budget.py 与 capacity-check 端点）已按产品决策删除（2026-09：1M 上下文模型下容量门禁不再有意义，图片类材料无法估算），生成工作流为 verify_task_files → adapt_source_files → generate_output → validate_model_output 四节点，图片类适配改为占位符通过（不做 OCR）；生成载荷 `images` 分片承载顶层图片与 docx 内嵌图片（base64 data URL，文本侧保留 `[图片k：文档名#媒体名]` 关联占位符，2026-09 多模态批次）。docx 内嵌图片经 `adaptation/embedded_images.py` 按文档序提取（png/jpeg，单图 7MB/单文档 9 张护栏，跳过项占位如实标注），嵌入图字节禁入检查点与日志（captured 排除 + 集成负向断言）。2026-09 第二批次（xlsx 与 PDF 嵌入图，`adaptation/pdf_pages.py` + `embedded_images.extract_xlsx_embedded_images`）行为口径：xlsx 内嵌图经 zip 级提取进入通道；PDF 经 pypdfium2 页级渲染（文字贫乏页或含大幅图片页转 PNG，护栏 8 页/150DPI）——**纯扫描 PDF 不再 FILE_UNREADABLE 阻断**（合成引导文本 + 页图进上下文），文字层 PDF 零渲染零回归，损坏文件仍阻断。2026-09 审查修复轮两项口径：trigger_generation 声明侧适配走 `include_multimodal=False` 轻量模式（仅服务一致性守卫的 file_name+content_hash 比对，页渲染/嵌入图提取只在权威侧跑一遍；轻量模式对 pdf 空文本豁免完整性抛错，由权威侧裁决文件成败）；生成载荷 `images` 分片受总载荷护栏 `MAX_TOTAL_IMAGE_BYTES`（原图合计 20MB，常量单源于 embedded_images）约束，超出按声明序降级并在所属文档 content 末尾如实标注未附上。任务来源文件字节存进程内 TaskFileStore + `backend/data/tmp/<task_id>/` 磁盘兜底，不落库（服务端表零 path 列）。

## 4. 分层约束

| 层 | 可以做 | 禁止做 |
|---|---|---|
| 模块 router（`api/<模块>/router.py`） | 鉴权、DTO 校验、multipart/文件引用接收、调用本模块 service | 拼 Prompt、直接访问 Provider 或数据库、保存客户端路径 |
| 模块 service（`api/<模块>/service.py` 或 `service/` 目录） | 所有权、整批文件校验、来源文件逐文件 MarkItDown 适配调度、上下文预算、用例编排、事务边界 | 建设资料库、索引或跨任务用户记忆；跨模块 import 其他模块内部文件 |
| Adaptation | 逐文件调用 MarkItDown 生成模型可读表示、完整性校验、docx 内嵌图片提取（`AdaptedFile.embedded_images`，2026-09 多模态批次）、声明侧轻量适配（`include_multimodal=False`：跳过多模态提取，文件级成败由工作流权威侧裁决）、适配版本记录【3.3 变更】 | 按相关性裁剪内容、生成 Fact/Embedding/索引、跨任务缓存适配结果 |
| Workflow | 状态转换、有限重试、人工暂停和恢复 | 逐文档事实抽取、相关片段检索、信任未校验模型文本 |
| Provider | 文件准备、模型调用、取消、临时文件删除、错误归一化 | 包含业务状态机或 Excel 写入规则 |
| Persistence | 用户、远程任务、绑定、最小检查点和审计 | 保存长期个人资料库、客户端绝对路径或完整敏感日志 |

## 5. Direct-Context 工作流

```mermaid
flowchart LR
    A["Verify Task Files"] --> B["Adapt Source Files (MarkItDown)"]
    B --> C["Verify Context Budget"]
    C --> D{"完整任务可一次处理?"}
    D -->|"否"| E["Return Blocking Error"]
    D -->|"是"| F["Analyze Direct Context"]
    F --> G["Validate Model Output"]
    G --> H{"输出有效?"}
    H -->|"否，仍可重试"| F
    H -->|"否，停止"| I["Return Provider Error"]
    H -->|"是"| J{"存在风险字段?"}
    J -->|"是"| K["Interrupt for Human Review"]
    K --> L["Resume"]
    J -->|"否"| M["Ready to Fill"]
    L --> M
    M --> N["Validate Fill Result"]
    N --> O["Build Report"]
```

约束：

- `Adapt Source Files` 对每份来源文件分别调用 MarkItDown，独立转换、独立成败；任一文件转换失败或产出为空时整批失败，不跳过、不降级【3.3 变更】。
- `Analyze Direct Context` 是唯一主模型分析节点。
- 该节点的输入包含目标表完整表示、Form Schema 和全部来源文件的适配结果。
- 重试时文件集合、Hash、Analysis Version 和 Provider Binding 必须保持不变。
- 不得增加 `Retrieve Knowledge`、`Match Retrieved Evidence`、Fact 抽取或向量召回节点。
- 客户端负责实际 Excel 写入；后端只接收写入摘要并编排校验。

## 6. 上下文与整批提交

后端必须基于逐文件 MarkItDown 适配后的实际内容精确计算并复核 Context Budget，不能只信任客户端的元数据粗估【3.3 变更】。

校验至少包括：

- 目标表存在且只有一张；
- 来源文件至少一份；
- 每份来源文件的 MarkItDown 适配成功且产出覆盖文件可读内容；
- 文件数量、单文件大小、MIME 和输入模式符合 Provider 能力；
- 客户端能力版本与任务 Provider Binding 一致；
- 基于适配结果的预计输入、预留输出和安全余量不超过 Provider 上限；
- 所有上传对象或 Provider 临时文件引用均属于当前任务和用户。

整批原子语义：

1. 所有文件校验通过前不得调用模型。
2. 任一 Provider 文件准备失败时，清理本批已创建的临时引用。
3. 不允许以剩余文件自动继续。
4. Provider 实际返回错误时，整个 Analysis Version 失败并可调整后重试（容量错误映射已随容量门禁移除，2026-09）。

## 7. Provider 抽象

```python
class LLMProvider(Protocol):
    def descriptor(self) -> ProviderDescriptor: ...
    def validate_config(self) -> ProviderCheckResult: ...
    def health_check(self) -> ProviderCheckResult: ...
    def auth_check(self) -> ProviderCheckResult: ...
    def structured_output_check(self) -> ProviderCheckResult: ...
    def direct_context_check(self) -> ProviderCheckResult: ...
    def prepare_file(self, file_input: WholeFileInput) -> ProviderFileRef: ...
    def structured_generate(
        self,
        *,
        operation: str,
        payload: dict,
        response_schema: type[BaseModel],
    ) -> BaseModel: ...
    def structured_generate_stream(
        self,
        *,
        operation: str,
        payload: dict,
        response_schema: type[BaseModel],
    ) -> Iterator[StreamEvent]: ...  # SSE 流式改造批次（2026-09-05）新增，共十一方法
    def cancel(self, request_id: str) -> None: ...
    def delete_temporary_file(self, file_id: str) -> None: ...
```

流式方法约束（SSE 改造批次冻结）：

- `StreamEvent = delta(str) | final(GeneratedModel)`：`delta` 是模型增量原文（不预制不加工），`final` 必须已通过 `response_schema` 校验；
- payload 形状与 `structured_generate` 完全一致（含多模态 images 分片，实现方必须原样随流式请求携带，冻结契约零变更）；
- 不可流式的实现（如 School 占位）允许退化为单块 `final`（不流式但协议可用）；
- Mock 按行切块流式输出；百炼经 `stream=True` 逐增量转发，读超时口径 = chunk 间空闲 60s。

Provider Descriptor 必须包含：

- Provider ID、模型 ID、适配器和能力版本；
- 上下文上限、最大输出量和计量单位；
- 支持的 MIME、单文件大小、文件数量和图片能力；
- 结构化输出、取消和临时文件删除能力；
- 健康和认证状态。

Provider Registry 负责：

- 从服务端配置加载适配器，不接受 Renderer 提供任意 URL；
- 执行 `config → health → auth → structured output → direct context` 检查；
- 保存当前和上一个可用配置，切换失败时回滚；
- 为任务固定 Provider Binding；
- 统一文件、超时、限流、认证和非法输出错误；
- 调度临时 Provider 文件的取消与删除。

## 8. 临时文件生命周期

Provider 需要先上传文件时，后端持久层只能保存任务级临时引用：

```text
task_id
analysis_version
provider_id
provider_file_id
source_id / target marker
content_hash
created_at
expires_at
cleanup_status
```

要求：

- 不保存客户端绝对路径。
- 临时引用不可跨任务复用。
- 文件集合变化时旧 Analysis Version 不得继续使用。
- 任务取消、完成、删除或过期时触发清理。
- Provider 不支持主动删除时记录预计过期时间和能力限制。
- 清理失败进入可重试运维状态，不在用户日志中输出文件正文或凭据。

阶段 8 落地口径（2026-09-07 冻结，零数据库结构变更——`provider_temporary_file` 表 0001 已建、`agent/providers/file_lifecycle.py` 机制阶段 5 已实现，本阶段接线为生产链路）：

- **登记对象 = 服务端任务暂存文件（TaskFileStore）**：当前百炼 inline 传输无远端临时对象、Mock 空集语义，文件以适配后文本/images 直接进 `structured_generate`——服务端暂存（内存 + `data/tmp/<task_id>/` 磁盘兜底）是事实上的任务级临时文件。`provider_file_id = <file_name>#<content_hash 前 16 位>` 派生（上传按 file_name 声明、任务内唯一，三元组唯一约束天然满足）。Provider 层 `prepare_file`/`delete_temporary_file` 协议不动；School/native-file Provider 出现时同一台账机制承载真实远端引用（演进方向，本阶段不实现）。
- **状态流转**：`pending → deleted | failed`；`failed → deleted | failed`（重试成功）或超期确认 `→ expired`。`expired` 语义 = 超过 `expires_at`（默认 TTL 24h）且物理清理已确认；物理清理失败 = `failed`（可重试运维态，`cleanup_error_code` 落脱敏码）。
- **清理触发点**：任务终态/暂停钩子（generate completed/failed、analyze analyzed/failed、cancel）统一走 `api/tasks/service/temporary_file_service.py` 的 `cleanup_task`（台账行置态 + 既有 `TaskFileStore.remove` 幂等，单文件失败该行 failed 不中断批次）；失败路径暂存留存至任务终态，台账行如实 pending。
- **过期扫描**：服务启动钩子（排既有"遗留 generating/analyzing 恢复"钩子之后——先置 failed 再清理，保证可恢复任务暂存不被误删）扫描 `expires_at ≤ now` 且 pending/failed 的行：尽力物理清理 → `deleted`/`expired`，失败 → `failed`；failed 行随每轮扫描自动重试。运行期不引入定时任务与新端点。
- **暴露口径**：`GET /api/tasks/{id}` 存在登记行时附加脱敏 `temporary_files` 摘要（`file_name/is_target/cleanup_status/expires_at`，不含 hash 与远端 ID；见 `docs/api/tasks.md`）。

## 9. 鉴权与访问控制

- 密码使用强哈希和随机盐。
- Access Token 包含 `sub`、签发时间、过期时间和 Token ID。
- 所有任务 API 和临时文件操作验证任务所有权。
- 登出通过撤销记录或会话版本使 Token 失效。
- 注册和登录实施基本频率限制，错误文案不暴露用户是否存在。
- Provider Key、JWT Secret 和数据库连接只来自服务端安全配置。
- EasyFill JWT 与 Provider 凭据不得相互替代。

## 10. 数据最小化与隐私

新的业务会完整发送用户明确选择的文件，因此数据最小化的含义是“只发送当前任务明确选择的全部文件”，而不是“只发送命中片段”。

- 未被当前任务选择的文件不得进入请求；本地资料库文件除经用户在任务创建页显式复制为任务来源材料外，永不进入任何请求【3.1 追加，3.2 修订】。
- 分析前客户端展示文件清单和当前 Provider。
- 普通日志只记录任务 ID、文件 Hash、请求 ID、耗时、用量和错误码。
- 不记录 Token、正文、完整身份证号、手机号或模型完整 Prompt。
- 工作流检查点只保存恢复必需的结构化状态，不保存长期来源文档副本。
- Provider 外部数据保留策略必须在部署前确认并可供用户查看。

## 11. API 与错误约定

统一响应：

```json
{
  "data": {},
  "error": null,
  "request_id": "req_xxx"
}
```

统一错误：

```json
{
  "data": null,
  "error": {
    "code": "FILE_UNREADABLE",
    "retryable": false
  },
  "request_id": "req_xxx"
}
```

关键错误码（CONTEXT_CAPACITY_EXCEEDED 已随容量门禁移除，2026-09；FORM_SCHEMA_INVALID / TARGET_FILE_REQUIRED / SOURCE_FILE_REQUIRED 为阶段 6 启用，全部取自 spec §4.13 既有清单）：

```text
AUTH_REQUIRED
TOKEN_EXPIRED
FORBIDDEN
TASK_NOT_FOUND
TASK_INVALID_STATE
FILE_UNSUPPORTED
FILE_UNREADABLE
CONTEXT_CHECK_FAILED
FORM_SCHEMA_INVALID
TARGET_FILE_REQUIRED
SOURCE_FILE_REQUIRED
PROVIDER_TIMEOUT
PROVIDER_INVALID_OUTPUT
PROVIDER_TASK_BINDING_UNAVAILABLE
GENERATION_INTERRUPTED
```

`GENERATION_INTERRUPTED`（SSE 改造批次启用，retryable=true）：生成被服务侧打断——服务重启遗留 generating 任务恢复失败、或 SSE 事件缓冲已淘汰无法续传；只出现在 SSE error 事件与任务 failed 落库，不新增 HTTP 状态语义。

Renderer 不得解析供应商错误文本。

## 11A. 生成执行线程模型与 SSE（SSE 流式改造批次）

- `POST /api/tasks/{id}/generate` 是触发端点：三重校验（类型/prompt 指纹/状态）→ 置 generating → 提交执行体 → 立即返回 202（`GenerationAcceptedData`）；HTTP worker 不再被生成阻塞。
- 执行体在进程内后台线程池运行（`ThreadPoolExecutor(max_workers=2, thread_name_prefix="easyfill-gen")`，事件总线/执行器收敛在 `generation_execution.py` 单文件，不进 Provider 层）；同任务在跑时重复触发幂等返回同一 202 载荷。
- 每任务一条 `GenerationEventBus`：threading.Condition 发布/等待；事件环形缓冲默认上限 2000 条（delta 可淘汰、终态事件永存）仅为断线重传服务，不持久化任何 markdown 正文与图片字节。
- `WorkflowRunContext` 新增可选 `event_sink`（默认 None 行为与现状完全一致）：四节点 status 事件在工作流真实到达节点时发布；`generate_output` 节点优先走 `structured_generate_stream`，逐 delta 转发 sink、累积后按既有 Schema 校验（校验语义零变更）。delta 原文与 prompt/markdown/adapted_files 同列禁入 checkpoint 摘要（captured 只记字数）。
- SSE 端点 `GET /api/tasks/{id}/events`：`Last-Event-ID` 续传不丢不重；无事件 15s 发 `: ping` 心跳；终态事件后关流（事件表见 `docs/api/tasks.md`）。
- 流内协作取消（SSE 批次步骤 6）：`generate_output` 流式消费循环在 chunk 间检查任务状态（时间片节流 0.5s、首事件前必查），已 cancelled → 抛 `GenerationCancelledError` 中止并显式关闭上游流（生成器 close → Provider HTTP 连接确定性释放）；Provider 取消面登记与 cancelled 检查点经既有节点边界语义等价完成。`cancel_task` 语义不变（置 cancelled 即返回，执行线程协作感知）。
- 服务重启恢复（SSE 批次步骤 6）：`create_app` 启动钩子把遗留 `generating` 任务批量置 `failed(GENERATION_INTERRUPTED)` 并为未终态版本补 `failed@interrupted` 检查点（经仓储方法，无裸 SQL）；恢复失败只记警告不阻断启动；测试进程（pytest/TESTING）默认跳过该钩子，保持应用工厂期零连接副作用。
- 部署注记：开发入口 `flask --app src.app run`（threaded 默认开启）；生产 `waitress-serve` 默认 threads=4——SSE 长连接 + 生成线程会占用 worker，按并发上调 `--threads`，SSE 心跳 15s 保活可检测死连接；max_workers=2 限制并发生成。

## 11A-6. 填表分析链路（阶段 6 冻结契约，2026-09-06）

- **端点**：`POST /api/tasks/{id}/analyze`（202 受理）——body `{form_schema, target_file_name, sources: [{source_id, file_name}], prompt?, output_schema_version}`；目标表与来源已随 `POST /files` 同批上传（暂存无角色区分，analyze 以 file_name 引用声明，重名整批 400）；仅服务 `task_type=form_fill`（generate 任务 409）；幂等口径与 generate 一致。受理失败码：`FORM_SCHEMA_INVALID` / `TARGET_FILE_REQUIRED` / `SOURCE_FILE_REQUIRED`（均 400）。
- **状态机扩展**：填表分支 `files_received → analyzing → analyzed | failed | cancelled`；`analyzed` 为非终态暂停点（阶段 7 resume 消费收口为 completed，见 §11A-7；可取消）；重启恢复钩子把遗留 `analyzing` 同口径置 `failed(GENERATION_INTERRUPTED)`，`analyzed` 为稳定暂停态不动。
- **工作流分叉**：`task_type=form_fill` 走填表图（verify_task_files → adapt_source_files（复用生成适配管线含多模态 images 分片）→ analyze_direct_context（唯一模型调用：目标表完整适配表示 + Form Schema JSON + 全部来源 + 提示词）→ validate_model_output（消费独立校验器 `workflows/analysis_validation.py`））；生成图零改动。
- **SSE 复用**：status.phase 枚举增 `analyze_output`（生成流永不发布该值）；填表流**禁发 delta**；done 的 result 为 `AnalysisResultData`（`schema/analysis.py` 冻结，与前端 `generation-stream.ts` 的 analysis 段对齐）。
- **校验器规则**（`analysis_validation.py` 纯函数，输入声明 Schema + 模型输出）：字段集合与 Form Schema 完全一致（ANL-005，遗漏即非法不代填）；四状态合法；非空 Confirmed 至少一个来源引用（ANL-006）；Conflict alternatives ≥2 全量返回（DEC-002）；source_id 属于声明集合；location 形状与 number/date/boolean 可解析性；requiresReview 映射（Inferred/Missing/Conflict→true；Confirmed→false，generative 字段 Confirmed→true）；违规归一 `PROVIDER_INVALID_OUTPUT`（retryable）。
- **决策留档**：校验通过的决策快照落该版本 analyzed 检查点 `workflow_checkpoint.field_decisions_json`（该列首个写入方；快照不含提示词原文与来源正文——"正文与凭据不入库"原则不变）；`GET /api/tasks/{id}` 对 analyzed 任务附加 `analysis_result`（从最近 analyzed 检查点读取，客户端恢复通道）。服务端不建决策表（零结构变更：决策五表只在客户端 SQLite）。

## 11A-7. 人工审核提交与收口（阶段 7 冻结契约，2026-09-06）

- **端点**：`POST /api/tasks/{id}/resume`（200 收口）——body `{analysis_version, fields: [{field_id, action, final_value?, user_modified}], output: {file_name, content_hash}}`（`schema/resume.py` 冻结）；客户端在本地 Excel 写入成功后提交用户处理结果（写入白名单与输出产物均属客户端，服务端不写 Excel，`output` 仅作审计锚点）。仅服务 `task_type=form_fill`（generate 409）；前置状态 `analyzed`（completed 后携新输入再确认 → append 新 resumed 检查点、仍 200）；版本不一致 409；字段集合与该版本 analyzed 检查点决策不一致 400 `INVALID_REQUEST`（reason=`fields_mismatch`）；DEC-005 上限双侧执行（单条 ≤2000 字符、≤500 条）。幂等：重复相同 resume → 同一 200。
- **状态机扩展（唯一新增边）**：`analyzed → completed`（经 resume）；completed 保持"拒绝取消"现状，`analyzed → cancelled` 既有边不变；重新执行仍走任务重建路径（创建端同指纹变化时 restart_version，不校验来源状态，completed 后重跑天然可用）。
- **审核留档**：resume 落一行 `resumed` 检查点——`workflow_checkpoint.user_input_json` 的首个写入方（fields 裸列表 + output 事实；载荷最小化，不含来源正文、提示词与完整决策快照，日志与 request_summary 不落字段值，负向断言约束）。`GET /api/tasks/{id}` 的 `analysis_result` 仍只在 analyzed 态附加（completed 后客户端以本地五表为准，无需远端决策恢复）。
- **填表语义隔离（3.9 对齐）**：resume 链路不触发提示词必填分支（form_fill 无提示词任务正常收口）、不产生任何 markdown 产物语义；服务端零结构变更（`user_input_json` 消费既有列，不新增迁移）。
- **客户端侧写入错误码（本阶段启用，服务端不产生）**：spec §4.13 既有清单中的 `EXCEL_WRITE_FAILED`（写入失败统一码，retryable）与 `WRITE_RANGE_FORBIDDEN`（白名单外位置，不可重试）仅在前端启用——服务端不写 Excel，两码不出现在 `src/errors.py`。`validate` 服务端端点退役（阶段 7 契约裁决）：确定性校验由阶段 8 以客户端校验器落地。

## 12. Apifox 接口文档与测试同步

后端接口的线上契约与人工测试入口是 Apifox 项目 **EasyFill**（用户个人项目，project ID `8789115`，主分支 `main`，未开启保护）。仓库内 `docs/api/` 仍是契约文档的第一来源，两者内容必须保持一致；任何新增或变更的后端接口（含 Mock 接口）落地时，必须经 `apifox-cli` 同步到该项目。

- **同步范围**：接口定义（OpenAPI 导入或逐个更新）与对应接口测试（测试用例、场景测试）都要同步，目的是让用户能直接在 Apifox 中人工测试，同时验证 apifox-cli 与该项目的连通性。
- **凭据与本地状态**：CLI 登录 token 只保存在 `~/.apifox/config.toml`，禁止写入仓库、文档、日志、截图或 `VITE_` 变量；仓库根 `.apifox/` 目录是 CLI 私有缓存（AI 分支记录等），已整体 gitignore，不入库。
- **写入流程**：遵循全局 `apifox-cli` 技能——`create`/`update` 前先 `cli-schema get` 取 schema、`cli-schema validate` 校验通过再执行；AI 写入受权限限制时优先走 AI 分支或请用户在客户端开启直接编辑权限，AI 分支改动合并回 `main` 必须经用户确认。
- **与验收流程的衔接**：执行计划时每个后端波次的手动验收按 `subagent-execute-plan` 技能落盘到 `notes/accept/`——先用 apifox-cli 在本项目创建覆盖该波次接口的场景测试（场景自身须在 Apifox 中填写用途说明），验收文档再对场景测试的名称、步骤、入口与预期结果进行说明。
- **连通基线**：2026-09-03 已验证 CLI 2.2.9 登录正常，对项目 8789115 的读取（`project get`、`endpoint list`）成功，项目内已有 `/health`、`/provider/status` 两个接口；后续写入若遇分支守卫（guard error），按 CLI 提示显式指定目标分支。

## 13. 测试与验收门禁

- 未登录、越权和过期 Token 请求被拒绝。
- 五类 Golden Files 经逐文件 MarkItDown 适配后全部预期内容进入 Provider 输入表示【3.3 变更】。
- 任一文件适配或准备失败时不发生模型调用。
- 不创建摘要、片段或部分分析结果（容量门禁已移除，但禁截断原则保留）。
- 主模型调用包含目标表、Form Schema 和全部来源文件引用。
- 重试保持相同 Analysis Version 和文件 Hash 集合。
- 所有模型输出通过 Pydantic 校验。
- Conflict、Missing、Inferred 可以暂停并恢复。
- Mock 与百炼通过同一 Provider Contract。
- Provider 激活失败不覆盖上一个可用配置。
- 任务取消和删除能够触发临时文件清理。
- 后端数据库不出现个人知识库、FTS、向量或 Fact 表。
- 接口日志不包含正文和凭据。


## 14. Docker 部署契约（2026-10-29）

- 开发入口继续使用 5000，客户端默认地址仍为 `http://127.0.0.1:5000`。Docker Compose 只发布后端 `${BACKEND_HOST_PORT:-5555}:8000` 与 MySQL `${MYSQL_HOST_PORT:-3406}:3306`；默认仅绑定 127.0.0.1，避免本机演示数据库暴露给局域网。容器之间通过 `db:3306` 连接。
- 独立 MySQL 8.4 数据卷，首次空卷建库后执行既有 `alembic upgrade head`。不读取/迁入宿主 3306 旧库；旧账号、任务不会自动复制。默认 `down` 不删除卷。
- `backend/.env` 作为 JWT Secret、百炼 Key、模型与日志配置来源，仅通过 required env_file 注入运行环境；镜像构建排除 .env/venv/data。Compose 固定容器 DSN 覆盖开发 DSN。专用 MySQL 账号/初始化 root 密码为本机隔离演示配置，禁止用于公开生产部署。
- 入口先以 BaseConfig 显式校验 SECRET_KEY/DSN，再用专用应用账号重试连接（有总时限）→迁移→幂等激活→`exec waitress-serve --threads=8 --port=8000 src.app:app`。密钥/数据库/迁移失败阻断启动，模型激活失败仅记录脱敏告警，HTTP 健康不代表模型可用。
- 激活工具只组合 Registry、配置和持久层工厂，不导入 src.app，避免手动运维触发启动恢复。Provider/模型/适配器/能力一致时跳过；`--force` 强制重验（含换 Key 后）；状态接口返回最后激活检查快照，真实模型可用性另用任务验证。修改 .env 后需 recreate 容器，restart 不更新环境。
- `/api/health` 只检验数据库连通；首次完整验收另核对 Alembic head、Provider 与真实生成。compose config 使用 --quiet 或只输出脱敏必要字段，禁止完整渲染凭据到记录中。
- 实施与逐波验收见 `notes/plans/20261028223550-后端Docker化部署开发计划.md`；Apifox 仍使用 EasyFill / 8789115 / main 的现有接口创建部署验收场景，无新增 HTTP 契约。
