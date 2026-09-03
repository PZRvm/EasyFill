import { describe, expect, it, vi } from 'vitest'
import { createProviderApi, PROVIDER_STATUS_INCOMPLETE_CODE } from './provider-api'
import { BackendClient } from '../services/backend-client/client'

// provider-api 单元测试：经真实 BackendClient + fetch 桩走完整信封链路——
// 服务端脱敏子集（无 authModes/contextUnit）映射为客户端完整 Descriptor、
// 占位后端（四字段骨架）与能力未定稿（0 占位）如实失败、健康探测的
// ok/非 ok/传输失败三分支。

/** 服务端激活 Provider 的脱敏子集夹具（步骤 7 冻结形状：无 authModes/contextUnit）。 */
const serverActiveStatus = {
  providerId: 'mock',
  displayName: '易填通直接上下文 Mock Provider',
  adapterVersion: '1.0.0',
  capabilityVersion: 'direct-context-v1',
  modelId: 'easyfill-direct-mock-v1',
  health: 'healthy',
  authStatus: 'valid',
  checkedAt: '2026-09-03T00:00:00',
  capabilities: {
    structuredOutput: true,
    textInput: true,
    imageInput: true,
    nativeFileInput: true,
    supportedMimeTypes: ['application/pdf', 'text/plain'],
    maxFilesPerRequest: 8,
    maxFileBytes: 10_485_760,
    maxContext: 32_000,
    maxOutput: 4_000,
    supportsCancellation: true,
    supportsTemporaryFileDelete: true
  }
}

/** 映射后的客户端完整 Descriptor（authModes 空数组 = 服务端不披露鉴权模式）。 */
const mappedDescriptor = {
  providerId: 'mock',
  displayName: '易填通直接上下文 Mock Provider',
  adapterVersion: '1.0.0',
  capabilityVersion: 'direct-context-v1',
  modelId: 'easyfill-direct-mock-v1',
  capabilities: {
    structuredOutput: true,
    textInput: true,
    imageInput: true,
    nativeFileInput: true,
    supportedMimeTypes: ['application/pdf', 'text/plain'],
    maxFilesPerRequest: 8,
    maxFileBytes: 10_485_760,
    maxContext: 32_000,
    maxOutput: 4_000,
    supportsCancellation: true,
    supportsTemporaryFileDelete: true,
    authModes: []
  },
  health: 'healthy',
  authStatus: 'valid',
  checkedAt: '2026-09-03T00:00:00+08:00'
}

function clientWith(fetchImpl: typeof globalThis.fetch): BackendClient {
  return new BackendClient({
    baseUrl: 'http://127.0.0.1:5999',
    fetch: fetchImpl,
    retryDelayMs: 0,
    maxRetries: 0
  })
}

function okResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data, error: null, request_id: 'req_provider_1' }), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('provider-api getStatus', () => {
  it('激活 Provider 脱敏子集：映射为客户端完整 Descriptor（authModes 空数组呈现）', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse(serverActiveStatus)) as unknown as typeof globalThis.fetch

    const descriptor = await createProviderApi({ client: clientWith(fetchMock) }).getStatus()

    expect(descriptor).toEqual(mappedDescriptor)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:5999/api/provider/status',
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('占位后端（仅四字段骨架）：字段缺失如实失败，不编造能力数值', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        providerId: 'unconfigured',
        displayName: '未配置 Provider',
        health: 'unknown',
        authStatus: 'unknown'
      })
    ) as unknown as typeof globalThis.fetch

    await expect(
      createProviderApi({ client: clientWith(fetchMock) }).getStatus()
    ).rejects.toMatchObject({ code: PROVIDER_STATUS_INCOMPLETE_CODE, retryable: false })
  })

  it('能力未定稿（maxContext=0 占位）：客户端契约如实拒绝，不把占位值当可用', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        ...serverActiveStatus,
        capabilities: { ...serverActiveStatus.capabilities, maxContext: 0, maxOutput: 0 }
      })
    ) as unknown as typeof globalThis.fetch

    await expect(
      createProviderApi({ client: clientWith(fetchMock) }).getStatus()
    ).rejects.toMatchObject({ code: PROVIDER_STATUS_INCOMPLETE_CODE, retryable: false })
  })
})

describe('provider-api probeHealth', () => {
  it('data.status === ok：健康通过（void 返回）', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ status: 'ok' })) as unknown as typeof globalThis.fetch

    await expect(
      createProviderApi({ client: clientWith(fetchMock) }).probeHealth()
    ).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:5999/api/health',
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('data.status 非 ok：抛结构化错误（不把异常后端当健康）', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ status: 'degraded' })) as unknown as typeof globalThis.fetch

    await expect(
      createProviderApi({ client: clientWith(fetchMock) }).probeHealth()
    ).rejects.toMatchObject({ code: 'BACKEND_HEALTH_CHECK_FAILED', retryable: true })
  })

  it('信封失败（服务端 DB 探针失败）：错误码原样透传', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: null,
          error: { code: 'HEALTH_CHECK_FAILED', message: '健康检查失败', retryable: true },
          request_id: 'req_health_err'
        }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      )
    ) as unknown as typeof globalThis.fetch

    await expect(
      createProviderApi({ client: clientWith(fetchMock) }).probeHealth()
    ).rejects.toMatchObject({ code: 'HEALTH_CHECK_FAILED', retryable: true })
  })

  it('后端不可达：传输层结构化错误如实抛出（不吞）', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError('fetch failed')) as unknown as typeof globalThis.fetch

    await expect(
      createProviderApi({ client: clientWith(fetchMock) }).probeHealth()
    ).rejects.toMatchObject({ code: 'BACKEND_UNREACHABLE', retryable: true })
  })
})
