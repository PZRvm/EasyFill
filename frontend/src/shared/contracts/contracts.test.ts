import { describe, expect, it } from 'vitest'
import { registerInputSchema } from './auth'
import { providerDescriptorSchema } from './provider'
import { createTaskInputSchema, reviewInputSchema } from './task'

// 契约测试验证 TypeScript 无法覆盖的运行时边界，非法输入不得进入 Main Service。
describe('Shared 运行时契约', () => {
  it('拒绝密码确认不一致和未同意协议的注册输入', () => {
    const result = registerInputSchema.safeParse({
      account: 'demo@easyfill.local',
      displayName: '演示用户',
      password: 'password123',
      confirmPassword: 'different123',
      acceptedTerms: false
    })
    expect(result.success).toBe(false)
  })

  it('拒绝非 xlsx 目标文件和不完整审核动作', () => {
    expect(
      createTaskInputSchema.safeParse({ name: '错误任务', fileName: '申请表.docx', sizeBytes: 1 })
        .success
    ).toBe(false)
    expect(
      reviewInputSchema.safeParse({
        decisions: [{ fieldId: 'field-1', action: 'select_candidate' }]
      }).success
    ).toBe(false)
  })

  it('Provider Descriptor 严格拒绝 Secret 字段', () => {
    const result = providerDescriptorSchema.safeParse({
      providerId: 'mock',
      displayName: 'Mock',
      adapterVersion: '1.0.0',
      modelId: 'mock-v1',
      capabilities: {
        structuredOutput: true,
        textInput: true,
        imageInput: false,
        fileInput: false,
        streaming: false,
        authModes: ['api_key']
      },
      health: 'healthy',
      authStatus: 'valid',
      apiKey: '不得进入 Renderer'
    })
    expect(result.success).toBe(false)
  })
})
