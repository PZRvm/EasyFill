import { execFile as execFileCallback, spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

// 所有 Electron E2E 共用真实 Flask / MySQL 生命周期。解释器和测试凭据只读本地配置，
// 客户端只接收 URL 与数据目录；故障注入属于测试 Flask 工厂，绝不进入生产 Main。
const execFile = promisify(execFileCallback)
const REPO_ROOT = resolve(__dirname, '../../../..')
const BACKEND_DIR = join(REPO_ROOT, 'backend')
const HEALTH_TIMEOUT_MS = 30_000
const EXIT_TIMEOUT_MS = 5_000
export const FLASK_TEST_PORT = 15973
export const FLASK_TEST_BASE_URL = `http://127.0.0.1:${FLASK_TEST_PORT}`

export interface BackendFaults {
  providerUnavailable?: boolean
  uploadReadFailureOnce?: boolean
  rejectAnalysis?: boolean
  expireTaskToken?: boolean
}

export interface FlaskTestBackend {
  baseUrl: string
  registerAccount(loginName: string, password: string): Promise<void>
  /** 测试侧原子替换故障文件；每用例 reset，生产 API 不新增测试端点。 */
  setFaults(faults: BackendFaults): Promise<void>
  stop(): Promise<void>
}

function pause(ms: number): Promise<void> {
  return new Promise((resolvePause) => setTimeout(resolvePause, ms))
}

/** 只接受可导入后端运行依赖的 Python 3.12+；无效 .venv 会继续探测 venv。 */
async function selectPython(): Promise<string> {
  const explicit = process.env.EASYFILL_E2E_PYTHON?.trim()
  const candidates = explicit
    ? [explicit]
    : [join(BACKEND_DIR, '.venv/bin/python'), join(BACKEND_DIR, 'venv/bin/python')]
  for (const candidate of candidates) {
    try {
      await execFile(
        candidate,
        [
          '-c',
          'import sys; assert sys.version_info >= (3,12); import flask, alembic, sqlalchemy, pymysql, dotenv'
        ],
        { cwd: BACKEND_DIR }
      )
      return candidate
    } catch {
      // 不打印底层环境与完整命令，避免配置或凭据被错误输出带出。
    }
  }
  throw new Error(
    explicit
      ? 'EASYFILL_E2E_PYTHON 无效：需要 Python 3.12+ 且安装 backend 的运行依赖'
      : '没有有效的 backend/.venv 或 backend/venv；请安装依赖或设置 EASYFILL_E2E_PYTHON'
  )
}

/** 测试 DSN 与 backend pytest 同源：shell > backend/.env；不读取生产 DATABASE_URL。 */
async function databaseEnvironment(python: string, schema: string): Promise<NodeJS.ProcessEnv> {
  const script = [
    'import json, os',
    'from dotenv import load_dotenv',
    'from sqlalchemy.engine import make_url',
    'load_dotenv(".env", override=False)',
    'dsn = os.environ.get("EASYFILL_TEST_MYSQL_URL", "").strip()',
    'assert dsn, "请配置 EASYFILL_TEST_MYSQL_URL（shell 或 backend/.env）"',
    'url = make_url(dsn)',
    'assert url.drivername == "mysql+pymysql", "测试 DSN 必须是 mysql+pymysql"',
    'assert not url.database, "EASYFILL_TEST_MYSQL_URL 必须为不选库的服务器级 DSN"',
    'print(json.dumps({"server": url.render_as_string(hide_password=False), "database": url.set(database=os.environ["EASYFILL_E2E_SCHEMA"]).render_as_string(hide_password=False)}))'
  ].join('\n')
  try {
    const { stdout } = await execFile(python, ['-c', script], {
      cwd: BACKEND_DIR,
      env: { ...process.env, EASYFILL_E2E_SCHEMA: schema }
    })
    const result = JSON.parse(stdout.trim()) as { server: string; database: string }
    return {
      ...process.env,
      EASYFILL_E2E_SCHEMA: schema,
      EASYFILL_E2E_SERVER_DSN: result.server,
      EASYFILL_DATABASE_URL: result.database
    }
  } catch {
    throw new Error(
      'E2E 测试 MySQL 配置不可用：请在 shell 或 backend/.env 设置不选库的 EASYFILL_TEST_MYSQL_URL'
    )
  }
}

/** DDL 仅操作本轮随机 schema，清理后断言本轮库不存在，不触碰其他并发工作区。 */
async function schemaOperation(
  python: string,
  env: NodeJS.ProcessEnv,
  create: boolean
): Promise<void> {
  const script = [
    'import os',
    'from sqlalchemy import create_engine, text',
    'engine = create_engine(os.environ["EASYFILL_E2E_SERVER_DSN"])',
    'schema = os.environ["EASYFILL_E2E_SCHEMA"]',
    'assert schema.startswith("easyfill_e2e_") and schema.replace("_", "").isalnum()',
    'with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:',
    create
      ? '    connection.execute(text(f"CREATE SCHEMA `{schema}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"))'
      : '    connection.execute(text(f"DROP SCHEMA IF EXISTS `{schema}`"))',
    ...(!create
      ? [
          '    rows = connection.execute(text("SELECT schema_name FROM information_schema.schemata WHERE schema_name = :schema"), {"schema": schema}).all()',
          '    assert not rows, "本轮 E2E schema 未清理"'
        ]
      : []),
    'engine.dispose()'
  ].join('\n')
  await execFile(python, ['-c', script], { cwd: BACKEND_DIR, env })
}

/** 建独立库 → 同一 Python 的 Alembic → 激活测试 Provider → 测试 Flask 工厂。 */
export async function startFlaskBackend(): Promise<FlaskTestBackend> {
  const python = await selectPython()
  const schema = `easyfill_e2e_${Date.now()}_${process.pid}`
  const env = await databaseEnvironment(python, schema)
  const controlDir = await mkdtemp(join(tmpdir(), 'easyfill-e2e-server-'))
  const controlPath = join(controlDir, 'faults.json')
  await writeFile(controlPath, '{}')
  Object.assign(env, {
    EASYFILL_SECRET_KEY: 'easyfill-e2e-fixed-secret-key',
    EASYFILL_LOG_LEVEL: 'WARNING',
    PYTHONUNBUFFERED: '1',
    EASYFILL_E2E_CONTROL_PATH: controlPath,
    PYTHONPATH: [BACKEND_DIR, __dirname, process.env.PYTHONPATH].filter(Boolean).join(':')
  })
  // 端口占用时不连到旧服务，避免测试误用另一 schema。
  try {
    await fetch(`${FLASK_TEST_BASE_URL}/api/health`, { signal: AbortSignal.timeout(1_000) })
    throw new Error(`测试端口 ${FLASK_TEST_PORT} 已被占用，请先停止占用进程`)
  } catch (error) {
    if (error instanceof Error && error.message.includes('已被占用')) {
      await rm(controlDir, { recursive: true, force: true })
      throw error
    }
  }
  let child: ChildProcess | undefined
  let childExit: Promise<number | null> | undefined
  let created = false
  const output: string[] = []
  try {
    await schemaOperation(python, env, true)
    created = true
    // DSN 仅经环境传入，不把带密码的值放进进程参数或错误文本。
    await execFile(python, ['-m', 'alembic', 'upgrade', 'head'], { cwd: BACKEND_DIR, env })
    await execFile(
      python,
      [
        '-c',
        [
          'import os',
          'from src.agent.providers.registry import ProviderRegistry',
          'from src.config import DevConfig',
          'from src.persistence.db import create_database_engine, create_session_factory',
          'factory = create_session_factory(create_database_engine(os.environ["EASYFILL_DATABASE_URL"]))',
          'ProviderRegistry(factory, config=DevConfig()).activate("mock", operator="e2e-seed")'
        ].join('\n')
      ],
      { cwd: BACKEND_DIR, env }
    )
    child = spawn(
      python,
      [
        '-m',
        'flask',
        '--app',
        'e2e_app:create_test_app',
        'run',
        '--host',
        '127.0.0.1',
        '--port',
        String(FLASK_TEST_PORT),
        '--no-reload'
      ],
      { cwd: BACKEND_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()))
    childExit = new Promise((resolveExit, rejectExit) => {
      child?.once('exit', resolveExit)
      child?.once('error', rejectExit)
    })
    const deadline = Date.now() + HEALTH_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (child.exitCode !== null)
        throw new Error(`Flask E2E 进程提前退出：${output.join('').slice(-1500)}`)
      try {
        const response = await fetch(`${FLASK_TEST_BASE_URL}/api/health`, {
          signal: AbortSignal.timeout(1_000)
        })
        const payload = (await response.json()) as { data?: { status?: string } }
        if (response.ok && payload.data?.status === 'ok') break
      } catch {
        /* 启动导入期间允许连接尚未建立。 */
      }
      await pause(250)
    }
    const response = await fetch(`${FLASK_TEST_BASE_URL}/api/health`, {
      signal: AbortSignal.timeout(1_000)
    })
    if (!response.ok) throw new Error('Flask E2E 健康检查超时')
  } catch (error) {
    if (child && childExit) await killProcess(child, childExit)
    if (created) await schemaOperation(python, env, false)
    await rm(controlDir, { recursive: true, force: true })
    // Python 错误可能附带连接参数，向用户只报告脱敏错误。
    throw new Error(
      error instanceof Error && error.message.startsWith('Flask E2E')
        ? error.message
        : 'E2E 后端初始化失败，请检查所选 Python、测试 MySQL 权限与端口'
    )
  }
  let stopped = false
  return {
    baseUrl: FLASK_TEST_BASE_URL,
    async setFaults(faults) {
      await writeFile(controlPath, JSON.stringify(faults))
    },
    async registerAccount(loginName, password) {
      const response = await fetch(`${FLASK_TEST_BASE_URL}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login_name: loginName, password })
      })
      if (response.ok) return
      const envelope = (await response.json()) as { error?: { message?: string } }
      if (response.status === 400 && envelope.error?.message?.includes('已被注册')) return
      throw new Error(`预置测试账号失败（HTTP ${response.status}）`)
    },
    async stop() {
      if (stopped) return
      stopped = true
      try {
        if (child && childExit) await killProcess(child, childExit)
      } finally {
        try {
          await schemaOperation(python, env, false)
        } finally {
          await rm(controlDir, { recursive: true, force: true })
        }
      }
    }
  }
}

/** 先等待 SIGTERM；超时升级 SIGKILL，确保释放连接后才 DROP 本轮库。 */
async function killProcess(child: ChildProcess, exited: Promise<number | null>): Promise<void> {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  const result = await Promise.race([
    exited.then(() => true),
    pause(EXIT_TIMEOUT_MS).then(() => false)
  ])
  if (!result) child.kill('SIGKILL')
  await exited
}
