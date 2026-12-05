"""生成 EasyFill 演示用合成样例数据（全部为虚构信息，不含任何真实个人数据）。

用法（在仓库根目录执行；依赖 openpyxl / python-docx / reportlab / Pillow，即 backend 运行依赖）：

    backend/venv/bin/python docs/demo/build-sample-data.py

产物写入 docs/demo/sample-data/：目标表「奖学金申请表.xlsx」，以及四份来源材料
「个人简历.docx」「学籍成绩单.pdf」「获奖证书.png」「社会实践说明.txt」。

材料刻意设计出三类需要人工处理的情形，用于演示风险字段处理：
- 出生年月在简历与学籍成绩单中不一致 → 多源冲突；
- 奖学金发放银行卡号在任何材料中都不存在 → 信息缺失；
- 个人简介需要依据材料归纳 → 推断建议。
除上述刻意冲突外，同一事实在各材料中的表述保持一致，避免模型产生计划外的冲突。
"""

from datetime import datetime
from pathlib import Path

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Pt
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, Side
from PIL import Image, ImageDraw, ImageFont
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

OUTPUT_DIR = Path(__file__).resolve().parent / "sample-data"

# 虚构学生档案：所有姓名、院校、号码均为演示用途编造。
STUDENT = {
    "name": "林知远",
    "student_id": "2022110328",
    "birth_resume": "2004年5月",  # 简历上的笔误，用于制造多源冲突
    "birth_official": "2003年11月",  # 教务记录，冲突时应以此为准
    "university": "江城理工大学",
    "faculty": "计算机学院",
    "major": "软件工程",
    "degree": "本科",
    "duration": "四年",
    "politics": "共青团员",
    "phone": "13900000001",
    "email": "linzhiyuan@example.com",
    "gpa": "3.82",
    "rank": "8/116",
    "credits": "92.5",
}

# 目标表字段：(行号, 标签, 待填位形态)。标签中的 * 与「（≤N位/字）」会被识别为必填与长度上限。
FORM_ROWS = [
    (3, "姓名*", "single"),
    (4, "学号", "single"),
    (5, "出生年月*", "single"),
    (6, "就读院校*", "single"),
    (7, "院系", "single"),
    (8, "专业*", "single"),
    (9, "学历层次*", "single"),
    (10, "学制", "single"),
    (11, "政治面貌", "single"),
    (12, "联系电话（≤11位）", "single"),
    (13, "电子邮箱", "single"),
    (14, "累计绩点", "single"),
    (15, "专业排名", "single"),
    (16, "已修学分", "single"),
    (17, "竞赛获奖情况", "long"),
    (21, "奖学金发放银行卡号", "single"),
    (22, "个人简介（≤300字）", "long"),
]
LONG_REGION_ROWS = 4  # 长文本待填位占用的行数（跨行合并区会被识别为生成位）

COURSES = [
    ("高等数学（上）", "5.0", "91"),
    ("高等数学（下）", "5.0", "94"),
    ("线性代数", "3.0", "95"),
    ("程序设计基础", "4.0", "96"),
    ("数据结构与算法", "4.0", "93"),
    ("面向对象程序设计", "3.5", "92"),
    ("数据库原理", "3.5", "95"),
    ("操作系统", "4.0", "90"),
    ("计算机网络", "3.5", "93"),
    ("软件工程", "3.0", "94"),
]

# 可用的中日韩字体候选：(路径, 优先匹配的字重名)。找不到时 PDF 退回内置 CID 字体。
FONT_CANDIDATES = [
    ("/System/Library/Fonts/Supplemental/Songti.ttc", "Regular"),
    ("/System/Library/Fonts/STHeiti Light.ttc", "Medium"),
    ("/System/Library/Fonts/Hiragino Sans GB.ttc", "W3"),
    ("/System/Library/Fonts/Supplemental/Arial Unicode.ttf", ""),
    ("/usr/share/fonts/truetype/wqy/wqy-microhei.ttc", "Regular"),
]


def pick_font(path: str, preferred: str) -> tuple[str, int] | None:
    """在 TrueType 集合中挑一个字面：优先名字含 preferred 的，否则取第一个可用的。"""
    if not Path(path).exists():
        return None
    available: list[tuple[int, str]] = []
    for index in range(16):
        try:
            name = ImageFont.truetype(path, 16, index=index).getname()
        except OSError:
            break
        available.append((index, " ".join(name)))
        if preferred and preferred in name[1]:
            return path, index
    return (path, available[0][0]) if available else None


def find_cjk_font() -> tuple[str, int] | None:
    for path, preferred in FONT_CANDIDATES:
        found = pick_font(path, preferred)
        if found:
            return found
    return None


def build_target(path: Path) -> None:
    """目标表：标题为横向合并区，标签在 B 列，待填位在 C 列（长文本跨 C:E 多行合并）。

    版式必须保持「除标题外只有标签列有文字」：任何游离的文字格都会被识别成字段标签。
    """
    workbook = Workbook()
    workbook.properties.creator = "EasyFill 演示样例"
    workbook.properties.title = "奖学金申请表（虚构演示数据）"
    sheet = workbook.active
    sheet.title = "申请表"
    thin = Side(style="thin", color="000000")
    box = Border(left=thin, right=thin, top=thin, bottom=thin)
    body_font = Font(name="宋体", size=11)
    for column, width in zip("ABCDEF", (3, 24, 20, 18, 18, 3), strict=True):
        sheet.column_dimensions[column].width = width

    sheet.merge_cells("B1:F1")
    title = sheet["B1"]
    title.value = "2025—2026 学年奖学金申请表"
    title.font = Font(name="黑体", size=16, bold=True)
    title.alignment = Alignment(horizontal="center", vertical="center")
    sheet.row_dimensions[1].height = 34

    for row, label, kind in FORM_ROWS:
        label_cell = sheet.cell(row=row, column=2, value=label)
        label_cell.font = body_font
        label_cell.border = box
        label_cell.alignment = Alignment(horizontal="center", vertical="center")
        last_row = row + (LONG_REGION_ROWS - 1 if kind == "long" else 0)
        last_column = 5 if kind == "long" else 3
        # 先给合并区内每一格描边再合并，否则合并后只有左上角保留边框。
        for current_row in range(row, last_row + 1):
            sheet.row_dimensions[current_row].height = 24 if kind == "long" else 22
            for current_column in range(3, last_column + 1):
                cell = sheet.cell(row=current_row, column=current_column)
                cell.border = box
                cell.font = body_font
                cell.alignment = Alignment(vertical="center", wrap_text=True)
        if last_column > 3 or last_row > row:
            sheet.merge_cells(
                start_row=row, start_column=3, end_row=last_row, end_column=last_column
            )
    workbook.save(path)


def build_resume(path: Path) -> None:
    """个人简历：标准的 Word 段落，供后端 docx 适配器抽取文本。"""
    document = Document()
    # 文档属性标注为合成样例，避免阅读器里出现生成库的默认作者/描述。
    now = datetime.now()
    properties = document.core_properties
    properties.author = "EasyFill 演示样例"
    properties.title = f"{STUDENT['name']} 个人简历（虚构演示数据）"
    properties.comments = "由 build-sample-data.py 生成的合成样例，不含任何真实个人信息"
    properties.created = now
    properties.modified = now
    normal = document.styles["Normal"]
    normal.font.name = "Calibri"
    normal.font.size = Pt(10.5)
    # 显式指定东亚字体，保证 Word / WPS 打开时中文不回退到默认字体。
    normal.element.rPr.rFonts.set(qn("w:eastAsia"), "微软雅黑")

    heading = document.add_paragraph()
    heading.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = heading.add_run(f"{STUDENT['name']} 个人简历")
    run.bold = True
    run.font.size = Pt(18)

    sections = [
        (
            "基本信息",
            [
                f"姓名：{STUDENT['name']}",
                "性别：男",
                f"出生年月：{STUDENT['birth_resume']}",
                f"政治面貌：{STUDENT['politics']}",
                f"联系电话：{STUDENT['phone']}",
                f"电子邮箱：{STUDENT['email']}",
            ],
        ),
        (
            "教育经历",
            [
                f"2022 年 9 月至今　{STUDENT['university']}　{STUDENT['faculty']}"
                f"　{STUDENT['major']}专业　{STUDENT['degree']}在读（2022 级）",
                f"学号：{STUDENT['student_id']}",
                f"主修绩点 {STUDENT['gpa']}/4.0",
            ],
        ),
        (
            "技能特长",
            [
                "熟悉 Python、TypeScript 与 SQL，能独立完成数据处理与接口开发。",
                "熟练使用 Excel 及自动化脚本进行数据整理与核对。",
            ],
        ),
        (
            "实践经历",
            [
                "2025.07—2025.09　江城软件科技有限公司　后端开发实习生："
                "参与订单服务接口开发与单元测试，编写接口文档 12 篇。",
                "2024.09—2025.06　校学生会学习部干事：组织 3 场校级学习经验分享会。",
                "2024.09 至今　班级学习委员：组织班级学习互助小组。",
            ],
        ),
        (
            "获奖情况",
            [
                "2025 年全国大学生数学建模竞赛　省级二等奖",
                "2024 年蓝桥杯软件赛（Python 组）　省级三等奖",
            ],
        ),
        (
            "志愿服务",
            [
                "参与社区少儿编程公益课堂，累计志愿服务时长 86 小时。",
            ],
        ),
    ]
    for title, lines in sections:
        section_title = document.add_paragraph()
        section_title.add_run(title).bold = True
        for line in lines:
            document.add_paragraph(line, style="List Bullet")
    document.save(path)


def build_transcript(path: Path, font: tuple[str, int] | None) -> None:
    """学籍成绩单：含基本信息、课程成绩表与汇总行，用 reportlab 生成带中文字体的 PDF。"""
    styles = {
        "title": ParagraphStyle(
            "title", fontName="DemoCJK", fontSize=18, leading=26, alignment=TA_CENTER
        ),
        "line": ParagraphStyle("line", fontName="DemoCJK", fontSize=11, leading=20),
        "cell": ParagraphStyle(
            "cell", fontName="DemoCJK", fontSize=10, leading=15, alignment=TA_CENTER
        ),
    }
    if font:
        pdfmetrics.registerFont(TTFont("DemoCJK", font[0], subfontIndex=font[1]))
    else:
        # 无系统中文字体（如 CI 容器）时退回内置 CID 字体，不嵌入字库。
        from reportlab.pdfbase.cidfonts import UnicodeCIDFont

        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
        for style in styles.values():
            style.fontName = "STSong-Light"

    story = [Paragraph(f"{STUDENT['university']}学籍成绩单", styles["title"]), Spacer(1, 8 * mm)]
    info_lines = [
        f"姓名：{STUDENT['name']}　　学号：{STUDENT['student_id']}",
        f"院系：{STUDENT['faculty']}　　专业：{STUDENT['major']}",
        f"学历层次：{STUDENT['degree']}　　学制：{STUDENT['duration']}",
        f"出生年月：{STUDENT['birth_official']}",
    ]
    story.extend(Paragraph(line, styles["line"]) for line in info_lines)
    story.append(Spacer(1, 6 * mm))

    headers = ("课程名称", "学分", "成绩", "学期")
    table_rows = [[Paragraph(cell, styles["cell"]) for cell in headers]]
    for index, (course, credit, score) in enumerate(COURSES, start=1):
        # 10 门课按每学年两学期排布，避免出现「一学年五个学期」这类不合理的表述。
        semester = f"第 {(index - 1) // 2 + 1} 学年第 {(index - 1) % 2 + 1} 学期"
        values = (course, credit, score, semester)
        table_rows.append([Paragraph(cell, styles["cell"]) for cell in values])
    table = Table(table_rows, colWidths=[70 * mm, 25 * mm, 25 * mm, 45 * mm], repeatRows=1)
    table.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 0.5, colors.black),
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#E8EEF7")),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ]
        )
    )
    story.append(table)
    story.append(Spacer(1, 6 * mm))
    story.extend(
        Paragraph(line, styles["line"])
        for line in (
            f"累计绩点：{STUDENT['gpa']}",
            f"专业排名：{STUDENT['rank']}",
            f"已修学分：{STUDENT['credits']}",
            "签发单位：教务处（示例）",
        )
    )
    SimpleDocTemplate(str(path), pagesize=A4, title="学籍成绩单").build(story)


def build_certificate(path: Path, font: tuple[str, int] | None) -> None:
    """获奖证书：渲染一张横版图片，验证图片类来源同样参与联合分析。"""
    if not font:
        print("未找到中文字体，已跳过获奖证书图片")
        return
    width, height = 1200, 850
    image = Image.new("RGB", (width, height), (255, 253, 245))
    draw = ImageDraw.Draw(image)

    def sized(size: int) -> ImageFont.FreeTypeFont:
        return ImageFont.truetype(font[0], size, index=font[1])

    gold = (176, 141, 60)
    for inset, line_width in ((22, 6), (38, 2)):
        draw.rectangle(
            (inset, inset, width - inset, height - inset), outline=gold, width=line_width
        )
    draw.text((width / 2, 110), "荣誉证书", font=sized(84), fill=(150, 28, 28), anchor="mm")
    draw.text((width / 2, 215), "CERTIFICATE OF MERIT", font=sized(24), fill=gold, anchor="mm")
    body = [
        (300, 40, f"{STUDENT['name']} 同学（学号：{STUDENT['student_id']}）："),
        (395, 40, "在 2025 年全国大学生数学建模竞赛中表现优异，荣获"),
    ]
    for y, size, text in body:
        draw.text((width / 2, y), text, font=sized(size), fill=(34, 34, 34), anchor="mm")
    draw.text((width / 2, 500), "省级二等奖", font=sized(72), fill=(150, 28, 28), anchor="mm")
    draw.text(
        (width / 2, 610), "特发此证，以资鼓励。", font=sized(40), fill=(34, 34, 34), anchor="mm"
    )
    issuer = "全国大学生数学建模竞赛组织委员会（示例）　2025 年 11 月"
    draw.text((width / 2, 735), issuer, font=sized(28), fill=(90, 90, 90), anchor="mm")
    # 右下角红色印章：双圆环 + 单位名，仅作示意。
    center_x, center_y, radius = 985, 700, 95
    red = (200, 30, 30)
    for inset, line_width in ((0, 7), (16, 2)):
        draw.ellipse(
            (
                center_x - radius + inset,
                center_y - radius + inset,
                center_x + radius - inset,
                center_y + radius - inset,
            ),
            outline=red,
            width=line_width,
        )
    draw.text(
        (center_x, center_y),
        "示例\n组委会",
        font=sized(34),
        fill=red,
        anchor="mm",
        align="center",
    )
    image.save(path, optimize=True)


def build_statement(path: Path) -> None:
    """社会实践说明：纯文本补充材料，为个人简介提供归纳素材。"""
    text = f"""社会实践与志愿服务情况说明

{STUDENT["name"]}，{STUDENT["university"]}{STUDENT["faculty"]}{STUDENT["major"]}专业 2022 级本科生。

2024 年 9 月起担任班级学习委员，负责组织班级学习互助小组。
截至 2026 年 1 月，累计志愿服务时长 86 小时，主要参与社区少儿编程公益课堂。
2025 年暑期在江城软件科技有限公司完成后端开发岗位实习，为期 8 周。

（以上人物与单位均为演示用虚构信息）
"""
    path.write_text(text, encoding="utf-8")


def main() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    font = find_cjk_font()
    print(f"中文字体：{font[0] if font else '无（PDF 使用内置 CID 字体）'}")
    build_target(OUTPUT_DIR / "奖学金申请表.xlsx")
    build_resume(OUTPUT_DIR / "个人简历.docx")
    build_transcript(OUTPUT_DIR / "学籍成绩单.pdf", font)
    build_certificate(OUTPUT_DIR / "获奖证书.png", font)
    build_statement(OUTPUT_DIR / "社会实践说明.txt")
    for item in sorted(OUTPUT_DIR.iterdir()):
        print(f"已生成 {item.name}（{item.stat().st_size} 字节）")


if __name__ == "__main__":
    main()
