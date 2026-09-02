# 后端项目骨架说明

> 版本：2.1（2026-09-01 明确本地资料库为纯客户端能力【3.1 追加】）
>
> 更新日期：2026-08-31
>
> 范围基准：[PRD 3.0](../PRD.md) 与 [MVP 功能清单 3.0](../MVP功能清单.md)

## 1. 后端职责

Flask 后端负责用户鉴权、任务所有权、Provider 管理、上下文容量复核、完整任务上下文提交、模型结构化输出校验、人工介入状态和校验编排。

```text
Electron 任务
├── 一张目标 .xlsx
├── Form Schema
└── 全部来源文档
        ↓ 整批提交
Flask API
        ↓ 容量与完整性复核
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

- Python 3.12+
- Flask：HTTP API 与管理命令
- Pydantic：请求、响应和模型输出校验
- LangGraph：任务状态、有限重试和 Human-in-the-loop
- SQLAlchemy + 迁移工具：用户、远程任务、检查点和 Provider 配置
- JWT：EasyFill 会话鉴权
- Provider SDK 或受控 HTTP Client：百炼及后续学校服务
- pytest：单元、契约和集成测试

LangGraph 只表达任务编排，不增加检索或逐文档事实抽取节点。

## 3. 目录结构

```text
backend/
├── pyproject.toml
├── .env.example
├── src/easyfill/
│   ├── app.py
│   ├── config.py
│   ├── api/
│   │   ├── auth.py
│   │   ├── health.py
│   │   ├── provider.py
│   │   └── tasks.py
│   ├── auth/
│   │   ├── service.py
│   │   ├── password.py
│   │   └── jwt.py
│   ├── workflows/
│   │   ├── graph.py
│   │   ├── state.py
│   │   ├── routing.py
│   │   └── nodes/
│   │       ├── verify_task_files.py
│   │       ├── verify_context_budget.py
│   │       ├── analyze_direct_context.py
│   │       ├── validate_model_output.py
│   │       ├── await_human_review.py
│   │       ├── validate_fill_result.py
│   │       └── build_report.py
│   ├── providers/
│   │   ├── base.py
│   │   ├── registry.py
│   │   ├── file_lifecycle.py
│   │   ├── auth/
│   │   │   ├── api_key.py
│   │   │   ├── service_token.py
│   │   │   └── delegated_user.py
│   │   ├── mock.py
│   │   ├── bailian.py
│   │   └── school.py
│   ├── schemas/
│   │   ├── auth.py
│   │   ├── task_file.py
│   │   ├── context_budget.py
│   │   ├── form_schema.py
│   │   ├── direct_analysis.py
│   │   ├── field_decision.py
│   │   └── report.py
│   ├── services/
│   │   ├── task_service.py
│   │   ├── context_service.py
│   │   ├── analysis_service.py
│   │   ├── temporary_file_service.py
│   │   └── validation_service.py
│   ├── commands/
│   │   └── provider.py
│   ├── persistence/
│   │   ├── models.py
│   │   ├── repositories.py
│   │   └── migrations/
│   └── errors.py
└── tests/
    ├── unit/
    ├── contract/
    └── integration/
```

## 4. 分层约束

| 层 | 可以做 | 禁止做 |
|---|---|---|
| API | 鉴权、DTO 校验、multipart/文件引用接收、调用应用服务 | 拼 Prompt、直接访问 Provider、保存客户端路径 |
| Service | 所有权、整批文件校验、上下文预算、用例编排、事务边界 | 建设资料库、索引或跨任务用户记忆 |
| Workflow | 状态转换、有限重试、人工暂停和恢复 | 逐文档事实抽取、相关片段检索、信任未校验模型文本 |
| Provider | 文件准备、模型调用、取消、临时文件删除、错误归一化 | 包含业务状态机或 Excel 写入规则 |
| Persistence | 用户、远程任务、绑定、最小检查点和审计 | 保存长期个人资料库、客户端绝对路径或完整敏感日志 |

## 5. Direct-Context 工作流

```mermaid
flowchart LR
    A["Verify Task Files"] --> B["Verify Context Budget"]
    B --> C{"完整任务可一次处理?"}
    C -->|"否"| D["Return Blocking Error"]
    C -->|"是"| E["Analyze Direct Context"]
    E --> F["Validate Model Output"]
    F --> G{"输出有效?"}
    G -->|"否，仍可重试"| E
    G -->|"否，停止"| H["Return Provider Error"]
    G -->|"是"| I{"存在风险字段?"}
    I -->|"是"| J["Interrupt for Human Review"]
    J --> K["Resume"]
    I -->|"否"| L["Ready to Fill"]
    K --> L
    L --> M["Validate Fill Result"]
    M --> N["Build Report"]
```

约束：

- `Analyze Direct Context` 是唯一主模型分析节点。
- 该节点的输入包含目标表完整表示、Form Schema 和全部来源文件。
- 重试时文件集合、Hash、Analysis Version 和 Provider Binding 必须保持不变。
- 不得增加 `Retrieve Knowledge`、`Match Retrieved Evidence`、Fact 抽取或向量召回节点。
- 客户端负责实际 Excel 写入；后端只接收写入摘要并编排校验。

## 6. 上下文与整批提交

后端必须再次校验客户端提交的 Context Budget，不能只信任客户端结果。

校验至少包括：

- 目标表存在且只有一张；
- 来源文件至少一份；
- 文件数量、单文件大小、MIME 和输入模式符合 Provider 能力；
- 客户端能力版本与任务 Provider Binding 一致；
- 预计输入、预留输出和安全余量不超过 Provider 上限；
- 所有上传对象或 Provider 临时文件引用均属于当前任务和用户。

整批原子语义：

1. 所有文件校验通过前不得调用模型。
2. 任一 Provider 文件准备失败时，清理本批已创建的临时引用。
3. 不允许以剩余文件自动继续。
4. Provider 实际返回容量错误时，整个 Analysis Version 失败并可调整后重试。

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
    def cancel(self, request_id: str) -> None: ...
    def delete_temporary_file(self, file_id: str) -> None: ...
```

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
- 统一容量、文件、超时、限流、认证和非法输出错误；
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
    "code": "CONTEXT_CAPACITY_EXCEEDED",
    "message": "当前材料超出模型一次处理容量，请调整材料后重试",
    "retryable": false
  },
  "request_id": "req_xxx"
}
```

关键错误码：

```text
AUTH_REQUIRED
TOKEN_EXPIRED
FORBIDDEN
TASK_INVALID_STATE
FILE_UNSUPPORTED
FILE_UNREADABLE
CONTEXT_CHECK_FAILED
CONTEXT_CAPACITY_EXCEEDED
PROVIDER_TIMEOUT
PROVIDER_INVALID_OUTPUT
PROVIDER_TASK_BINDING_UNAVAILABLE
```

Renderer 不得解析供应商错误文本。

## 12. 测试与验收门禁

- 未登录、越权和过期 Token 请求被拒绝。
- 任一文件准备失败时不发生模型调用。
- 容量超限时不创建摘要、片段或部分分析结果。
- 主模型调用包含目标表、Form Schema 和全部来源文件引用。
- 重试保持相同 Analysis Version 和文件 Hash 集合。
- 所有模型输出通过 Pydantic 校验。
- Conflict、Missing、Inferred 可以暂停并恢复。
- Mock 与百炼通过同一 Provider Contract。
- Provider 激活失败不覆盖上一个可用配置。
- 任务取消和删除能够触发临时文件清理。
- 后端数据库不出现个人知识库、FTS、向量或 Fact 表。
- 接口日志不包含正文和凭据。
