# auth 域接口契约

> 阶段 5 落地（【3.10 重排】口径）。可运行的链路测试见 Apifox 项目 EasyFill（8789115）场景《阶段5-鉴权链路（注册→登录→退出→撤销后拒绝）》。

统一约定（信封、错误码、鉴权头）见 [README](./README.md)。本域三端点：

| Method | Path | 说明 |
| ------ | ---- | ---- |
| POST | `/api/auth/register` | 注册并签发 Token |
| POST | `/api/auth/login` | 登录并签发 Token |
| POST | `/api/auth/logout` | 撤销当前会话（需 Bearer，幂等） |

- 请求体：`{login_name, password}`（extra=forbid）；login_name 3—80 位 `A-Za-z0-9._@-`，password 8—128 位可见字符。
- 成功 `data = {token, expires_at}`（JWT HS256，claims 含 sub/token_id/iat/exp；服务端只存 token_id 于 auth_session，不存 Token 本体）。
- 错误语义：凭据错误统一 401（文案不暴露用户是否存在、不回显提交值）；过期/撤销 401 `TOKEN_EXPIRED`；缺失/损坏 Token 401 `AUTH_REQUIRED`；注册登录频控超限 429（retryable）。
- 密码哈希：Werkzeug pbkdf2:sha256；签发密钥为 `SECRET_KEY` 的 SHA-256 派生（恒 32 字节）。
