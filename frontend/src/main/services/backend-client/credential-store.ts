import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createEasyFillError } from '@shared/errors'

// 会话 Token 安全存储【阶段 5 步骤 9，骨架 §5.1 credential-store 职责落地】：
// 经 Electron safeStorage（OS 钥匙串）加密后落盘到应用数据根，绝不写 settings 表、
// 绝不进入日志。加密不可用（Linux 无 libsecret、钥匙串不可用等）时拒绝存储并如实
// 报错——不静默降级为明文落盘（数据诚实与安全底线）。
//
// 存储形态：<dataRootDir>/session-token.enc，内容为 safeStorage.encryptString 的
// 密文 Buffer；跨机器/钥匙串变更导致解密失败时按"无会话"处理（内容无法恢复，
// 只能引导用户重新登录），不抛底层异常。

/** safeStorage 适配器接口：生产为 Electron safeStorage，单测注入确定性桩。 */
export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

/** 凭据存储对外形状：只暴露 Token 的存/取/清与可用性探针。 */
export interface CredentialStore {
  /** 系统安全存储当前是否可用（safeStorage 延迟加载，异步探针）。 */
  isEncryptionAvailable(): Promise<boolean>
  /**
   * 保存会话 Token（加密落盘）。
   * 加密不可用时抛 BACKEND_TOKEN_STORE_UNAVAILABLE（不可重试）且不写任何文件。
   */
  saveToken(token: string): Promise<void>
  /** 读取会话 Token；未存储或密文无法解密（钥匙串变更）返回 null。 */
  loadToken(): Promise<string | null>
  /** 清除本地 Token（登出/会话失效）；文件不存在时静默成功。 */
  clearToken(): Promise<void>
}

export interface CredentialStoreOptions {
  /** 应用数据根（库文件所在目录）：Token 密文文件落于此。 */
  dataRootDir: string
  /** safeStorage 适配器；缺省时延迟加载 Electron（单测环境注入桩以避免依赖 electron）。 */
  safeStorage?: SafeStorageAdapter
}

/** 密文文件名：.enc 后缀表明是加密字节，避免被当作明文配置误读。 */
const TOKEN_FILE_NAME = 'session-token.enc'

/** 拒绝存储的错误码（客户端侧码）：如实告知，不静默明文落盘。 */
export const TOKEN_STORE_UNAVAILABLE_CODE = 'BACKEND_TOKEN_STORE_UNAVAILABLE'

/** 生产环境的 safeStorage 适配器：延迟 import，避免单测环境解析原生模块。 */
async function loadElectronSafeStorage(): Promise<SafeStorageAdapter> {
  const { safeStorage } = await import('electron')
  return safeStorage
}

export function createCredentialStore(options: CredentialStoreOptions): CredentialStore {
  const tokenFilePath = join(options.dataRootDir, TOKEN_FILE_NAME)
  // 惰性解析适配器：首次调用时加载（注入桩直接使用，生产动态 import electron）。
  let injected = options.safeStorage
  const resolveSafeStorage = async (): Promise<SafeStorageAdapter> => {
    if (!injected) injected = await loadElectronSafeStorage()
    return injected
  }

  return {
    async isEncryptionAvailable(): Promise<boolean> {
      try {
        return (await resolveSafeStorage()).isEncryptionAvailable()
      } catch {
        // safeStorage 本身加载失败（极端环境）与"不可用"同口径处理。
        return false
      }
    },

    async saveToken(token: string): Promise<void> {
      const storage = await resolveSafeStorage()
      if (!storage.isEncryptionAvailable()) {
        throw createEasyFillError(
          TOKEN_STORE_UNAVAILABLE_CODE,
          '系统安全存储不可用，无法保存登录凭据（已拒绝明文落盘）',
          false
        )
      }
      await writeFile(tokenFilePath, storage.encryptString(token))
    },

    async loadToken(): Promise<string | null> {
      let encrypted: Buffer
      try {
        encrypted = await readFile(tokenFilePath)
      } catch {
        // 文件不存在（未登录过）与读取失败同按"无会话"处理。
        return null
      }
      try {
        return (await resolveSafeStorage()).decryptString(encrypted)
      } catch (error) {
        // 密文无法解密：多为钥匙串/机器变更，凭据不可恢复——按无会话处理并留痕。
        console.warn('[CredentialStore] 会话 Token 解密失败，按未登录处理', error)
        return null
      }
    },

    async clearToken(): Promise<void> {
      // force: 文件不存在不算失败（登出幂等）；真实删除失败向上抛出，不吞。
      await rm(tokenFilePath, { force: true })
    }
  }
}
