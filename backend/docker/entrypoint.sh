#!/bin/sh
# 容器唯一入口：配置与迁移失败必须停止，模型暂不可用则保留 HTTP 排障入口。
set -eu
cd /app

python - <<'PY'
import math
import sys
import time

import pymysql
from sqlalchemy.engine import make_url

from src.config import BaseConfig

# 模块级 Flask app 使用 DevConfig，因此这里显式执行生产密钥校验，不依赖开发默认值。
try:
    config = BaseConfig()
    config.validate_secret_key()
    config.validate_database_url()
    url = make_url(config.DATABASE_URL)
except Exception:
    print("部署配置无效：请检查 backend/.env 的 EASYFILL_SECRET_KEY 和数据库配置", file=sys.stderr)
    sys.exit(1)

# 使用应用账号验证目标库已就绪；mysqladmin ping 本身不保证应用账号或库可用。
# 每次连接/读写都设超时，且所有重试共享约 60 秒预算；禁止打印含凭据的驱动异常。
deadline = time.monotonic() + 60
while True:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        print("数据库等待超时：请检查 db 服务健康状态与应用账号配置", file=sys.stderr)
        sys.exit(1)
    timeout = min(5, max(1, math.ceil(remaining / 3)))
    try:
        connection = pymysql.connect(
            host=url.host or "db",
            port=url.port or 3306,
            user=url.username,
            password=url.password,
            database=url.database,
            charset=url.query.get("charset", "utf8mb4"),
            connect_timeout=timeout,
            read_timeout=timeout,
            write_timeout=timeout,
        )
        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT 1")
                cursor.fetchone()
        finally:
            connection.close()
        break
    except Exception:
        time.sleep(min(1, max(0, deadline - time.monotonic())))
print("数据库应用连接已就绪")
PY

# set -e 保证 Alembic 失败时不会启动依赖缺失表结构的服务。
python -m alembic upgrade head
if ! python docker/activate_provider.py; then
    echo "Provider 激活失败：继续启动 HTTP 服务，请检查状态并手动强制重激活" >&2
fi

# exec 让 waitress 接管 PID 1，正确接收容器停止信号；SSE 连接使用独立 worker。
exec waitress-serve --threads=8 --port=8000 src.app:app
