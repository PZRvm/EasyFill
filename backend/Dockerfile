FROM python:3.12-slim

# 服务日志直接交给容器收集；避免运行时向只读源码目录写入字节码。
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# 依赖层独立缓存，业务源码变动不会重复安装全部转换与模型依赖。
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# 只复制运行所需目录；真实配置通过 Compose 在运行时注入。
COPY alembic.ini ./
COPY src/ ./src/
COPY docker/ ./docker/

# 容器服务不使用 root；只有任务暂存目录需要业务用户写权限。
RUN groupadd --system easyfill \
    && useradd --system --gid easyfill --home-dir /app --no-create-home easyfill \
    && mkdir -p /app/data \
    && chown easyfill:easyfill /app/data \
    && chmod 755 /app/docker/entrypoint.sh

USER easyfill:easyfill
EXPOSE 8000

# exec 形式让入口脚本成为 PID 1，再由脚本 exec 交给 waitress。
ENTRYPOINT ["/app/docker/entrypoint.sh"]
