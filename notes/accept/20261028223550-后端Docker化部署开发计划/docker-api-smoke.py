"""Docker 独立库真实生成与重启验收；Token 只存内存，不写日志。"""

import argparse
import hashlib
import json
import subprocess
import time
import uuid
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[3]
BASE = "http://127.0.0.1:5555/api"


def request(method, path, *, token=None, expected=200, **kwargs):
    """固定 Docker URL 并仅报告 HTTP 状态，失败不打印请求凭据。"""
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    response = requests.request(method, BASE + path, headers=headers, timeout=90, **kwargs)
    assert response.status_code == expected, f"{path}: HTTP {response.status_code}"
    return response.json()["data"]


def ready():
    """重启期间限时等待 HTTP 与数据库健康。"""
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        try:
            if requests.get(BASE + "/health", timeout=3).status_code == 200:
                return
        except requests.RequestException:
            pass
        time.sleep(1)
    raise AssertionError("Docker 后端未在90秒内恢复")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--restart-stack", action="store_true")
    args = parser.parse_args()
    account = "docker_smoke_" + uuid.uuid4().hex[:12]
    credentials = {"login_name": account, "password": "Docker-Smoke-2026"}
    request("POST", "/auth/register", json=credentials)
    token = request("POST", "/auth/login", json=credentials)["token"]
    material = "学生张同学本学期成绩优秀，参加志愿服务20小时。".encode()
    prompt = "根据材料用一句话总结学生表现，不超过50字。"
    task = request("POST", "/tasks", token=token, json={
        "client_task_id": str(uuid.uuid4()), "task_type": "generate",
        "file_set_hash": hashlib.sha256(material).hexdigest(), "prompt": prompt,
    })
    task_id = task["task_id"]
    assert task["provider_binding"]["model_id"] == "qwen3.8-flash"
    request("POST", f"/tasks/{task_id}/files", token=token,
            files={"files": ("docker-material.txt", material, "text/plain")})
    request("POST", f"/tasks/{task_id}/generate", token=token,
            json={"prompt": prompt}, expected=202)
    # SSE 终态携带 Markdown，内容只用于非空校验，不写验收记录。
    with requests.get(BASE + f"/tasks/{task_id}/events",
                      headers={"Authorization": f"Bearer {token}"},
                      stream=True, timeout=(5, 90)) as stream:
        stream.raise_for_status()
        event = ""
        done = False
        for raw in stream.iter_lines():
            line = raw.decode()
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:") and event in {"done", "error", "cancelled"}:
                data = json.loads(line[5:])
                assert event == "done", "模型未成功完成：" + event
                assert data["result"]["markdown"].strip()
                done = True
                break
        assert done, "缺少SSE done"
    assert request("GET", f"/tasks/{task_id}", token=token)["status"] == "completed"
    print("真实百炼生成 / SSE done / 非空Markdown / model绑定：PASS", flush=True)
    if args.restart_stack:
        subprocess.run(["docker", "compose", "down"], cwd=ROOT, check=True)
        subprocess.run(["docker", "compose", "up", "-d"], cwd=ROOT, check=True)
    else:
        subprocess.run(["docker", "compose", "restart", "backend"], cwd=ROOT, check=True)
    ready()
    assert request("GET", f"/tasks/{task_id}", token=token)["status"] == "completed"
    request("POST", "/auth/logout", token=token)
    print("重启后原Token可读原任务 / 数据保留 / 登出：PASS", flush=True)


if __name__ == "__main__":
    main()
