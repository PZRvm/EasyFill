import { execFile as execFileCallback, spawn, type ChildProcess } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

// generation-flow E2E 的真实 Flask 后端夹具【阶段 5 步骤 10 → 2026-09-04 MySQL 迁移】：
// 以子进程拉起 backend/ 的真实应用（与开发入口一致：flask --app src.app run），
// 供 Electron 侧以 EASYFILL_BACKEND_CONNECTION=real + EASYFILL_FLASK_BASE_URL 注入
// 走完整生成链路（创建 → 上传 → 生成，容量精算已移除）。
//
// 数据库口径（2026-09-04 引擎切换，步骤 8）：
// - 每轮运行经 backend/.venv python 内联脚本 CREATE SCHEMA easyfill_e2e_<ts>_
//   <pid>（utf8mb4 / utf8mb4_unicode_ci），env 注入 EASYFILL_DATABASE_URL 指向
//   该库（服务端 DSN 唯一来源；旧路径式环境变量与临时 SQLite 已随引擎切换移除）；
// - 迁移以 `alembic -x db=<同 DSN> upgrade head` 执行（与验收命令同一解析链）；
// - 清理：afterAll 先杀子进程，再 DROP SCHEMA，并断言 information_schema 中
//   无任何 easyfill_e2e_* 残留（含历史轮次泄漏，fail-fast）。
//
// 凭据说明：TEST_MYSQL_SERVER_DSN 内嵌本机开发 MySQL 的 root 口令，属仓库本地
// 开发约定（与 backend 测试的 EASYFILL_TEST_MYSQL_URL 同实例同权限）。该夹具
// 只在本机为 E2E 起测试后端，不进入任何客户端打包产物，无客户端泄露面。
//
// 稳定性设计（计划 §10 风险控制）：
// - 固定测试端口 15973（与 Flask 开发默认 5000、常见 8080 等错开）；
// - 就绪门：先跑 alembic upgrade head，再轮询 GET /api/health 直到信封
//   data.status==='ok'（上限 30s，覆盖 markitdown 等重依赖的首个导入）；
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

/** 本机测试 MySQL 的服务器级 DSN（不选库；凭据说明见文件头注释）。 */
const TEST_MYSQL_SERVER_DSN = 'mysql+pymysql://root:123456@127.0.0.1:3306/?charset=utf8mb4'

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
  /** 强杀子进程并 DROP 测试 schema（afterAll 调用；重复调用安全）。 */
  stop(): Promise<void>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

/** 经 backend/.venv python 执行内联脚本（cwd=backend/，import src.* 可用）。 */
async function runVenvPython(script: string, env: NodeJS.ProcessEnv): Promise<void> {
  await execFile(join(VENV_BIN, 'python'), ['-c', script], { cwd: BACKEND_DIR, env })
}

/**
 * DROP 本轮测试 schema 并断言 information_schema 无 easyfill_e2e_* 残留。
 * DDL 走 AUTOCOMMIT（MySQL DDL 隐式提交，与 backend tests/conftest.py 同口径）；
 * 残留断言在 Python 侧 assert（含历史轮次泄漏时整轮 E2E 失败，不静默吞过）。
 */
async function dropSchemaAndAssertClean(schemaEnv: NodeJS.ProcessEnv): Promise<void> {
  const script = [
    'import os',
    'from sqlalchemy import create_engine, text',
    "server = create_engine(os.environ['EASYFILL_E2E_SERVER_DSN'])",
    "schema = os.environ['EASYFILL_E2E_SCHEMA']",
    'with server.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:',
    '    connection.execute(text(f"DROP SCHEMA `{schema}`"))',
    '    rows = connection.execute(text("SELECT schema_name FROM information_schema.schemata"',
    '        + " WHERE schema_name LIKE \'easyfill_e2e_%\'")).all()',
    'server.dispose()',
    'assert not rows, f"easyfill_e2e_* schema 残留: {[row[0] for row in rows]}"'
  ].join('\n')
  await runVenvPython(script, schemaEnv)
}

/** 拉起真实 Flask 后端：建库 → 迁移 → 激活 Mock → 子进程 → /api/health 就绪门。 */
export async function startFlaskBackend(): Promise<FlaskTestBackend> {
  // 每轮运行的独立 schema：时间戳 + 进程 pid（Playwright 串行 workers=1 下天然唯一，
  // 双后缀防御并行工作进程同毫秒碰撞）
  const schemaName = `easyfill_e2e_${Date.now()}_${process.pid}`
  const schemaDsn = `mysql+pymysql://root:123456@127.0.0.1:3306/${schemaName}?charset=utf8mb4`
  // 排查开关（默认关闭）：E2E_FLASK_LOG_LEVEL 覆盖后端日志级别（INFO 会输出每请求
  // 访问日志），E2E_FLASK_ECHO=1 把子进程输出实时回显到 Playwright 控制台——仅用于
  // 调试真实链路失败，正常验收运行保持 WARNING + 仅失败时随异常抛出。
  const echoChildOutput = process.env.E2E_FLASK_ECHO === '1'
  const env = {
    ...process.env,
    EASYFILL_DATABASE_URL: schemaDsn,
    EASYFILL_SECRET_KEY: E2E_SECRET_KEY,
    EASYFILL_LOG_LEVEL: process.env.E2E_FLASK_LOG_LEVEL ?? 'WARNING',
    PYTHONUNBUFFERED: '1',
    // 百炼为国内端点：强制直连，绕过开发者系统代理（代理 TLS 拦截会导致
    // 生成链路 ConnectError → 504，2026-09-05 实测）
    NO_PROXY: 'dashscope.aliyuncs.com',
    no_proxy: 'dashscope.aliyuncs.com'
  }
  const schemaEnv = {
    ...process.env,
    EASYFILL_E2E_SERVER_DSN: TEST_MYSQL_SERVER_DSN,
    EASYFILL_E2E_SCHEMA: schemaName
  }

  // 0) 端口占用 fail-fast（2026-09-06 实测教训）：上轮泄漏的 Flask 仍监听 15973 时，
  // 新子进程会因地址占用退出，而就绪门的 /api/health 会命中泄漏进程——本轮测试
  // 将连到"旧库旧任务"的假后端，产生难排查的 409/数据错乱。启动前先探测端口，
  // 任何响应都立即失败并提示清理，而不是静默打到假后端上。
  let portOccupied = false
  try {
    await fetch(`${FLASK_TEST_BASE_URL}/api/health`)
    portOccupied = true
  } catch {
    // fetch 抛错（连接拒绝等）说明端口空闲——期望路径，继续启动。
  }
  if (portOccupied) {
    throw new Error(
      `测试端口 ${FLASK_TEST_PORT} 已有进程响应，疑似上轮泄漏的 Flask 测试后端：` +
        '请先 `lsof -ti :15973 | xargs kill -9` 并清理 easyfill_e2e_* 残留库后再运行'
    )
  }

  // 1) 建独立测试库（utf8mb4 / utf8mb4_unicode_ci，与后端测试库同字符集口径）。
  const createSchemaScript = [
    'import os',
    'from sqlalchemy import create_engine, text',
    "server = create_engine(os.environ['EASYFILL_E2E_SERVER_DSN'])",
    "schema = os.environ['EASYFILL_E2E_SCHEMA']",
    'with server.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:',
    '    connection.execute(text(f"CREATE SCHEMA `{schema}` "',
    '        + "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"))',
    'server.dispose()'
  ].join('\n')
  await runVenvPython(createSchemaScript, schemaEnv)

  // 2) 数据库迁移到最新版本（backend/.venv 的 alembic，工作目录 backend/ 使
  //    alembic.ini 的 %(here)s 相对路径正确解析；-x db=<DSN> 与验收命令同链）。
  await execFile(join(VENV_BIN, 'alembic'), ['-x', `db=${schemaDsn}`, 'upgrade', 'head'], {
    cwd: BACKEND_DIR,
    env
  })

  // 3) 激活 Mock Provider：任务链路服务端会按激活行固定 Binding 与能力；
  //    未激活时 /api/provider/status 返回"未配置"骨架，客户端任务创建门禁
  //    （aiTaskAvailable）会如实阻断。Registry 激活无 CLI 入口，经 venv 内联
  //    脚本走与 CLI/路由相同的公开 API（检查链全过才落激活行）。
  const activationScript = [
    'import os',
    'from src.agent.providers.registry import ProviderRegistry',
    'from src.config import DevConfig',
    'from src.persistence.db import create_database_engine, create_session_factory',
    'factory = create_session_factory(create_database_engine(os.environ["EASYFILL_DATABASE_URL"]))',
    'status = ProviderRegistry(factory, config=DevConfig()).activate("mock", operator="e2e-seed")',
    'print(f"activated provider={status.provider_id} health={status.health}")'
  ].join('\n')
  await runVenvPython(activationScript, env)

  // 4) 拉起开发服务器：--no-reload 必须（DEBUG 下默认启用 reloader 会派生第二个
  //    进程，杀父不杀子将留下孤儿 Flask 占用端口）。
  const child: ChildProcess = spawn(
    join(VENV_BIN, 'flask'),
    ['--app', 'src.app', 'run', '--port', String(FLASK_TEST_PORT), '--no-reload'],
    { cwd: BACKEND_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const outputChunks: string[] = []
  const collectChunk = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
    const text = `[${stream}] ${chunk.toString()}`
    outputChunks.push(text)
    if (echoChildOutput) process.stdout.write(`[flask] ${text}`)
  }
  child.stdout?.on('data', (chunk: Buffer) => collectChunk('stdout', chunk))
  child.stderr?.on('data', (chunk: Buffer) => collectChunk('stderr', chunk))
  const childExit = new Promise<number | null>((resolveExit) =>
    child.once('exit', (code) => resolveExit(code))
  )

  const dumpOutput = (): string => outputChunks.join('').slice(-4000)

  // 5) 就绪门：轮询 /api/health 信封（子进程提前退出按失败处理，携带输出便于排查）。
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
    await dropSchemaAndAssertClean(schemaEnv)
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
      // 先杀后端进程再 DROP SCHEMA：释放库内连接，避免 DROP 与业务写并发
      await killProcess(child, childExit)
      await dropSchemaAndAssertClean(schemaEnv)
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
