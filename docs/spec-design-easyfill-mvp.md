---
title: EasyFill Direct-Context Form Filling MVP Design Specification
version: 3.8
date_created: 2026-08-15
last_updated: 2026-09-02
owner: EasyFill Team
tags: [design, mvp, electron, flask, langgraph, direct-context, excel, markitdown]
---

# Introduction

本规格将 [MVP功能清单.md](./MVP功能清单.md) 和 [PRD.md](./PRD.md) 转换为可实现、可测试的数据契约和工程约束。EasyFill MVP 在单个任务中接收一张目标 `.xlsx` 和多份来源文档，将目标表、Form Schema 与全部来源材料放入同一个模型上下文，由模型直接联合分析字段结果；用户审核后，客户端将结果写入新的 Excel 文件。

来源文档不经过 DocumentUnit、Fact Store、FTS、Vector、Embedding 或 RAG。任何内容适配都只能服务于当前任务的完整文件读取，不得形成可跨任务复用的知识资产。

## 1. Purpose & Scope

### 1.1 范围内

- EasyFill 用户注册、登录、JWT 鉴权和任务隔离。
- 单张目标 `.xlsx` 与多份 PDF、DOCX、XLSX、TXT、图片来源文件。
- 本地任务文件管理、文件 Hash、元数据级校验和任务级来源标识；来源文件的完整读取与适配由 Flask 在任务执行时逐文件调用 MarkItDown 完成【3.3 变更】。
- 目标 Excel 完整读取、Form Schema 和写入白名单。
- Provider 能力读取与整批提交【容量复核已移除，2026-09】。
- Flask/LangGraph 任务编排和任务级直接上下文分析。
- 结构化模型输出、来源引用和四类字段状态。
- Human-in-the-loop、Excel 写入、校验、报告、导出和历史版本。
- Provider Registry、Mock/百炼 Provider、校级 Provider 扩展接口和统一错误。
- 本地资料库（仅元数据）：上传、命名、描述、标签、筛选和删除，不做内容读取或解析【3.1 追加】。
- 生成任务：来源文件 + 必填任务提示词 → Markdown 产物，复用文件适配契约【3.5 追加，3.7/3.8 修订；容量契约已移除 2026-09】。
- 任务提示词（生成任务必填、填表任务选填）、任务重新执行与文件重选、资料库删除韧性【3.6 追加，3.7/3.8 修订】。

### 1.2 范围外

- 资料库文件的内容读取、解析、索引、检索、预览【3.1 追加】；自动或被动的任务联动（"从资料库选取材料加入任务"已按 PRD 3.2 以显式复制语义开放，见 FIL-007【3.2 追加】）。
- 个人知识库或跨任务字段记忆。
- DocumentUnit、Fact、FTS、Vector、Embedding、RAG 和知识回写。
- 上下文超限后的自动截断、摘要、抽样、证据包或多轮降级分析。
- 目标 DOCX/PDF、多张目标表并行、规则引擎、多智能体和无人工审核自动提交。

### 1.3 强制处理语义

一个分析版本必须满足以下二选一条件：

1. 目标表、Form Schema 和全部已选择来源文件完整进入同一个模型请求或逻辑等价的 Provider 会话；
2. 在模型调用前失败，并向用户返回具体文件错误（容量错误已随容量门禁移除）。

系统不得产生“部分材料已分析”的成功结果。

## 2. Definitions

| 术语                  | 定义                                                                         |
| --------------------- | ---------------------------------------------------------------------------- |
| Target Workbook       | 当前任务唯一需要填写的 `.xlsx` 文件                                          |
| Source File           | 用户为当前任务选择、用于提供填写信息的文档                                   |
| Task File             | Target Workbook 或 Source File 的统称，只属于一个任务                        |
| Whole-file Adaptation | 将整份文件转换为 Provider 可读取形式的技术过程，不抽取业务事实、不建立索引   |
| Form Schema           | 目标字段、位置、类型和约束的结构化描述，同时作为写入白名单                   |
| Source Reference      | 模型结果指向当前任务来源文件及页码、Sheet/Range、段落等位置的引用            |
| Library Entry         | 本地资料库条目：文件副本加名称、描述、标签等元数据；仅当用户在任务创建页显式选择时，其副本被复制为该任务的来源材料，除此之外不参与任务分析【3.1 追加，3.2 修订】 |
| Direct Context        | 同时包含目标表、Form Schema、全部来源文件和输出 Schema 的主分析上下文        |
| Context Budget        | 【已移除，2026-09】容量门禁退役，该术语不再存在于实现                    |
| Human-in-the-loop     | 工作流等待用户处理风险字段并从任务状态继续                                   |
| Provider              | 百炼、学校 AI 服务或 Mock 模型的统一适配器                                   |
| Provider Binding      | 任务创建时固定的 Provider ID、模型 ID 和适配器版本                           |
| Analysis Version      | 由特定文件集合、Form Schema、Provider Binding 和模型结果组成的不可变分析版本 |

## 3. Requirements, Constraints & Guidelines

### 3.1 身份与任务

- **AUTH-001**：服务端必须支持注册、登录、退出和 JWT 校验。
- **AUTH-002**：除注册、登录和健康检查外的业务 API 必须鉴权。
- **AUTH-003**：所有远程任务读取和变更必须校验 `task.user_id == token.sub`。
- **TSK-001**：每个任务必须且只能关联一张目标 `.xlsx`。
- **TSK-002**：每个任务在分析前必须至少关联一份来源文件。
- **TSK-003**：任务必须持久化状态、文件清单、Form Schema、字段结果、用户操作、校验和产物版本。
- **TSK-004**：文件集合、目标表或 Form Schema 改变时必须创建新的 Analysis Version。
- **TSK-005**：失败和取消不得破坏原始目标文件、任务草稿或已经确认的审核版本。

### 3.2 任务文件

- **FIL-001**：客户端必须支持 PDF、DOCX、XLSX、TXT 和配置允许的图片格式作为来源文件。
- **FIL-002**：所有任务文件必须计算内容 Hash，用于完整性、重复提示和历史追溯。
- **FIL-003**：Hash 只能用于任务文件管理，不得触发跨任务解析结果或知识复用。
- **FIL-004**：任一文件损坏、加密、为空或不受支持时，整个分析版本必须在模型调用前失败。
- **FIL-005**：同一任务的重复文件必须提示，但是否移除由用户决定。
- **FIL-006**：本地绝对路径不得发送到 Flask 或 Provider。
- **FIL-007**【3.2 追加】：任务来源材料可由用户在任务创建页从本地资料库显式选择产生——Main 把条目受控副本复制进任务目录（独立引用、重新计算 Hash、与既有来源按 FIL-002/005 去重）；`TaskFile.fileName` 使用条目入库文件名快照；复制后任务材料与资料库条目互不影响。
- **FIL-008**【3.3 变更】：来源文件内容适配必须由 Flask 在任务执行时对每份文件分别调用 MarkItDown 执行；Electron Main 与 Renderer 不得解析来源文件内容，只做选择、复制、Hash 和元数据级校验（类型、大小、数量）。

### 3.3 整份文件适配

以下要求作用于后端适配服务：Flask 在任务执行时对每份来源文件分别调用 MarkItDown 生成模型可读表示【3.3 变更】。

- **ADP-001**：适配结果必须覆盖文件全部可读业务内容。
- **ADP-002**：PDF 必须覆盖全部可读页面；扫描页面依赖 MarkItDown 转换/OCR 能力，无法完整转换时按文件级失败处理。
- **ADP-003**：DOCX 必须覆盖正文、表格和可读取的内嵌内容。
- **ADP-004**：XLSX 来源文件必须覆盖全部可见 Sheet、Cell 值和理解表头所需的结构关系。
- **ADP-005**：TXT 必须提供完整文本；图片必须经 MarkItDown 完整转换（含其 OCR 能力），转换不完整时按文件级失败处理。
- **ADP-006**：每份来源文件必须获得任务内稳定、不可跨任务复用的 `source_id`。
- **ADP-007**：适配不得输出或持久化 DocumentUnit、Fact、语义 Chunk、Embedding 或检索索引。
- **ADP-008**：系统不得根据相关性判断省略内容。
- **ADP-009**【3.3 变更】：适配统一由服务端 MarkItDown 调用完成，每份来源文件独立转换；任一文件转换失败或产出为空时按 FIL-004 整批失败，不得跳过该文件继续分析。

### 3.4 目标表与 Form Schema

- **FRM-001**：目标文件只能为 `.xlsx`。
- **FRM-002**：目标读取必须覆盖全部相关 Sheet、Cell、Merge Range、已有值、公式和相邻关系。
- **FRM-003**：系统必须生成包含字段 ID、标签、目标位置、数据类型和约束的 Form Schema。
- **FRM-004**：Form Schema 中的 Sheet/Range 集合是唯一可写白名单。
- **FRM-005**：已有值默认不得覆盖，只有用户显式确认后才可写入。
- **FRM-006**：不能安全识别的区域必须进入 `unrecognizedRegions`，不得猜测目标位置。

### 3.5 上下文预算与提交

- **CTX-001**：Provider 必须声明模型上下文上限、最大输出量、输入格式和文件限制。
- **CTX-002**【3.3 变更】：客户端基于文件元数据保守粗估 Context Budget（仅界面提示，不解析内容）；Flask 基于 MarkItDown 适配后的实际内容精确计算并复核；两者使用同一 Provider 能力版本。
- **CTX-003**：预算必须包含任务指令、目标表、Form Schema、全部来源文件、输出预留和安全余量。
- **CTX-004**：只有 `estimatedInput + reservedOutput + safetyMargin <= providerLimit` 时才允许分析。
- **CTX-005**：系统不得为通过预算而截断、摘要、抽样、只发部分页面/Sheet 或回退为检索。
- **CTX-006**：【已移除，2026-09】容量预检退役；Provider 拒绝仍返回统一错误且不得部分文件重试。
- **CTX-007**：结构化输出修复和普通重试必须继续携带同一完整文件集合。

### 3.6 直接上下文分析

- **ANL-001**：主分析输入必须包含目标表完整表示、Form Schema、全部来源文件和输出 Schema。
- **ANL-002**：模型必须在任务级上下文中直接理解字段、比较来源和生成候选值。
- **ANL-003**：主工作流不得包含 Fact 抽取、知识检索、Embedding 或向量召回节点。
- **ANL-004**：模型输出必须经过 JSON Schema、Pydantic 或等价运行时校验。
- **ANL-005**：未知字段、白名单外位置、非法状态和非法数据类型不得进入审核或写入。
- **ANL-006**：每个非空 `Confirmed` 值必须至少包含一个 Source Reference。
- **ANL-007**：模型中间判断不得保存为跨任务用户知识。

### 3.7 状态与人工审核

- **DEC-001**：字段状态只能为 `Confirmed`、`Inferred`、`Missing` 或 `Conflict`。
- **DEC-002**：Conflict 必须返回全部候选及各自来源，不得静默决胜。
- **DEC-003**：Inferred 必须标明为计算、归纳或生成，并进入人工审核。
- **DEC-004**：Missing 必须允许用户补充或明确留空。补充可借助 AI 草稿（【AI 草稿批次】）：对 Missing 字段按整批来源材料流式生成草稿建议（SSE 逐字推送、生成中输入锁定只读），草稿仅为可编辑建议，必须经人工确认保存（manual_input）才成为决策。
- **DEC-005**：用户输入和修改只写入当前任务，不得自动用于新任务。人工输入值单条不超过 2000 字符，单次审核提交决策不超过 500 条。
- **DEC-006**：确认写入前必须提供全字段审核。

### 3.8 写入、校验和产物

- **OUT-001**：写入必须只使用 Form Schema 白名单中的目标位置。
- **OUT-002**：输出必须写入新文件，禁止覆盖原件。
- **OUT-003**：写入必须尽量保留样式、Merge Range、行列尺寸和公式。
- **VAL-001**：必须执行必填、格式、长度、基础逻辑和写入一致性校验。
- **RPT-001**：报告必须包含任务级统计、字段级来源、用户操作、Provider 和版本信息。
- **HIS-001**：历史任务必须可追溯文件清单、分析结果、来源、用户修改、校验和产物。
- **HIS-002**：历史任务不得自动成为新任务的输入来源。

### 3.9 安全与数据生命周期

- **SEC-001**：Electron 必须启用 `contextIsolation` 和 sandbox，禁用 Renderer Node 集成。
- **SEC-002**：系统能力只能通过类型化 Preload API 暴露。
- **SEC-003**：所有 IPC、HTTP 和模型输出边界必须执行运行时校验。
- **SEC-004**：分析前必须向用户展示将发送的文件清单和当前 Provider。
- **SEC-005**：Token、密码、Provider Secret、完整正文和完整敏感字段不得进入普通日志。
- **SEC-006**：服务端和 Provider 临时文件区不得形成跨任务资料库。
- **SEC-007**：任务结束、取消、过期或删除后，必须按能力和保留策略清理临时 Provider 文件。
- **PLT-001**：MVP 支持 Windows 和 macOS。

### 3.10 Provider

- **PRV-001**：MVP 必须实现 Provider Registry、Mock Provider 和百炼 Provider。
- **PRV-002**：Provider 必须声明结构化输出、文本、图片、文件、上下文、输出、超时和临时文件能力。
- **PRV-003**：激活前必须通过配置、健康、认证、结构化输出和多文件上下文能力检查。
- **PRV-004**：任务必须固定 `provider_id`、`model_id` 和 `adapter_version`。
- **PRV-005**：Provider 切换只影响新任务，进行中任务不得静默迁移。
- **PRV-006**：Provider 专有错误必须映射为统一 EasyFill 错误。
- **PRV-007**：Provider Auth Adapter 必须支持 `api_key`，并预留 `service_token` 和 `delegated_user_token`。
- **PRV-008**：校级用户委托认证不得采集或保存校园密码。
- **PRV-009**：MVP 使用 Flask CLI 管理 Provider，不提供普通用户 Web 管理能力。
- **PRV-010**：激活失败必须保留上一个可用配置并产生脱敏审计记录。

### 3.11 本地资料库（仅元数据）【3.1 追加】

- 资料库是登录用户私有的本地归档，按本地用户空间隔离；条目由文件副本和元数据组成。
- 系统对资料库文件只允许两种操作：复制入库（含计算 Hash 用于完整性记录与重复上传提示）与删除出库（含清理副本）；不得读取、解析或索引内容。
- 支持格式与任务来源文件一致；不支持的格式在入库前拦截。
- 名称必填有长度上限，描述与标签有长度上限；标签为多值并用于筛选。
- 文件本体不支持替换；更换内容必须删除后重新上传。
- 资料库条目不得进入任何任务上下文或 HTTP 请求；Preload 层不提供任何"资料库 → 任务"的桥接方法。
- 删除条目必须同步清理本地副本；失败时返回可重试错误并保持条目与副本一致（要么同删，要么同在）。

### 3.12 生成任务【3.5 追加】

- **GEN-001**：`FillTaskState` 必须携带 `taskType`（`form_fill` | `generate`），创建时确定且不可变更。
- **GEN-002**：生成任务不关联 `target_workbook` 文件，不生成 Form Schema，不产生 FieldDecision / FieldCandidate / SourceReference。
- **GEN-003**【3.6/3.8 修订】：任务提示词原文必须随 Analysis Version 版本化（`analysis_version.prompt`：生成任务必填、填表任务选填）；提示词或文件集合变化创建新版本。
- **GEN-004**：生成产物为 `markdown` 类型 Artifact（`task_artifact.artifact_type` 枚举扩展），版本只增不改。
- **GEN-005**：生成主链路同样受 FIL-008 与 ADP 系列约束（服务端逐文件适配、"完整或不提交"；两级容量已移除 2026-09）。
- **GEN-006**：模型输出为 Markdown 文本，须通过非空与长度上限校验后才能登记为产物；非法输出不得进入任务结果。
- **GEN-007**：生成任务的状态机为填表任务状态集合的子集，不得进入 `awaiting_user_input`、`filling`、`validating`。

### 3.13 任务提示词、重新执行与删除韧性【3.6 追加，3.7/3.8 修订】

- **REX-001**【3.7/3.8 修订】：任务提示词（本质是提供给 AI 的提示词；生成任务必填、填表任务选填，有长度上限）经 `analysis_version.prompt` 随版本固定并并入任务指令进入主分析上下文——填表表达填写口径与特殊约定，生成为生成指令或问题。
- **REX-002**：已完成或已失败的任务必须支持"重新执行"：编辑文件集合（移除/新增）或修改说明/提问后创建新 Analysis Version 并完整重新分析，不得增量合并旧结果；旧版本及产物原样保留。
- **REX-003**：删除资料库条目不得影响任何任务（副本语义）：任务查看、历史与重新执行不依赖条目存在；回链已删条目仅展示提示（`LIBRARY_ENTRY_NOT_FOUND` 语义的只读提示，不阻塞操作）。
- **REX-004**：任务本地副本缺失时返回文件级错误（`FILE_UNREADABLE`），保留任务记录与既有结果，允许重新选择文件，不得崩溃或静默丢数据。
- **REX-005**：重新执行沿用首次分析的失败语义（任一文件失败在模型调用前阻断；容量语义已移除）。

## 4. Interfaces & Data Contracts

### 4.1 Process Boundaries

| 组件                | 输入                           | 输出                                  | 持久化职责                       |
| ------------------- | ------------------------------ | ------------------------------------- | -------------------------------- |
| Renderer            | 用户操作、Preload DTO          | 页面状态、审核输入                    | 不直接访问文件、数据库或 Flask   |
| Main/Local Services | 用户选择文件、任务命令         | TaskFile、Form Schema、字段结果、产物 | 本地任务及文件版本（不解析来源内容【3.3 变更】） |
| Flask API           | 鉴权、原始任务文件（multipart）、Form Schema、审核结果 | 远程状态、模型字段决策、统一错误      | 用户、任务绑定、适配结果摘要和最小检查点【3.3 变更】 |
| LLM Provider        | 完整任务上下文和输出 Schema    | 结构化字段结果                        | 仅允许受控临时文件，不作为知识库 |

### 4.2 Task File

```ts
type TaskFileRole = "target_workbook" | "source";
type TaskFileStatus = "pending" | "reading" | "ready" | "failed";

interface TaskFile {
  id: string;
  taskId: string;
  role: TaskFileRole;
  sourceId?: string;
  fileName: string;
  extension: string;
  mimeType: string;
  sizeBytes: number;
  contentHash: string;
  status: TaskFileStatus;
  adapterId?: string;
  adapterVersion?: string;
  estimatedInputUnits?: number;
  error?: EasyFillError;
}

interface StoredTaskFile extends TaskFile {
  localRef: string;
}
```

`TaskFile` 是 Main、Preload、Renderer 和 HTTP 共用的公开 DTO，不包含路径引用。`StoredTaskFile.localRef`
只能在 Main 和本地持久层使用，禁止进入 Preload 输出和 HTTP DTO；即使它是应用管理目录中的相对引用，
Renderer 也不得读取或提交该字段。

`adapterId`/`adapterVersion` 记录后端适配器（MarkItDown 及其封装）版本，由服务端适配结果回填；`estimatedInputUnits` 可先由客户端按元数据保守粗估，后端适配后以精确值覆盖【3.3 变更】。

### 4.3 Source Reference

```ts
interface SourceLocation {
  page?: number;
  sheet?: string;
  range?: string;
  section?: string;
  paragraph?: number;
  lineStart?: number;
  lineEnd?: number;
  bbox?: [number, number, number, number];
}

interface SourceReference {
  sourceId: string;
  fileName: string;
  location?: SourceLocation;
  excerpt?: string;
}
```

`excerpt` 只保存支持用户审核所需的最短文本，不得替代完整任务输入。

### 4.4 Form Schema

```ts
interface FormField {
  id: string;
  label: string;
  semanticType?: string;
  sheet: string;
  targetRange: string;
  dataType: "string" | "number" | "date" | "boolean";
  required: boolean;
  maxLength?: number;
  format?: string;
  existingValue?: string;
  generative: boolean;
}

interface FormSchema {
  taskId: string;
  workbookName: string;
  fields: FormField[];
  unrecognizedRegions: Array<{
    sheet: string;
    range: string;
    reason: string;
  }>;
}
```

### 4.5 Context Budget

```ts
type ContextBudgetStatus = "checking" | "fits" | "exceeded" | "unknown";

interface ContextBudget {
  providerId: string;
  modelId: string;
  capabilityVersion: string;
  providerLimit: number;
  estimatedInput: number;
  reservedOutput: number;
  safetyMargin: number;
  estimatedTotal: number;
  status: ContextBudgetStatus;
  checkedAt: string;
  blockingReasons: string[];
}
```

所有数值使用 Provider 明确声明的同一计量单位；单位不是 Token 时，Descriptor 必须同时返回 `contextUnit`。

### 4.6 Direct Analysis Input

```ts
type ContentTransport = "native_file" | "full_text" | "full_workbook" | "image";

interface WholeFileInput {
  taskFileId: string;
  sourceId?: string;
  fileName: string;
  mimeType: string;
  contentTransport: ContentTransport;
  contentRef: string;
  contentHash: string;
}

interface DirectAnalysisInput {
  taskId: string;
  analysisVersion: number;
  target?: WholeFileInput;   // 生成任务无目标表【3.5 追加】
  sources: WholeFileInput[];
  prompt?: string;           // 任务提示词（生成必填、填表选填），随 Analysis Version 版本化【3.6/3.8 修订】
  formSchema?: FormSchema;   // 生成任务不生成 Form Schema【3.5 追加】
  contextBudget: ContextBudget;
  outputSchemaVersion: string;
}
```

`contentRef` 可以是当前请求中的 multipart 标识、服务端临时对象或 Provider 临时文件 ID；不得是客户端绝对路径，也不得跨任务复用。

来源文件的 `full_text` 表示由服务端在任务执行时逐文件调用 MarkItDown 生成，客户端不产出该内容【3.3 变更】。

### 4.7 Field Decision

```ts
type TaskType = "form_fill" | "generate";

type FieldStatus = "Confirmed" | "Inferred" | "Missing" | "Conflict";

interface FieldCandidate {
  value: string;
  sources: SourceReference[];
}

interface FieldDecision {
  fieldId: string;
  proposedValue?: string;
  status: FieldStatus;
  sources: SourceReference[];
  alternatives: FieldCandidate[];
  reason?: string;
  finalValue?: string;
  selectedAlternativeIndex?: number;
  userModified: boolean;
  requiresReview: boolean;
}
```

### 4.8 Task State

```ts
type TaskStatus =
  | "draft"
  | "preparing_files"
  | "checking_context"
  | "analyzing"
  | "awaiting_user_input"
  | "awaiting_confirmation"
  | "filling"
  | "validating"
  | "completed"
  | "failed"
  | "cancelled";

interface ProviderBinding {
  providerId: string;
  modelId: string;
  adapterVersion: string;
  capabilityVersion: string;
}

interface FillTaskState {
  taskId: string;
  userId: string;
  name: string;
  taskType: TaskType;
  status: TaskStatus;
  analysisVersion: number;
  providerBinding: ProviderBinding;
  targetFile?: TaskFile;
  sourceFiles: TaskFile[];
  formSchema?: FormSchema;
  contextBudget?: ContextBudget;
  decisions: FieldDecision[];
  validationIssues: ValidationIssue[];
  outputFileRef?: string;
  reportRef?: string;
  error?: EasyFillError;
}
```

### 4.9 Validation Report

```ts
interface ValidationIssue {
  fieldId?: string;
  type: "required" | "format" | "length" | "logic" | "write_consistency";
  severity: "warning" | "error";
  message: string;
}

interface FillReport {
  taskId: string;
  analysisVersion: number;
  recognized: number;
  suggested: number;
  userModified: number;
  inferred: number;
  missing: number;
  conflicts: number;
  risks: number;
  completionRate: number;
  sourceCoverageRate: number;
  sourceFiles: Array<Pick<TaskFile, "sourceId" | "fileName" | "contentHash">>;
  fields: FieldDecision[];
  issues: ValidationIssue[];
  providerBinding: ProviderBinding;
}
```

### 4.10 HTTP API Surface

| Method | Path                             | 说明                                   |
| ------ | -------------------------------- | -------------------------------------- |
| POST   | `/api/auth/register`             | 注册                                   |
| POST   | `/api/auth/login`                | 登录并签发 Token                       |
| POST   | `/api/auth/logout`               | 当前会话失效                           |
| GET    | `/api/health`                    | 健康检查                               |
| POST   | `/api/tasks`                     | 创建远程任务并固定 Provider Binding    |
| POST   | `/api/tasks/{id}/files`          | 整批上传任务来源文件（multipart）【3.10 冻结】 |
| POST   | `/api/tasks/{id}/analyze`        | 填表分析触发（202 受理，决策经 SSE done 事件携带）【阶段 6 冻结】 |
| POST   | `/api/tasks/{id}/generate`       | 生成任务触发（Markdown 产物）【3.10 冻结】 |
| GET    | `/api/tasks/{id}`                | 获取远程状态和字段结果                 |
| POST   | `/api/tasks/{id}/resume`         | 提交用户处理结果并收口任务【阶段 7 冻结】 |
| POST   | `/api/tasks/{id}/cancel`         | 取消远程调用并触发临时文件清理         |
| GET    | `/api/provider/status`           | 返回脱敏 Provider Descriptor           |

`GET /api/health` 的成功与失败响应示例见 [`docs/api/health.md`](./api/health.md)（阶段 3 已落地；各端点的请求/响应契约自阶段 5 起在 `docs/api/` 逐域补充）。

端点落地顺序【3.10 重排口径，2026-09-06 修订；阶段 7 定稿】：阶段 5 落地 auth 三端点、`POST /api/tasks`、`files`、`generate`、`GET /api/tasks/{id}`、`cancel` 与 `provider/status` 真实化（`capacity-check` 端点已随容量门禁移除，2026-09 产品决策，表格行同步删除）；`analyze` 属填表分析链路，**阶段 6** 落地（202 受理 + 后台执行 + SSE done 事件携带字段决策，与 generate 共用 `/events` 端点，填表流不发布 delta）；`resume` 属人工审核链路，**阶段 7** 落地（客户端 Excel 写入成功后提交用户处理结果，服务端复核字段集合、登记 `user_input` 检查点并收口 `analyzed → completed`）。**`validate` 服务端端点退役【阶段 7 契约裁决】**：写入白名单与输出产物均属客户端（PRD §8.1/【3.3 变更】），服务端无校验数据源，确定性校验（VAL-001）由阶段 8 以客户端校验器落地、无独立 HTTP 端点，本表格行随之移除。

`analyze` 必须以整批原子语义校验文件集合。服务器只有在所有文件、Form Schema 和 DTO 校验通过后才可调用 Provider。服务器收到原始文件后逐文件执行 MarkItDown 适配，再基于适配结果组装 DirectAnalysisInput【3.3 变更】。`generate` 与 `analyze` 共享同一整批原子语义与逐文件适配前置，但不接收 Form Schema、不产出字段决策【3.10 冻结】。

### 4.11 Preload API Surface

```ts
interface EasyFillAPI {
  system: {
    checkStartup(): Promise<StartupStatus>;
    getDiagnostics(): Promise<Diagnostics>;
    exportDiagnostics(): Promise<string>;
    copyText(value: string): Promise<void>;
  };
  auth: {
    register(input: RegisterInput): Promise<Session>;
    login(input: LoginInput): Promise<Session>;
    logout(): Promise<void>;
    getSession(): Promise<Session | null>;
    clearSession(): Promise<void>;
  };
  tasks: {
    createDraft(input: CreateTaskInput): Promise<FillTaskState>;
    // 阶段 2 起为服务端分页：入参 { filter?, page, pageSize }，出参 PagedResult<FillTaskState>
    list(query?: TaskListQuery): Promise<PagedResult<FillTaskState>>;
    get(id: string): Promise<FillTaskState>;
    setTargetFile(id: string): Promise<TaskFile>;
    addSourceFiles(id: string): Promise<TaskFile[]>;
    // 阶段 2.5【3.2 追加】：从本地资料库多选条目（1-20 个 entryId）复制为来源材料
    addSourceFilesFromLibrary(id: string, entryIds: string[]): Promise<TaskFile[]>;
    removeTaskFile(id: string, taskFileId: string): Promise<void>;
    prepareFiles(id: string): Promise<FillTaskState>;
    checkCapacity(id: string): Promise<ContextBudget>;
    analyze(id: string): Promise<FillTaskState>;
    cancel(id: string): Promise<FillTaskState>;
    retry(id: string): Promise<FillTaskState>;
    submitReview(id: string, input: ReviewInput): Promise<FillTaskState>;
    confirm(id: string): Promise<FillTaskState>;
    reopenReview(id: string): Promise<FillTaskState>;
    export(id: string, artifactId: string): Promise<string>;
    delete(id: string): Promise<void>;
    // 阶段 8【校验、报告、历史与清理】追加四方法（完整 live 清单以
    // frontend-structure §9 为准，此前批次的 updatePrompt/startRerun 等同样登记于此）：
    // 输出 Excel 产物真实预览矩阵、删除前清理范围摘要（本地计数 + 服务端临时文件
    // 状态，不可达时如实降级为 null）、历史版本列表与指定版本只读详情（供多版本对比）。
    readOutputPreview(id: string, artifactId: string): Promise<OutputPreview>;
    getCleanupSummary(id: string): Promise<CleanupSummary>;
    listVersions(id: string): Promise<TaskVersionSummary[]>;
    getVersionDetail(id: string, analysisVersion: number): Promise<TaskVersionDetail>;
  };
  settings: {
    get(): Promise<AppSettings>;
    update(input: AppSettings): Promise<void>;
  };
  provider: {
    getStatus(): Promise<ProviderDescriptor>;
  };
  library: {
    // 【3.1 追加】仅元数据资料库：文件选择对话框由 Main 掌控，Renderer 不传路径。
    addFiles(input: LibraryAddInput): Promise<LibraryConflict>;
    list(input: LibraryQuery): Promise<LibraryEntry[]>;
    get(entryId: string): Promise<LibraryEntry>;
    update(input: LibraryUpdateInput): Promise<LibraryEntry>;
    remove(entryId: string): Promise<void>;
  };
}
```

### 4.12 AI Provider Contract

```ts
interface ProviderCapabilities {
  structuredOutput: boolean;
  textInput: boolean;
  imageInput: boolean;
  nativeFileInput: boolean;
  supportedMimeTypes: string[];
  maxFilesPerRequest?: number;
  maxFileBytes?: number;
  maxContext: number;
  maxOutput: number;
  contextUnit: "token" | "provider_unit";
  supportsCancellation: boolean;
  supportsTemporaryFileDelete: boolean;
  authModes: Array<"api_key" | "service_token" | "delegated_user_token">;
}

interface ProviderDescriptor {
  providerId: string;
  displayName: string;
  adapterVersion: string;
  capabilityVersion: string;
  modelId: string;
  capabilities: ProviderCapabilities;
  health: "unknown" | "healthy" | "degraded" | "unavailable";
  authStatus: "unknown" | "valid" | "expired" | "invalid";
  checkedAt?: string;
}

interface ProviderCheckResult {
  providerId: string;
  configValid: boolean;
  health: ProviderDescriptor["health"];
  authStatus: ProviderDescriptor["authStatus"];
  structuredOutputValid: boolean;
  directContextValid: boolean;
  checkedAt: string;
  error?: EasyFillError;
}

interface ProviderFileRef {
  providerFileId: string;
  taskId: string;
  analysisVersion: number;
  contentHash: string;
  expiresAt?: string;
}
```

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
    def cancel(self, request_id: str) -> None: ...
    def delete_temporary_file(self, file_id: str) -> None: ...
```

激活流程必须为：

```text
validate_config
→ health_check
→ auth_check
→ structured_output_check
→ direct_context_check
→ activate
```

### 4.13 Unified Error Contract

```ts
interface EasyFillError {
  code: string;
  message: string;
  retryable: boolean;
  requestId?: string;
  details?: Record<string, string | number | boolean>;
}
```

必需错误码：

```text
AUTH_REQUIRED
TOKEN_EXPIRED
FORBIDDEN
TASK_NOT_FOUND
TASK_INVALID_STATE
TARGET_FILE_REQUIRED
SOURCE_FILE_REQUIRED
FILE_UNSUPPORTED
FILE_UNREADABLE
FILE_ENCRYPTED
FILE_EMPTY
CONTEXT_CHECK_FAILED
CONTEXT_CAPACITY_EXCEEDED
PROVIDER_NOT_CONFIGURED
PROVIDER_UNAVAILABLE
PROVIDER_AUTH_FAILED
PROVIDER_RATE_LIMITED
PROVIDER_TIMEOUT
PROVIDER_CAPABILITY_UNSUPPORTED
PROVIDER_INVALID_OUTPUT
PROVIDER_TASK_BINDING_UNAVAILABLE
FORM_SCHEMA_INVALID
WRITE_RANGE_FORBIDDEN
EXCEL_WRITE_FAILED
LIBRARY_ENTRY_NOT_FOUND
LIBRARY_TAG_INVALID
LIBRARY_FILE_CLEANUP_FAILED
LIBRARY_ID_MISSING
FILE_SELECTION_CANCELLED
DB_INIT_FAILED
HEALTH_CHECK_FAILED
```

阶段 2 新增错误码语义：`FILE_SELECTION_CANCELLED` 表示用户取消系统文件/保存对话框（不可重试，UI 静默）；`DB_INIT_FAILED` 表示启动时 SQLite 打开或迁移失败（startup 检查置 failed 且 `canContinue=false`）。

阶段 3 新增错误码语义：`HEALTH_CHECK_FAILED` 表示服务端健康检查失败（当前为数据库连通探针不可达，`GET /api/health` 返回 HTTP 503、`retryable=true`，对外文案脱敏不含数据库驱动器路径）。

阶段 5 启用错误码语义（全部取自上方既有清单，不新增；【3.10 重排口径】）：`AUTH_REQUIRED`（缺失/损坏 Bearer Token，401）、`TOKEN_EXPIRED`（过期或已撤销，401）、`FORBIDDEN`（任务不属于当前用户，403）、`TASK_NOT_FOUND`（任务不存在，404）、`TASK_INVALID_STATE`（状态机方向非法，409）、`FILE_UNSUPPORTED`/`FILE_UNREADABLE`（整批上传的文件级失败，400）、`CONTEXT_CHECK_FAILED`（生成输入与任务暂存不一致，400；容量超限码 CONTEXT_CAPACITY_EXCEEDED 已移除 2026-09）、`PROVIDER_TIMEOUT`/`PROVIDER_INVALID_OUTPUT`/`PROVIDER_TASK_BINDING_UNAVAILABLE`（Provider 调用层失败，502/504 语义、retryable 按场景）。

`details` 不得包含客户端绝对路径、Secret、Token、完整正文或供应商原始认证 Header。

### 4.14 Library Contract【3.1 追加】

```ts
interface LibraryEntry {
  entryId: string;            // 条目稳定标识
  name: string;               // 必填，≤80 字符，默认取上传文件名
  description?: string;       // ≤500 字符
  tags: string[];             // 每个标签 1-24 字符，单条目 ≤20 个
  fileName: string;           // 只读：原始文件名
  extension: string;          // 只读：扩展名
  mimeType: string;           // 只读：MIME 类型
  sizeBytes: number;          // 只读：副本大小
  contentHash: string;        // 只读：入库时计算的完整性 Hash
  createdAt: string;          // 只读：ISO-8601
  updatedAt: string;          // 只读：ISO-8601
}

interface LibraryAddInput {
  // 无 Renderer 字段：文件选择由 Main 系统对话框完成并多选批量入库。
}

interface LibraryConflict {
  added: LibraryEntry[];          // 本次成功入库条目
  duplicates: LibraryEntry[];     // 内容 Hash 已存在的既有条目（提示，不自动跳过）
}

interface LibraryQuery {
  tag?: string;                   // 按标签精确筛选
  keyword?: string;               // 按名称模糊搜索，≤80 字符
}

interface LibraryUpdateInput {
  entryId: string;
  name?: string;                  // ≤80 字符
  description?: string;           // ≤500 字符
  tags?: string[];                // 全量替换
}
```

约束：

- `LibraryEntry` 不含本地路径；副本位置只存在于 Main 内部存储模型。
- `addFiles` 返回重复提示后由用户确认是否保留重复条目；系统不静默去重。
- `remove` 成功返回即表示副本已清理；清理失败抛 `LIBRARY_FILE_CLEANUP_FAILED`（retryable）且条目保留。
- 标签字符集排除控制字符；空标签、超长标签返回 `LIBRARY_TAG_INVALID`。
- 资料库不与任务文件共享表；`TaskFile.sourceId` 与 `LibraryEntry.entryId` 是两个互不引用的命名空间。

## 5. Acceptance Criteria

- **AC-001**：Given 未登录用户，When 请求任务接口，Then 返回统一 401 且不泄露任务信息。
- **AC-002**：Given 一张目标 `.xlsx` 和至少三份不同格式来源文件，When 文件准备完成，Then 所有文件均具有 Hash、读取状态和预计占用。
- **AC-003**：Given 任一来源文件损坏，When 用户开始分析，Then 不调用 Provider，并返回具体文件错误。
- **AC-004**：【已移除，2026-09】容量预检退役，无 exceeded 状态。
- **AC-005**：【已移除，2026-09】超限场景退役；"不摘要/不截断"原则保留在文件失败语义中。
- **AC-006**：Given 文件全部就绪并确认发送范围，When 开始分析，Then Provider 输入包含目标表、Form Schema 和全部来源文件。
- **AC-007**：Given Provider 要求重试结构化输出，When 重试，Then 文件集合和 Hash 与原分析版本一致。
- **AC-008**：Given 普通、合并单元格或两级表头目标 Excel，When 读取，Then 生成稳定 Form Schema 和不可识别区域。
- **AC-009**：Given 模型返回未知字段或白名单外 Range，When 校验输出，Then 结果被拒绝且不写入文件。
- **AC-010**：Given 非空 Confirmed 值没有来源，When 校验输出，Then 状态或结果被拒绝。
- **AC-011**：Given 多来源值冲突，When 模型返回结果，Then FieldDecision 为 Conflict 并包含全部候选来源。
- **AC-012**：Given Missing 或 Inferred 字段，When 用户处理，Then 任务从原版本继续且不创建跨任务事实。
- **AC-013**：Given 用户确认最终值，When 写入，Then 生成新 `.xlsx`，原文件 Hash 不变。
- **AC-014**：Given 格式、长度、逻辑或写入不一致样本，When 校验，Then 报告包含对应 issue。
- **AC-015**：Given 历史任务，When 打开详情，Then 可查看文件清单、分析版本、来源、修改、报告和产物。
- **AC-016**：Given 新建任务，When 查询输入来源，Then 不会自动出现旧任务答案或用户输入。
- **AC-017**：Given Mock 与百炼配置有效，When 切换默认 Provider，Then 新任务使用新绑定，已有任务不变。
- **AC-018**：Given Provider 能力检查失败，When 激活，Then 保留上一个配置并记录脱敏审计。
- **AC-019**：Given 任务取消或删除，When 清理完成，Then 可控的 Provider 临时文件引用不再保留。
- **AC-020**：Given Windows 与 macOS 安装包，When 执行学生和教师样本，Then 均可完成审核和导出闭环。
- **AC-021**：Given 多份受支持文件，When 批量上传资料库，Then 全部条目入库并带名称、Hash 和上传时间【3.1 追加】。
- **AC-022**：Given 内容 Hash 已存在的文件，When 再次上传，Then 返回重复提示且不静默跳过。
- **AC-023**：Given 资料库条目，When 编辑名称、描述或标签，Then 即时保存且 `updatedAt` 更新。
- **AC-024**：Given 删除条目，When 删除完成，Then 本地副本被清理且任何任务文件不受影响。
- **AC-025**：Given 全部资料库操作，When 审计 IPC 调用，Then 不存在文件内容读取、路径外泄或进入任务上下文的行为。
- **AC-026**【3.5 追加】：Given 生成任务与至少一份来源文件及提问，When 生成完成，Then 产生 markdown 产物且文件集合与提问随 Analysis Version 固定。
- **AC-027**【3.5 追加】：Given 生成任务的任一来源文件适配失败，When 开始生成，Then 不调用模型并返回阻断错误（容量超限分支已移除 2026-09）。
- **AC-028**【3.6 追加】：Given 已完成任务与修改后的说明或文件集合，When 重新执行，Then 创建新 Analysis Version 完整重新分析且旧版本与产物可查看。
- **AC-029**【3.6 追加】：Given 任务曾引用的资料库条目被删除，When 打开任务详情与重新执行，Then 全部正常且仅回链处出现“来源条目已删除”提示。
- **AC-030**【3.6 追加】：Given 任务本地副本缺失，When 查看或重新执行，Then 返回文件级错误且任务记录与既有结果保留，不崩溃。

## 6. Test Automation Strategy

- **Unit**：文件 Hash、服务端 MarkItDown 内容适配（五类 Golden Files 完整性）、Form Schema、状态机、校验器、Excel 写入、Provider Registry 和错误映射（容量计算已移除）。
- **Contract**：Preload DTO、HTTP DTO、DirectAnalysisInput、FieldDecision、Provider 能力和结构化输出。
- **Integration**：本地任务数据库、Flask 鉴权、整批上传、服务端逐文件适配、上下文复核、任务恢复、Provider 激活/回滚、取消和临时文件清理。
- **E2E**：注册登录、目标表和多来源文件选择、分析、风险处理、审核、导出和历史版本。
- **Golden Files**：使用固定 DOCX/XLSX/PDF/TXT/图片及目标 Excel，对完整读取、来源位置和写入结果做回归。
- **Library**【3.1 追加】：资料库契约测试覆盖上传/重复提示/元数据编辑/筛选/删除清理；负向断言不读取内容、不进入任务上下文、无路径外泄。
- **Security**：未授权、越权、过期 Token、恶意路径、超大文件、Provider SSRF、CLI 脱敏和敏感日志测试。
- **Provider Matrix**：Mock 和百炼执行同一契约测试；School Provider 接入时加入同一矩阵。
- **Negative Architecture Test**：源码和迁移中不得新增 DocumentUnit、Fact Store、FTS、Vector 或 Embedding 业务路径。

## 7. Rationale & Context

大上下文模型允许 EasyFill 取消“先构建个人知识库，再按字段检索”的业务。新的主链路减少了长期数据模型、索引一致性和知识回写成本，同时让模型在一次任务中直接比较多份材料。

产品采用“完整或不提交”原则：语义无损的完整内容适配可以去除文件格式噪声，但不能按相关性裁剪业务内容【容量硬限制判定已移除，2026-09：目标模型 1M 上下文，图片材料不做 OCR 无法估算】。

Provider 抽象仍属于 MVP，因为百炼和后续校级 API 的上下文、文件输入、认证和临时文件能力不同。业务层必须依赖统一能力契约，而不能散落供应商专有逻辑。

## 8. Dependencies & External Integrations

- **EXT-001**：阿里云百炼模型 API，提供大上下文、多文件/图片输入和结构化输出。
- **EXT-002**：学校 AI API，后续通过相同 Provider 接口接入。
- **EXT-003**：学校统一身份认证或服务令牌系统，供 School Provider Auth Adapter 使用。
- **INF-001**：客户端任务 SQLite 和应用管理文件目录。
- **INF-002**：Flask 服务、鉴权数据库和临时文件区。
- **TEC-001**：Electron、React、electron-vite。
- **TEC-002**：Python、Flask、LangGraph 和 Pydantic 等运行时校验组件。
- **TEC-003**【3.3 变更】：MarkItDown（Python 库），Flask 后端来源文件完整内容适配（任务执行时逐文件调用）。
- **DAT-001**：不包含真实敏感信息的多文档及目标 Excel Golden Files。

## 9. Examples & Edge Cases

### 9.1 Conflict

简历手机号与个人信息表不同。模型返回两个候选及各自 Source Reference，必须由用户选择，不得采用“较新文件优先”等隐式规则。

### 9.2 Context Exceeded

【场景退役，2026-09】容量超限场景已随容量门禁移除；对应的文件失败场景（损坏/空白文件）保留同样语义：模型调用前返回具体文件错误，不生成摘要、不调用 Provider。

### 9.3 Provider Rejects After Precheck

本地估算通过，但 Provider 因隐含文件开销拒绝请求。任务返回 `CONTEXT_CAPACITY_EXCEEDED`，保留草稿和全部文件，不以部分材料自动重试。

### 9.4 No Text Image

图片没有可识别文字且当前 Provider 不支持视觉输入。文件状态为 `failed`，整个分析版本被阻止；系统不得把空 OCR 当作完整读取成功。

### 9.5 Existing Cell Value

目标单元格已有内容时默认保留。只有用户在审核中明确确认覆盖，写入器才可修改该白名单 Range。

### 9.6 Source File Changed

用户分析后替换了一份来源文档。系统根据新 Hash 创建 Analysis Version 2，重新执行全部文件准备和直接分析；Version 1 仍可查看。

### 9.7 Provider Switch During Task

任务 A 创建时绑定百炼，管理员随后将默认 Provider 切换为 Mock。任务 A 恢复时仍使用百炼；任务 B 使用 Mock。任务 A 不得静默迁移或省略文件。

### 9.8 School Authorization Expired

School Provider 委托令牌过期时返回 `PROVIDER_AUTH_EXPIRED`。客户端引导重新授权，不采集校园密码，也不自动回退到百炼。

## 10. Validation Criteria

- 每个 Requirement ID 至少映射一个自动化或手工验收用例。
- 所有跨进程、HTTP 和模型输出 DTO 均有运行时 Schema。
- `rg` 检查现行规范不得把 DocumentUnit、Fact、FTS、Vector、Embedding、RAG 或知识回写列为 MVP 能力。
- 文件损坏与 Provider 实际拒绝路径均有稳定测试（容量两态已移除，2026-09）。
- 两个比赛主场景均使用固定样本完成端到端演示。
- 输出文件通过程序读取和人工打开验证，原文件 Hash 不变。
- Mock 与百炼通过同一 Provider Contract；激活、回滚、任务绑定、错误映射和临时文件清理测试通过。
- Provider 状态 API 和设置页只显示 Provider Descriptor，不暴露 ProviderConfig。

## 11. Related Specifications / Further Reading

- [MVP 功能清单](./MVP功能清单.md)
- [产品需求文档](./PRD.md)
- [前端项目骨架](./architecture/frontend-structure.md)
- [后端项目骨架](./architecture/backend-structure.md)
- [数据库说明](./architecture/database-design.md)
- [开发阶段计划](./development/development-stages.md)

## 当前客户端连接契约补充（2026-10-28）

本节取代历史阶段客户端 Mock/real 双轨说明：AppSettings 输出只含 `flaskBaseUrl`、`autoCheckUpdates` 和只读 `localDataPath`；更新输入只含前两项，删除 `BackendConnection` 类型与 `backendConnection` 字段。客户端只连接真实 Flask，无本地模拟身份、答案、事件泵或失败回退。

URL 优先级为显式环境变量 > app_meta 公开配置 > 正式默认地址；保存立即生效并保留至重启。地址复制只复制当前表单可见文字，经固定 `system.copyText` 实现，不保存、不登出。切服先停旧流、清旧凭据，再启用新目标；前端使用现有清会话流程跳转登录。

设置页不再呈现运行模式、阶段提示或“直接分析能力”网格；保留 Provider / 模型 / 服务状态及刷新。身份事实来自 `/api/provider/status`，新任务绑定来自真实服务，历史绑定不可覆盖。新草稿获取有效 Descriptor 后原子创建本地任务和初始版本。

本阶段目标模型为用户指定的百炼 `qwen3.8-flash`；环境配置、激活行、状态接口、新任务与设置页须一致，不能用前端常量掩盖服务未同步。仅进行已有 Registry 检查 / 激活运维，不修改 HTTP 契约；测试替身与服务端确定性测试 Provider 仅用于自动化。
