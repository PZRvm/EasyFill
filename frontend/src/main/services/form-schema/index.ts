// form-schema 模块聚合导出【阶段 6 步骤 3】
//
// 目标 Excel 读取（read-workbook）+ Form Schema 构建（build-form-schema）的稳定
// 入口：模块只依赖 exceljs 与 shared 契约/错误，不触碰 IPC 与 easyfill-service，
// 由后续装配步骤（步骤 11）在本目录之外的 service 层组合调用。

export {
  assertXlsxBuffer,
  decodeA1Address,
  decodeA1Range,
  encodeA1Address,
  loadWorkbookFromBytes,
  readWorkbook,
  type A1Range,
  type ReadWorkbook,
  type ReadWorkbookCell,
  type ReadWorkbookSheet
} from './read-workbook'
export { buildFormSchema, type FormSchema } from './build-form-schema'
