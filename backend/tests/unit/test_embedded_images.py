"""embedded_images 提取器单元测试（计划步骤 2 验收）。

测试夹具全部用 python-docx / openpyxl + pillow 现场在内存生成 docx/xlsx
（夹具生成依赖均由 requirements.txt 声明，与 tests/fixtures/golden/
generate_fixtures.py 同一口径），不依赖仓库外文件、不落盘。

python-docx 的 add_picture 只认得位图头（png/jpeg 等），无法直接嵌入
wmf/emf——不支持格式的夹具通过手工构造 OPC 媒体 Part（word/media/<名> +
image/x-wmf 等 content_type）并注入引用该 rId 的 drawing/pict XML 实现，
这恰好也是真实 Word 文档中剪贴画/矢量图的存放形态。xlsx 侧同理：openpyxl
的 add_image 不支持 wmf、也无法写出裁剪掉的 OPC 部件，这类非法/降级形态
夹具通过 zip 级手术（替换 drawing/rels/[Content_Types] 条目、注入媒体、
删条目）构造，与被测提取器 zip 级解析的口径互为镜像。

覆盖分组：
1. docx 成功路径：单图 png（字节与 MIME 正确）、多图 png+jpeg 混合的文档序
   （含同一媒体重复引用、锚定 anchor、旧式 VML pict 三种承载形态）；
2. docx 跳过路径：不支持格式（wmf/emf）含原因、超单图大小上限（monkeypatch
   常量）、超单文档数量上限截断标注、悬空 rId 引用；
3. docx 防御路径：无图 docx 返回空、损坏字节流返回空（不抛错）；
4. xlsx 成功路径：单图 png（字节/MIME/工作表归属/锚点）、多工作表按声明序
   归属、同一媒体多锚点引用按出现次数产出；
5. xlsx 跳过路径：wmf 注入跳过含原因且归属保留、悬空 rId、超单图大小、
   超单文档数量（护栏常量复用，monkeypatch 生效）；
6. xlsx 归属降级：drawing 关系部件丢失与孤儿媒体均降级为工作簿级产出
   （字节与顺序不受影响，不抛错）；无图/损坏 xlsx 返回空；
7. 契约锁定：护栏常量取值与计划一致；模块不 import 工作流/Provider/Flask
   与任何 src 内模块（纯提取器，无持久层）。
"""

import io
import re
import zipfile
from pathlib import Path

from docx import Document
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.opc.packuri import PackURI
from docx.opc.part import Part
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls, qn
from openpyxl import Workbook
from openpyxl.drawing.image import Image as OpenpyxlImage
from PIL import Image

import src.agent.adaptation.embedded_images as embedded_images_module
from src.agent.adaptation.embedded_images import (
    MAX_EMBEDDED_IMAGE_BYTES,
    MAX_EMBEDDED_IMAGES_PER_DOC,
    SUPPORTED_IMAGE_MIME_TYPES,
    EmbeddedImageExtraction,
    extract_embedded_images,
    extract_xlsx_embedded_images,
)

# VML 命名空间不在 python-docx nsmap 内，字面展开（与被测模块同一常量口径）
_VML_NS_DECL = 'xmlns:v="urn:schemas-microsoft-com:vml"'

# 仿真矢量图字节：带真实文件头魔数（提取器只看 content_type，不解析内容，
# 但保持夹具与真实文件形态一致）
WMF_BYTES = b"\xd7\xcd\xc6\x9a\x00\x00" + b"fake-wmf-payload" * 4
EMF_BYTES = b"\x01\x00\x00\x00" + b"fake-emf-payload" * 4

# 被测模块源码路径（负向架构断言的扫描对象）
EXTRACTOR_SOURCE = (
    Path(__file__).resolve().parents[2] / "src" / "agent" / "adaptation" / "embedded_images.py"
)


# ---- 夹具构造：现场生成 docx 字节流 ---------------------------------------------


def _png_bytes(color: tuple[int, int, int]) -> bytes:
    """生成 8x8 纯色 PNG（确定性、无元数据）。"""
    buffer = io.BytesIO()
    Image.new("RGB", (8, 8), color=color).save(buffer, format="PNG")
    return buffer.getvalue()


def _jpeg_bytes(color: tuple[int, int, int]) -> bytes:
    """生成 8x8 纯色 JPEG（与 PNG 区分扩展名与 MIME 分派）。"""
    buffer = io.BytesIO()
    Image.new("RGB", (8, 8), color=color).save(buffer, format="JPEG")
    return buffer.getvalue()


def _save_docx(document: Document) -> bytes:
    """把内存文档序列化为 docx 字节流（模拟上传到服务器的原始文件）。"""
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _append_inline_drawing(document: Document, rid: str) -> None:
    """在正文末尾追加一段，含引用指定 rId 的内联（wp:inline）drawing XML。"""
    drawing_xml = (
        f"<w:drawing {nsdecls('w', 'wp', 'a', 'pic', 'r')}>"
        '<wp:inline distT="0" distB="0" distL="0" distR="0">'
        '<wp:extent cx="9525" cy="9525"/><wp:docPr id="101" name="inline-fixture"/>'
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        "<pic:pic><pic:nvPicPr>"
        '<pic:cNvPr id="101" name="inline-fixture"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="{rid}"/></pic:blipFill>'
        '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
        "</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>"
    )
    document.add_paragraph().add_run()._r.append(parse_xml(drawing_xml))


def _append_anchor_drawing(document: Document, rid: str) -> None:
    """在正文末尾追加一段，含引用指定 rId 的锚定（wp:anchor）drawing XML。

    锚定图（浮动图/衬于文字下方）与内联图同属 w:drawing，必须同样被提取。
    """
    anchor_xml = (
        f"<w:drawing {nsdecls('w', 'wp', 'a', 'pic', 'r')}>"
        '<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1"'
        ' behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">'
        '<wp:simplePos x="0" y="0"/>'
        '<wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>'
        '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>'
        '<wp:extent cx="9525" cy="9525"/><wp:docPr id="102" name="anchor-fixture"/>'
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        "<pic:pic><pic:nvPicPr>"
        '<pic:cNvPr id="102" name="anchor-fixture"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="{rid}"/></pic:blipFill>'
        '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
        "</pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing>"
    )
    document.add_paragraph().add_run()._r.append(parse_xml(anchor_xml))


def _append_vml_pict(document: Document, rid: str) -> None:
    """在正文末尾追加一段，含引用指定 rId 的旧式 VML（w:pict/v:imagedata）。"""
    pict_xml = (
        f"<w:pict {nsdecls('w', 'r')} {_VML_NS_DECL}>"
        '<v:shape id="vml-fixture" style="width:10pt;height:10pt">'
        f'<v:imagedata r:id="{rid}"/>'
        "</v:shape></w:pict>"
    )
    document.add_paragraph().add_run()._r.append(parse_xml(pict_xml))


def _add_media_part(document: Document, media_name: str, content_type: str, blob: bytes) -> str:
    """手工注册一个 word/media 媒体 Part 并挂到文档关系，返回 rId。

    python-docx 的 add_picture 只认位图头，wmf/emf 等矢量格式必须走该路径
    注入——与真实 Word 文档里这类媒体的 OPC 存放形态一致。
    """
    part = Part(
        PackURI(f"/word/media/{media_name}"),
        content_type,
        blob=blob,
        package=document.part.package,
    )
    return document.part.relate_to(part, RT.IMAGE)


def _body_image_rids(document: Document) -> list[str]:
    """按文档序取正文既有 drawing 的 blip rId（用于复用 add_picture 的图）。"""
    rids: list[str] = []
    for blip in document.element.body.iter(qn("a:blip")):
        rid = blip.get(qn("r:embed"))
        if rid:
            rids.append(rid)
    return rids


# ---- 成功路径：提取与文档序 -----------------------------------------------------


def test_single_png_is_extracted_with_bytes_and_mime() -> None:
    """单图 png：字节与 MIME 原样提取，file_name 是 word/media/ 下的媒体名。"""
    png = _png_bytes((255, 0, 0))
    document = Document()
    document.add_paragraph("只有一张 png 的文档")
    document.add_picture(io.BytesIO(png))

    result = extract_embedded_images(_save_docx(document))

    assert isinstance(result, EmbeddedImageExtraction)
    assert len(result.extracted) == 1
    assert result.skipped == ()
    image = result.extracted[0]
    assert image.data == png
    assert image.mime_type == "image/png"
    # python-docx 命名位图媒体为 image<N>.<ext>，只断言形态不锁序号
    assert image.file_name.startswith("image")
    assert image.file_name.endswith(".png")


def test_mixed_images_follow_document_order_across_reference_kinds() -> None:
    """png+jpeg 混合：文档序正确，且内联/锚定/VML 三种引用形态全覆盖。

    构造的正文顺序：png（内联）→ jpeg（内联）→ jpeg（内联复用同一媒体）
    → png（锚定）→ jpeg（VML pict）。若实现误按 rels 表序遍历，将无法得到
    该交错顺序，也无法覆盖重复引用的出现次数。
    """
    png = _png_bytes((255, 0, 0))
    jpeg = _jpeg_bytes((0, 128, 255))
    document = Document()
    document.add_paragraph("第一段")
    document.add_picture(io.BytesIO(png))
    document.add_paragraph("第二段")
    document.add_picture(io.BytesIO(jpeg))
    document.add_paragraph("第三段")

    png_rid, jpeg_rid = _body_image_rids(document)
    _append_inline_drawing(document, jpeg_rid)  # 第四段：jpeg 第二次出现
    document.add_paragraph("第五段")
    _append_anchor_drawing(document, png_rid)  # 第六段：png 锚定出现
    document.add_paragraph("第七段")
    _append_vml_pict(document, jpeg_rid)  # 第八段：jpeg VML 出现

    result = extract_embedded_images(_save_docx(document))

    assert result.skipped == ()
    extracted = result.extracted
    assert len(extracted) == 5
    # 文档序：png、jpeg、jpeg、png、jpeg（mime 与字节逐一核对）
    assert [image.mime_type for image in extracted] == [
        "image/png",
        "image/jpeg",
        "image/jpeg",
        "image/png",
        "image/jpeg",
    ]
    assert [image.data for image in extracted] == [png, jpeg, jpeg, png, jpeg]
    # occurrences 混合序列与 extracted 同序同长（无跳过项时两者一致）
    assert len(result.occurrences) == len(extracted)


# ---- 跳过路径：格式/大小/数量护栏（保留占位、如实标注、不抛错） ------------------


def test_unsupported_wmf_and_emf_media_are_skipped_with_reason() -> None:
    """wmf/emf 媒体：不进提取结果，跳过项含媒体名与"格式不支持"原因。"""
    document = Document()
    document.add_paragraph("正文带一张位图与两张矢量图")
    document.add_picture(io.BytesIO(_png_bytes((0, 255, 0))))

    wmf_rid = _add_media_part(document, "clipart1.wmf", "image/x-wmf", WMF_BYTES)
    _append_inline_drawing(document, wmf_rid)
    emf_rid = _add_media_part(document, "vector2.emf", "image/x-emf", EMF_BYTES)
    _append_anchor_drawing(document, emf_rid)

    result = extract_embedded_images(_save_docx(document))

    # 位图正常提取，矢量图按文档序进入跳过项并携带原因
    assert len(result.extracted) == 1
    assert result.extracted[0].mime_type == "image/png"
    assert [item.file_name for item in result.skipped] == ["clipart1.wmf", "vector2.emf"]
    for item, content_type in zip(result.skipped, ("image/x-wmf", "image/x-emf"), strict=True):
        assert "格式不支持" in item.reason
        assert content_type in item.reason
    # 跳过项也按文档序进入 occurrences（png 在前、两张矢量图在后）
    assert len(result.occurrences) == 3


def test_oversized_image_is_skipped_by_byte_guardrail(monkeypatch) -> None:
    """超大小：monkeypatch 单图上限为极小值后，正常 png 也进跳过项不抛错。"""
    document = Document()
    document.add_paragraph("单张大图文档")
    document.add_picture(io.BytesIO(_png_bytes((9, 9, 9))))

    monkeypatch.setattr(embedded_images_module, "MAX_EMBEDDED_IMAGE_BYTES", 8)
    result = extract_embedded_images(_save_docx(document))

    assert result.extracted == ()
    assert len(result.skipped) == 1
    skipped = result.skipped[0]
    assert skipped.file_name.endswith(".png")
    assert "超过单图上限" in skipped.reason
    # 原因里如实写出实际大小与生效上限（诚实标注）
    assert "8 字节" in skipped.reason


def test_per_document_count_limit_truncates_with_reason(monkeypatch) -> None:
    """超数量：monkeypatch 单文档上限为 2，第三张起逐张标注、前两张不受影响。"""
    document = Document()
    document.add_paragraph("三张 png 的文档")
    for color in ((255, 0, 0), (0, 255, 0), (0, 0, 255)):
        document.add_picture(io.BytesIO(_png_bytes(color)))

    monkeypatch.setattr(embedded_images_module, "MAX_EMBEDDED_IMAGES_PER_DOC", 2)
    result = extract_embedded_images(_save_docx(document))

    # 文档序前两张提取成功，第三张进跳过项并说明数量上限
    assert len(result.extracted) == 2
    assert all(image.mime_type == "image/png" for image in result.extracted)
    assert len(result.skipped) == 1
    assert "超过单文档嵌入图数量上限" in result.skipped[0].reason
    assert "2 张" in result.skipped[0].reason
    assert len(result.occurrences) == 3


def test_dangling_reference_is_skipped_with_rid_identifier() -> None:
    """悬空 rId（rels 无对应媒体 part）：不抛错，以 rId 为定位进跳过项。"""
    document = Document()
    document.add_paragraph("引用已被裁剪的图片")
    _append_inline_drawing(document, "rId999")

    result = extract_embedded_images(_save_docx(document))

    assert result.extracted == ()
    assert len(result.skipped) == 1
    assert result.skipped[0].file_name == "rId999"
    assert "无法解析" in result.skipped[0].reason


# ---- 防御路径：空与损坏输入 -----------------------------------------------------


def test_document_without_images_returns_empty_extraction() -> None:
    """无图 docx：occurrences/extracted/skipped 全空（下游免判空、零占位）。"""
    document = Document()
    document.add_heading("纯文本文档", level=1)
    document.add_paragraph("没有任何嵌入图片的正文段落。")

    result = extract_embedded_images(_save_docx(document))

    assert result.occurrences == ()
    assert result.extracted == ()
    assert result.skipped == ()


def test_corrupt_stream_returns_empty_extraction_without_raising() -> None:
    """损坏字节流（非 zip）：返回空结果不抛错——主转换链路会先归一失败。"""
    result = extract_embedded_images(b"not-a-zip-archive-at-all" * 8)

    assert isinstance(result, EmbeddedImageExtraction)
    assert result.occurrences == ()
    assert result.extracted == ()
    assert result.skipped == ()


# ---- xlsx 夹具构造：openpyxl 现场生成 + zip 级手术注入 -----------------------------


def _xlsx_with_images(sheet_specs: list[tuple[str, list[tuple[bytes, str]]]]) -> bytes:
    """用 openpyxl 现场生成带图 xlsx 字节流。

    sheet_specs 每项为（工作表名，[(图片字节, 锚定单元格), …]）；图片写入
    顺序即 openpyxl 的 drawing 锚声明顺序，工作表顺序即 workbook 声明序。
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


def _injected_anchor_xml(embed_rid: str, column: int, row: int) -> str:
    """构造注入用的 twoCellAnchor 片段（引用指定 rId，锚定给定 0 基行列）。

    openpyxl 的 drawing 根元素只声明默认命名空间、不声明 xdr:/a:/r: 前缀，
    字符串拼接注入必须在片段根上自声明全部命名空间，否则 XML 解析即失败。
    """
    return (
        "<xdr:twoCellAnchor"
        ' xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"'
        ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
        ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f"<xdr:from><xdr:col>{column}</xdr:col><xdr:colOff>0</xdr:colOff>"
        f"<xdr:row>{row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>"
        f"<xdr:to><xdr:col>{column + 2}</xdr:col><xdr:colOff>0</xdr:colOff>"
        f"<xdr:row>{row + 2}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>"
        '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="901" name="injected-fixture"/>'
        "<xdr:cNvPicPr/></xdr:nvPicPr>"
        f'<xdr:blipFill><a:blip r:embed="{embed_rid}"/></xdr:blipFill>'
        '<xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>'
        "</xdr:pic><xdr:clientData/></xdr:twoCellAnchor>"
    )


def _rebuild_zip(
    source: bytes,
    replacements: dict[str, tuple[str, str]] | None = None,
    additions: dict[str, bytes] | None = None,
    drops: tuple[str, ...] = (),
) -> bytes:
    """以源 xlsx 为基础重打包 zip：条目文本替换、注入新条目、删除条目。

    wmf 媒体注入、悬空引用、归属链裁剪等非法/降级形态均由该手术完成——
    openpyxl 写不出这些形态（与 docx 测试手工构造 OPC Part 同一思路）。
    """
    entries: dict[str, bytes] = {}
    with zipfile.ZipFile(io.BytesIO(source)) as archive:
        for name in archive.namelist():
            if name not in drops:
                entries[name] = archive.read(name)
    for name, (old_text, new_text) in (replacements or {}).items():
        decoded = entries[name].decode("utf-8")
        assert old_text in decoded, f"夹具替换失败：{name} 中找不到目标片段"
        entries[name] = decoded.replace(old_text, new_text, 1).encode("utf-8")
    entries.update(additions or {})

    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as target:
        for name, payload in entries.items():
            target.writestr(name, payload)
    return output.getvalue()


# ---- xlsx 成功路径：字节/工作表归属/锚点/顺序 --------------------------------------


def test_xlsx_single_png_is_extracted_with_sheet_and_anchor() -> None:
    """单图 png：字节与 MIME 正确，归属到工作表名与锚定单元格（B2）。"""
    png = _png_bytes((255, 0, 0))
    xlsx = _xlsx_with_images([("数据表", [(png, "B2")])])

    result = extract_xlsx_embedded_images(xlsx)

    assert isinstance(result, EmbeddedImageExtraction)
    assert result.skipped == ()
    assert len(result.extracted) == 1
    image = result.extracted[0]
    assert image.data == png
    assert image.mime_type == "image/png"
    # openpyxl 命名媒体为 image<N>.<ext>，只断言形态不锁序号
    assert image.file_name.startswith("image")
    assert image.file_name.endswith(".png")
    assert image.sheet_name == "数据表"
    assert image.anchor == "B2"


def test_xlsx_multi_sheet_images_are_attributed_in_sheet_order() -> None:
    """多工作表：按 workbook 声明序产出，每张图的 sheet 归属、锚点、字节逐一正确。"""
    png_red = _png_bytes((255, 0, 0))
    jpeg_blue = _jpeg_bytes((0, 128, 255))
    png_green = _png_bytes((0, 255, 0))
    xlsx = _xlsx_with_images(
        [
            ("数据表", [(png_red, "B2"), (jpeg_blue, "C5")]),
            ("证书页", [(png_green, "A1")]),
        ]
    )

    result = extract_xlsx_embedded_images(xlsx)

    assert result.skipped == ()
    extracted = result.extracted
    assert len(extracted) == 3
    # 顺序 = 工作表声明序 × 同表内 drawing 锚声明序
    assert [image.sheet_name for image in extracted] == ["数据表", "数据表", "证书页"]
    assert [image.anchor for image in extracted] == ["B2", "C5", "A1"]
    assert [image.mime_type for image in extracted] == ["image/png", "image/jpeg", "image/png"]
    assert [image.data for image in extracted] == [png_red, jpeg_blue, png_green]


def test_xlsx_same_media_referenced_twice_produces_two_occurrences() -> None:
    """同一媒体被两个锚点引用：按出现次数产出两次（与 docx 口径一致），锚点各自携带。"""
    png = _png_bytes((255, 0, 0))
    xlsx = _xlsx_with_images([("数据表", [(png, "B2")])])
    # openpyxl 把首图固定映射为 drawing 关系 rId1：追加引用 rId1 的第二个锚即重复引用
    duplicated = _rebuild_zip(
        xlsx,
        replacements={
            "xl/drawings/drawing1.xml": ("</wsDr>", _injected_anchor_xml("rId1", 8, 8) + "</wsDr>"),
        },
    )

    result = extract_xlsx_embedded_images(duplicated)

    assert result.skipped == ()
    extracted = result.extracted
    assert len(extracted) == 2
    assert [image.data for image in extracted] == [png, png]
    assert [image.anchor for image in extracted] == ["B2", "I9"]
    assert all(image.sheet_name == "数据表" for image in extracted)


# ---- xlsx 跳过路径：格式/悬空/护栏（保留占位、如实标注、不抛错） --------------------


def test_xlsx_wmf_media_is_skipped_with_reason_in_drawing_order() -> None:
    """wmf 媒体（手工注入媒体 part + 关系 + 锚引用）：进跳过项带原因，归属保留。"""
    png = _png_bytes((0, 255, 0))
    xlsx = _xlsx_with_images([("数据表", [(png, "B2")])])
    injected = _rebuild_zip(
        xlsx,
        replacements={
            # 锚声明在既有 png 之后：跳过项按 drawing 声明序落在 png 之后
            "xl/drawings/drawing1.xml": (
                "</wsDr>",
                _injected_anchor_xml("rIdWmf", 4, 4) + "</wsDr>",
            ),
            "xl/drawings/_rels/drawing1.xml.rels": (
                "</Relationships>",
                '<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006'
                '/relationships/image" Target="/xl/media/clipart1.wmf" Id="rIdWmf"/>'
                "</Relationships>",
            ),
            "[Content_Types].xml": (
                "</Types>",
                '<Default Extension="wmf" ContentType="image/x-wmf"/></Types>',
            ),
        },
        additions={"xl/media/clipart1.wmf": WMF_BYTES},
    )

    result = extract_xlsx_embedded_images(injected)

    assert len(result.extracted) == 1
    assert result.extracted[0].data == png
    assert len(result.skipped) == 1
    skipped = result.skipped[0]
    assert skipped.file_name == "clipart1.wmf"
    assert "格式不支持" in skipped.reason
    assert "image/x-wmf" in skipped.reason
    # 跳过项同样携带工作表归属与锚点（供适配层把"未附上"占位落到对应工作表）
    assert skipped.sheet_name == "数据表"
    assert skipped.anchor == "E5"
    assert len(result.occurrences) == 2


def test_xlsx_dangling_reference_is_skipped_with_rid_identifier() -> None:
    """悬空 rId（drawing 引用了 rels 中不存在的关系）：以 rId 为定位进跳过项。"""
    png = _png_bytes((255, 0, 0))
    xlsx = _xlsx_with_images([("数据表", [(png, "B2")])])
    injected = _rebuild_zip(
        xlsx,
        replacements={
            "xl/drawings/drawing1.xml": (
                "</wsDr>",
                _injected_anchor_xml("rId999", 2, 2) + "</wsDr>",
            ),
        },
    )

    result = extract_xlsx_embedded_images(injected)

    # 正常 png 不受悬空引用影响，悬空出现按声明序进跳过项
    assert len(result.extracted) == 1
    assert len(result.skipped) == 1
    assert result.skipped[0].file_name == "rId999"
    assert "无法解析" in result.skipped[0].reason
    assert result.skipped[0].sheet_name == "数据表"


def test_xlsx_oversized_image_is_skipped_by_byte_guardrail(monkeypatch) -> None:
    """xlsx 超大小：monkeypatch 单图上限为极小值后，正常 png 也进跳过项不抛错。"""
    png = _png_bytes((9, 9, 9))
    xlsx = _xlsx_with_images([("数据表", [(png, "B2")])])

    monkeypatch.setattr(embedded_images_module, "MAX_EMBEDDED_IMAGE_BYTES", 8)
    result = extract_xlsx_embedded_images(xlsx)

    assert result.extracted == ()
    assert len(result.skipped) == 1
    skipped = result.skipped[0]
    assert skipped.file_name.endswith(".png")
    assert "超过单图上限" in skipped.reason
    # 原因里如实写出实际生效上限（诚实标注）
    assert "8 字节" in skipped.reason


def test_xlsx_per_document_count_limit_truncates_with_reason(monkeypatch) -> None:
    """xlsx 超数量：monkeypatch 单文档上限为 2，第三张起逐张标注、前两张不受影响。"""
    png_a = _png_bytes((255, 0, 0))
    png_b = _png_bytes((0, 255, 0))
    png_c = _png_bytes((0, 0, 255))
    xlsx = _xlsx_with_images([("数据表", [(png_a, "B2"), (png_b, "C3"), (png_c, "D4")])])

    monkeypatch.setattr(embedded_images_module, "MAX_EMBEDDED_IMAGES_PER_DOC", 2)
    result = extract_xlsx_embedded_images(xlsx)

    assert len(result.extracted) == 2
    assert [image.data for image in result.extracted] == [png_a, png_b]
    assert len(result.skipped) == 1
    assert "超过单文档嵌入图数量上限" in result.skipped[0].reason
    assert "2 张" in result.skipped[0].reason
    assert len(result.occurrences) == 3


# ---- xlsx 归属降级：工作簿级产出（字节与顺序不受影响，不抛错不阻断） ----------------


def test_xlsx_sheet_relationship_loss_degrades_to_workbook_level() -> None:
    """归属链断裂（删掉 sheet 的 drawing 关系部件）：媒体仍产出，归属缺省不抛错。"""
    png = _png_bytes((255, 0, 0))
    xlsx = _xlsx_with_images([("数据表", [(png, "B2")])])

    broken = _rebuild_zip(xlsx, drops=("xl/worksheets/_rels/sheet1.xml.rels",))
    result = extract_xlsx_embedded_images(broken)

    assert result.skipped == ()
    assert len(result.extracted) == 1
    image = result.extracted[0]
    assert image.data == png  # 字节不变
    assert image.mime_type == "image/png"
    assert image.sheet_name is None  # 工作簿级降级：不写 sheet 名
    assert image.anchor is None


def test_xlsx_orphan_media_without_drawing_reference_is_emitted_workbook_level() -> None:
    """未被任何 drawing 引用的媒体（孤儿 part 注入）：尾部按工作簿级产出。"""
    png = _png_bytes((255, 0, 0))
    orphan_png = _png_bytes((0, 0, 255))
    xlsx = _xlsx_with_images([("数据表", [(png, "B2")])])
    # openpyxl 已为 png 声明 Default 扩展名，注入第二个 png 媒体无需动 content types
    injected = _rebuild_zip(xlsx, additions={"xl/media/image9.png": orphan_png})

    result = extract_xlsx_embedded_images(injected)

    assert result.skipped == ()
    assert len(result.extracted) == 2
    # 有归属的在前（drawing 声明序），孤儿媒体在尾（工作簿级，归属缺省）
    attributed, orphan = result.extracted
    assert attributed.sheet_name == "数据表"
    assert attributed.data == png
    assert orphan.data == orphan_png
    assert orphan.sheet_name is None
    assert orphan.anchor is None


# ---- xlsx 防御路径：空与损坏输入 ---------------------------------------------------


def test_xlsx_without_images_returns_empty_extraction() -> None:
    """无图 xlsx：occurrences/extracted/skipped 全空（下游免判空、零占位）。"""
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "数据表"
    worksheet["A1"] = "只有表格没有图"
    buffer = io.BytesIO()
    workbook.save(buffer)

    result = extract_xlsx_embedded_images(buffer.getvalue())

    assert result.occurrences == ()
    assert result.extracted == ()
    assert result.skipped == ()


def test_xlsx_corrupt_stream_returns_empty_extraction_without_raising() -> None:
    """损坏字节流（非 zip）：返回空结果不抛错——主转换链路会先归一失败。"""
    result = extract_xlsx_embedded_images(b"not-a-zip-archive-at-all" * 8)

    assert isinstance(result, EmbeddedImageExtraction)
    assert result.occurrences == ()
    assert result.extracted == ()
    assert result.skipped == ()


# ---- 契约锁定与负向架构断言 -----------------------------------------------------


def test_guardrail_constants_match_plan_contract() -> None:
    """护栏常量是唯一来源，取值与计划冻结口径一致（单图 7MB、单文档 9 张）。"""
    assert MAX_EMBEDDED_IMAGE_BYTES == 7_000_000
    assert MAX_EMBEDDED_IMAGES_PER_DOC == 9
    assert SUPPORTED_IMAGE_MIME_TYPES == frozenset({"image/png", "image/jpeg"})


def test_extractor_module_is_pure_without_src_or_forbidden_imports() -> None:
    """源码扫描：不 import 工作流/Provider/Flask 与任何 src 内模块，无持久化路径。

    提取器必须保持纯函数形态（仅 python-docx + 标准库），架构上即不可能
    触发持久化写或跨层依赖。
    """
    source_text = EXTRACTOR_SOURCE.read_text("utf-8")

    # 对 src 包零依赖（分层约束：adaptation 内互调只能经 markitdown_adapter 调本模块）
    import_pattern = re.compile(r"^\s*(?:from|import)\s+(src\.[\w.]*)", re.MULTILINE)
    assert import_pattern.search(source_text) is None, "提取器不得 import 任何 src 内模块"

    forbidden_markers = (
        "sqlalchemy",
        "langgraph",
        "flask",
        "requests",
        "httpx",
        "dashscope",
        "open(",
    )
    for forbidden in forbidden_markers:
        assert forbidden not in source_text, f"提取器含被禁止的代码路径标记：{forbidden}"
