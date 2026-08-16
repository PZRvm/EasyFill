# 后端项目骨架说明

> 版本：1.1  
> 更新日期：2026-08-16  
> 范围基准：[MVP 功能清单](../MVP功能清单.md)

## 1. 后端职责

Flask 后端负责用户鉴权、LangGraph 工作流、模型 Provider、字段语义理解、证据匹配、字段状态判断和智能校验编排。后端不负责维护用户的长期个人资料库，也不直接扫描客户端文件系统。

```text
Electron 本地知识库
    ↓ 仅发送当前任务相关 Form Schema / Fact / DocumentUnit
Flask API
    ↓
LangGraph Workflow
    ↓
LLM Provider（百炼，后续替换学校服务）
```

## 2. 推荐技术栈

- Python 3.12+
- Flask：HTTP API
- Pydantic：请求、响应和模型输出校验
- LangGraph：状态机、条件分支和 Human-in-the-loop
- SQLAlchemy + 迁移工具：用户及最小后端状态
- JWT：EasyFill 会话鉴权
- 阿里云百炼 SDK 或兼容 HTTP Client：MVP Provider
- pytest：单元、契约和集成测试

## 3. 目录结构

```text
backend/
├── pyproject.toml
├── .env.example
├── src/easyfill/
│   ├── app.py                 # Flask application factory
│   ├── config.py              # 环境配置
│   ├── api/
│   │   ├── auth.py            # 注册、登录、退出
│   │   ├── health.py
│   │   └── tasks.py           # 创建、分析、恢复、校验
│   ├── auth/
│   │   ├── service.py
│   │   ├── password.py
│   │   └── jwt.py
│   ├── agents/
│   │   ├── graph.py           # LangGraph 拓扑
│   │   ├── state.py           # FillTaskState
│   │   ├── nodes/
│   │   │   ├── analyze_form.py
│   │   │   ├── understand_fields.py
│   │   │   ├── retrieve_knowledge.py
│   │   │   ├── match_evidence.py
│   │   │   ├── evaluate_fields.py
│   │   │   └── validate_result.py
│   │   └── routing.py
│   ├── providers/
│   │   ├── base.py            # Provider Protocol
│   │   ├── registry.py        # 配置、能力检查与激活
│   │   ├── auth/
│   │   │   ├── api_key.py
│   │   │   ├── service_token.py
│   │   │   └── delegated_user.py
│   │   ├── bailian.py
│   │   └── school.py          # 后续实现占位，不进入 MVP 验收
│   ├── schemas/
│   │   ├── auth.py
│   │   ├── document_unit.py
│   │   ├── form_schema.py
│   │   ├── field_decision.py
│   │   └── report.py
│   ├── services/
│   │   ├── task_service.py
│   │   ├── evidence_service.py
│   │   └── validation_service.py
│   ├── commands/
│   │   └── provider.py        # list/validate/activate/status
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
| API | 鉴权、DTO 校验、调用应用服务 | 拼 Prompt、直接访问 Provider |
| Service | 用例编排、所有权检查、事务边界 | 保存客户端完整知识库 |
| Agent | 状态转换、节点路由、暂停与恢复 | 直接信任未校验模型文本 |
| Provider | 模型调用、错误归一化 | 包含业务状态机逻辑 |
| Persistence | 用户和最小任务协调数据 | 保存本地原始资料正文 |

## 5. LangGraph 工作流

```mermaid
flowchart LR
    A["Analyze Form"] --> B["Understand Fields"]
    B --> C["Retrieve Knowledge"]
    C --> D["Match Evidence"]
    D --> E["Evaluate Field"]
    E --> F{"风险状态?"}
    F -->|"Missing/Conflict/Inferred"| G["Interrupt for Human Review"]
    G --> H["Resume"]
    F -->|"全部 Confirmed"| I["Ready to Fill"]
    H --> I
    I --> J["Validate"]
    J --> K["Generate Report Data"]
```

客户端负责实际 Excel 写入。工作流进入 `ready_to_fill` 后返回最终字段值；客户端写入并将写入摘要提交校验节点。

## 6. Provider 抽象

```python
class LLMProvider(Protocol):
    def structured_generate(
        self,
        *,
        operation: str,
        payload: dict,
        response_schema: type[BaseModel],
    ) -> BaseModel: ...
```

业务层不得引用百炼特有模型名或响应结构。Provider 必须统一处理超时、限流、鉴权失败、非法结构化输出和重试。学校服务接入时只新增或替换 Provider 与认证适配，不修改任务 DTO 和 LangGraph 业务状态。

Provider Registry 负责：

- 从服务端配置加载适配器，不接受 Renderer 传入任意 Provider URL；
- 输出脱敏的 Provider 描述与能力；
- 按 `validate_config → health → auth → structured_output` 执行激活检查；
- 保存当前和上一个可用配置，切换失败时回滚；
- 为任务固定 `provider_id`、`model_id` 和 `adapter_version`；
- 将 Provider 专有错误映射为统一 EasyFill 错误码。

MVP 通过 `flask provider list|validate|activate|status` 管理命令执行配置操作，不建设 Web 管理后台。普通用户只能通过 `GET /api/provider/status` 读取脱敏状态。未来若开放管理 API，必须增加管理员角色、操作审计和 CSRF/重放防护。

EasyFill JWT 与 Provider 凭据是两套独立鉴权。百炼使用服务端 API Key；校级 API 后续根据实际协议使用服务令牌或校园用户委托令牌。用户委托模式只保存加密 Token 和过期信息，不采集校园密码。

## 7. 鉴权与访问控制

- 密码使用强哈希并带随机盐，不可逆存储。
- Access Token 包含 `sub`、签发时间、过期时间和 Token ID。
- 所有任务查询和变更必须验证 `task.user_id == token.sub`。
- 登出通过撤销记录或会话版本使 Token 失效。
- 注册、登录实施基本频率限制；错误文案不暴露用户是否存在。
- Provider Key、JWT Secret 和数据库连接只来自服务端环境变量。

## 8. 数据最小化

- API 请求只接收当前任务命中的 Fact、DocumentUnit 摘要和必要来源定位。
- 默认不接收资料库全量清单、无关原始文件或本地绝对路径。
- 如模型能力确需文件片段，客户端必须先明确任务关联并发送最小片段。
- 后端日志只记录 ID、耗时、状态和错误码，不记录 Token、完整身份证号、手机号或文档正文。
- 任务完成后按保留策略清理临时模型上下文。

## 9. API 与错误约定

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
    "code": "TASK_AWAITING_USER_INPUT",
    "message": "任务需要用户补充必填字段",
    "retryable": false
  },
  "request_id": "req_xxx"
}
```

关键错误码：`AUTH_REQUIRED`、`TOKEN_EXPIRED`、`FORBIDDEN`、`INVALID_SCHEMA`、`TASK_NOT_FOUND`、`TASK_AWAITING_USER_INPUT`、`PROVIDER_TIMEOUT`、`PROVIDER_INVALID_OUTPUT`。

## 10. 验收门禁

- 未登录和越权请求被拒绝。
- LangGraph 在风险字段处暂停，并能通过 `/resume` 从原状态继续。
- 所有模型输出通过 Pydantic 校验，非法输出不会进入字段结果。
- 百炼 Provider 可由 Mock Provider 替代完成自动化测试。
- 默认 Provider 切换不修改业务节点；进行中任务继续绑定原 Provider。
- 未通过健康、认证或结构化输出检查的 Provider 不得激活。
- School Provider 占位适配器能够通过接口静态检查和契约测试骨架。
- 服务端持久层不出现原始资料库、FTS 或向量索引表。
- 接口日志不包含敏感正文和凭据。
