// excel-writer 测试辅助（仅测试文件消费，修复轮 D2 收敛双份复制）。

/** 同步捕获函数抛出的错误对象；未抛错返回 undefined（防御矩阵断言用）。 */
export const captureSyncError = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}
