"""adaptation 模块单元测试（计划阶段 5 步骤 5 验收 + 2026-09 多模态批次步骤 3）。

覆盖五组断言：

1. 五类 Golden Files 逐文件适配成功（tests/fixtures/golden/，由同目录
   generate_fixtures.py 可重复生成）：txt 原文句子、pdf 提取文本、docx 段落、
   xlsx sheet 名与单元格值都进入适配产物；png 走诚实双分支——markitdown
   图片路径只有 EXIF/多模态描述（无 OCR），本机无 exiftool 且未配置 LLM，
   无可读内容时必须显式 FILE_UNREADABLE，不得伪造非空文本。
2. 文件级失败四类：空文件、纯空白产出、损坏字节流（pdf/docx/xlsx 参数化）、
   不支持 MIME——分别归一 FILE_UNREADABLE/FILE_UNSUPPORTED，details 只含
   净化后的 file_name（绝不携带路径），整批失败语义由调用方组合、本模块
   抛出即算。
3. 契约形状：AdaptedFile 字段冻结、content_hash 绑定原始来源字节流、
   相同输入确定性产出。
4. 负向架构断言：adaptation 三模块源码不存在持久化/检索/网络写路径，
   对 src 的依赖只允许 errors 与包内 completeness/embedded_images，
   docstring 显式声明"不产生 DocumentUnit/Fact/Embedding/索引"。
5. docx 嵌入图集成【2026-09 多模态批次】：带图 docx（python-docx 现场生成）
   适配后 text 含规范化占位符（命名"文档名#媒体名"）、embedded_images 携带
   字节与媒体名；跳过项如实标注未附上；占位/出现数量不齐时以较短方对齐且
   多余侧如实标注；既有无图用例回归不变（embedded_images 保持空）。
6. xlsx/PDF 双分支集成【2026-09 xlsx/PDF 多模态批次，计划步骤 4】：带图
   xlsx（openpyxl 现场生成）表格文本 + 工作表归属占位 + embedded_images
   挂载三者并存；纯扫描 PDF（PIL 多图 PDF 夹具）不再抛 FILE_UNREADABLE、
   合成引导文本含逐页占位、页图命名"第N页.png"；文字 PDF（golden
   sample.pdf）零渲染零挂载、文本与 MarkItDown 直转逐字一致（零触碰回归）；
   图文混排 PDF（monkeypatch 渲染器注入伪造 verdicts/renders）既有文字照旧
   与"另附"页图清单并存。
7. 轻量模式（include_multimodal=False）【2026-09 R4 双重适配性能修复】：
   带图 docx 保留 MarkItDown 原始 data URI 占位（不重写）且零提取；纯扫描
   PDF 零渲染、空文本不抛错（文件级成败由权威侧裁决）；带图 xlsx 表格文本
   照旧、零提取零占位；非 pdf 分支空产出仍抛 FILE_UNREADABLE（声明侧对
   空白文件的既有失败口径不放宽）。哨兵 monkeypatch 锁定"轻量模式零多模态
   副作用"（提取器/渲染器被调即失败）。
"""

import dataclasses
import hashlib
import io
import re
from pathlib import Path

import pytest
from docx import Document
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.opc.packuri import PackURI
from docx.opc.part import Part
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from markitdown import StreamInfo
from openpyxl import Workbook
from openpyxl.drawing.image import Image as OpenpyxlImage
from PIL import Image

import src.agent.adaptation.markitdown_adapter as adapter_module
from src.agent.adaptation.embedded_images import (
    EmbeddedImageExtraction,
    ExtractedImage,
    SkippedImage,
)
from src.agent.adaptation.markitdown_adapter import (
    SUPPORTED_MIME_TYPES,
    AdaptedFile,
    EmbeddedImage,
    adapt_source_file,
)
from src.agent.adaptation.pdf_pages import PageRender, PageVerdict, PdfPagesResult
from src.errors import CODE_FILE_UNREADABLE, CODE_FILE_UNSUPPORTED, EasyFillError

# Golden Files 夹具目录（二进制样本随仓库提交，生成脚本在同目录）
GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"

# 五类夹具的声明 MIME（multipart 上传侧的权威分派键）
GOLDEN_MIME_TYPES = {
    "sample.txt": "text/plain",
    "sample.pdf": "application/pdf",
    "sample.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "sample.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "sample.png": "image/png",
}

# 确定性的高熵二进制垃圾（64 字节）：模拟损坏的容器文件字节流
CORRUPT_BYTES = hashlib.sha256(b"easyfill-corrupt-fixture").digest() * 2

# 被测模块源码路径（负向架构断言的扫描对象；embedded_images/pdf_pages 自
# 2026-09 批次起由 markitdown_adapter 集成，纳入同一负向扫描面）
ADAPTATION_SOURCE_FILES = [
    Path(__file__).resolve().parents[2] / "src" / "agent" / "adaptation" / "markitdown_adapter.py",
    Path(__file__).resolve().parents[2] / "src" / "agent" / "adaptation" / "completeness.py",
    Path(__file__).resolve().parents[2] / "src" / "agent" / "adaptation" / "embedded_images.py",
    Path(__file__).resolve().parents[2] / "src" / "agent" / "adaptation" / "pdf_pages.py",
]


def _read_golden(name: str) -> bytes:
    """读取 Golden File 原始字节；夹具缺失时给出可操作的修复提示。"""
    path = GOLDEN_DIR / name
    assert path.is_file(), f"缺少夹具 {path}，请先运行 tests/fixtures/golden/generate_fixtures.py"
    return path.read_bytes()


def _assert_file_error(exc_info: pytest.ExceptionInfo[EasyFillError], code: str, name: str) -> None:
    """文件级错误统一断言：错误码/HTTP 400/不可重试/details 只含纯文件名。"""
    error = exc_info.value
    assert error.code == code
    assert error.status_code == 400
    assert error.retryable is False
    assert error.details == {"file_name": name}


# ---- 五类 Golden Files 成功适配 ------------------------------------------------


def test_adapt_txt_golden_file_keeps_original_sentences() -> None:
    """txt：适配产物保留原文句子与标记串（完整表示，不截断）。"""
    content = _read_golden("sample.txt")
    result = adapt_source_file("sample.txt", GOLDEN_MIME_TYPES["sample.txt"], content)
    assert "易填通来源文本样例（Golden File）。" in result.text
    assert "EF-2026-TXT" in result.text
    assert "预算总额 128,000 元" in result.text


def test_adapt_pdf_golden_file_extracts_text() -> None:
    """pdf：reportlab 样本的正文与标记串被 pdfminer 提取进适配产物。"""
    content = _read_golden("sample.pdf")
    result = adapt_source_file("sample.pdf", GOLDEN_MIME_TYPES["sample.pdf"], content)
    assert "EasyFill PDF golden file" in result.text
    assert "EF-2026-PDF" in result.text
    assert "45600" in result.text


def test_adapt_docx_golden_file_extracts_paragraphs() -> None:
    """docx：标题与段落文本（含中文与标记串）进入适配产物。

    无图 docx 回归【2026-09 多模态批次】：不经过嵌入图链路，embedded_images
    保持默认空元组（零占位、零挂载）。
    """
    content = _read_golden("sample.docx")
    result = adapt_source_file("sample.docx", GOLDEN_MIME_TYPES["sample.docx"], content)
    assert "合同来源文档" in result.text
    assert "EF-2026-DOCX" in result.text
    assert "乙方：上海应用技术大学" in result.text
    assert result.embedded_images == ()


def test_adapt_xlsx_golden_file_keeps_sheet_and_cells() -> None:
    """xlsx：sheet 名以标题形式、单元格值以表格行形式进入适配产物。"""
    content = _read_golden("sample.xlsx")
    result = adapt_source_file("sample.xlsx", GOLDEN_MIME_TYPES["sample.xlsx"], content)
    assert "报价明细" in result.text
    assert "EF-2026-XLSX" in result.text
    assert "资料整理服务" in result.text
    assert "4500" in result.text


def test_adapt_png_returns_placeholder_without_ocr() -> None:
    """png：占位符通过【2026-09 产品决策】——不做 OCR，图片以显式占位文本
    进入上下文（如实标注"内容未提取"），不再因空产出 FILE_UNREADABLE 阻断。
    """
    content = _read_golden("sample.png")

    result = adapt_source_file("sample.png", GOLDEN_MIME_TYPES["sample.png"], content)

    # 占位文本非空且自明（模型能感知材料存在但读不到像素内容）
    assert result.text.strip() != ""
    assert "sample.png" in result.text
    assert "未做 OCR" in result.text
    assert result.file_name == "sample.png"
    # 指纹仍绑定原始字节流（占位分支不改指纹口径）
    assert result.content_hash == hashlib.sha256(content).hexdigest()


# ---- 契约形状与确定性 -----------------------------------------------------------


def test_adapted_file_shape_is_frozen() -> None:
    """AdaptedFile 是冻结契约：字段集合不得漂移（2026-09 追加 embedded_images，
    带默认值——既有构造点零改动；EmbeddedImage 形状一并冻结）。"""
    field_names = {field.name for field in dataclasses.fields(AdaptedFile)}
    assert field_names == {
        "file_name",
        "text",
        "content_length",
        "content_hash",
        "embedded_images",
    }
    embedded_fields = {field.name for field in dataclasses.fields(EmbeddedImage)}
    assert embedded_fields == {"file_name", "mime_type", "data"}
    # 默认值契约：不传 embedded_images 时为空元组（非 None），消费方免判空
    sample = AdaptedFile(file_name="a.txt", text="正文", content_length=2, content_hash="0" * 64)
    assert sample.embedded_images == ()


def test_content_hash_binds_source_bytes_and_length_binds_text() -> None:
    """content_hash 绑定原始来源字节流、content_length 绑定适配文本长度。"""
    content = _read_golden("sample.txt")
    result = adapt_source_file("sample.txt", GOLDEN_MIME_TYPES["sample.txt"], content)
    assert result.content_hash == hashlib.sha256(content).hexdigest()
    assert result.content_length == len(result.text)
    assert result.file_name == "sample.txt"


def test_adaptation_is_deterministic() -> None:
    """相同输入两次适配产出一致；来源字节变化必须反映到 content_hash。"""
    content = _read_golden("sample.docx")
    mime = GOLDEN_MIME_TYPES["sample.docx"]
    first = adapt_source_file("sample.docx", mime, content)
    second = adapt_source_file("sample.docx", mime, content)
    assert first.content_hash == second.content_hash
    assert first.text == second.text
    altered = content + b"\x00"
    third = adapt_source_file("sample-b.docx", mime, altered)
    assert third.content_hash != first.content_hash
    assert third.content_hash == hashlib.sha256(altered).hexdigest()


def test_mime_with_charset_parameter_is_normalized() -> None:
    """multipart Content-Type 携带 charset 参数时仍按主类型分派。"""
    content = _read_golden("sample.txt")
    result = adapt_source_file("sample.txt", "text/plain; charset=utf-8", content)
    assert "EF-2026-TXT" in result.text


def test_markdown_mime_alias_is_normalized_to_plain_text() -> None:
    """text/markdown 归一为 text/plain【2026-09】：Markdown 是纯文本子集，
    直传该 MIME 的客户端（API 层）与前端 .md → text/plain 白名单映射同口径。"""
    content = _read_golden("sample.txt")
    result = adapt_source_file("生成简历.md", "text/markdown", content)
    assert "EF-2026-TXT" in result.text
    # .md 扩展名按 text/plain 分派同样成立（前端实际上送口径）
    plain = adapt_source_file("生成简历.md", "text/plain", content)
    assert plain.text == result.text


def test_supported_mime_types_match_stage5_contract() -> None:
    """MIME 白名单与阶段 5 冻结口径一致（五类六值）。"""
    assert SUPPORTED_MIME_TYPES == frozenset(
        {
            "text/plain",
            "application/pdf",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "image/png",
            "image/jpeg",
        }
    )


# ---- 文件级失败四类（逐文件独立成败，整批语义由调用方组合） ----------------------


def test_empty_file_raises_file_unreadable() -> None:
    """空文件：MarkItDown 产出空串，归一 FILE_UNREADABLE。"""
    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file("empty.txt", "text/plain", b"")
    _assert_file_error(exc_info, CODE_FILE_UNREADABLE, "empty.txt")


def test_whitespace_only_output_raises_file_unreadable() -> None:
    """纯空白内容：适配产出 strip 后为空，归一 FILE_UNREADABLE（产出非空校验）。"""
    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file("blank.txt", "text/plain", b"  \n\t \n")
    _assert_file_error(exc_info, CODE_FILE_UNREADABLE, "blank.txt")


@pytest.mark.parametrize(
    ("file_name", "mime"),
    [
        ("broken.pdf", "application/pdf"),
        ("broken.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        ("broken.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ],
)
def test_corrupt_binary_stream_raises_file_unreadable(file_name: str, mime: str) -> None:
    """损坏字节流：MarkItDown 转换异常统一归一 FILE_UNREADABLE（400、不可重试）。"""
    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file(file_name, mime, CORRUPT_BYTES)
    _assert_file_error(exc_info, CODE_FILE_UNREADABLE, file_name)


@pytest.mark.parametrize(
    "mime",
    [
        "application/zip",
        "application/msword",
        "audio/mpeg",
        "",
    ],
)
def test_unsupported_mime_raises_file_unsupported(mime: str) -> None:
    """不在支持集的 MIME：FILE_UNSUPPORTED，且不进入转换器。"""
    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file("whatever.bin", mime, CORRUPT_BYTES)
    _assert_file_error(exc_info, CODE_FILE_UNSUPPORTED, "whatever.bin")


def test_details_file_name_is_sanitized_from_paths() -> None:
    """details 中的 file_name 永远是纯文件名：POSIX 与 Windows 路径都不透传。"""
    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file("/abs/path/evil.pdf", "application/zip", b"x")
    _assert_file_error(exc_info, CODE_FILE_UNSUPPORTED, "evil.pdf")

    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file("C:\\Users\\bob\\空白.txt", "text/plain", b"  ")
    _assert_file_error(exc_info, CODE_FILE_UNREADABLE, "空白.txt")


def test_file_failures_are_independent_per_file() -> None:
    """逐文件独立成败：前一份成功不影响后一份损坏文件抛出文件级错误。

    整批原子语义（任一失败整批失败）由调用方组合；本模块无跨文件状态，
    "抛出即算"单文件失败。
    """
    good = adapt_source_file("sample.txt", "text/plain", _read_golden("sample.txt"))
    assert good.content_length > 0
    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file("broken.pdf", "application/pdf", CORRUPT_BYTES)
    _assert_file_error(exc_info, CODE_FILE_UNREADABLE, "broken.pdf")


# ---- docx 嵌入图集成：占位符重写与 embedded_images 挂载【2026-09 多模态批次】---


def _png_bytes(color: tuple[int, int, int]) -> bytes:
    """生成 8x8 纯色 PNG（确定性、无元数据；与 test_embedded_images 夹具同口径）。"""
    buffer = io.BytesIO()
    Image.new("RGB", (8, 8), color=color).save(buffer, format="PNG")
    return buffer.getvalue()


# 仿真矢量图字节（带 wmf 魔数头）：占位"未附上"路径的夹具
WMF_BYTES = b"\xd7\xcd\xc6\x9a\x00\x00" + b"fake-wmf-payload" * 4


def _build_docx_with_png_and_wmf(png: bytes) -> bytes:
    """现场生成"png 位图 + wmf 矢量图"的 docx 字节流。

    png 经 add_picture（内联 drawing）；wmf 无法被 python-docx 直接嵌入，手工
    构造 OPC 媒体 Part + 引用该 rId 的内联 drawing XML 注入——与真实 Word 文档
    中剪贴画的存放形态一致（写法与 tests/unit/test_embedded_images.py 同口径）。
    """
    document = Document()
    document.add_paragraph("带图材料第一段")
    document.add_picture(io.BytesIO(png))
    document.add_paragraph("带图材料第二段")

    part = Part(
        PackURI("/word/media/clipart1.wmf"),
        "image/x-wmf",
        blob=WMF_BYTES,
        package=document.part.package,
    )
    rid = document.part.relate_to(part, RT.IMAGE)
    drawing_xml = (
        f"<w:drawing {nsdecls('w', 'wp', 'a', 'pic', 'r')}>"
        '<wp:inline distT="0" distB="0" distL="0" distR="0">'
        '<wp:extent cx="9525" cy="9525"/><wp:docPr id="201" name="wmf-fixture"/>'
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        "<pic:pic><pic:nvPicPr>"
        '<pic:cNvPr id="201" name="wmf-fixture"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="{rid}"/></pic:blipFill>'
        '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
        "</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>"
    )
    document.add_paragraph().add_run()._r.append(parse_xml(drawing_xml))

    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def test_adapt_docx_with_images_rewrites_placeholders_and_mounts_bytes() -> None:
    """带图 docx：占位符重写为"文档名#媒体名"标记，embedded_images 携带字节。"""
    png = _png_bytes((255, 0, 0))
    content = _build_docx_with_png_and_wmf(png)
    result = adapt_source_file("带图文档.docx", GOLDEN_MIME_TYPES["sample.docx"], content)

    # MarkItDown 的原始 data URI 省略占位已被完全消费（重写路径生效）
    assert "![](data:image/" not in result.text
    # 正文段落保留（完整表示，不截断、不裁剪）
    assert "带图材料第一段" in result.text
    assert "带图材料第二段" in result.text
    # 成功项：embedded_images 携带原始字节、MIME 与媒体名（extracted 文档序）
    assert len(result.embedded_images) == 1
    image = result.embedded_images[0]
    assert isinstance(image, EmbeddedImage)
    assert image.data == png
    assert image.mime_type == "image/png"
    assert image.file_name.startswith("image")
    assert image.file_name.endswith(".png")
    # 占位符命名"文档名#媒体名"与 embedded_images 条目一一对应（6.3 同源红线）
    placeholder = f"[图片1：带图文档.docx#{image.file_name}，已随请求附上，内容与本文档相关]"
    assert placeholder in result.text
    # 跳过项（wmf 矢量图）：如实标注未附上与原因（诚实标注，不假装模型看得见）
    skipped_placeholder = (
        "[图片2：clipart1.wmf，未附上（格式不支持（image/x-wmf），仅支持 PNG/JPEG）]"
    )
    assert skipped_placeholder in result.text
    # 长度契约在重写后仍自洽（content_length 绑定最终适配文本）
    assert result.content_length == len(result.text)


def test_docx_placeholder_alignment_pads_short_side_and_reports_extras() -> None:
    """占位符与提取出现数不一致：以较短方对齐，多余侧如实标注（计划步骤 3）。

    直接驱动重写函数构造两侧数量差（真实 docx 中 MarkItDown 与提取器覆盖面
    基本一致，数量差属防御口径），锁定对齐策略不静默丢弃任何一侧信息。
    """
    # 场景一：占位符多（2 个）× 出现少（1 个）→ 尾部占位写"媒体不可得，未附上"
    text = "前文\n\n![](data:image/png;base64...)\n\n中段\n\n![](data:image/png;base64...)\n\n后文"
    extraction = EmbeddedImageExtraction(
        occurrences=(ExtractedImage("image1.png", "image/png", b"png-bytes"),)
    )
    rewritten = adapter_module._rewrite_docx_image_placeholders("对齐.docx", text, extraction)
    assert "[图片1：对齐.docx#image1.png，已随请求附上，内容与本文档相关]" in rewritten
    assert "[图片2：媒体不可得，未附上]" in rewritten
    assert "![](data:image/" not in rewritten
    assert "前文" in rewritten and "后文" in rewritten

    # 场景二：出现多（3 个）× 占位符少（1 个）→ 文本尾部追加未占位媒体名清单
    text_two = "只有一处占位\n\n![](data:image/jpeg;base64...)"
    extraction_two = EmbeddedImageExtraction(
        occurrences=(
            ExtractedImage("image1.png", "image/png", b"a"),
            SkippedImage("clip1.wmf", "格式不支持（image/x-wmf），仅支持 PNG/JPEG"),
            ExtractedImage("image3.jpeg", "image/jpeg", b"b"),
        )
    )
    rewritten_two = adapter_module._rewrite_docx_image_placeholders(
        "多图.docx", text_two, extraction_two
    )
    assert "[图片1：多图.docx#image1.png，已随请求附上，内容与本文档相关]" in rewritten_two
    assert rewritten_two.endswith("另附 2 张未在正文占位的图片：clip1.wmf、image3.jpeg")


# ---- xlsx/PDF 双分支集成【2026-09 xlsx/PDF 多模态批次，计划步骤 4】--------------


def _build_xlsx_with_images(sheet_specs: list[tuple[str, list[tuple[bytes, str]]]]) -> bytes:
    """openpyxl 现场生成带图 xlsx（与 test_embedded_images.py 夹具同一写法）。

    sheet_specs 每项为（工作表名，[(图片字节, 锚定单元格), …]）；工作表顺序即
    workbook 声明序，图片写入顺序即 drawing 锚声明序。
    """
    workbook = Workbook()
    for index, (sheet_name, images) in enumerate(sheet_specs):
        worksheet = workbook.active if index == 0 else workbook.create_sheet()
        worksheet.title = sheet_name
        worksheet["A1"] = f"{sheet_name} 表格内容"
        for image_bytes, cell in images:
            worksheet.add_image(OpenpyxlImage(io.BytesIO(image_bytes)), cell)
    buffer = io.BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def _build_scanned_pdf(page_count: int) -> bytes:
    """PIL 多图现场生成纯扫描 PDF（无文字层，与 test_pdf_pages.py 夹具同口径）。"""
    pages = [
        Image.new("RGB", (640, 480), color=(index * 60, 100, 150)) for index in range(page_count)
    ]
    buffer = io.BytesIO()
    pages[0].save(buffer, format="PDF", save_all=True, append_images=pages[1:])
    return buffer.getvalue()


def test_adapt_xlsx_with_images_appends_sheet_placeholders_and_mounts_bytes() -> None:
    """带图 xlsx：表格文本、工作表归属占位、embedded_images 挂载三者并存。

    占位命名"工作簿名#媒体名"与挂载条目同源（6.3 红线）；数据表的图必须落在
    该 sheet 表格段之后、下一 sheet 标题之前（归属定位而非文末堆叠）。
    """
    png_red = _png_bytes((255, 0, 0))
    png_green = _png_bytes((0, 255, 0))
    content = _build_xlsx_with_images(
        [
            ("数据表", [(png_red, "B2")]),
            ("证书页", [(png_green, "A1")]),
        ]
    )

    result = adapt_source_file("带图工作簿.xlsx", GOLDEN_MIME_TYPES["sample.xlsx"], content)

    # MarkItDown 表格文本照旧保留（完整表示，不截断）
    assert "## 数据表" in result.text
    assert "## 证书页" in result.text
    assert "数据表 表格内容" in result.text
    # embedded_images 挂载（提取器文档序：工作表声明序 × 锚序）
    assert len(result.embedded_images) == 2
    first, second = result.embedded_images
    assert (first.data, first.mime_type) == (png_red, "image/png")
    assert (second.data, second.mime_type) == (png_green, "image/png")
    # 工作表归属占位：数据表的图落在"## 证书页"之前的本 sheet 段落内，带锚点
    sheet_one_zone, sheet_two_zone = result.text.split("## 证书页")
    placeholder_one = (
        f"[图片1：带图工作簿.xlsx#{first.file_name}，已随请求附上，内容与本工作簿相关]（位于 B2）"
    )
    assert placeholder_one in sheet_one_zone
    placeholder_two = (
        f"[图片2：带图工作簿.xlsx#{second.file_name}，已随请求附上，内容与本工作簿相关]（位于 A1）"
    )
    assert placeholder_two in sheet_two_zone
    # 长度契约在追加后仍自洽（content_length 绑定最终适配文本）
    assert result.content_length == len(result.text)


def test_adapt_scanned_pdf_synthesizes_guide_text_and_mounts_page_images() -> None:
    """纯扫描 PDF【行为变更核心】：不再抛 FILE_UNREADABLE——合成引导文本含
    逐页占位，embedded_images 非空且命名"第N页.png"（与占位符同源）。"""
    content = _build_scanned_pdf(page_count=2)

    # 旧口径在此抛 FILE_UNREADABLE；新口径整页图进上下文（不抛错即核心断言）
    result = adapt_source_file("扫描件.pdf", "application/pdf", content)

    assert "文档：扫描件.pdf（扫描件，无文字层；以下按页附图）" in result.text
    assert "[图片1：扫描件.pdf#第1页.png，已随请求附上，内容与本文档相关]" in result.text
    assert "[图片2：扫描件.pdf#第2页.png，已随请求附上，内容与本文档相关]" in result.text
    # 页图挂载：命名、MIME 与 PNG 字节三重校验（1 起始页码）
    assert [image.file_name for image in result.embedded_images] == ["第1页.png", "第2页.png"]
    assert all(image.mime_type == "image/png" for image in result.embedded_images)
    assert all(image.data.startswith(b"\x89PNG\r\n\x1a\n") for image in result.embedded_images)
    assert result.content_length == len(result.text)


def test_adapt_text_pdf_regression_renders_nothing_and_keeps_text() -> None:
    """文字 PDF 回归【零触碰路径】：golden sample.pdf 0 渲染、embedded_images
    空，适配文本与 MarkItDown 直转产出逐字一致（无引导/另附/页占位混入）。"""
    content = _read_golden("sample.pdf")

    result = adapt_source_file("sample.pdf", "application/pdf", content)

    assert result.embedded_images == ()
    assert "另附" not in result.text
    assert "扫描件" not in result.text
    assert "#第" not in result.text
    # 与既有 MarkItDown 直转产出逐字一致（pdf 分支对纯文字 PDF 零改动）
    direct_text = (
        adapter_module._default_converter()
        .convert(
            io.BytesIO(content),
            stream_info=StreamInfo(mimetype="application/pdf", extension=".pdf"),
        )
        .text_content
    )
    assert result.text == direct_text


def test_adapt_mixed_pdf_appends_page_appendix_alongside_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """图文混排 PDF（注入式）：monkeypatch 渲染器返回伪造 verdicts/renders——
    既有 MarkItDown 文字照旧 + 尾部"另附"页图清单并存（文字与大图互不替代）。"""
    content = _read_golden("sample.pdf")  # 文字侧：真实文字层 PDF
    fake_pages = PdfPagesResult(
        renders=(PageRender(page_number=1, png_bytes=_png_bytes((0, 0, 255))),),
        verdicts=(
            PageVerdict(
                page_number=1,
                text_chars=800,
                large_image=True,
                rendered=True,
                reason="含大幅图片页",
            ),
        ),
    )
    monkeypatch.setattr(adapter_module, "render_pdf_pages", lambda _bytes: fake_pages)

    result = adapt_source_file("混排.pdf", "application/pdf", content)

    # 文字照旧：golden 正文完整保留在"另附"清单之前
    appendix_position = result.text.index("另附 1 页页图（扫描页/大幅图片页）：")
    text_zone = result.text[:appendix_position]
    assert "EasyFill PDF golden file" in text_zone
    assert "EF-2026-PDF" in text_zone
    # 页图占位与挂载同源（第1页.png 命名 + PNG 字节）
    assert "[图片1：混排.pdf#第1页.png，已随请求附上，内容与本文档相关]" in result.text
    assert len(result.embedded_images) == 1
    assert result.embedded_images[0].file_name == "第1页.png"
    assert result.embedded_images[0].data == _png_bytes((0, 0, 255))
    assert result.content_length == len(result.text)


# ---- 轻量模式（include_multimodal=False）【2026-09 R4 声明侧防双重适配】--------


def test_lightweight_docx_keeps_raw_placeholders_and_mounts_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """轻量带图 docx：MarkItDown 原始 data URI 占位原样保留（零重写）、零提取。

    声明侧产物只服务一致性守卫（file_name + content_hash），跳过 zip 级嵌入图
    提取；提取器被调即失败（哨兵 monkeypatch）锁定"零多模态副作用"。
    """

    def _forbidden_docx_extraction(_content: bytes) -> EmbeddedImageExtraction:
        raise AssertionError("轻量模式不得触发 docx 嵌入图提取")

    monkeypatch.setattr(adapter_module, "extract_embedded_images", _forbidden_docx_extraction)
    content = _build_docx_with_png_and_wmf(_png_bytes((0, 128, 255)))

    result = adapt_source_file(
        "带图文档.docx", GOLDEN_MIME_TYPES["sample.docx"], content, include_multimodal=False
    )

    # 原始占位未被消费/重写（与默认模式的核心差异），正文段落照旧保留
    assert "![](data:image/" in result.text
    assert "已随请求附上" not in result.text
    assert "带图材料第一段" in result.text
    assert result.embedded_images == ()
    # 守卫消费的字段不受轻量模式影响（指纹仍绑定原始字节流）
    assert result.content_hash == hashlib.sha256(content).hexdigest()
    assert result.content_length == len(result.text)


def test_lightweight_scanned_pdf_skips_rendering_and_returns_empty_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """轻量纯扫描 PDF：零页渲染（渲染器被调即失败），空文本不抛错。

    默认模式下空文字层会经 completeness 抛 FILE_UNREADABLE、或由页渲染合成
    引导文本通过；轻量模式跳过渲染后纯扫描件原样返回空 text——文件级成败由
    权威侧（默认模式）裁决，声明侧不得提前改变 trigger_generation 的成败行为。
    """

    def _forbidden_render(_bytes: bytes) -> PdfPagesResult:
        raise AssertionError("轻量模式不得触发 pdf 页渲染")

    monkeypatch.setattr(adapter_module, "render_pdf_pages", _forbidden_render)
    content = _build_scanned_pdf(page_count=1)

    result = adapt_source_file("扫描件.pdf", "application/pdf", content, include_multimodal=False)

    # 不抛错即核心断言；文字层为空（strip 后无残留）、零挂载、守卫字段不变
    assert result.text.strip() == ""
    assert result.content_length == len(result.text)
    assert result.embedded_images == ()
    assert result.file_name == "扫描件.pdf"
    assert result.content_hash == hashlib.sha256(content).hexdigest()


def test_lightweight_xlsx_keeps_table_text_without_extraction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """轻量带图 xlsx：表格文本照旧、零提取、零占位插入（提取器被调即失败）。"""

    def _forbidden_xlsx_extraction(_content: bytes) -> EmbeddedImageExtraction:
        raise AssertionError("轻量模式不得触发 xlsx 嵌入图提取")

    monkeypatch.setattr(adapter_module, "extract_xlsx_embedded_images", _forbidden_xlsx_extraction)
    content = _build_xlsx_with_images([("数据表", [(_png_bytes((9, 9, 9)), "B2")])])

    result = adapt_source_file(
        "带图工作簿.xlsx", GOLDEN_MIME_TYPES["sample.xlsx"], content, include_multimodal=False
    )

    assert "## 数据表" in result.text
    assert "数据表 表格内容" in result.text
    assert "[图片" not in result.text
    assert result.embedded_images == ()
    assert result.content_hash == hashlib.sha256(content).hexdigest()


def test_lightweight_keeps_completeness_gate_for_non_pdf() -> None:
    """轻量模式仅豁免 pdf 空文本：非 pdf 分支空产出仍抛 FILE_UNREADABLE。

    安全取舍（R4）：trigger_generation 声明侧对空白 txt/docx/xlsx 的既有失败
    口径必须保持——默认 Mock 执行器链路没有权威侧重适配，若一并放宽会让
    空白文件任务误转 completed。
    """
    with pytest.raises(EasyFillError) as exc_info:
        adapt_source_file("blank.txt", "text/plain", b"  \n\t ", include_multimodal=False)
    _assert_file_error(exc_info, CODE_FILE_UNREADABLE, "blank.txt")


# ---- 负向架构断言：无持久化/检索/网络路径 ---------------------------------------


def test_adaptation_sources_have_no_persistence_or_retrieval_paths() -> None:
    """源码扫描：不得出现任何持久化写、检索或外呼代码路径。

    覆盖 backend-structure §4 Adaptation 层"禁止生成 Fact/Embedding/索引、
    跨任务缓存、按相关性裁剪"的负向保证：模块内不存在对应实现入口。
    """
    forbidden_substrings = (
        "sqlalchemy",
        "sqlite3",
        "src.persistence",
        "session.add",
        ".commit(",
        "create_engine",
        "langgraph",
        "langchain",
        "redis",
        "open(",
        ".write(",
        "os.remove",
        "shutil",
        "requests",
        "httpx",
        "dashscope",
        "boto3",
        "INSERT INTO",
    )
    for source_path in ADAPTATION_SOURCE_FILES:
        source_text = source_path.read_text("utf-8")
        for pattern in forbidden_substrings:
            assert pattern not in source_text, (
                f"{source_path.name} 含被禁止的代码路径标记：{pattern}"
            )


def test_adaptation_src_imports_are_restricted() -> None:
    """对 src 包的依赖白名单：仅允许 errors 与包内 completeness/embedded_images/pdf_pages。

    adaptation 不 import persistence/providers/workflows/api（分层约束），
    保证本层不可能触发任何持久化写路径；embedded_images 与 pdf_pages 是
    2026-09 多模态批次纳入的包内提取器/渲染器（markitdown_adapter 是其
    唯一编排点）。
    """
    allowed = {
        "src.errors",
        "src.agent.adaptation.completeness",
        "src.agent.adaptation.embedded_images",
        "src.agent.adaptation.pdf_pages",
    }
    import_pattern = re.compile(r"^\s*(?:from|import)\s+(src\.[\w.]*)", re.MULTILINE)
    for source_path in ADAPTATION_SOURCE_FILES:
        for match in import_pattern.finditer(source_path.read_text("utf-8")):
            assert match.group(1) in allowed, (
                f"{source_path.name} 引入了白名单外的 src 依赖：{match.group(1)}"
            )


def test_module_docstring_declares_negative_guarantee() -> None:
    """docstring 显式声明负向保证（任务清单第 3 条的存档要求）。"""
    module_doc = adapter_module.__doc__ or ""
    assert module_doc != ""
    for keyword in ("DocumentUnit", "Fact", "Embedding", "不产生", "持久化"):
        assert keyword in module_doc, f"模块 docstring 缺少负向保证声明：{keyword}"
