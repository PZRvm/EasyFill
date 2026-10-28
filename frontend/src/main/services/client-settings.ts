import { FLASK_BASE_URL_MAX_LENGTH } from '@shared/contracts/settings'
import { createEasyFillError, type EasyFillError } from '@shared/errors'

// Main 专用公开配置：只承载可编辑的服务器地址和自动更新偏好。
// Token、用户文件路径与安装标识均属于其他存储边界，不能随设置一起读写。
export interface ClientSettings {
  flaskBaseUrl: string
  autoCheckUpdates: boolean
}

/** 正式客户端默认值；独立于任何 Provider、网络请求或演示夹具。 */
export const DEFAULT_CLIENT_SETTINGS: Readonly<ClientSettings> = Object.freeze({
  flaskBaseUrl: 'http://127.0.0.1:5000',
  autoCheckUpdates: true
})

/** 读取损坏值时保留可报告错误，由服务层显示提示并用安全默认值继续编辑。 */
export interface StoredClientSettingsResult {
  settings: ClientSettings | null
  error?: EasyFillError
}

/** 不回显原始值，避免错误日志或诊断意外携带 URL 中的敏感内容。 */
function invalidSettings(message: string): EasyFillError {
  return createEasyFillError('CLIENT_SETTINGS_INVALID', message, false)
}

/** 完整 HTTP(S) 地址校验；禁止把认证凭据嵌入公开设置。 */
export function parseFlaskBaseUrl(value: unknown): string {
  if (typeof value !== 'string') {
    throw invalidSettings('Flask 服务地址必须是完整的 HTTP 或 HTTPS 地址')
  }
  const trimmed = value.trim()
  // 长度上限与 Shared 契约同一常量：KV 存储与界面展示都不接受超大字符串。
  if (trimmed.length > FLASK_BASE_URL_MAX_LENGTH) {
    throw invalidSettings(`Flask 服务地址长度不能超过 ${FLASK_BASE_URL_MAX_LENGTH} 个字符`)
  }
  try {
    const url = new URL(trimmed)
    if (
      !/^https?:\/\//i.test(trimmed) ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.hostname === '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw new Error('invalid public URL')
    }
    // 保留尾斜杠与路径，实际 API 拼接由唯一 HTTP Client 处理。
    return trimmed
  } catch {
    throw invalidSettings('Flask 服务地址必须是完整且不含认证凭据的 HTTP 或 HTTPS 地址')
  }
}

/**
 * 校验并只投影两项公开配置。旧存储的模式键及其他未知键在此丢弃，
 * 不扩大 settings IPC 的严格输入契约，也不把旧路径或秘密重新保存。
 */
export function normalizeClientSettings(value: unknown): ClientSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidSettings('客户端配置格式不正确')
  }
  const record = value as Record<string, unknown>
  if (typeof record.autoCheckUpdates !== 'boolean') {
    throw invalidSettings('客户端自动更新配置格式不正确')
  }
  return {
    flaskBaseUrl: parseFlaskBaseUrl(record.flaskBaseUrl),
    autoCheckUpdates: record.autoCheckUpdates
  }
}

/**
 * 解析 KV 中的 JSON；缺失属于首次启动，损坏属于可恢复的配置异常。
 * 原始损坏值不进入错误对象，调用方仍可保留错误提示并展示默认配置。
 */
export function parseStoredClientSettings(
  raw: string | null | undefined
): StoredClientSettingsResult {
  if (raw === null || raw === undefined) return { settings: null }
  try {
    return { settings: normalizeClientSettings(JSON.parse(raw)) }
  } catch {
    return {
      settings: null,
      error: invalidSettings('本地客户端配置损坏，已恢复默认配置，请在设置中重新保存')
    }
  }
}

/**
 * 启动优先级：显式环境 URL > 已校验的持久设置 > 正式默认值。
 * 显式空串同样视为配置错误，不能静默回退；环境只覆盖 URL，不覆盖更新偏好。
 */
export function resolveClientSettings(
  persisted: ClientSettings | null | undefined,
  envUrl?: string
): ClientSettings {
  const settings = persisted ? normalizeClientSettings(persisted) : { ...DEFAULT_CLIENT_SETTINGS }
  if (envUrl !== undefined) {
    try {
      settings.flaskBaseUrl = parseFlaskBaseUrl(envUrl)
    } catch {
      throw invalidSettings('EASYFILL_FLASK_BASE_URL 无效，请配置完整的 HTTP 或 HTTPS 地址')
    }
  }
  return settings
}
