import { execFile as execFileCallback, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

// generation-flow E2E 的真实 Flask 后端夹具【阶段 5 步骤 10】：
// 以子进程拉起 backend/ 的真实应用（与开发入口一致：flask --app src.app run），
// 供 Electron 侧以 EASYFILL_BACKEND_CONNECTION=real + EASYFILL_FLASK_BASE_URL 注入
// 走完整生成链路（创建 → 上传 → 容量 → 生成）。
//
// 稳定性设计（计划 §10 风险控制）：
// - 固定测试端口 15973（与 Flask 开发默认 5000、常见 8080 等错开）；
// - 就绪门：先跑 alembic upgrade head（backend/.venv 解释器、cwd=backend/，
//   经 EASYFILL_DATABASE_PATH 指向临时 SQLite），再轮询 GET /api/health 直到
//   信封 data.status==='ok'（上限 30s，覆盖 markitdown 等重依赖的首个导入）；
// - 隔离：临时 SQLite + 固定测试密钥（非任何真实凭据），不触碰 backend/data/；
// - 清理：afterAll 强杀子进程（SIGTERM → 超时 SIGKILL）并删除临时目录；
// - 启动期 stdout/stderr 全量缓存，失败时随异常抛出便于排查（不含任何凭据）。

const execFile = promisify(execFileCallback)

/** 仓库根（helpers → e2e → tests → frontend → 仓库根）。 */
const REPO_ROOT = resolve(__dirname, '../../../..')
/** backend 目录（flask CLI 与 alembic 的工作目录）。 */
const BACKEND_DIR = join(REPO_ROOT, 'backend')
/** backend/.venv 的可执行目录（E2E 环境不另行创建解释器）。 */
const VENV_BIN = join(BACKEND_DIR, '.venv', 'bin')

/** 固定测试端口：所有用例与就绪门共用，端口被占用时夹具在就绪门超时失败（fail-fast）。 */
export const FLASK_TEST_PORT = 15973
export const FLASK_TEST_BASE_URL = `http://127.0.0.1:${FLASK_TEST_PORT}`

/** 就绪门与进程退出等待上限（毫秒）。 */
const HEALTH_TIMEOUT_MS = 30_000
const HEALTH_INTERVAL_MS = 250
const EXIT_TIMEOUT_MS = 5_000

/** 固定测试密钥（仅测试环境 JWT 签发；与 backend TestConfig 的测试密钥同语义，非真实凭据）。 */
const E2E_SECRET_KEY = 'easyfill-e2e-fixed-secret-key'

export interface FlaskTestBackend {
  baseUrl: string
  /** 预置登录账号（重复注册视为已就绪，幂等）。 */
  registerAccount(loginName: string, password: string): Promise<void>
  /** 强杀子进程并清理临时数据库目录（afterAll 调用；重复调用安全）。 */
  stop(): Promise<void>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

/** 拉起真实 Flask 后端：迁移 → 子进程 → /api/health 就绪门。 */
export async function startFlaskBackend(): Promise<FlaskTestBackend> {
  const workDir = mkdtempSync(join(tmpdir(), 'easyfill-flask-e2e-'))
  const dbPath = join(workDir, 'easyfill-server.db')
  const env = {
    ...process.env,
    EASYFILL_DATABASE_PATH: dbPath,
    EASYFILL_SECRET_KEY: E2E_SECRET_KEY,
    EASYFILL_LOG_LEVEL: 'WARNING',
    PYTHONUNBUFFERED: '1'
  }

  // 1) 数据库迁移到最新版本（backend/.venv 的 alembic，工作目录 backend/ 使
  //    alembic.ini 的 %(here)s 相对路径正确解析）。
  await execFile(join(VENV_BIN, 'alembic'), ['upgrade', 'head'], {
    cwd: BACKEND_DIR,
    env
  })

  // 2) 激活 Mock Provider：任务链路服务端会按激活行固定 Binding 与能力；
  //    未激活时 /api/provider/status 返回"未配置"骨架，客户端任务创建门禁
  //    （aiTaskAvailable）会如实阻断。Registry 激活无 CLI 入口，经 venv 内联
  //    脚本走与 CLI/路由相同的公开 API（检查链全过才落激活行）。
  const activationScript = [
    'import os',
    'from pathlib import Path',
    'from src.agent.providers.registry import ProviderRegistry',
    'from src.config import DevConfig',
    'from src.persistence.db import create_database_engine, create_session_factory',
    'factory = create_session_factory(create_database_engine(Path(os.environ["EASYFILL_DATABASE_PATH"])))',
    'status = ProviderRegistry(factory, config=DevConfig()).activate("mock", operator="e2e-seed")',
    'print(f"activated provider={status.provider_id} health={status.health}")'
  ].join('\n')
  await execFile(join(VENV_BIN, 'python'), ['-c', activationScript], {
    cwd: BACKEND_DIR,
    env
  })

  // 3) 拉起开发服务器：--no-reload 必须（DEBUG 下默认启用 reloader 会派生第二个
  //    进程，杀父不杀子将留下孤儿 Flask 占用端口）。
  const child: ChildProcess = spawn(
    join(VENV_BIN, 'flask'),
    ['--app', 'src.app', 'run', '--port', String(FLASK_TEST_PORT), '--no-reload'],
    { cwd: BACKEND_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const outputChunks: string[] = []
  child.stdout?.on('data', (chunk: Buffer) => outputChunks.push(`[stdout] ${chunk.toString()}`))
  child.stderr?.on('data', (chunk: Buffer) => outputChunks.push(`[stderr] ${chunk.toString()}`))
  const childExit = new Promise<number | null>((resolveExit) =>
    child.once('exit', (code) => resolveExit(code))
  )

  const dumpOutput = (): string => outputChunks.join('').slice(-4000)

  // 4) 就绪门：轮询 /api/health 信封（子进程提前退出按失败处理，携带输出便于排查）。
  const deadline = Date.now() + HEALTH_TIMEOUT_MS
  let lastError = '健康检查未执行'
  let ready = false
  while (!ready && Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Flask 测试后端提前退出（code=${child.exitCode}）：\n${dumpOutput()}`)
    }
    try {
      const response = await fetch(`${FLASK_TEST_BASE_URL}/api/health`)
      const envelope = (await response.json()) as { data?: { status?: unknown } }
      if (response.ok && envelope.data?.status === 'ok') {
        ready = true
      } else {
        lastError = `health 返回非 ok（HTTP ${response.status}）`
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    if (!ready) await sleep(HEALTH_INTERVAL_MS)
  }
  if (!ready) {
    await killProcess(child, childExit)
    rmSync(workDir, { recursive: true, force: true })
    throw new Error(`Flask 测试后端就绪超时（${HEALTH_TIMEOUT_MS}ms）：${lastError}`)
  }

  let stopped = false
  return {
    baseUrl: FLASK_TEST_BASE_URL,
    async registerAccount(loginName: string, password: string): Promise<void> {
      const response = await fetch(`${FLASK_TEST_BASE_URL}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login_name: loginName, password })
      })
      // 400 且错误码为登录名已注册 → 幂等视为就绪；其余失败如实抛出
      if (response.ok) return
      const envelope = (await response.json()) as { error?: { code?: string; message?: string } }
      if (response.status === 400 && envelope.error?.message?.includes('已被注册')) return
      throw new Error(
        `预置测试账号失败（HTTP ${response.status}）：${envelope.error?.message ?? '未知错误'}`
      )
    },
    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      await killProcess(child, childExit)
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

/** 终止子进程：SIGTERM 优雅退出，超时升级 SIGKILL，等待收尸完成。 */
async function killProcess(child: ChildProcess, childExit: Promise<number | null>): Promise<void> {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  const result = await Promise.race([childExit.then(() => 'exited'), sleep(EXIT_TIMEOUT_MS)])
  if (result !== 'exited' && child.exitCode === null) child.kill('SIGKILL')
  await childExit.catch(() => undefined)
}
