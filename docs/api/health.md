# GET /api/health 健康检查

> 阶段 3 已实现。通用约定（信封、错误码分类、鉴权头）见 [README.md](README.md)。

- **方法**：GET
- **路径**：`/api/health`
- **鉴权**：无。启动自检与探活用途，不要求 `Authorization` 头（鉴权头自阶段 4 才对业务接口生效）。
- **参数**：无。路径参数、查询参数、请求体均无。

## 行为

服务端执行依赖健康探针后返回整体状态。当前探针集合仅一项：

| 检查项 | 方式 | 失败语义 |
| ------ | ---- | -------- |
| `database` | 经 `persistence/db.py` 的会话执行 `SELECT 1`，只验证连通性，不要求已执行迁移建表 | 任一检查失败 → 整体 HTTP 503 + `HEALTH_CHECK_FAILED`，`data` 为 `null`，不输出部分失败载荷 |

## 成功响应（HTTP 200）

```json
{
  "data": {
    "status": "ok",
    "checks": {
      "database": "ok"
    }
  },
  "error": null,
  "request_id": "req_0123456789abcdef0123456789abcdef"
}
```

- `data.status`：整体健康状态，全部检查通过时为 `"ok"`；
- `data.checks.database`：数据库连通探针结果，通过时为 `"ok"`。

## 失败响应（HTTP 503）

数据库不可达（如库文件路径非法、被占用或不可写）时：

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

- `error.code`：`HEALTH_CHECK_FAILED`（spec §4.13 已登记）；
- `error.retryable`：`true`，提示调用方可稍后重试；
- `error.message` 为固定脱敏文案，不含数据库驱动器路径与异常原文（异常细节只进服务端日志）。

## curl 示例

```bash
# 本地开发（flask --app src.app run 默认端口 5000）
curl -s http://127.0.0.1:5000/api/health

# 成功返回：
# {"data":{"status":"ok","checks":{"database":"ok"}},"error":null,"request_id":"req_..."}

# 查看响应头中的 X-Request-ID（与信封 request_id 一致）
curl -si http://127.0.0.1:5000/api/health | grep -i x-request-id

# 模拟数据库不可达（把数据库路径指向目录后重启服务）将返回 503：
# {"data":null,"error":{"code":"HEALTH_CHECK_FAILED","message":"健康检查失败：服务依赖暂不可用，请稍后重试","retryable":true},"request_id":"req_..."}
```
