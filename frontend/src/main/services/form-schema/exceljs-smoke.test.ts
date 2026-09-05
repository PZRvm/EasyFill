import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'

// exceljs 依赖冒烟测试【阶段 6 步骤 1】：证明依赖在 Electron 主进程的 Node
// 运行时可完成"写 → 读回"往返——Sheet 名、单元格值、合并区域三者命中即视为
// 依赖可用（Form Schema 构建所需的公式读取由 read-workbook 在步骤 3 覆盖）。
// 本文件在步骤 3 的 read-workbook 测试就位后可被吸收删除。

describe('exceljs 冒烟', () => {
  it('写入的工作簿可读回 Sheet 名、单元格值与合并区域', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('申请表')
    sheet.getCell('B2').value = '申请人姓名'
    sheet.getCell('C2').value = '张三'
    // 合并标题区：覆盖 B1:F1，读回时 mergeCells 应包含该区域
    sheet.mergeCells('B1:F1')
    sheet.getCell('B1').value = '个人信息与竞赛成果汇总表'

    const buffer = await workbook.xlsx.writeBuffer()
    expect(buffer.byteLength).toBeGreaterThan(0)

    const reloaded = new ExcelJS.Workbook()
    await reloaded.xlsx.load(buffer)
    const readback = reloaded.getWorksheet('申请表')
    expect(readback).toBeDefined()
    expect(readback!.getCell('B2').value).toBe('申请人姓名')
    expect(readback!.getCell('C2').value).toBe('张三')
    const merged = readback!.model.merges as string[] | undefined
    expect(merged).toContain('B1:F1')
  })
})
