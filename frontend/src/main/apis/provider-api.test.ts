import { describe, expect, it, vi } from 'vitest'
import { createProviderApi, PROVIDER_STATUS_INCOMPLETE_CODE } from './provider-api'
import { BackendClient } from '../services/backend-client/client'

// provider-api 单元测试：经真实 BackendClient + fetch 桩走完整信封链路——
// 完整 Descriptor 通过、占位后端（四字段）如实失败、健康探测的 ok/非 ok/传输失败三分支。

/** 完整脱敏 Descriptor 夹具（严格通过 providerDescriptorSchema）。 */
const fullDescriptor = {
  providerId: 'mock',
  displayName: '易填通直接上下文 Mock Provider',
  adapterVersion: '1.0.0',
  capabilityVersion: 'direct-context-v1',
  modelId: 'easyfill-direct-mock-v1',
  capabilities: {
    structuredOutput: true,
    textInput: true,
    imageInput: true,
    supportedMimeTypes: ['application/pdf', 'text/plain'],
    maxFilesPerRequest: 8,
    maxContext: 32_000,
    maxOutput: 4_000,
    contextUnit: 'token',
    supportsCancellation: true,
    supportsTemporaryFileDelete: true,
    authModes: ['api_key']
  },
  health: 'healthy',
  authStatus: 'valid',
  checkedAt: '2026-09-03T00:00:00.000Z'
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
  it('完整 Descriptor：通过 strict 契约校验并原样返回', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse(fullDescriptor)) as unknown as typeof globalThis.fetch

    const descriptor = await createProviderApi({ client: clientWith(fetchMock) }).getStatus()

    expect(descriptor).toEqual(fullDescriptor)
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
