export type LoginField = 'account' | 'password'
export type RegisterField = LoginField | 'displayName' | 'confirmPassword' | 'acceptedTerms'

interface LoginDraft {
  account?: unknown
  password?: unknown
}

interface RegisterDraft extends LoginDraft {
  displayName?: unknown
  confirmPassword?: unknown
  acceptedTerms?: unknown
}

// Renderer 提供即时字段反馈；Main IPC 仍使用同一 Shared Zod Schema 做最终安全校验。
export function validateLoginInput(input: LoginDraft): Partial<Record<LoginField, string>> {
  const errors: Partial<Record<LoginField, string>> = {}
  const account = typeof input.account === 'string' ? input.account.trim() : ''
  const password = typeof input.password === 'string' ? input.password : ''

  if (account.length < 3) errors.account = '账号至少需要 3 个字符'
  else if (account.length > 64) errors.account = '账号不能超过 64 个字符'
  if (password.length < 8) errors.password = '密码至少需要 8 个字符'
  else if (password.length > 128) errors.password = '密码不能超过 128 个字符'

  return errors
}

export function validateRegisterInput(
  input: RegisterDraft
): Partial<Record<RegisterField, string>> {
  const errors: Partial<Record<RegisterField, string>> = validateLoginInput(input)
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
  const confirmPassword = typeof input.confirmPassword === 'string' ? input.confirmPassword : ''

  if (!displayName) errors.displayName = '请输入显示名称'
  else if (displayName.length > 40) errors.displayName = '显示名称不能超过 40 个字符'
  if (confirmPassword.length < 8) errors.confirmPassword = '确认密码至少需要 8 个字符'
  else if (input.password !== confirmPassword) errors.confirmPassword = '两次输入的密码不一致'
  if (input.acceptedTerms !== true) errors.acceptedTerms = '请先确认数据使用与服务说明'

  return errors
}
