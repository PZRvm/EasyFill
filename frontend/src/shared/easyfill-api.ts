/**
 * 步骤 2 在领域 API 尚未加入前先建立默认拒绝的空桥接类型。
 * 类型位于 Shared，使 Main、Preload 和 Renderer 后续都以同一份契约为准。
 */
export type EasyFillAPI = Readonly<Record<never, never>>
