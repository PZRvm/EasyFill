"""docx/xlsx 内嵌图片提取器（backend-structure §4 Adaptation 层，2026-09 多模态批次）。

纯函数模块：输入 docx/xlsx 字节流，按**文档出现顺序**输出内嵌图片提取结果，
供适配层（markitdown_adapter 的 docx/xlsx 分支，本模块唯一调用方）挂载到
AdaptedFile.embedded_images 并驱动"占位符 ↔ 多模态分片"的同源命名。

为什么按文档体 XML 顺序遍历而不是遍历 rels 表：rels 的 rId 分配序与阅读
顺序无关（页眉页脚、重复引用、编辑历史都会打乱），而 MarkItDown 的图片
占位符按正文出现顺序生成，两侧对齐的唯一可靠基准是文档体 XML 中
drawing/pict 节点的先后顺序。

覆盖的引用形态（同一遍历内按文档序混合产出）：
- w:drawing（wp:inline 内联图与 wp:anchor 锚定图）：图片均由 a:blip 的
  r:embed 指向 word/media 媒体 part；
- w:pict（旧式 VML，v:imagedata 的 r:id）：老版 Word 粘贴的剪贴画常见。
同一媒体被多次引用时按出现次数重复产出——与占位符"每次出现一条"的口径
一致，数量护栏只统计真正进入提取结果的张数。

xlsx 提取【2026-09 多模态批次扩展，zip 级】：不走 openpyxl API（前置实测
`load_workbook` 读回的 `ws._images` 字节获取不可靠），只做 zip 与 XML 解析。
媒体字节取自 `xl/media/*`；归属经"xl/workbook.xml（sheet 名与 rId）→
xl/_rels/workbook.xml.rels → xl/worksheets/sheetN.xml →
xl/worksheets/_rels → xl/drawings/drawingM.xml → xl/drawings/_rels"两跳
关系链落到工作表，锚点取 drawing 锚 `xdr:from` 的行列（A1 形态）；顺序为
工作表声明序 × drawing 锚点声明序。归属链任一环缺失或媒体未被引用时，
媒体降级为"工作簿级"仍产出（sheet_name/anchor 缺省），字节与顺序不变
（计划风险表"诚实降级"口径）。

护栏（本模块是常量唯一来源，generate_output 节点与适配层从这里导入复用，
禁止在任何消费方另立副本）：
- 仅 image/png 与 image/jpeg 进入提取结果（模型视觉通道支持集）；emf/wmf/
  svg 等一律进跳过项并标注原因，供上层写"未附上"占位；
- 单图超过 MAX_EMBEDDED_IMAGE_BYTES、单文档提取数超过
  MAX_EMBEDDED_IMAGES_PER_DOC 时同样进跳过项——不抛错、不阻断其余图片，
  逐张如实标注（计划 2.3 诚实标注原则）。

防御口径：解析失败（非 zip/损坏容器）返回空结果而非抛错——调用方的
MarkItDown 主转换会先抛 FILE_UNREADABLE，这里只保证自身不放大故障。

负向保证：本模块只读字节流做内存提取，不 import 工作流/Provider/Flask，
没有任何持久化写路径；图片字节只在内存与返回值中流转，日志仅允许媒体名
与计数，禁止落图片内容。
"""

from __future__ import annotations

import io
import logging
import posixpath
import zipfile
from collections.abc import Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING
from xml.etree import ElementTree

from docx import Document
from docx.oxml.ns import qn

if TYPE_CHECKING:
    # 仅用于类型标注：避免运行期绑定 python-docx 内部模块布局
    from docx.opc.part import Part
    from docx.oxml.document import CT_Body

_logger = logging.getLogger(__name__)

# 支持进入多模态分片的图片 MIME 白名单：严格匹配 [Content_Types].xml 声明的
# content_type，不做 image/jpg 之类别名推断（声明与真实字节不符时宁可跳过）
SUPPORTED_IMAGE_MIME_TYPES: frozenset[str] = frozenset({"image/png", "image/jpeg"})

# ---- 护栏常量（唯一来源；后续 generate_output 节点导入复用，不得另立副本）----

# 单张嵌入图字节上限（7MB 口径，与顶层图片文件的多模态分片上限一致）
MAX_EMBEDDED_IMAGE_BYTES = 7_000_000

# 单文档进入多模态分片的嵌入图数量上限（超出部分保留占位并如实标注未附上）
MAX_EMBEDDED_IMAGES_PER_DOC = 9

# 单次生成请求全部图片（顶层图片 + 各文档嵌入图/渲染页图）的原图字节合计上限
# （20MB 口径：单图 7MB × 多文档多图叠加、经 base64 膨胀 4/3 后请求体可达数十
# MB，须在组装侧拦总量防撑爆 Provider 请求体）。消费方（generate_output 节点）
# 按声明序累计原图字节，累计将超上限的尾部图片不进分片，并在来源正文末尾
# 如实标注"实际未附上"——与单图/数量护栏同属"完整或不提交"的诚实口径。
MAX_TOTAL_IMAGE_BYTES = 20_000_000

# VML 的 v:imagedata 不在 python-docx 的 nsmap 中，必须用字面展开名定位
_VML_IMAGEDATA_TAG = "{urn:schemas-microsoft-com:vml}imagedata"


@dataclass(frozen=True)
class ExtractedImage:
    """成功提取、将随请求附上的嵌入图（纯内存值对象）。

    - file_name：媒体名（docx zip 内 word/media/<名>、xlsx zip 内 xl/media/
      <名>，如 image1.png），是占位符与多模态分片命名（文档名#媒体名）的共享键；
    - mime_type：图片 MIME（仅 image/png、image/jpeg）；
    - data：图片原始字节。安全口径：仅随请求栈进入 Provider 请求体，禁入
      日志/检查点/任何持久层。

    xlsx 归属信息（可选字段，docx 提取恒为缺省 None，不参与 docx 语义）：
    - sheet_name：所属工作表名；归属链断裂或媒体未被 drawing 引用时为 None，
      表示"工作簿级"（适配层占位不写 sheet 名，诚实降级）；
    - anchor：drawing 锚 `xdr:from` 的 A1 形态单元格引用（如 B2）；
      absoluteAnchor 等无 from 的锚为 None。
    """

    file_name: str
    mime_type: str
    data: bytes
    sheet_name: str | None = None
    anchor: str | None = None


@dataclass(frozen=True)
class SkippedImage:
    """未进入多模态分片的图片出现（按文档序与成功项混合记录）。

    reason 为面向模型/用户的诚实说明（格式不支持、超单图上限、超单文档
    数量上限、引用无法解析），上层据此生成"[图片k：…，未附上（原因）]"
    占位——不假装模型看得见。

    sheet_name/anchor 与 ExtractedImage 同语义的 xlsx 归属信息（跳过项占位
    也需要按工作表归属落位）；docx 提取恒为缺省 None。
    """

    file_name: str
    reason: str
    sheet_name: str | None = None
    anchor: str | None = None


# 单次图片出现的判定结果：成功提取或跳过（含原因），二者按文档序并列
ImageOccurrence = ExtractedImage | SkippedImage


@dataclass(frozen=True)
class EmbeddedImageExtraction:
    """提取汇总：occurrences 严格按文档出现顺序混合记录成功与跳过两类。

    extracted/skipped 为派生视图（各自保持文档序），适配层占位符重写以
    occurrences 的完整顺序对齐 MarkItDown 占位（对齐到较短方），分片挂载
    只消费 extracted。
    """

    occurrences: tuple[ImageOccurrence, ...] = ()

    @property
    def extracted(self) -> tuple[ExtractedImage, ...]:
        """文档序的成功提取项（进入 payload.images 的部分）。"""
        return tuple(item for item in self.occurrences if isinstance(item, ExtractedImage))

    @property
    def skipped(self) -> tuple[SkippedImage, ...]:
        """文档序的跳过项（供占位符标注"未附上"与原因）。"""
        return tuple(item for item in self.occurrences if isinstance(item, SkippedImage))


def extract_embedded_images(docx_bytes: bytes) -> EmbeddedImageExtraction:
    """从 docx 字节流按文档序提取内嵌图片（本模块对外唯一入口）。

    逐出现判定（顺序即文档体 XML 顺序）：
    1. 引用无法解析（悬空 rId，rels 中无对应媒体 part）→ 跳过项；
    2. content_type 不在 SUPPORTED_IMAGE_MIME_TYPES → 跳过项（格式不支持）；
    3. 字节数超过 MAX_EMBEDDED_IMAGE_BYTES → 跳过项（超单图上限）；
    4. 已提取张数达到 MAX_EMBEDDED_IMAGES_PER_DOC → 跳过项（超单文档上限）；
    5. 其余产出 ExtractedImage（file_name 取 word/media/ 下的媒体名）。

    解析失败返回空结果（不抛错）：主转换链路会先归一 FILE_UNREADABLE，
    本函数对损坏输入保持防御性静默。不读文件系统、不落任何持久层。
    """
    try:
        document = Document(io.BytesIO(docx_bytes))
    except Exception as exc:
        # 非 zip/损坏容器/缺主文档部件等：python-docx 抛包加载异常，此处只记
        # 异常类型名（异常原文可能含内部细节，不进常规日志），返回空结果
        _logger.debug("docx 打开失败，嵌入图提取返回空：error_type=%s", type(exc).__name__)
        return EmbeddedImageExtraction()

    occurrences: list[ImageOccurrence] = []
    attached_count = 0
    for rid in _iter_image_reference_ids(document.element.body):
        occurrence = _classify_occurrence(document.part.related_parts.get(rid), rid, attached_count)
        occurrences.append(occurrence)
        if isinstance(occurrence, ExtractedImage):
            attached_count += 1

    _logger.debug(
        "docx 嵌入图提取完成：occurrences=%d attached=%d skipped=%d",
        len(occurrences),
        attached_count,
        len(occurrences) - attached_count,
    )
    return EmbeddedImageExtraction(occurrences=tuple(occurrences))


def _iter_image_reference_ids(body: CT_Body) -> Iterator[str]:
    """按文档体 XML 顺序产出图片关系 ID（drawing 内联/锚定 + VML pict）。

    同一 drawing 内多个 a:blip（组合图形）会逐个产出；无 blip/imagedata 的
    drawing（图表、形状等非位图内容）自然跳过。只在文档体内遍历，页眉页脚
    是独立部件，不在本提取器的职责范围。
    """
    for element in body.iter():
        if element.tag == qn("w:drawing"):
            # inline 与 anchor 两种承载形态的图片都由 a:blip 的 r:embed 指向
            # 媒体 part（r:link 是外部链接图，无内嵌字节，不产出）
            for blip in element.iter(qn("a:blip")):
                rid = blip.get(qn("r:embed"))
                if rid:
                    yield rid
        elif element.tag == qn("w:pict"):
            # 旧式 VML 图片：v:imagedata 的 r:id 指向同一批 word/media 部件
            for imagedata in element.iter(_VML_IMAGEDATA_TAG):
                rid = imagedata.get(qn("r:id"))
                if rid:
                    yield rid


def _classify_occurrence(part: Part | None, rid: str, attached_count: int) -> ImageOccurrence:
    """对单次图片出现做四道护栏判定，返回成功项或带原因的跳过项。

    判定顺序：引用可解析 → 格式支持 → 单图大小 → 单文档数量。前序失败不
    影响后续出现（不抛错、不阻断），每张图独立如实标注。
    """
    # 1. 悬空引用：rels 中查不到媒体 part（文档被裁剪/手工编辑的常见残留），
    #    此时只有 rId 可作定位标识
    if part is None:
        return SkippedImage(file_name=rid, reason=f"图片引用无法解析（{rid}）")

    file_name = str(part.partname).rsplit("/", 1)[-1]
    content_type = part.content_type or ""
    data = part.blob

    # 2. 格式白名单：emf/wmf/svg 等模型视觉通道不支持的媒体进跳过项
    if content_type not in SUPPORTED_IMAGE_MIME_TYPES:
        described = content_type or "未知类型"
        return SkippedImage(
            file_name=file_name,
            reason=f"格式不支持（{described}），仅支持 PNG/JPEG",
        )

    # 3. 单图大小护栏：超限图不进请求体（防撑爆多模态载荷），保留占位
    if len(data) > MAX_EMBEDDED_IMAGE_BYTES:
        return SkippedImage(
            file_name=file_name,
            reason=f"图片大小超过单图上限（{len(data)} 字节 > {MAX_EMBEDDED_IMAGE_BYTES} 字节）",
        )

    # 4. 单文档数量护栏：达到上限后的图片逐张标注"超出数量上限未附上"
    if attached_count >= MAX_EMBEDDED_IMAGES_PER_DOC:
        return SkippedImage(
            file_name=file_name,
            reason=f"超过单文档嵌入图数量上限（{MAX_EMBEDDED_IMAGES_PER_DOC} 张）",
        )

    return ExtractedImage(file_name=file_name, mime_type=content_type, data=data)


# =====================================================================================
# xlsx 提取（zip 级）：xl/media 字节 + drawing 两跳归属链
# =====================================================================================

# xlsx OPC 部件的 XML 命名空间（ElementTree 按展开名匹配，与序列化前缀写法无关）
_MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_OFFICE_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PACKAGE_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_SPREADSHEET_DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
_DRAWINGML_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
_CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types"


def _expanded(namespace: str, local_name: str) -> str:
    """生成 ElementTree 的展开名 `{namespace}local`（跨序列化前缀写法稳定匹配）。"""
    return f"{{{namespace}}}{local_name}"


# OPC 关系类型按完整 URI 匹配：同一 rels 部件内 Id 唯一，但仍按类型过滤，
# 防止异常文件把样式/主题等关系误当工作表或图片关系消费
_REL_TYPE_WORKSHEET = f"{_OFFICE_REL_NS}/worksheet"
_REL_TYPE_DRAWING = f"{_OFFICE_REL_NS}/drawing"
_REL_TYPE_IMAGE = f"{_OFFICE_REL_NS}/image"

# 元素展开名常量：workbook 的 <sheet>（name + r:id）、工作表的 <drawing>（r:id）、
# drawing 锚点容器（twoCellAnchor/oneCellAnchor/absoluteAnchor）与 a:blip（r:embed）
_SHEET_TAG = _expanded(_MAIN_NS, "sheet")
_SHEET_DRAWING_TAG = _expanded(_MAIN_NS, "drawing")
_REL_ID_ATTR = _expanded(_OFFICE_REL_NS, "id")
_ANCHOR_TAGS = frozenset(
    {
        _expanded(_SPREADSHEET_DRAWING_NS, "twoCellAnchor"),
        _expanded(_SPREADSHEET_DRAWING_NS, "oneCellAnchor"),
        _expanded(_SPREADSHEET_DRAWING_NS, "absoluteAnchor"),
    }
)
_ANCHOR_FROM_TAG = _expanded(_SPREADSHEET_DRAWING_NS, "from")
_ANCHOR_COL_TAG = _expanded(_SPREADSHEET_DRAWING_NS, "col")
_ANCHOR_ROW_TAG = _expanded(_SPREADSHEET_DRAWING_NS, "row")
_BLIP_TAG = _expanded(_DRAWINGML_NS, "blip")
_BLIP_EMBED_ATTR = _expanded(_OFFICE_REL_NS, "embed")

# 媒体部件目录前缀（xlsx 图片字节唯一存放地；VML/图表部件不在其内，天然排除）
_MEDIA_PART_PREFIX = "xl/media/"


def extract_xlsx_embedded_images(xlsx_bytes: bytes) -> EmbeddedImageExtraction:
    """从 xlsx 字节流按 drawing 声明序提取内嵌图片（xlsx 对外唯一入口，zip 级）。

    为什么不经 openpyxl（load_workbook/ws._images）：前置实测其读回的图片
    字节获取不可靠，本函数只做 zip 与 XML 解析，不触碰 openpyxl 图片对象。

    产出顺序：xl/workbook.xml 工作表声明序 × 工作表内 <drawing> 引用序 ×
    drawing 锚点声明序；同一媒体多次引用按出现次数产出（与 docx 口径一致）。
    归属链（两跳）：workbook.xml 的 <sheet name r:id> → xl/_rels/workbook.
    xml.rels 定位 sheetN.xml → 其 <drawing r:id> 经 xl/worksheets/_rels 定位
    drawingM.xml → 锚内 a:blip r:embed 经 xl/drawings/_rels 定位 xl/media 部件。

    归属降级（计划风险表"诚实降级"口径，不抛错不阻断）：关系链任一环缺失/
    损坏，或媒体未被任何 drawing 引用时，媒体仍在尾部按**工作簿级**产出
    （sheet_name/anchor 为 None），字节、护栏判定与整体顺序不受影响。

    逐出现判定与 docx 同一道序（引用可解析 → 格式支持 → 单图大小 → 单文档
    数量，护栏常量复用）。非 zip/损坏容器返回空结果——主转换链路会先归一
    FILE_UNREADABLE，本函数保持防御性静默。不读文件系统、不落任何持久层。
    """
    try:
        archive = zipfile.ZipFile(io.BytesIO(xlsx_bytes))
    except Exception as exc:
        # 非 zip/损坏容器：与 docx 同口径，只记异常类型名并返回空结果
        _logger.debug("xlsx 打开失败，嵌入图提取返回空：error_type=%s", type(exc).__name__)
        return EmbeddedImageExtraction()

    occurrences: list[ImageOccurrence] = []
    referenced_media: set[str] = set()
    attached_count = 0

    with archive:
        try:
            names = frozenset(archive.namelist())
            type_defaults, type_overrides = _parse_content_types(archive, names)
            workbook_rels = _parse_relationships(
                archive, names, "xl/_rels/workbook.xml.rels", _REL_TYPE_WORKSHEET
            )

            # 第一跳：工作表声明序遍历，逐 sheet 解析其 drawing 引用
            for sheet_name, sheet_rid in _iter_workbook_sheets(archive, names):
                target = workbook_rels.get(sheet_rid)
                if target is None:
                    # 该 sheet 的关系断链：其媒体交由工作簿级兜底，不中断其余 sheet
                    continue
                sheet_path = _resolve_part_target("xl/workbook.xml", target)
                sheet_root = _parse_xml_part(archive, names, sheet_path)
                if sheet_root is None:
                    continue
                sheet_rels = _parse_relationships(
                    archive, names, _rels_path_for(sheet_path), _REL_TYPE_DRAWING
                )
                # 第二跳：sheet XML 内 <drawing> 按出现序，drawing 锚内 blip 按声明序
                for drawing_element in sheet_root.iter(_SHEET_DRAWING_TAG):
                    drawing_rid = drawing_element.get(_REL_ID_ATTR)
                    drawing_target = sheet_rels.get(drawing_rid) if drawing_rid else None
                    if drawing_target is None:
                        continue
                    drawing_path = _resolve_part_target(sheet_path, drawing_target)
                    drawing_root = _parse_xml_part(archive, names, drawing_path)
                    if drawing_root is None:
                        continue
                    drawing_rels = _parse_relationships(
                        archive, names, _rels_path_for(drawing_path), _REL_TYPE_IMAGE
                    )
                    for anchor_element in drawing_root.iter():
                        if anchor_element.tag not in _ANCHOR_TAGS:
                            continue
                        anchor = _anchor_cell_ref(anchor_element)
                        # 组合图形（grpSp）内嵌的图片也是锚点后代，一并按声明序产出；
                        # r:link 外链图无内嵌字节，不产出（与 docx 同口径）
                        for blip in anchor_element.iter(_BLIP_TAG):
                            blip_rid = blip.get(_BLIP_EMBED_ATTR)
                            if not blip_rid:
                                continue
                            media_target = drawing_rels.get(blip_rid)
                            media_path = (
                                _resolve_part_target(drawing_path, media_target)
                                if media_target
                                else None
                            )
                            if media_path is not None:
                                referenced_media.add(media_path)
                            occurrence = _classify_xlsx_media(
                                archive,
                                names,
                                media_path or "",
                                blip_rid,
                                attached_count,
                                type_defaults,
                                type_overrides,
                                sheet_name,
                                anchor,
                            )
                            occurrences.append(occurrence)
                            if isinstance(occurrence, ExtractedImage):
                                attached_count += 1

            # 工作簿级兜底：未被任何 drawing 成功引用的 xl/media 媒体仍产出
            # （字节与护栏判定不变、归属缺省）。按部件名排序保证确定性顺序。
            for media_path in sorted(names):
                if not media_path.startswith(_MEDIA_PART_PREFIX) or media_path.endswith("/"):
                    continue
                if media_path in referenced_media:
                    continue
                occurrence = _classify_xlsx_media(
                    archive,
                    names,
                    media_path,
                    "",
                    attached_count,
                    type_defaults,
                    type_overrides,
                    None,
                    None,
                )
                occurrences.append(occurrence)
                if isinstance(occurrence, ExtractedImage):
                    attached_count += 1
        except Exception as exc:
            # zip 中途损坏（读条目 CRC 失败等）：保留已收集的出现静默返回，
            # 其余故障交由主转换链路归一，不在提取器内放大
            _logger.debug("xlsx 嵌入图解析中断，返回已收集结果：error_type=%s", type(exc).__name__)

    _logger.debug(
        "xlsx 嵌入图提取完成：occurrences=%d attached=%d skipped=%d",
        len(occurrences),
        attached_count,
        len(occurrences) - attached_count,
    )
    return EmbeddedImageExtraction(occurrences=tuple(occurrences))


def _parse_xml_part(
    archive: zipfile.ZipFile, names: frozenset[str], part_path: str
) -> ElementTree.Element | None:
    """读入并解析一个 OPC XML 部件；缺失/损坏返回 None（调用方按降级处理，不抛错）。"""
    if part_path not in names:
        return None
    try:
        return ElementTree.fromstring(archive.read(part_path))
    except Exception:
        return None


def _rels_path_for(part_path: str) -> str:
    """按 OPC 约定取部件的关系部件路径：A/B/sheet1.xml → A/B/_rels/sheet1.xml.rels。"""
    base_directory, part_name = posixpath.split(part_path)
    return f"{base_directory}/_rels/{part_name}.rels"


def _resolve_part_target(source_part: str, target: str) -> str:
    """把关系 Target 解析为 zip 内部件路径。

    绝对目标（"/xl/media/x.png"，Excel 与 openpyxl 常见）去首斜杠直用；相对
    目标（"../drawings/drawing1.xml"）按源部件所在目录归一，跨生成器兼容。
    """
    if target.startswith("/"):
        return target.lstrip("/")
    base_directory = posixpath.dirname(source_part)
    return posixpath.normpath(posixpath.join(base_directory, target))


def _parse_content_types(
    archive: zipfile.ZipFile, names: frozenset[str]
) -> tuple[dict[str, str], dict[str, str]]:
    """解析 [Content_Types].xml，返回（按扩展名的 Default 表，按部件名的 Override 表）。

    与 docx 侧同一严格口径：媒体 MIME 只认声明值，不做 image/jpg 之类别名
    推断；包缺失或损坏时两表为空，媒体将按"未知类型"如实进跳过项。
    """
    type_defaults: dict[str, str] = {}
    type_overrides: dict[str, str] = {}
    root = _parse_xml_part(archive, names, "[Content_Types].xml")
    if root is None:
        return type_defaults, type_overrides
    for default in root.iter(_expanded(_CONTENT_TYPES_NS, "Default")):
        extension, content_type = default.get("Extension"), default.get("ContentType")
        if extension and content_type:
            type_defaults[extension.lower()] = content_type
    for override in root.iter(_expanded(_CONTENT_TYPES_NS, "Override")):
        part_name, content_type = override.get("PartName"), override.get("ContentType")
        if part_name and content_type:
            # Override 的 PartName 带前导斜杠（"/xl/media/x.png"），统一去斜杠小写
            type_overrides[part_name.lstrip("/").lower()] = content_type
    return type_defaults, type_overrides


def _parse_relationships(
    archive: zipfile.ZipFile, names: frozenset[str], rels_path: str, rel_type: str
) -> dict[str, str]:
    """解析一个 .rels 部件为 {关系 Id: Target}；只保留指定类型的条目。

    缺失/损坏/无匹配类型一律返回空表——调用方据此走归属降级而非抛错。
    """
    root = _parse_xml_part(archive, names, rels_path)
    if root is None:
        return {}
    targets: dict[str, str] = {}
    for relationship in root.iter(_expanded(_PACKAGE_REL_NS, "Relationship")):
        if relationship.get("Type") != rel_type:
            continue
        rid, target = relationship.get("Id"), relationship.get("Target")
        if rid and target:
            targets[rid] = target
    return targets


def _iter_workbook_sheets(archive: zipfile.ZipFile, names: frozenset[str]) -> list[tuple[str, str]]:
    """按声明序取 xl/workbook.xml 的工作表 (name, r:id)。

    name 或 r:id 缺失的条目直接忽略（归属无从谈起，其媒体走工作簿级兜底）；
    workbook.xml 缺失/损坏返回空表，等同全量降级。
    """
    root = _parse_xml_part(archive, names, "xl/workbook.xml")
    if root is None:
        return []
    sheets: list[tuple[str, str]] = []
    for sheet in root.iter(_SHEET_TAG):
        name = sheet.get("name")
        rid = sheet.get(_REL_ID_ATTR)
        if name and rid:
            sheets.append((name, rid))
    return sheets


def _anchor_cell_ref(anchor_element: ElementTree.Element) -> str | None:
    """从 drawing 锚读 xdr:from 行列，转为 A1 形态单元格引用（如 B2）。

    absoluteAnchor 无 from、行列不可解析时返回 None（锚点只是附加定位信息，
    读不出不影响图片产出）。
    """
    from_element = anchor_element.find(_ANCHOR_FROM_TAG)
    if from_element is None:
        return None
    column_text = from_element.findtext(_ANCHOR_COL_TAG)
    row_text = from_element.findtext(_ANCHOR_ROW_TAG)
    try:
        return f"{_column_letter(int(column_text))}{int(row_text) + 1}"
    except (TypeError, ValueError):
        return None


def _column_letter(column_index: int) -> str:
    """0 基列号转 Excel 列字母（0→A、25→Z、26→AA），26 进制且无 0 位。"""
    letters = ""
    position = column_index
    while position >= 0:
        letters = chr(ord("A") + position % 26) + letters
        position = position // 26 - 1
    return letters


def _classify_xlsx_media(
    archive: zipfile.ZipFile,
    names: frozenset[str],
    media_path: str,
    rid: str,
    attached_count: int,
    type_defaults: dict[str, str],
    type_overrides: dict[str, str],
    sheet_name: str | None,
    anchor: str | None,
) -> ImageOccurrence:
    """对一次 xlsx 媒体出现做护栏判定，判定道序与 docx 的 _classify_occurrence 一致。

    悬空引用（目标部件不在 zip 内）以 rId 为定位标识进跳过项；格式判定严格
    按 [Content_Types].xml 声明；大小/数量护栏复用模块常量。归属信息
    （sheet_name/anchor）原样携带到成功与跳过两类结果上。
    """
    if media_path not in names:
        identifier = rid or media_path.rsplit("/", 1)[-1]
        return SkippedImage(
            file_name=identifier,
            reason=f"图片引用无法解析（{identifier}）",
            sheet_name=sheet_name,
            anchor=anchor,
        )

    file_name = media_path.rsplit("/", 1)[-1]
    content_type = type_overrides.get(media_path.lower()) or type_defaults.get(
        posixpath.splitext(media_path)[1].lstrip(".").lower(), ""
    )

    # 格式白名单：wmf/emf/svg 等模型视觉通道不支持的媒体进跳过项
    if content_type not in SUPPORTED_IMAGE_MIME_TYPES:
        described = content_type or "未知类型"
        return SkippedImage(
            file_name=file_name,
            reason=f"格式不支持（{described}），仅支持 PNG/JPEG",
            sheet_name=sheet_name,
            anchor=anchor,
        )

    try:
        data = archive.read(media_path)
    except Exception:
        # 损坏条目（CRC 校验失败等）：逐张如实标注，不影响其余媒体
        return SkippedImage(
            file_name=file_name,
            reason="图片内容读取失败",
            sheet_name=sheet_name,
            anchor=anchor,
        )

    # 单图大小护栏：超限图不进请求体（防撑爆多模态载荷），保留占位
    if len(data) > MAX_EMBEDDED_IMAGE_BYTES:
        return SkippedImage(
            file_name=file_name,
            reason=f"图片大小超过单图上限（{len(data)} 字节 > {MAX_EMBEDDED_IMAGE_BYTES} 字节）",
            sheet_name=sheet_name,
            anchor=anchor,
        )

    # 单文档数量护栏：达到上限后的图片逐张标注"超出数量上限未附上"
    if attached_count >= MAX_EMBEDDED_IMAGES_PER_DOC:
        return SkippedImage(
            file_name=file_name,
            reason=f"超过单文档嵌入图数量上限（{MAX_EMBEDDED_IMAGES_PER_DOC} 张）",
            sheet_name=sheet_name,
            anchor=anchor,
        )

    return ExtractedImage(
        file_name=file_name,
        mime_type=content_type,
        data=data,
        sheet_name=sheet_name,
        anchor=anchor,
    )
