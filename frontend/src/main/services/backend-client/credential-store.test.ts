import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  TOKEN_STORE_UNAVAILABLE_CODE,
  createCredentialStore,
  type SafeStorageAdapter
} from './credential-store'

// CredentialStore 单元测试：safeStorage 可用时的加密落盘往返、不可用时的拒绝存储
// （不静默明文落盘）与密文不可恢复（钥匙串变更）时的"无会话"语义。
// 全部使用注入的确定性 safeStorage 桩，不依赖 Electron。

/** 确定性加密桩：base64 混淆模拟密文（明文不构成子串），模拟 OS 钥匙串加解密往返。 */
function usableSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) =>
      Buffer.from(`enc:${Buffer.from(plainText, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('无法解密该密文')
      return Buffer.from(text.slice('enc:'.length), 'base64').toString('utf8')
    }
  }
}

/** 永不可用桩：模拟无 libsecret 的 Linux / 钥匙串被禁用等环境。 */
function unavailableSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('不应在不可用时尝试加密')
    },
    decryptString: () => {
      throw new Error('不应在不可用时尝试解密')
    }
  }
}

const tempDirs: string[] = []

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'easyfill-credential-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  let dir = tempDirs.pop()
  while (dir) {
    await rm(dir, { recursive: true, force: true })
    dir = tempDirs.pop()
  }
})

describe('CredentialStore（safeStorage 可用）', () => {
  it('save/load 往返：落盘内容为密文，不含 Token 明文', async () => {
    const root = await tempRoot()
    const store = createCredentialStore({ dataRootDir: root, safeStorage: usableSafeStorage() })

    expect(await store.isEncryptionAvailable()).toBe(true)
    await store.saveToken('jwt-secret-token-1')
    expect(await store.loadToken()).toBe('jwt-secret-token-1')

    // 安全底线：密文文件内不得出现 Token 明文（桩密文带 enc: 前缀可稳定断言）。
    const stored = (await readFile(join(root, 'session-token.enc'))).toString('utf8')
    expect(stored).not.toContain('jwt-secret-token-1')
    expect(stored.startsWith('enc:')).toBe(true)
  })

  it('clearToken：清除后读取为 null，重复清除幂等', async () => {
    const root = await tempRoot()
    const store = createCredentialStore({ dataRootDir: root, safeStorage: usableSafeStorage() })

    await store.saveToken('jwt-token-2')
    await store.clearToken()
    expect(await store.loadToken()).toBe(null)
    await expect(store.clearToken()).resolves.toBeUndefined()
  })
})

describe('CredentialStore（safeStorage 不可用：拒绝存储）', () => {
  it('saveToken 如实报错且不落任何文件（不静默明文落盘）', async () => {
    const root = await tempRoot()
    const store = createCredentialStore({
      dataRootDir: root,
      safeStorage: unavailableSafeStorage()
    })

    expect(await store.isEncryptionAvailable()).toBe(false)
    await expect(store.saveToken('jwt-token-3')).rejects.toMatchObject({
      code: TOKEN_STORE_UNAVAILABLE_CODE,
      retryable: false
    })
    // 拒绝存储后数据根内不产生任何文件。
    expect(await readdir(root)).toEqual([])
  })
})

describe('CredentialStore（异常密文与空态）', () => {
  it('密文无法解密（钥匙串变更/文件损坏）：按未登录处理返回 null，不抛底层异常', async () => {
    const root = await tempRoot()
    const store = createCredentialStore({ dataRootDir: root, safeStorage: usableSafeStorage() })
    // 直接写入桩无法解密的裸字节，模拟跨机器搬来的密文文件。
    await writeFile(join(root, 'session-token.enc'), Buffer.from('garbage-not-encrypted'))

    expect(await store.loadToken()).toBe(null)
  })

  it('未登录（文件不存在）：loadToken 返回 null', async () => {
    const root = await tempRoot()
    const store = createCredentialStore({ dataRootDir: root, safeStorage: usableSafeStorage() })

    expect(await store.loadToken()).toBe(null)
  })
})
