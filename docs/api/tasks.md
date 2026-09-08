# tasks 域接口契约（生成 + 填表分析链路）

> 阶段 5 落地（【3.10 重排】口径）；SSE 流式改造批次（2026-09-05）将 generate 改为 202 触发 + SSE 增量推送；阶段 6（2026-09-06）冻结 `analyze` 契约——填表分析 202 受理 + SSE done 事件携带字段决策；阶段 7（2026-09-06）冻结 `resume` 契约（人工审核提交与服务端收口；`validate` 服务端端点按阶段 7 契约裁决退役——确定性校验由阶段 8 以客户端校验器落地，无独立端点）。可运行测试见 Apifox 项目 EasyFill（8789115）场景《阶段5-生成任务链路》《阶段5-错误路径与越权守卫》《SSE触发与状态》；风险字段 AI 草稿批次（2026-09-06）新增 field-draft 端点（同口径 202+SSE）；文件上传与生成的 curl 序列见 `notes/accept/20260904005351-*` 验收文档。
>
> 【2026-09 产品决策】容量精算端点 `POST /api/tasks/{id}/capacity-check` 已删除：目标模型为 1M 上下文，容量门禁不再有意义；图片类材料不做 OCR 无法估算。上传完成后客户端直接调用 generate/analyze。

统一约定见 [README](./README.md)。本域九端点全部需 `Authorization: Bearer <token>`：

| Method | Path | 说明 |
| ------ | ---- | ---- |
| POST | `/api/tasks` | 创建远程任务并固定 Provider Binding |
| POST | `/api/tasks/{id}/files` | 整批上传任务文件（multipart 字段 `files`，填表任务目标表与来源同批） |
| POST | `/api/tasks/{id}/generate` | 生成任务触发（202 受理，正文经 SSE 推送） |
| POST | `/api/tasks/{id}/analyze` | 填表分析触发（202 受理，字段决策经 SSE done 事件携带）【阶段 6】 |
| GET | `/api/tasks/{id}` | 查询脱敏状态（填表 analyzed 态附 `analysis_result`）【阶段 6 扩展】 |
| POST | `/api/tasks/{id}/resume` | 人工审核提交与任务收口（200，`analyzed → completed`）【阶段 7】 |
| POST | `/api/tasks/{id}/cancel` | 取消（completed 拒绝 409；cancelled 幂等 200） |
| GET | `/api/tasks/{id}/events` | SSE 事件流（增量推送 + 断线续传；生成/填表/字段草稿共用） |
| POST | `/api/tasks/{id}/field-draft` | 风险字段 AI 草稿生成（202 受理，草稿文本经 SSE delta/done 推送）【AI 草稿批次】 |

关键语义：

- 创建：body `{client_task_id, task_type: form_fill|generate, file_set_hash, prompt?}`；generate 必带 prompt（原文仅请求栈内存，服务端 trim 后 SHA-256 落 `prompt_hash`，任何表/日志/checkpoint 不存原文）；幂等键 `(user_id, client_task_id, file_set_hash, prompt_hash)`——同键返回既有任务（`idempotent=true`），指纹变化同任务行版本 +1 重开。
- 状态机（阶段 7 扩展）：生成 `created → files_received → generating → completed/failed/cancelled`；填表 `created → files_received → analyzing → analyzed | failed | cancelled`（`analyzed` 为非终态暂停点，经 resume 收口 `analyzed → completed`，completed 后再确认幂等 append 检查点不派生新版本）；非法迁移 409 `TASK_INVALID_STATE`；越权 403 `FORBIDDEN`（他人任务）；不存在 404 `TASK_NOT_FOUND`。
- 上传：MIME/单文件大小/数量/累计 64MiB 按激活 Provider 能力校验（数量上限 8 含目标表——填表任务来源至多 7 份）；任一失败整批 400（`FILE_UNSUPPORTED`/`FILE_UNREADABLE`）且状态不变；文件字节存进程内 TaskFileStore（磁盘兜底 `data/tmp/<task_id>/`），不落库。
- generate（202 触发，SSE 改造批次冻结）：body `{prompt}`（须与创建指纹一致，否则 400 `prompt_mismatch`）；受理前置状态 `files_received`；成功受理返回 **202** + `data = {task_id, status: "generating", stream_path: "/api/tasks/{id}/events", analysis_version}`，生成在服务进程内后台线程执行（单请求不再阻塞）。幂等口径：任务已在 generating 且执行器在跑 → 重复触发返回同一 202 载荷（不派生新版本）；已 completed 再触发返回 409 `TASK_INVALID_STATE`（终态封闭）——重新执行须经任务重建路径（创建端点同指纹变化时的 restart_version 版本派生），不支持对 completed 任务直接重触发。背后为 LangGraph 四节点工作流（文件校验 → 逐文件 MarkItDown 适配 → 唯一模型调用 → 输出校验；容量精算节点已移除）；适配双口径【2026-09】：纯扫描 PDF 不再阻断——页级渲染页图进上下文（pypdfium2，文字贫乏页或含大幅图片页）；损坏文件（渲染全败且无文字层）仍在模型调用前 400 `FILE_UNREADABLE` 阻断并转任务 failed；图片类（png/jpeg）适配以显式占位文本通过（不做 OCR），顶层图片与 docx 内嵌图片（2026-09 提取，正文保留 `[图片k：文档名#媒体名]` 关联占位符）随请求进入多模态通道；生成正文与产物元数据改由 SSE done 事件携带（与旧同步响应同构）。
- analyze（202 触发，阶段 6 冻结）：body `{form_schema, target_file_name, sources: [{source_id, file_name}], prompt?, output_schema_version}`——目标表与来源已随 `POST /files` 同批上传，本请求以 file_name 引用声明（目标表须在暂存中唯一匹配且为 .xlsx，重名整批 400 `INVALID_REQUEST`；来源声明与暂存文件名一一对应）；`form_schema` 为客户端构建的写入白名单（PRD 3.3：目标 Excel 读取与 Form Schema 生成属客户端，服务端复核不信任自述；字段 ID 唯一、字段数 ≤500 对齐 DEC-005）；`prompt` 填表选填（有值时按创建指纹比对，与 generate 同口径）；`output_schema_version` 须为 `analysis-output-v1`。仅服务 `task_type=form_fill`（generate 任务 409），受理前置状态 `files_received`；成功受理返回 **202** + `data = {task_id, status: "analyzing", stream_path, analysis_version}`（与 generate 同构）；幂等口径与 generate 一致。受理失败码：`FORM_SCHEMA_INVALID`（Schema/声明/目标引用非法）、`TARGET_FILE_REQUIRED`（目标表缺失或非 .xlsx）、`SOURCE_FILE_REQUIRED`（来源声明为空或与暂存不对应）。执行为 LangGraph 填表工作流（文件校验 → 逐文件适配（复用生成管线含多模态）→ 目标表完整适配表示 + Form Schema JSON + 全部来源 + 提示词组装为唯一模型调用 → 输出校验），模型输出经校验器复核：字段集合与 Form Schema 完全一致（ANL-005）、四状态合法、非空 Confirmed 至少一个来源引用（ANL-006）、Conflict 返回全部候选（DEC-002）、source_id 属于声明集合、number/date/boolean 可解析；违规归一 502 `PROVIDER_INVALID_OUTPUT`（retryable）。决策快照落该版本 analyzed 检查点 `field_decisions_json`（零结构变更，服务端唯一决策留档位）；分析完成清任务暂存。
- field-draft（202 触发，AI 草稿批次冻结）：multipart（`files` 来源材料 + 表单域 `request`＝`{field_id, max_length?, data_type?, generative?}` 的 JSON 串——字段展示事实 label/required 由服务端从 analyzed 检查点取，不采信客户端自述；无自由文本指令）。仅服务 `task_type=form_fill` 且状态 `analyzed`（草稿不改任务状态、零新增持久化——总线事件即全部痕迹，材料过境即弃）；field_id 须命中该版本决策快照。成功受理 **202** + `data = {task_id, field_id, request_id, stream_path}`；幂等口径：同字段在跑 → 同一 202 载荷；不同字段在跑 → 409 `TASK_INVALID_STATE`（details.reason=`field_draft_in_progress`）。执行段跑在任务事件总线（与生成/分析共用 events 端点）：meta → status(adapt_inputs) → status(generate_output) → delta×N（草稿文本增量）→ done{result: `{task_id, field_id, draft_text(1..2000)}` }；错误码全量复用既有（INVALID_REQUEST/FILE_*/PROVIDER_TIMEOUT/PROVIDER_INVALID_OUTPUT），本端点零新增。
- resume（200 收口，阶段 7 冻结）：body `{analysis_version, fields: [{field_id, action: accept|select_candidate|manual_input|keep_empty, final_value?, user_modified}], output: {file_name, content_hash}}`——客户端在本地 Excel 写入成功后提交用户处理结果（写入白名单与输出产物均属客户端，服务端不写 Excel，`output` 仅作审计锚点）。仅服务 `task_type=form_fill`（generate 409）；前置状态 `analyzed`（completed 后携带新输入再确认 → append 新 resumed 检查点、仍 200，服务"返回审核改值再确认"的多次留痕）；`analysis_version` 须等于任务当前版本（409）；字段 field_id 集合须与该版本 analyzed 检查点决策完全一致（400 `INVALID_REQUEST`，reason=`fields_mismatch`）；DEC-005 上限（单条 ≤2000 字符、≤500 条）。成功返回 **200** + `data = {task_id, status: "completed", analysis_version}`；幂等：重复相同 resume → 同一 200。副作用：写一行 `resumed` 检查点（`workflow_checkpoint.user_input_json` 首个写入方；载荷最小化——不含来源正文、提示词与完整决策，日志与 request_summary 不落字段值）+ 任务收口 completed（状态机唯一新增边）。`validate` 服务端端点已退役（阶段 7 契约裁决）：确定性校验由阶段 8 以客户端校验器落地。
- GET 状态（阶段 6 扩展）：`task_type=form_fill` 且 `status=analyzed` 时载荷附加 `analysis_result = {task_id, status: "analyzed", analysis_version, fields: [AnalysisFieldDecision]}`（从该版本最近 analyzed 检查点读取——客户端 done 事件丢失窗口期的恢复通道）；其余任务形状不变（可选字段，既有消费方零破坏）。
- GET 状态（阶段 8 扩展，临时文件台账）：任务存在 `provider_temporary_file` 登记行时载荷附加 `temporary_files: [{file_name, is_target, cleanup_status, expires_at}]`（脱敏最小集——不含 content_hash 与 provider_file_id；`cleanup_status ∈ pending/deleted/expired/failed`）。台账语义：登记对象为服务端任务暂存文件（当前百炼 inline 传输无远端对象、Mock 空集；Provider 层 `prepare_file`/`delete_temporary_file` 协议不变，School/native-file Provider 出现时同一机制承载远端引用）；任务终态/暂停点（generate completed/failed、analyze analyzed/failed、cancel）统一清理置 `deleted`，服务启动扫描把超 `expires_at`（默认 24h TTL）的 pending/failed 行清理后置 `expired`/`deleted`，物理清理失败置 `failed`（下次扫描自动重试）。无登记行时不附加该字段（既有消费方零破坏）。

## SSE 事件流端点（GET /api/tasks/{id}/events）

- 请求头：`Accept: text/event-stream`（鉴权同既有端点 Bearer）；`Last-Event-ID: <seq>` 可选，服务端从该 seq 之后重放缺失事件；归属守卫与既有端点同口径（不存在 404 `TASK_NOT_FOUND`、他人任务 403 `FORBIDDEN`，开流前普通 JSON 信封）；任务终态且缓冲已淘汰 → 下发 `error`（`GENERATION_INTERRUPTED`）后关流。带有效 `Last-Event-ID` 订阅时若该游标落入已淘汰区间（重放有空洞）同样按 `GENERATION_INTERRUPTED` 关流；不带游标的全新订阅不检测早期 delta 淘汰（静默回放现存增量，最终全文由 done 事件兜底——客户端按 seq 去重）。
- 响应：`Content-Type: text/event-stream`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`；事件形态 `event: <type>` + `id: <seq>` + `data: <json>`，seq 单调递增；无事件 15s 发送注释行 `: ping` 心跳（不占 seq）；done/error/cancelled 发送后关流。生成与填表流共用本端点与全部事件形态【阶段 6】。
- 事件类型六种（DTO 双端冻结于 `backend/src/api/tasks/schema/generation.py`、`schema/analysis.py` 与 `frontend/src/shared/contracts/generation-stream.ts`）：

| event | data | 说明 |
| ----- | ---- | ---- |
| `meta` | `{request_id, task_id, analysis_version, provider: {provider_id, model_id}, replayed}` | 订阅建立时首发；`replayed=true` 表示来自断线重连回放 |
| `status` | `{phase: verify_files\|adapt_inputs\|generate_output\|analyze_output\|validate, started_at}` | 工作流真实到达该节点时发布（`analyze_output` 为阶段 6 填表分析节点：生成流永不发布该值，填表流永不发布 `generate_output`） |
| `delta` | `{seq, text}` | 模型增量原文（utf-8 字符切分；`seq` 与事件 id 一致）；生成流与字段草稿流发布（草稿文本逐字推送），填表分析流禁发（结构化决策无逐字渲染语义） |
| `done` | `{result: {task_id, status, analysis_version, markdown, artifact_meta}}`（生成）、`{result: {task_id, status: "analyzed", analysis_version, fields: [AnalysisFieldDecision]}}`（填表分析）或 `{result: {task_id, field_id, draft_text}}`（字段草稿） | 成功终态；三种 result 形状结构互斥（markdown+artifact_meta vs fields vs draft_text），前端按来源分派 |
| `error` | `{error: <统一错误信封>, last_seq}` | 失败终态；服务重启遗留任务恢复失败/缓冲淘汰为 `GENERATION_INTERRUPTED`（retryable，填表遗留 analyzing 同口径） |
| `cancelled` | `{last_seq}` | 任务真实落 cancelled 后发布 |

- 数据原则：delta 原文不预制不加工，与 prompt/markdown 同类禁入任何持久化（事件缓冲仅为断线重传服务，内存 + 上限淘汰，服务端不留档 markdown 正文与图片字节）；填表决策载荷只落 analyzed 检查点（恢复必需的最小结构化快照，不含提示词原文与来源正文）；后台执行体任何异常（含未归一异常）都转化为 error 事件与任务 failed，流不静默断掉。
