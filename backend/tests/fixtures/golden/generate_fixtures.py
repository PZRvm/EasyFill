"""Golden Files 五类来源夹具生成脚本（txt/pdf/docx/xlsx/png）。

用途：在脚本所在目录可重复生成五份最小来源样本，供
tests/unit/test_adaptation.py 做逐文件 MarkItDown 适配断言。生成产物随仓库
提交；本脚本只在需要重建夹具时手工运行（激活 backend/.venv 后执行
`python tests/fixtures/golden/generate_fixtures.py`），测试本身不依赖生成过程。

生成库（均来自 requirements.txt）：
- txt：纯标准库写入；
- pdf：reportlab（内置 Helvetica 字体不支持 CJK，样本内容用 ASCII，
  保证 pdfminer 能稳定提取出文字）；
- docx：python-docx（OOXML 文本节点天然支持中文）；
- xlsx：openpyxl（含中文 sheet 名与单元格值，docProps 日期固定以保证
  内容可重复）；
- png：pillow（仅绘制图形，不含文本与元数据——markitdown 图片路径只有
  EXIF/多模态描述，无 OCR，该样本预期适配为空产出）。

每份样本内嵌唯一标记串（EF-2026-XXX），测试据此刻画"预期关键内容进入
适配产物"。
"""

from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path

from docx import Document
from openpyxl import Workbook
from PIL import Image, ImageDraw
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

# 夹具固定输出目录：脚本自身所在目录
FIXTURE_DIR = Path(__file__).resolve().parent

# 各样本的预期标记串（测试与脚本共用口径；ASCII 标记避免字体差异）
TXT_MARKER = "EF-2026-TXT"
PDF_MARKER = "EF-2026-PDF"
DOCX_MARKER = "EF-2026-DOCX"
XLSX_MARKER = "EF-2026-XLSX"


def generate_txt() -> None:
    """纯文本样本：两行中文句子 + 标记串，适配后应原样可检索。"""
    content = (
        "易填通来源文本样例（Golden File）。\n"
        f"项目编号：{TXT_MARKER}，预算总额 128,000 元。\n"
        "负责人：张三；用途：来源文件逐文件适配测试。\n"
    )
    (FIXTURE_DIR / "sample.txt").write_bytes(content.encode("utf-8"))


def generate_pdf() -> None:
    """PDF 样本：reportlab 单页三行 ASCII 文本，pdfminer 提取后应含标记串。"""
    buffer = BytesIO()
    pdf = canvas.Canvas(buffer, pagesize=A4)
    pdf.setTitle("EasyFill Golden PDF")
    pdf.setFont("Helvetica", 12)
    pdf.drawString(72, 720, "EasyFill PDF golden file for source adaptation tests.")
    pdf.drawString(72, 700, f"Order ID: {PDF_MARKER}")
    pdf.drawString(72, 680, "Total amount: 45600 CNY. Vendor: SSPU AI Lab.")
    pdf.showPage()
    pdf.save()
    (FIXTURE_DIR / "sample.pdf").write_bytes(buffer.getvalue())


def generate_docx() -> None:
    """DOCX 样本：标题 + 两个中文段落，mammoth 提取后应含标题与段落文本。"""
    document = Document()
    document.add_heading("合同来源文档", level=1)
    document.add_paragraph(f"DOCX 样例段落：合同编号 {DOCX_MARKER}。")
    document.add_paragraph("乙方：上海应用技术大学；服务期：2026 年 9 月至 12 月。")
    document.save(str(FIXTURE_DIR / "sample.docx"))


def generate_xlsx() -> None:
    """XLSX 样本：单 sheet「报价明细」，两行数据；适配后应含 sheet 名与单元格值。"""
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.title = "报价明细"
    sheet.append(["项目名称", "数量", "单价（元）", "备注"])
    sheet.append(["资料整理服务", 2, 4500, XLSX_MARKER])
    sheet.append(["现场核查", 1, 1200, "已含差旅"])
    # 固定 docProps 时间戳：保证重复生成时文档属性一致
    fixed_time = datetime(2026, 9, 3, 0, 0, 0, tzinfo=UTC)
    workbook.properties.created = fixed_time
    workbook.properties.modified = fixed_time
    workbook.save(str(FIXTURE_DIR / "sample.xlsx"))


def generate_png() -> None:
    """PNG 样本：128x128 纯几何图形，无文本、无元数据。

    markitdown 图片转换只提取 EXIF 元数据与多模态描述（无 OCR），本机无
    exiftool、未配置 LLM，因此该样本的预期行为是"适配产出为空 → 归一
    FILE_UNREADABLE"（诚实路径，测试用非空文本或显式失败的双分支断言）。
    """
    image = Image.new("RGB", (128, 128), color=(245, 247, 250))
    draw = ImageDraw.Draw(image)
    draw.rectangle((24, 24, 104, 104), outline=(22, 93, 255), width=4)
    draw.line((24, 24, 104, 104), fill=(255, 138, 0), width=3)
    image.save(FIXTURE_DIR / "sample.png", format="PNG")


def main() -> None:
    """生成全部五类夹具并打印清单（内容确定性，可重复执行覆盖旧文件）。"""
    generate_txt()
    generate_pdf()
    generate_docx()
    generate_xlsx()
    generate_png()
    for name in ("sample.txt", "sample.pdf", "sample.docx", "sample.xlsx", "sample.png"):
        path = FIXTURE_DIR / name
        print(f"generated: {path.name} ({path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
