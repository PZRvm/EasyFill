# EasyFill HTTP API 接口文档

> 后端 Flask API 的通用约定与完整接口索引；各接口的详细契约在本目录按域分文件维护（当前：[health.md](health.md)、[auth.md](auth.md)、[tasks.md](tasks.md)）。Apifox 项目 EasyFill（8789115）承载可运行的场景测试（backend-structure §12）。
>
> 契约来源：[spec §4.10 / §4.13](../spec-design-easyfill-mvp.md)、[backend-structure.md §11](../architecture/backend-structure.md)。实现基线：阶段 3。

## 1. 通用约定

### 1.1 Base URL

所有端点挂载在 `/api` 前缀下，本地开发默认：

```text
http://127.0.0.1:<port>/api
```

`<port>` 为 Flask 启动端口（`flask --app src.app run` 默认 5000）。下文索引表中的路径均为含 `/api` 前缀的绝对路径，例如 `http://127.0.0.1:5000/api/health`。

### 1.2 统一响应信封

所有响应（成功与失败）均为 JSON，信封固定三键 `{ data, error, request_id }`：

成功（HTTP 2xx）：

```json
{
  "data": { "status": "ok" },
  "error": null,
  "request_id": "req_0123456789abcdef0123456789abcdef"
}
```

失败（HTTP 4xx/5xx）：

```json
{
  "data": null,
  "error": {
    "code": "HEALTH_CHECK_FAILED",
    "message": "健康检查失败：服务依赖暂不可用，请稍后重试",
    "retryable": true
  },
  "request_id": "req_0123456789abcdef0123456789abcdef"
}
```

- `request_id`：请求级唯一 ID（`req_` 前缀 + 32 位十六进制），同时经响应头 `X-Request-ID` 回带，与信封互证，便于日志排查；
- `error.details`：仅在存在结构化补充信息时输出；不得包含客户端绝对路径、Secret、Token、完整正文或供应商原始认证 Header（spec §4.13）；
- 错误 `message` 永远脱敏：不含堆栈、内部路径与异常原文。

### 1.3 错误码承载（两类，勿混用）

错误码分两类，生效层与清单来源不同：

| 类别 | 生效层 | 清单来源 | 当前已启用 |
| ---- | ---- | -------- | ---------- |
| 业务错误码 | 业务代码抛出 `EasyFillError`（如 `HEALTH_CHECK_FAILED`），由错误处理器转统一信封 | [spec §4.13 Unified Error Contract](../spec-design-easyfill-mvp.md)（唯一事实来源，本文不复制全文） | `HEALTH_CHECK_FAILED`（阶段 3 步骤 5 登记） |
| HTTP 传输层通用码 | 应用错误处理器对 404/405/500 等框架层错误的统一映射（`src/errors.py` 冻结），与业务错误码注册表分开维护 | `NOT_FOUND` / `METHOD_NOT_ALLOWED` / `INTERNAL_ERROR` / `INVALID_REQUEST` / `REQUEST_FAILED`（阶段 3 波次 2 引入） | 全部随错误处理器生效 |

> 【AI 草稿批次 2026-09-06】新增端点 `POST /api/tasks/{id}/field-draft` 零新增错误码：全量复用上表业务错误码（含 409 `TASK_INVALID_STATE` 的 field_draft_in_progress 复用口径），新增载荷契约见 [tasks.md](./tasks.md)。

传输层通用码与 HTTP 状态的固定映射：

| HTTP 状态 | error.code | 场景 |
| --------- | ---------- | ---- |
| 400 | `INVALID_REQUEST` | 请求参数无效 |
| 404 | `NOT_FOUND` | 请求的路由不存在 |
| 405 | `METHOD_NOT_ALLOWED` | 请求方法不被允许 |
| 500 | `INTERNAL_ERROR` | 未捕获异常（固定脱敏文案，retryable=true） |
| 其他非 2xx | `REQUEST_FAILED` | 兜底映射 |

### 1.4 鉴权

业务接口（任务、Provider 管理等）将要求 Bearer Token 鉴权头：

```text
Authorization: Bearer <token>
```

该鉴权头**自阶段 5（注册/登录/JWT，【3.10 重排】口径）起生效**。阶段 3 可用的两个端点（`GET /api/health`、`GET /api/provider/status` 占位）均无需鉴权头。

### 1.5 内容类型

- 请求体（如有）与响应体均为 `application/json`；阶段 5 的文件整批上传端点（`POST /api/tasks/{id}/files`）为 `multipart/form-data`，届时在该端点文档中单独冻结；
- `GET /api/health` 无参数、无副作用，可重复调用，用于启动自检与探活。

## 2. API 索引（spec §4.10 全量端点，逐条标注落地阶段）

| Method | Path | 说明 | 落地阶段 | 状态 |
| ------ | ---- | ---- | -------- | ---- |
| GET | `/api/health` | 健康检查（数据库连通探针） | 阶段 3 | 已实现，可用（[health.md](health.md)） |
| GET | `/api/provider/status` | 返回脱敏 Provider Descriptor | 阶段 5 真实化 | 已实现：无激活配置返回占位骨架；激活后返回脱敏子集（[README §1](./README.md)、Apifox） |
| POST | `/api/auth/register` | 注册 | 阶段 5【3.10 重排】 | 已实现（[auth.md](auth.md)） |
| POST | `/api/auth/login` | 登录并签发 Token | 阶段 5【3.10 重排】 | 已实现（[auth.md](auth.md)） |
| POST | `/api/auth/logout` | 当前会话失效 | 阶段 5【3.10 重排】 | 已实现（[auth.md](auth.md)） |
| POST | `/api/tasks` | 创建远程任务并固定 Provider Binding（含 `task_type`/`prompt_hash`） | 阶段 5【3.10 重排】 | 已实现（[tasks.md](tasks.md)） |
| POST | `/api/tasks/{id}/files` | 整批上传任务来源文件（multipart） | 阶段 5【3.10 冻结】 | 已实现（[tasks.md](tasks.md)） |
| POST | `/api/tasks/{id}/generate` | 生成任务触发（Markdown 产物） | 阶段 5【3.10 冻结】 | 已实现（[tasks.md](tasks.md)） |
| GET | `/api/tasks/{id}` | 获取远程状态和结果 | 阶段 5【3.10 重排】 | 已实现（[tasks.md](tasks.md)） |
| POST | `/api/tasks/{id}/cancel` | 取消远程调用并触发临时文件清理 | 阶段 5【3.10 重排】 | 已实现（[tasks.md](tasks.md)） |
| POST | `/api/tasks/{id}/analyze` | 提交目标表、Form Schema 和全部来源文件 | 阶段 6（填表链路）【3.10 重排】 | 未实现 |
| POST | `/api/tasks/{id}/resume` | 提交用户处理结果并恢复工作流 | 阶段 6（填表链路）【3.10 重排】 | 未实现 |
| POST | `/api/tasks/{id}/validate` | 编排校验并返回报告数据 | 阶段 6 之后（填表链路）【3.10 重排】 | 未实现 |

> 端点清单以 spec §4.10 为唯一事实来源，新增或调整端点须先同步 spec 再更新本表。阶段 5 已实现：health、provider/status（真实化）、auth 三端点与 tasks 生成链路六端点（分域契约见 auth.md / tasks.md；Apifox 场景测试见 backend-structure §12）；填表 `analyze`/`resume`/`validate` 在阶段 6 落地【3.10 重排口径】。
