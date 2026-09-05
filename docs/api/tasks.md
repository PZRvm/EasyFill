# tasks 域接口契约（生成链路）

> 阶段 5 落地（【3.10 重排】口径，填表 `analyze/resume/validate` 属阶段 6）；SSE 流式改造批次（2026-09-05）将 generate 改为 202 触发 + SSE 增量推送。可运行测试见 Apifox 项目 EasyFill（8789115）场景《阶段5-生成任务链路》《阶段5-错误路径与越权守卫》《SSE触发与状态》；文件上传与生成的 curl 序列见 `notes/accept/20260904005351-*` 验收文档。
>
> 【2026-09 产品决策】容量精算端点 `POST /api/tasks/{id}/capacity-check` 已删除：目标模型为 1M 上下文，容量门禁不再有意义；图片类材料不做 OCR 无法估算。上传完成后客户端直接调用 generate。

统一约定见 [README](./README.md)。本域六端点全部需 `Authorization: Bearer <token>`：

| Method | Path | 说明 |
| ------ | ---- | ---- |
| POST | `/api/tasks` | 创建远程任务并固定 Provider Binding |
| POST | `/api/tasks/{id}/files` | 整批上传来源文件（multipart 字段 `files`） |
| POST | `/api/tasks/{id}/generate` | 生成任务触发（202 受理，正文经 SSE 推送） |
| GET | `/api/tasks/{id}` | 查询脱敏状态 |
| POST | `/api/tasks/{id}/cancel` | 取消（completed 拒绝 409；cancelled 幂等 200） |
| GET | `/api/tasks/{id}/events` | SSE 事件流（增量推送 + 断线续传） |

关键语义：

- 创建：body `{client_task_id, task_type: form_fill|generate, file_set_hash, prompt?}`；generate 必带 prompt（原文仅请求栈内存，服务端 trim 后 SHA-256 落 `prompt_hash`，任何表/日志/checkpoint 不存原文）；幂等键 `(user_id, client_task_id, file_set_hash, prompt_hash)`——同键返回既有任务（`idempotent=true`），指纹变化同任务行版本 +1 重开。
- 状态机：`created → files_received → generating → completed/failed/cancelled`（`capacity_checked` 已随容量门禁移除，2026-09）；非法迁移 409 `TASK_INVALID_STATE`；越权 403 `FORBIDDEN`（他人任务）；不存在 404 `TASK_NOT_FOUND`。
- 上传：MIME/单文件大小/数量/累计 64MiB 按激活 Provider 能力校验；任一失败整批 400（`FILE_UNSUPPORTED`/`FILE_UNREADABLE`）且状态不变；文件字节存进程内 TaskFileStore（磁盘兜底 `data/tmp/<task_id>/`），不落库。
- generate（202 触发，SSE 改造批次冻结）：body `{prompt}`（须与创建指纹一致，否则 400 `prompt_mismatch`）；受理前置状态 `files_received`；成功受理返回 **202** + `data = {task_id, status: "generating", stream_path: "/api/tasks/{id}/events", analysis_version}`，生成在服务进程内后台线程执行（单请求不再阻塞）。幂等口径：任务已在 generating 且执行器在跑 → 重复触发返回同一 202 载荷（不派生新版本）；已 completed 再触发返回 409 `TASK_INVALID_STATE`（终态封闭）——重新执行须经任务重建路径（创建端点同指纹变化时的 restart_version 版本派生），不支持对 completed 任务直接重触发。背后为 LangGraph 四节点工作流（文件校验 → 逐文件 MarkItDown 适配 → 唯一模型调用 → 输出校验；容量精算节点已移除）；适配双口径【2026-09】：纯扫描 PDF 不再阻断——页级渲染页图进上下文（pypdfium2，文字贫乏页或含大幅图片页）；损坏文件（渲染全败且无文字层）仍在模型调用前 400 `FILE_UNREADABLE` 阻断并转任务 failed；图片类（png/jpeg）适配以显式占位文本通过（不做 OCR），顶层图片与 docx 内嵌图片（2026-09 提取，正文保留 `[图片k：文档名#媒体名]` 关联占位符）随请求进入多模态通道；生成正文与产物元数据改由 SSE done 事件携带（与旧同步响应同构）。

## SSE 事件流端点（GET /api/tasks/{id}/events）

- 请求头：`Accept: text/event-stream`（鉴权同既有端点 Bearer）；`Last-Event-ID: <seq>` 可选，服务端从该 seq 之后重放缺失事件；归属守卫与既有端点同口径（不存在 404 `TASK_NOT_FOUND`、他人任务 403 `FORBIDDEN`，开流前普通 JSON 信封）；任务终态且缓冲已淘汰 → 下发 `error`（`GENERATION_INTERRUPTED`）后关流。带有效 `Last-Event-ID` 订阅时若该游标落入已淘汰区间（重放有空洞）同样按 `GENERATION_INTERRUPTED` 关流；不带游标的全新订阅不检测早期 delta 淘汰（静默回放现存增量，最终全文由 done 事件兜底——客户端按 seq 去重）。
- 响应：`Content-Type: text/event-stream`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`；事件形态 `event: <type>` + `id: <seq>` + `data: <json>`，seq 单调递增；无事件 15s 发送注释行 `: ping` 心跳（不占 seq）；done/error/cancelled 发送后关流。
- 事件类型六种（DTO 双端冻结于 `backend/src/api/tasks/schema/generation.py` 与 `frontend/src/shared/contracts/generation-stream.ts`）：

| event | data | 说明 |
| ----- | ---- | ---- |
| `meta` | `{request_id, task_id, analysis_version, provider: {provider_id, model_id}, replayed}` | 订阅建立时首发；`replayed=true` 表示来自断线重连回放 |
| `status` | `{phase: verify_files\|adapt_inputs\|generate_output\|validate, started_at}` | 工作流真实到达该节点时发布（四节点枚举） |
| `delta` | `{seq, text}` | 模型增量原文（utf-8 字符切分；`seq` 与事件 id 一致） |
| `done` | `{result: {task_id, status, analysis_version, markdown, artifact_meta}}` | 成功终态，result 与旧同步响应 data 完全同构（客户端指纹对账零改动） |
| `error` | `{error: <统一错误信封>, last_seq}` | 失败终态；服务重启遗留任务恢复失败/缓冲淘汰为 `GENERATION_INTERRUPTED`（retryable） |
| `cancelled` | `{last_seq}` | 任务真实落 cancelled 后发布 |

- 数据原则：delta 原文不预制不加工，与 prompt/markdown 同类禁入任何持久化（事件缓冲仅为断线重传服务，内存 + 上限淘汰，服务端不留档 markdown 正文与图片字节）；后台执行体任何异常（含未归一异常）都转化为 error 事件与任务 failed，流不静默断掉。
