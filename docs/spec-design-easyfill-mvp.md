---
title: EasyFill MVP Design Specification
version: 2.2
date_created: 2026-08-15
last_updated: 2026-08-16
owner: EasyFill Team
tags: [design, mvp, electron, flask, langgraph, local-first]
---

# Introduction

本规格将 `MVP功能清单.md` 转换为可实现、可测试的数据契约和工程约束。MVP 只处理一张目标 `.xlsx`，以本地多格式知识库和 Flask 智能体工作流完成可追溯填表闭环。模型能力必须通过可替换 Provider 接入：MVP 实现 Mock 与百炼，后续校级 API 复用相同契约。

## 1. Purpose & Scope

### 1.1 范围内

- EasyFill 用户注册、登录、JWT 鉴权和数据隔离。
- PDF、Word、Excel、TXT、图片的本地导入、增量解析和索引。
- DocumentUnit、Fact Store、SQLite FTS、Vector Search。
- 单张目标 `.xlsx` 的 Form Schema 构建、字段理解和填写。
- LangGraph 状态管理、证据匹配、四类字段状态和 Human-in-the-loop。
- Excel 校验、报告、导出、历史追溯和确认事实回写。
- Provider Registry、Mock/百炼 Provider、能力检查、服务端配置切换、统一错误和任务 Provider 版本记录。

### 1.2 范围外

- 目标 DOCX/PDF 填写、Markdown 内容生成、规则引擎、独立证件照填充。
- 多表并行、高级证据适用性推理、最小补全规划、多智能体和无审核全自动提交。

## 2. Definitions

| 术语 | 定义 |
|---|---|
| DocumentUnit | 从原始文件结构中重建的最小可检索语义单元 |
| Fact | 带类型、值、状态和来源定位的结构化事实 |
| Form Schema | 目标 Excel 的字段、位置、类型和约束描述 |
| Evidence | 支持候选字段值的 Fact 或 DocumentUnit 引用 |
| FTS | SQLite Full-Text Search，本地全文检索 |
| Vector Search | 基于本地向量索引的语义检索 |
| Human-in-the-loop | 工作流暂停并等待用户处理后，从原状态继续 |
| Provider | 对百炼或学校 AI 服务进行封装的模型服务适配器 |
| Provider Registry | 负责加载、检查、激活、回滚和查询 Provider 的服务端注册中心 |
| Provider Auth Adapter | 将 API Key、服务令牌或校园用户委托令牌转换为 Provider 调用凭据的适配器 |
| Provider Descriptor | 可安全返回客户端的 Provider 名称、模型、能力和状态描述，不包含 Secret |
| Provider Binding | 创建任务时固定的 Provider ID、模型 ID 和适配器版本 |

## 3. Requirements, Constraints & Guidelines

### 3.1 身份与任务

- **AUTH-001**：服务端必须支持注册、登录、退出和 JWT 校验。
- **AUTH-002**：除注册、登录和健康检查外的业务 API 必须鉴权。
- **AUTH-003**：服务端数据查询必须按 `user_id` 限定。
- **TSK-001**：每个任务必须且只能关联一张目标 `.xlsx`。
- **TSK-002**：任务必须持久化状态、字段、证据、用户操作、校验和产物引用。
- **TSK-003**：失败任务必须保留可重试状态，不得破坏原文件。

### 3.2 本地资料与解析

- **LIB-001**：客户端必须支持 PDF、DOCX、XLSX、TXT 和常见图片格式。
- **LIB-002**：资料可以不属于任何资料组。
- **PAR-001**：导入必须计算内容 Hash；同 Hash 必须复用解析结果。
- **PAR-002**：变化文件只能重建自身派生数据。
- **PAR-003**：所有格式必须转换为 DocumentUnit，并保留源位置。
- **PAR-004**：Word 优先按章节、段落、列表和表格拆分。
- **PAR-005**：Excel 资料必须保留二维结构、合并区域、逻辑区域和常见两级表头。
- **PAR-006**：PDF 必须保留页码和 Block；扫描 PDF 与图片通过 OCR。
- **PAR-007**：只有过长结构单元允许二次语义 Chunk。

### 3.3 知识索引

- **KNO-001**：本地知识库必须包含 Fact Store、SQLite FTS 和 Vector Index。
- **KNO-002**：检索顺序必须为 Fact → FTS → Vector。
- **KNO-003**：每条 Fact 必须关联来源 Unit 或 `user_confirmed` 任务来源。
- **KNO-004**：冲突事实不得静默覆盖。
- **KNO-005**：用户确认事实回写必须逐项可取消。

### 3.4 表单与智能体

- **FRM-001**：目标文件仅允许 `.xlsx`，并构建统一 Form Schema。
- **FRM-002**：已有值默认不得覆盖。
- **FRM-003**：字段理解必须输出语义类型、数据类型、必填性和适用约束。
- **AGT-001**：Flask 必须使用 LangGraph 表达可暂停、可恢复的工作流。
- **AGT-002**：每个候选必须同时返回值和 Evidence。
- **AGT-003**：每个字段必须属于 Confirmed、Inferred、Missing 或 Conflict。
- **AGT-004**：Missing、Conflict、Inferred 必须进入人工处理或审核。
- **AGT-005**：模型输出必须通过 JSON Schema/Pydantic 等运行时校验。
- **AGT-006**：客户端只发送当前任务相关的 Form Schema、Fact 和 DocumentUnit。

### 3.5 写入、校验和产物

- **FIL-001**：写入必须尽量保留原样式、合并单元格、尺寸和公式。
- **FIL-002**：输出必须写入新文件，禁止覆盖原文件。
- **VAL-001**：必须执行必填、格式、长度和基础逻辑校验。
- **RPT-001**：必须生成任务级统计和字段级证据报告。
- **HIS-001**：历史任务必须可追溯原始候选、最终值、来源、推断、修改和冲突处理。

### 3.6 安全与平台

- **SEC-001**：Electron 必须启用 `contextIsolation` 和 sandbox，禁用 Renderer Node 集成。
- **SEC-002**：所有系统能力只能通过类型化 Preload API 暴露。
- **SEC-003**：Token、密码、Provider 密钥和敏感正文不得写入普通日志。
- **SEC-004**：后端不得将客户端资料持久化为跨任务知识库。
- **PLT-001**：MVP 支持 Windows 和 macOS。
- **PLT-002**：Provider 接口必须允许百炼整体替换为学校 AI 服务。

### 3.7 多方 AI Provider

- **PRV-001**：MVP 必须实现 Provider Registry、Mock Provider 和百炼 Provider。
- **PRV-002**：Provider 必须声明结构化输出、文本、图片/文件、流式、上下文限制和认证方式等能力。
- **PRV-003**：Provider 激活前必须通过配置、健康、认证和结构化输出检查。
- **PRV-004**：任务必须固定记录 `provider_id`、`model_id` 和 `adapter_version`，进行中任务不得随默认 Provider 静默迁移。
- **PRV-005**：Provider 错误必须映射为统一 EasyFill 错误，业务层不得解析供应商专有错误。
- **PRV-006**：Provider Auth Adapter 必须支持 `api_key`，并预留 `service_token` 与 `delegated_user_token`。
- **PRV-007**：校级用户委托认证不得保存校园密码；令牌仅可加密保存于服务端会话存储。
- **PRV-008**：MVP 必须通过 Flask CLI 提供 `list`、`validate`、`activate` 和 `status` 操作，不提供 Web 管理后台。
- **PRV-009**：普通客户端只能读取脱敏 Provider Descriptor，不得读取或修改服务地址、Secret 和认证令牌。
- **PRV-010**：Provider 激活失败必须保持上一个可用配置，成功激活和回滚均必须生成审计记录。
- **PRV-011**：Provider 切换只影响新任务；原 Provider 不可用时，进行中任务必须显式失败或由管理员显式迁移。
- **PRV-012**：所有 Provider 必须执行相同的数据最小化、证据追溯和人工审核要求。

## 4. Interfaces & Data Contracts

### 4.1 Process Boundaries

| 组件 | 输入 | 输出 | 持久化职责 |
|---|---|---|---|
| Renderer | 用户操作、Preload DTO | 页面状态、审核结果 | 无直接文件/数据库访问 |
| Main/Local Services | 文件、数据库、解析、检索命令 | Unit、Fact、Form Schema、文件产物 | 本地知识库和任务产物 |
| Flask API | 鉴权请求、任务相关上下文 | 工作流状态、字段决策、报告数据 | 用户与最小任务协调数据 |
| LLM Provider | 脱敏后的结构化上下文 | 结构化模型结果 | 不作为知识库 |

### 4.2 DocumentUnit

```ts
type UnitType =
  | 'section' | 'paragraph' | 'list_item' | 'key_value'
  | 'table' | 'table_row' | 'text_block' | 'semantic_chunk'

interface DocumentUnit {
  id: string
  fileId: string
  unitType: UnitType
  title?: string
  content: string
  source: {
    sheet?: string
    range?: string
    page?: number
    bbox?: [number, number, number, number]
    section?: string
    paragraph?: number
    table?: number
    block?: number
  }
  metadata: Record<string, unknown>
  embeddingId?: string
}
```

### 4.3 Fact

```ts
interface Fact {
  id: string
  factType: string
  value: string
  normalizedValue?: string
  status: 'Extracted' | 'Confirmed'
  sourceUnitId?: string
  sourceTaskId?: string
  sourceKind: 'document_unit' | 'user_confirmed'
  confirmedByUser: boolean
  updatedAt: string
}
```

### 4.4 Form Schema

```ts
interface FormField {
  id: string
  label: string
  semanticType?: string
  sheet: string
  targetRange: string
  dataType: 'string' | 'number' | 'date' | 'boolean'
  required: boolean
  maxLength?: number
  format?: string
  existingValue?: string
  generative: boolean
}

interface FormSchema {
  taskId: string
  workbookName: string
  fields: FormField[]
  unrecognizedRegions: Array<{ sheet: string; range: string; reason: string }>
}
```

### 4.5 Evidence and Field Decision

```ts
type FieldStatus = 'Confirmed' | 'Inferred' | 'Missing' | 'Conflict'

interface EvidenceRef {
  kind: 'fact' | 'document_unit' | 'user_input'
  refId: string
  fileName?: string
  location?: string
  excerpt?: string
}

interface FieldDecision {
  fieldId: string
  status: FieldStatus
  candidates: Array<{
    value: string
    evidence: EvidenceRef[]
    confidence?: number
  }>
  finalValue?: string
  selectedCandidateIndex?: number
  userModified: boolean
  requiresReview: boolean
}
```

### 4.6 Task State

```ts
type TaskStatus =
  | 'pending_analysis' | 'analyzing' | 'retrieving'
  | 'awaiting_user_input' | 'awaiting_confirmation'
  | 'filling' | 'validating' | 'completed' | 'failed'

interface FillTaskState {
  taskId: string
  userId: string
  status: TaskStatus
  providerBinding: {
    providerId: string
    modelId: string
    adapterVersion: string
  }
  formSchema?: FormSchema
  decisions: FieldDecision[]
  validationIssues: ValidationIssue[]
  originalFileRef: string
  outputFileRef?: string
  reportRef?: string
  error?: { code: string; message: string; retryable: boolean }
}
```

### 4.7 Validation Report

```ts
interface ValidationIssue {
  fieldId?: string
  type: 'required' | 'format' | 'length' | 'logic'
  severity: 'warning' | 'error'
  message: string
}

interface FillReport {
  taskId: string
  recognized: number
  confirmed: number
  userConfirmed: number
  inferred: number
  missing: number
  risks: number
  completionRate: number
  evidenceCoverageRate: number
  fields: FieldDecision[]
  issues: ValidationIssue[]
}
```

### 4.8 HTTP API Surface

| Method | Path | 说明 |
|---|---|---|
| POST | `/api/auth/register` | 注册 |
| POST | `/api/auth/login` | 登录并签发 Token |
| POST | `/api/auth/logout` | 当前会话失效 |
| GET | `/api/health` | 健康检查 |
| POST | `/api/tasks` | 创建远程工作流任务 |
| POST | `/api/tasks/{id}/analyze` | 提交 Form Schema 和任务上下文 |
| GET | `/api/tasks/{id}` | 获取状态 |
| POST | `/api/tasks/{id}/resume` | 提交用户处理结果并恢复工作流 |
| POST | `/api/tasks/{id}/validate` | 执行智能校验编排 |
| GET | `/api/provider/status` | 返回当前 Provider 的脱敏描述、能力和健康状态 |

所有任务接口必须验证 Token、`user_id` 所有权和 DTO Schema。

### 4.9 Preload API Surface

```ts
interface EasyFillAPI {
  auth: { getSession(): Promise<Session | null>; clearSession(): Promise<void> }
  library: {
    importFiles(): Promise<LocalFile[]>
    listFiles(): Promise<LocalFile[]>
    deleteFile(id: string): Promise<void>
    reparseFile(id: string): Promise<void>
    getFileDetail(id: string): Promise<FileDetail>
  }
  tasks: {
    create(input: CreateTaskInput): Promise<FillTaskState>
    list(): Promise<FillTaskState[]>
    get(id: string): Promise<FillTaskState>
    submitReview(id: string, input: ReviewInput): Promise<FillTaskState>
    export(id: string): Promise<string>
  }
  settings: { get(): Promise<AppSettings>; update(input: AppSettings): Promise<void> }
  provider: { getStatus(): Promise<ProviderDescriptor> }
}
```

### 4.10 AI Provider Contract

```ts
interface ProviderCapabilities {
  structuredOutput: boolean
  textInput: boolean
  imageInput: boolean
  fileInput: boolean
  streaming: boolean
  maxContextTokens?: number
  authModes: Array<'api_key' | 'service_token' | 'delegated_user_token'>
}

interface ProviderDescriptor {
  providerId: string
  displayName: string
  adapterVersion: string
  modelId: string
  capabilities: ProviderCapabilities
  health: 'unknown' | 'healthy' | 'degraded' | 'unavailable'
  authStatus: 'unknown' | 'valid' | 'expired' | 'invalid'
  checkedAt?: string
}

interface ProviderCheckResult {
  providerId: string
  configValid: boolean
  health: ProviderDescriptor['health']
  authStatus: ProviderDescriptor['authStatus']
  structuredOutputValid: boolean
  checkedAt: string
  error?: {
    code: ProviderErrorCode
    message: string
    retryable: boolean
  }
}

type ProviderErrorCode =
  | 'PROVIDER_NOT_CONFIGURED'
  | 'PROVIDER_CONFIG_INVALID'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_AUTH_FAILED'
  | 'PROVIDER_AUTH_EXPIRED'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_CAPABILITY_UNSUPPORTED'
  | 'PROVIDER_INVALID_OUTPUT'
  | 'PROVIDER_TASK_BINDING_UNAVAILABLE'
```

Provider 统一操作：

```python
class LLMProvider(Protocol):
    def descriptor(self) -> ProviderDescriptor: ...
    def validate_config(self) -> ProviderCheckResult: ...
    def health_check(self) -> ProviderCheckResult: ...
    def auth_check(self) -> ProviderCheckResult: ...
    def structured_output_check(self) -> ProviderCheckResult: ...
    def structured_generate(
        self,
        *,
        operation: str,
        payload: dict,
        response_schema: type[BaseModel],
    ) -> BaseModel: ...
    def cancel(self, request_id: str) -> None: ...
```

配置激活流程必须为 `validate_config → health_check → auth_check → structured_output_check → activate`。Provider 配置由 Flask 管理端维护，Renderer 只读取脱敏后的 `ProviderDescriptor`。

MVP 不提供 Provider Web 管理 API，使用 `flask provider list|validate|activate|status` 管理命令。管理命令不得回显明文 Secret。未来校级 API 的用户委托授权接口必须在学校认证协议确认后单独定义，不得复用 EasyFill 密码登录接口。

#### 4.10.1 Provider 服务端配置

```ts
interface ProviderConfig {
  providerId: string
  adapterVersion: string
  modelId: string
  baseUrl?: string
  authMode: 'api_key' | 'service_token' | 'delegated_user_token'
  secretRef?: string
  timeoutMs: number
  maxRetries: number
  enabled: boolean
}
```

- `ProviderConfig` 仅存在于 Flask 服务端配置层，不得通过普通业务 API 返回。
- `secretRef` 指向环境变量或服务端 Secret Store，不得存放明文凭据。
- `baseUrl` 必须来自管理员配置白名单，客户端不得传入任意地址。
- `timeoutMs` 和 `maxRetries` 由 Provider Registry 施加统一上限。

#### 4.10.2 CLI 契约

| 命令 | 行为 | 成功条件 |
|---|---|---|
| `flask provider list` | 列出已配置 Provider 的脱敏摘要 | 不回显 Secret、Token 或完整认证 Header |
| `flask provider validate <id>` | 依次执行配置、健康、认证和结构化输出检查 | 所有必需检查通过 |
| `flask provider activate <id>` | 校验并设为默认 Provider | 校验通过并写入激活审计 |
| `flask provider status` | 显示当前和上一个可用 Provider | 输出 Provider Descriptor 和脱敏错误 |

`activate` 必须是原子操作。任一检查失败时不得覆盖当前默认 Provider。

#### 4.10.3 任务绑定与恢复

- 创建任务时，服务端从当前默认 Provider 生成不可变 `providerBinding`。
- LangGraph 检查点和 `remote_task` 必须保存该绑定。
- 恢复、重试和历史展示必须读取任务绑定，不得重新读取当前默认 Provider。
- 绑定 Provider 已删除或认证失效时，返回 `PROVIDER_TASK_BINDING_UNAVAILABLE` 或对应认证错误；不得静默调用其他 Provider。
- 管理员显式迁移任务属于后续能力，MVP 不提供自动迁移接口。

#### 4.10.4 双层鉴权

| 鉴权层 | 保护对象 | MVP | 校级 API 阶段 |
|---|---|---|---|
| EasyFill JWT | EasyFill API、任务所有权和用户隔离 | 必须实现 | 保持有效 |
| Provider Auth | 外部模型调用 | 百炼 API Key | 服务令牌或校园用户委托令牌 |

EasyFill 密码、JWT 和 Provider 凭据不得相互替代。`delegated_user_token` 只允许保存加密 Token 引用、授权范围和过期时间；校园密码不得进入 EasyFill 客户端、数据库或日志。

### 4.11 Unified Error Contract

```ts
interface EasyFillError {
  code: string
  message: string
  retryable: boolean
  requestId?: string
  details?: Record<string, string | number | boolean>
}
```

- Provider 专有状态码和错误文本必须在 Flask 内转换为 `ProviderErrorCode`。
- `details` 不得包含 Secret、Token、完整请求正文或供应商原始认证 Header。
- Renderer 只能基于 EasyFill 错误码决定“重试、重新登录、联系管理员或等待恢复”，不得解析供应商错误文本。

## 5. Acceptance Criteria

- **AC-001**：Given 未登录用户，When 请求任务接口，Then 返回统一 401 且不泄露任务信息。
- **AC-002**：Given 已解析文件，When 再次导入相同内容，Then 复用 Unit、Fact 和索引，不重新调用解析流程。
- **AC-003**：Given Word、Excel、PDF、TXT、图片样本，When 解析完成，Then 每个 Unit 包含可定位 source。
- **AC-004**：Given 一张普通或含合并单元格的 `.xlsx`，When 分析，Then 生成字段标签、目标位置和约束。
- **AC-005**：Given 同一字段存在不同来源值，When 评估，Then 状态为 Conflict 并返回全部候选来源。
- **AC-006**：Given 必填字段无可靠资料，When 评估，Then 工作流暂停为 Missing；用户输入后从原任务恢复。
- **AC-007**：Given Inferred 字段，When 进入写入前审核，Then 用户必须能够确认、修改或留空。
- **AC-008**：Given 用户确认最终值，When 写入，Then 生成新 `.xlsx`，原文件内容和路径不变。
- **AC-009**：Given 预设格式、长度或时间异常，When 校验，Then 报告包含对应 issue。
- **AC-010**：Given 用户选择回写，When 任务完成，Then 新 Fact 状态为 Confirmed 且下一任务优先检索到。
- **AC-011**：Given 历史任务，When 打开详情，Then 可查看原始候选、最终值、证据、修改和报告。
- **AC-012**：Given Windows 与 macOS 安装包，When 执行核心样本，Then 两个平台均跑通完整闭环。
- **AC-013**：Given Mock 与百炼配置均有效，When 切换默认 Provider，Then 新任务使用新 Provider，已有任务仍保留原 Provider 信息。
- **AC-014**：Given Provider 健康、认证或结构化输出检查失败，When 请求激活，Then 激活被拒绝并保留上一个可用配置。
- **AC-015**：Given School Provider 实现统一契约，When 运行契约测试，Then 无需修改任务 DTO、LangGraph 节点签名和 Electron API。
- **AC-016**：Given Provider 配置中包含 Secret 引用，When 执行任意 CLI 或状态 API，Then 输出不包含明文 Secret 和 Token。
- **AC-017**：Given 默认 Provider 已切换，When 恢复切换前创建的任务，Then 任务仍使用原 `providerBinding`。
- **AC-018**：Given 任务绑定的 Provider 不可用，When 恢复任务，Then 返回统一绑定不可用错误且不调用新默认 Provider。
- **AC-019**：Given 百炼返回超时、限流、认证失败或非法结构，When Adapter 处理响应，Then 分别映射为规定的 ProviderErrorCode。
- **AC-020**：Given 校级用户委托令牌过期，When 调用 School Provider，Then 提示重新授权且不要求用户输入校园密码到 EasyFill。

## 6. Test Automation Strategy

- **Unit**：Hash、解析器、表头重建、Fact 归一化、检索排序、状态机、校验器、Excel 写入、Provider Registry 和错误映射。
- **Contract**：Preload DTO、HTTP DTO、LangGraph State、Provider 能力和结构化输出。
- **Integration**：SQLite/FTS/Vector、Flask 鉴权、任务恢复、Provider 激活/回滚、任务绑定、百炼 Provider Mock。
- **E2E**：注册登录、资料导入、任务分析、风险处理、审核、导出和回写。
- **Golden Files**：使用固定 DOCX/XLSX/PDF/TXT/图片和复杂度受控的目标 Excel 比较解析与写入结果。
- **Security**：未授权、越权、过期 Token、恶意路径、超大文件、Provider SSRF、CLI 脱敏和敏感日志测试。
- **Provider Matrix**：Mock 与百炼执行同一组契约测试；School Provider 接入时必须加入同一矩阵。

## 7. Rationale & Context

MVP 的差异化不在“模型生成一个答案”，而在保留资料结构、优先检索确定事实、给出证据、显式处理冲突与缺失，并把人工确认沉淀为可复用知识。为控制一个月工期，目标输出只支持 Excel，复杂内容生成和规则引擎不进入本期。Provider 抽象必须在 MVP 建立，因为后续校级 API 的服务协议和认证方式尚未最终确定；将百炼专有调用散落在业务节点中会造成不可控的整体重写。

## 8. Dependencies & External Integrations

- **EXT-001**：阿里云百炼模型 API，MVP 的语义理解与推理服务。
- **EXT-002**：学校 AI API，后续通过相同 Provider 接口替换。
- **EXT-003**：学校统一身份认证或服务令牌系统，供 School Provider Auth Adapter 使用。
- **INF-001**：客户端 SQLite、FTS 和本地向量索引。
- **INF-002**：Flask 服务和鉴权数据存储。
- **PLT-001**：Electron、React、electron-vite。
- **PLT-002**：Python、Flask、LangGraph、结构化输出校验组件。
- **DAT-001**：比赛用资料样本和目标 Excel Golden Files。

## 9. Examples & Edge Cases

### 9.1 Conflict

简历手机号与个人信息表不同，系统返回两个候选及来源，必须由用户选择，不得自动采用较新文件。

### 9.2 Missing Resume

必填紧急联系人不存在时，工作流暂停；用户补充后从 `awaiting_user_input` 恢复，不重新分析文件。

### 9.3 No Text Image

证件照没有可抽取文字时，解析结果标记为空内容但成功完成；图片仍可作为本地资料资产，不生成虚假 Fact。

### 9.4 Existing Cell Value

目标单元格已有内容时生成警告并默认保留，只有用户明确确认覆盖才可写入。

### 9.5 Unrecognized Layout

无法可靠识别的 Excel 区域写入 `unrecognizedRegions`，不得猜测目标位置。

### 9.6 Provider Activation Failure

百炼新配置的结构化输出检查失败时，`activate` 返回 `PROVIDER_INVALID_OUTPUT`，当前默认 Provider 保持不变并记录失败审计。

### 9.7 Provider Switch During Task

任务 A 创建时绑定百炼，管理员随后将默认 Provider 切换为 Mock。任务 A 恢复时仍调用百炼；任务 B 创建时使用 Mock。

### 9.8 School Authorization Expired

School Provider 使用校园用户委托令牌且令牌过期时，任务暂停并返回 `PROVIDER_AUTH_EXPIRED`。客户端引导用户重新授权，不采集校园密码，不自动回退到百炼。

### 9.9 Provider Capability Mismatch

某 Provider 不支持结构化输出时，不允许被激活为 EasyFill 默认 Provider；不得通过解析任意自然语言文本绕过能力检查。

## 10. Validation Criteria

- 所有 `REQ` 对应至少一个自动化或手工验收用例。
- 所有跨进程和 HTTP 输入均有运行时 Schema 校验。
- `rg` 检查不得将内容生成、规则引擎、目标 DOCX 或多表填写标记为 MVP。
- 两个比赛主场景均使用固定样本完成一次端到端录屏演示。
- 输出文件通过程序读取和人工打开双重验证，原文件 Hash 不变。
- PRD 第 13 节的 29 项功能均至少映射到一个 `AUTH/LIB/PAR/KNO/FRM/AGT/FIL/VAL/RPT/HIS/SEC/PLT/PRV` 要求或明确的数据契约。
- Mock 与百炼必须通过同一 Provider Contract 测试；激活、回滚、任务绑定和错误映射测试必须通过。
- `GET /api/provider/status`、Preload `provider.getStatus()` 和设置页只能显示 Provider Descriptor，不得暴露 ProviderConfig。

## 11. Related Specifications / Further Reading

- [MVP 功能需求清单](./MVP功能清单.md)
- [产品需求文档](./PRD.md)
- [前端项目骨架](./architecture/frontend-structure.md)
- [后端项目骨架](./architecture/backend-structure.md)
- [数据库说明](./architecture/database-design.md)
- [开发阶段计划](./development/development-stages.md)
