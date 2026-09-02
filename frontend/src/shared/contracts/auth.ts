import { z } from 'zod'

// 用户信息只包含 Renderer 展示所需字段，不传递密码、JWT 或刷新令牌。
export const sessionUserSchema = z
  .object({
    id: z.string().min(1),
    account: z.string().min(3),
    displayName: z.string().min(1)
  })
  .strict()

export const sessionSchema = z
  .object({
    user: sessionUserSchema,
    authenticatedAt: z.string().datetime({ offset: true }),
    expiresAt: z.string().datetime({ offset: true })
  })
  .strict()

// 注册输入包含客户端确认字段，Main/后端边界仍会再次验证一致性和协议确认。
export const registerInputSchema = z
  .object({
    account: z.string().trim().min(3).max(64),
    displayName: z.string().trim().min(1).max(40),
    password: z.string().min(8).max(128),
    confirmPassword: z.string().min(8).max(128),
    acceptedTerms: z.literal(true)
  })
  .strict()
  .refine((input) => input.password === input.confirmPassword, {
    message: '两次输入的密码不一致',
    path: ['confirmPassword']
  })

export const loginInputSchema = z
  .object({
    account: z.string().trim().min(3).max(64),
    password: z.string().min(8).max(128)
  })
  .strict()

export type SessionUser = z.infer<typeof sessionUserSchema>
export type Session = z.infer<typeof sessionSchema>
export type RegisterInput = z.infer<typeof registerInputSchema>
export type LoginInput = z.infer<typeof loginInputSchema>
