# tasks 域接口契约（生成链路）

> 阶段 5 落地（【3.10 重排】口径，填表 `analyze/resume/validate` 属阶段 6）。可运行测试见 Apifox 项目 EasyFill（8789115）场景《阶段5-生成任务链路》《阶段5-错误路径与越权守卫》；文件上传与生成的 curl 序列见 `notes/accept/20260904005351-*` 验收文档。
>
> 【2026-09 产品决策】容量精算端点 `POST /api/tasks/{id}/capacity-check` 已删除：目标模型为 1M 上下文，容量门禁不再有意义；图片类材料不做 OCR 无法估算。上传完成后客户端直接调用 generate。

统一约定见 [README](./README.md)。本域五端点全部需 `Authorization: Bearer <token>`：

| Method | Path | 说明 |
| ------ | ---- | ---- |
| POST | `/api/tasks` | 创建远程任务并固定 Provider Binding |
| POST | `/api/tasks/{id}/files` | 整批上传来源文件（multipart 字段 `files`） |
| POST | `/api/tasks/{id}/generate` | 生成任务触发（Markdown 产物随响应返回） |
| GET | `/api/tasks/{id}` | 查询脱敏状态 |
| POST | `/api/tasks/{id}/cancel` | 取消（completed 拒绝 409；cancelled 幂等 200） |

关键语义：

- 创建：body `{client_task_id, task_type: form_fill|generate, file_set_hash, prompt?}`；generate 必带 prompt（原文仅请求栈内存，服务端 trim 后 SHA-256 落 `prompt_hash`，任何表/日志/checkpoint 不存原文）；幂等键 `(user_id, client_task_id, file_set_hash, prompt_hash)`——同键返回既有任务（`idempotent=true`），指纹变化同任务行版本 +1 重开。
- 状态机：`created → files_received → generating → completed/failed/cancelled`（`capacity_checked` 已随容量门禁移除，2026-09）；非法迁移 409 `TASK_INVALID_STATE`；越权 403 `FORBIDDEN`（他人任务）；不存在 404 `TASK_NOT_FOUND`。
- 上传：MIME/单文件大小/数量/累计 64MiB 按激活 Provider 能力校验；任一失败整批 400（`FILE_UNSUPPORTED`/`FILE_UNREADABLE`）且状态不变；文件字节存进程内 TaskFileStore（磁盘兜底 `data/tmp/<task_id>/`），不落库。
- generate：body `{prompt}`（须与创建指纹一致，否则 400 `prompt_mismatch`）；背后为 LangGraph 四节点工作流（文件校验 → 逐文件 MarkItDown 适配 → 唯一模型调用 → 输出校验；容量精算节点已移除）；适配双口径【2026-09】：纯扫描 PDF 不再阻断——页级渲染页图进上下文（pypdfium2，文字贫乏页或含大幅图片页）；损坏文件（渲染全败且无文字层）仍在模型调用前 400 `FILE_UNREADABLE` 阻断并转任务 failed；图片类（png/jpeg）适配以显式占位文本通过（不做 OCR），顶层图片与 docx 内嵌图片（2026-09 提取，正文保留 `[图片k：文档名#媒体名]` 关联占位符）随请求进入多模态通道；成功 `data = {task_id, status=completed, analysis_version, markdown, artifact_meta}`。
