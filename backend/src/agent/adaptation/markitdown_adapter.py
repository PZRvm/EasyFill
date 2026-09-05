"""MarkItDown 逐文件内容适配服务（backend-structure §1/§4/§5 Adaptation 层）。

按声明的 MIME 把单份来源文件字节流交给 MarkItDown 转成模型可读文本，覆盖
五类来源：application/pdf、docx、xlsx、text/plain、image/png、image/jpeg。
逐文件独立转换、独立成败：任一文件失败即抛 EasyFillError，不做跳过、不做
降级、不自动重试；整批原子语义（任一文件失败整批失败）由调用方——步骤 8
的生成工作流与服务层——组合，本模块"抛出即算"单文件失败。

docx 内嵌图片【2026-09 多模态批次】：MarkItDown 的 docx 输出把嵌入图压成
data URI 字面省略占位（`_IMAGE_DATA_URI_PLACEHOLDER` 形态：省略号是文字，
不含图片字节），模型只知道"此处有图"看不到内容。本模块调用包内
embedded_images 提取器（本模块是其唯一调用方）按文档序提取 png/jpeg 字节挂到
AdaptedFile.embedded_images，并把占位重写为
`[图片k：文档名#媒体名，已随请求附上，内容与本文档相关]`；跳过/超限项如实
标注"未附上"与原因（计划 2.3 诚实标注原则）。命名"文档名#媒体名"与
generate_output 节点 payload.images 分片条目同源（同一份提取结果驱动），
不允许两套命名。

xlsx 嵌入图【2026-09 xlsx/PDF 多模态批次】：MarkItDown 表格文本照旧，嵌入图
经 extract_xlsx_embedded_images（zip 级）按文档序提取，占位行
`[图片k：工作簿名#媒体名，已随请求附上，内容与本工作簿相关]`（带锚点附
`（位于 B2）`）插入该工作表 `## Sheet名` 表格段之后；归属为工作簿级
（sheet_name=None）或正文定位不到段落的出现统一降级为文末"另附"清单，
不抛错（计划风险表"诚实降级"口径）。txt/图片分支不经过该链路。

PDF 页级渲染【2026-09 xlsx/PDF 多模态批次，行为变更核心】：pdf 分支在
MarkItDown 转换之后、完整性校验之前调用包内 pdf_pages 渲染器，按四态分流：
- 纯扫描（全部页文字贫乏且渲染页 ≥1）：不再抛 FILE_UNREADABLE——文字侧合成
  引导文本（首行 `文档：{名}（扫描件，无文字层；以下按页附图）` + 逐页占位
  `[图片N：{名}#第N页.png，已随请求附上，内容与本文档相关]`，未渲染页如实
  标注原因），合成文本非空天然过 completeness；
- 混合（有文字页且渲染页 ≥1）：既有 MarkItDown 文字照旧，尾部追加
  `另附 N 页页图（扫描页/大幅图片页）：` 与逐页占位——图文混排页的文字与
  大图同请求并存、互不替代；
- 纯文字（0 渲染页且文字非空）：现状零触碰；
- 损坏/全败（渲染空结果且文字为空）：维持 FILE_UNREADABLE 抛错路径不动。
渲染页挂载 embedded_images（file_name `第N页.png`，与占位符同源）；字节超
MAX_EMBEDDED_IMAGE_BYTES 的渲染页防御跳过并如实标注。

轻量模式【2026-09 R4 双重适配性能修复】：adapt_source_file 的关键字参数
include_multimodal=False 供 trigger_generation 声明侧专用——该侧产物只服务
工作流 adapt_source_files 节点的一致性守卫（仅比对 file_name 与 content_hash，
不消费多模态产物），因此跳过 pdf 页渲染与 docx/xlsx 嵌入图提取（约
100ms/页的渲染与 zip 级提取不再与权威侧各跑一遍），embedded_images 恒为空
元组、占位符保持 MarkItDown 原始形态。权威语义以默认模式为准（多模态产物、
占位重写与纯扫描件合成文本均由工作流权威侧生成）；轻量模式对 pdf 分支不
承诺完整性校验——纯扫描件文字层为空时不抛 FILE_UNREADABLE、原样返回，
文件级成败由权威侧裁决（非 pdf 分支的空产出仍照常抛错，见函数 docstring）。

错误归一口径（与冻结契约一致，均指默认模式）：
- MIME 不在支持集 → FILE_UNSUPPORTED（HTTP 400，转换器不启动）；
- 二进制损坏或 MarkItDown 转换抛出任何异常 → FILE_UNREADABLE（HTTP 400）；
- 适配产出 strip 后为空 → FILE_UNREADABLE（completeness.ensure_adapted_text_readable）；
  纯扫描 PDF 例外：渲染页 ≥1 时以合成引导文本通过，不再因空文字层阻断。
错误 details 只放净化后的 file_name（纯文件名定位），禁止放路径与内容正文。

负向保证：本模块只做内存中的内容适配，不产生 DocumentUnit/Fact/Embedding/
FTS/向量索引，没有也不允许出现任何持久化写路径（不落库、不写临时文件、
不建跨任务适配缓存）；不按相关性裁剪、不摘要，产出即来源文件的完整可读
表示。日志只允许出现文件名、MIME、字节数与异常类型名，禁止出现文件内容
正文。
"""

from __future__ import annotations

import hashlib
import io
import logging
import re
import threading
from dataclasses import dataclass

from markitdown import MarkItDown, StreamInfo

from src.agent.adaptation.completeness import ensure_adapted_text_readable
from src.agent.adaptation.embedded_images import (
    MAX_EMBEDDED_IMAGE_BYTES,
    EmbeddedImageExtraction,
    ExtractedImage,
    ImageOccurrence,
    extract_embedded_images,
    extract_xlsx_embedded_images,
)
from src.agent.adaptation.pdf_pages import (
    PDF_TEXTLESS_PAGE_CHARS,
    render_pdf_pages,
)
from src.errors import CODE_FILE_UNREADABLE, CODE_FILE_UNSUPPORTED, EasyFillError

_logger = logging.getLogger(__name__)

# docx/xlsx 的规范 MIME：嵌入图提取与占位处理的分派键（与 SUPPORTED_MIME_TYPES 同源）
_DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

# 支持集即 MIME 分派白名单：不在集合内的声明直接归一 FILE_UNSUPPORTED，
# 不进入 MarkItDown（防止其宽松回退链——如把损坏文件当纯文本/zip 展开——
# 吞掉本应文件级失败的场景）
SUPPORTED_MIME_TYPES: frozenset[str] = frozenset(
    {
        "text/plain",
        "application/pdf",
        _DOCX_MIME_TYPE,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "image/png",
        "image/jpeg",
    }
)

# 对外固定脱敏文案：不含转换器内部异常与文件内容（契约测试直接断言）
FILE_UNSUPPORTED_MESSAGE = "来源文件类型不在支持范围内"
FILE_UNREADABLE_MESSAGE = "来源文件无法读取：文件损坏或适配失败"

# MarkItDown 对 docx 嵌入图的实际输出形态：其 markdownify 层把 mammoth 产出的
# data URI 截断成字面省略号（`![alt](data:<mime>;base64` 后跟三个点字符，
# 不含图片字节）；<mime> 取自 docx [Content_Types].xml 声明（png/jpeg/wmf
# 等均以 image/ 开头）。占位符重写按出现顺序逐个消费该形态。
_IMAGE_DATA_URI_PLACEHOLDER = re.compile(r"!\[[^\]]*\]\(data:image/[^)]*;base64\.\.\.\)")


@dataclass(frozen=True)
class EmbeddedImage:
    """文档内嵌图片（docx 提取，2026-09 多模态批次）的纯内存值对象。

    - file_name：媒体名（docx zip 内 word/media/<名>，如 image1.png）；
    - mime_type：图片 MIME（仅 image/png、image/jpeg——模型视觉通道支持的类型）；
    - data：图片原始字节。安全口径：仅随请求栈进入 Provider 请求体（base64
      data URL 分片），禁入日志/检查点/任何持久层，与提示词原文同一纪律。
    """

    file_name: str
    mime_type: str
    data: bytes


@dataclass(frozen=True)
class AdaptedFile:
    """单份来源文件的适配产物（纯内存值对象，无任何持久化语义）。

    - file_name：来源标识，已净化为纯文件名（不含任何路径成分）；
    - text：MarkItDown 适配出的模型可读文本，完整表示、不截断、不摘要；
    - content_length：适配文本长度（字符数），供容量复核按适配后实际内容精算；
    - content_hash：原始来源字节流的 SHA-256 hex，供文件集合指纹/幂等判断
      （绑定"来源文件内容"而非适配器实现版本，保证跨版本可复现）；
    - embedded_images：文档内嵌图片（默认空元组；docx/xlsx 嵌入图与 PDF
      渲染页适配提取填充，txt/顶层图片分支保持空），消费方为 generate_output
      节点的多模态分片组装。
    """

    file_name: str
    text: str
    content_length: int
    content_hash: str
    embedded_images: tuple[EmbeddedImage, ...] = ()


# 语义等价别名：Markdown 是纯文本的子集，直传 text/markdown 的客户端按
# text/plain 分派（与前端 .md → text/plain 的白名单映射同一口径）。
_MIME_ALIASES = {"text/markdown": "text/plain"}


def normalize_mime_type(mime_type: str) -> str:
    """规范化 MIME：剥离参数段（如 ;charset=utf-8）、去首尾空白、转小写并归一别名。

    multipart 上传侧的 Content-Type 可能携带 charset 参数，分派键必须是
    规范化后的主类型，避免同一类型因参数差异被判为不支持。
    """
    normalized = mime_type.split(";", 1)[0].strip().lower()
    return _MIME_ALIASES.get(normalized, normalized)


def _sanitize_file_name(file_name: str) -> str:
    """净化文件名为纯 basename：兼容 POSIX 与 Windows 分隔符，防路径泄漏。

    details 与日志中的文件标识永不携带目录成分；极端输入（空名/纯分隔符）
    原样返回，交由上层请求校验先行拦截，本模块不做二次假设。
    """
    normalized = file_name.replace("\\", "/").rsplit("/", 1)[-1]
    return normalized or file_name


def _extension_of(file_name: str) -> str | None:
    """从纯文件名提取小写扩展名（含点），无扩展名返回 None。

    扩展名只作为 MarkItDown 分派的辅助信号与权威 MIME 一同传入；即便扩展
    名缺失或与内容不符，MIME 白名单仍是本模块唯一的分派闸口。
    """
    _, sep, ext = file_name.rpartition(".")
    if not sep or "/" in ext or "\\" in ext:
        return None
    return f".{ext.lower()}"


# 进程级 MarkItDown 单例：构造需加载 magika 内容识别模型，逐文件重建代价
# 高；线程锁保证并发首用时只初始化一次。单例无会话态，逐文件调用线程安全。
_converter: MarkItDown | None = None
_converter_lock = threading.Lock()


def _default_converter() -> MarkItDown:
    """取进程级共享的 MarkItDown 实例（内置转换器 + 声明式 StreamInfo 分派）。"""
    global _converter
    with _converter_lock:
        if _converter is None:
            _converter = MarkItDown()
        return _converter


def _rewrite_docx_image_placeholders(
    safe_name: str,
    adapted_text: str,
    extraction: EmbeddedImageExtraction,
) -> str:
    """按文档序把 MarkItDown 的图片 data URI 占位重写为可关联的中文标记。

    命名红线（计划 6.3）：成功项写 `[图片k：{文档名}#{媒体名}，已随请求附上，
    内容与本文档相关]`——"文档名#媒体名"与 generate_output 组装 payload.images
    时的条目命名同源（同一份提取结果驱动），模型可据占位符在请求分片中定位
    对应图片；跳过项如实标注"未附上"与提取器给出的原因（诚实标注原则）。

    数量对齐：MarkItDown 占位数与提取器出现数不一致时以较短方为基准逐个
    对齐，多余侧如实标注——占位符多出的写"媒体不可得，未附上"；出现多出的
    在文本尾部追加一行媒体清单，不静默丢弃任何一侧的信息。
    """
    occurrences = extraction.occurrences
    parts: list[str] = []
    cursor = 0
    index = 0
    for match in _IMAGE_DATA_URI_PLACEHOLDER.finditer(adapted_text):
        parts.append(adapted_text[cursor : match.start()])
        index += 1
        occurrence = occurrences[index - 1] if index <= len(occurrences) else None
        if occurrence is None:
            # 占位符多于提取结果：MarkItDown 看到的图不在提取器覆盖面内
            parts.append(f"[图片{index}：媒体不可得，未附上]")
        elif isinstance(occurrence, ExtractedImage):
            parts.append(
                f"[图片{index}：{safe_name}#{occurrence.file_name}，已随请求附上，内容与本文档相关]"
            )
        else:
            parts.append(f"[图片{index}：{occurrence.file_name}，未附上（{occurrence.reason}）]")
        cursor = match.end()
    parts.append(adapted_text[cursor:])
    rewritten = "".join(parts)

    # 出现多于占位符：尾部追加未在正文占位的媒体名清单（"多余侧"同样如实标注）
    if len(occurrences) > index:
        extra_names = "、".join(item.file_name for item in occurrences[index:])
        rewritten += f"\n\n另附 {len(occurrences) - index} 张未在正文占位的图片：{extra_names}"
    return rewritten


def _format_xlsx_occurrence(safe_name: str, index: int, occurrence: ImageOccurrence) -> str:
    """把一次 xlsx 图片出现格式化为占位行（成功"工作簿名#媒体名"，跳过如实标注）。

    命名红线（计划 6.3）：成功项写 `[图片k：{工作簿名}#{媒体名}，已随请求附上，
    内容与本工作簿相关]`——与 generate_output 组装 payload.images 的条目命名
    同源（同一份提取结果驱动）；跳过项与 docx 同口径标注"未附上"与原因；
    带锚点的出现附加 `（位于 B2）` 定位信息（锚只是附加信息，缺省不影响）。
    """
    anchor_note = f"（位于 {occurrence.anchor}）" if occurrence.anchor else ""
    if isinstance(occurrence, ExtractedImage):
        return (
            f"[图片{index}：{safe_name}#{occurrence.file_name}，"
            f"已随请求附上，内容与本工作簿相关]{anchor_note}"
        )
    return f"[图片{index}：{occurrence.file_name}，未附上（{occurrence.reason}）]{anchor_note}"


def _append_xlsx_image_placeholders(
    safe_name: str, adapted_text: str, extraction: EmbeddedImageExtraction
) -> str:
    """按工作表归属把 xlsx 嵌入图占位行插入 MarkItDown 表格文本（文档序编号）。

    MarkItDown 的 xlsx 产出按 `## Sheet名` 分段（前置实测确认的形态）：有归属
    的图片占位插在该 sheet 表格段落之后；归属为工作簿级（sheet_name=None，
    提取器归属链断裂或孤儿媒体的诚实降级）或正文中定位不到该 sheet 段落的
    出现，统一降级为文末"另附"清单——不抛错、不静默丢弃任何一侧信息。

    占位行编号 k 按提取器文档序（工作表声明序 × drawing 锚序）递增，与
    embedded_images 挂载顺序同源；无图时原样返回（零占位、零改动）。
    """
    if not extraction.occurrences:
        return adapted_text

    lines = adapted_text.splitlines()

    # 第一步：为每个出现过的 sheet 名定位其 `## Sheet名` 标题行（首个匹配）。
    # 标题行匹配不到（MarkItDown 对特殊字符 sheet 名做转义等）即走文末降级。
    heading_index: dict[str, int] = {}
    seen_sheets: set[str] = set()
    for occurrence in extraction.occurrences:
        name = occurrence.sheet_name
        if name is None or name in seen_sheets:
            continue
        seen_sheets.add(name)
        marker = f"## {name}".strip()
        for position, line in enumerate(lines):
            if line.strip() == marker:
                heading_index[name] = position
                break

    # 第二步：计算每个 sheet 段落最后一个内容行的位置（段落边界 = 下一个
    # `## ` 标题行或文末；跳过段尾空行，占位紧贴表格之后）。
    def sheet_content_end(heading_position: int) -> int:
        block_end = len(lines)
        for position in range(heading_position + 1, len(lines)):
            if lines[position].startswith("## "):
                block_end = position
                break
        while block_end > heading_position + 1 and lines[block_end - 1].strip() == "":
            block_end -= 1
        return block_end - 1

    content_end_by_sheet = {
        name: sheet_content_end(position) for name, position in heading_index.items()
    }

    # 第三步：按文档序编号并把占位行分桶（sheet 段落桶 / 文末"另附"桶）
    placeholders_by_line: dict[int, list[str]] = {}
    tail_lines: list[str] = []
    index = 0
    for occurrence in extraction.occurrences:
        index += 1
        placeholder = _format_xlsx_occurrence(safe_name, index, occurrence)
        name = occurrence.sheet_name
        if name is not None and name in content_end_by_sheet:
            placeholders_by_line.setdefault(content_end_by_sheet[name], []).append(placeholder)
        else:
            tail_lines.append(placeholder)

    # 第四步：单遍重建文本——逐行输出，在对应内容行后插入占位块
    output: list[str] = []
    for position, line in enumerate(lines):
        output.append(line)
        if position in placeholders_by_line:
            output.append("")
            output.extend(placeholders_by_line[position])
    if tail_lines:
        output.append("")
        output.append(f"另附 {len(tail_lines)} 张工作簿级图片：")
        output.append("")
        output.extend(tail_lines)
    return "\n".join(output)


def _integrate_pdf_page_renders(
    safe_name: str, adapted_text: str, pdf_bytes: bytes
) -> tuple[str, tuple[EmbeddedImage, ...]]:
    """pdf 分支四态分流与页图挂载（行为变更核心，调用点在 completeness 校验之前）。

    - 损坏/全败（渲染空结果）：原样返回，文字为空时由外层 completeness 维持
      FILE_UNREADABLE 原口径（不把坏文件伪装成可读）；
    - 纯扫描（渲染页 ≥1 且全部页文字贫乏）：合成引导文本（首行声明扫描件无
      文字层 + 逐页占位），绕过"空产出阻断"——文字层贫乏但残留少量字符时
      保留在前（不裁剪）；
    - 混合（渲染页 ≥1 且存在文字充足页）：既有 MarkItDown 文字照旧，尾部追加
      "另附 N 页页图"清单（N 为实际挂载数，诚实计数）。

    占位 `[图片N：{pdf名}#第N页.png，…]` 的 N 绑定 1 起始页码，与挂载条目
    file_name `第N页.png` 同源（同一份渲染结果驱动，不允许两套命名）。纯扫描
    态对全部页出占位（含空白页/超限页的"未附上"原因）；混合态只对"命中判定"
    的页出占位——未渲染页的 reason 含"未附上"（超页上限/渲染异常）即视为命中
    但未挂载，其余页由文字通道承载，不重复占位。渲染页字节超
    MAX_EMBEDDED_IMAGE_BYTES 时防御跳过并如实标注（提取器侧同常量已拦，
    此处防渲染产物的口径漂移）。
    """
    pages = render_pdf_pages(pdf_bytes)
    if not pages.renders:
        return adapted_text, ()

    render_by_page = {render.page_number: render for render in pages.renders}
    all_pages_text_poor = all(
        verdict.text_chars < PDF_TEXTLESS_PAGE_CHARS for verdict in pages.verdicts
    )

    attached: list[EmbeddedImage] = []
    placeholder_lines: list[str] = []
    for verdict in pages.verdicts:
        # 混合态的占位过滤：渲染页、或"命中判定但未挂载"（reason 含"未附上"）
        # 的页才需要占位；纯扫描态全部页都出（逐页如实标注）
        if not all_pages_text_poor and not verdict.rendered and "未附上" not in verdict.reason:
            continue
        page_file = f"第{verdict.page_number}页.png"
        render = render_by_page.get(verdict.page_number)
        if render is not None and len(render.png_bytes) <= MAX_EMBEDDED_IMAGE_BYTES:
            attached.append(
                EmbeddedImage(file_name=page_file, mime_type="image/png", data=render.png_bytes)
            )
            placeholder_lines.append(
                f"[图片{verdict.page_number}：{safe_name}#{page_file}，"
                f"已随请求附上，内容与本文档相关]"
            )
        elif render is not None:
            placeholder_lines.append(
                f"[图片{verdict.page_number}：{safe_name}#{page_file}，"
                f"未附上（渲染页大小 {len(render.png_bytes)} 字节超过单图上限 "
                f"{MAX_EMBEDDED_IMAGE_BYTES} 字节）]"
            )
        else:
            placeholder_lines.append(
                f"[图片{verdict.page_number}：{safe_name}#{page_file}，未附上（{verdict.reason}）]"
            )

    if all_pages_text_poor:
        # 纯扫描态：合成引导文本（非空，天然通过外层 completeness）
        segments: list[str] = []
        if adapted_text.strip():
            # 罕见残留：文字层贫乏但 MarkItDown 提出了零星字符，保留不裁剪
            segments.append(adapted_text.strip())
        segments.append(f"文档：{safe_name}（扫描件，无文字层；以下按页附图）")
        segments.append("\n".join(placeholder_lines))
        return "\n\n".join(segments), tuple(attached)

    # 混合态：既有文字照旧 + 尾部另附清单
    appendix = f"\n\n另附 {len(attached)} 页页图（扫描页/大幅图片页）：\n\n" + "\n".join(
        placeholder_lines
    )
    return adapted_text + appendix, tuple(attached)


def adapt_source_file(
    file_name: str, mime_type: str, content: bytes, *, include_multimodal: bool = True
) -> AdaptedFile:
    """把单份来源文件字节流适配为模型可读文本（本模块对外唯一入口）。

    逐文件独立成败，文件级失败均抛 EasyFillError（details 只含 file_name）：
    1. 规范化 MIME 不在 SUPPORTED_MIME_TYPES → FILE_UNSUPPORTED；
    2. MarkItDown 转换抛出任何异常（损坏 PDF/DOCX/XLSX、解压失败、解码失败
       等）→ 统一归一 FILE_UNREADABLE；
    3. 适配产出 strip 后为空 → FILE_UNREADABLE（completeness 校验）。

    图片类（image/png、image/jpeg）例外【2026-09 产品决策】：不做 OCR 预处理，
    以显式占位文本通过适配（如实标注"图片内容未进入上下文"），不再因提不出
    文本而 FILE_UNREADABLE 阻断整批——占位符进入模型上下文，模型能感知该
    材料存在但无法读取其像素内容。

    docx 分支【2026-09 多模态批次】：MarkItDown 转换后额外提取文档内嵌图片
    挂到 embedded_images（png/jpeg、文档序、护栏由 embedded_images 模块收口），
    并把 data URI 省略占位重写为"[图片k：文档名#媒体名，…]"可关联标记
    （见 _rewrite_docx_image_placeholders）；其余分支零触碰该链路。

    xlsx 分支【2026-09 xlsx/PDF 多模态批次】：表格文本照旧，嵌入图按工作表
    归属把占位行插入对应 sheet 段落之后并挂载 embedded_images（见
    _append_xlsx_image_placeholders）；无图/归属降级不抛错。

    pdf 分支【2026-09 xlsx/PDF 多模态批次，行为变更】：页渲染判定插在
    "转换结果为空或贫乏"与完整性校验之间——纯扫描件以合成引导文本 + 页图
    通过（不再 FILE_UNREADABLE），混合件文字照旧 + 尾部另附页图，纯文字件
    零触碰，损坏件维持原抛错口径（见 _integrate_pdf_page_renders）。

    轻量模式（include_multimodal=False，2026-09 R4 双重适配性能修复）：供
    trigger_generation 的声明侧适配专用——该侧产物只服务 adapt_source_files
    节点的一致性守卫（比对 file_name 与 content_hash，不消费 embedded_images），
    因此跳过 pdf 页渲染与 docx/xlsx 嵌入图提取：embedded_images 恒为空元组，
    docx 的 data URI 占位保持 MarkItDown 原始形态不重写，xlsx 不插入占位行。
    权威语义以默认模式为准——多模态产物与纯扫描件合成文本由工作流权威侧
    （默认模式）生成。轻量模式不承诺 pdf 分支的完整性校验：跳过页渲染后
    纯扫描件文字层为空属预期，不抛 FILE_UNREADABLE、原样返回空 text，文件
    级成败由权威侧裁决；非 pdf 分支（txt/docx/xlsx）的空产出仍照常抛错，
    保持声明侧对空白文件的既有失败口径（默认 Mock 执行器链路无权威侧重新
    裁决，不能放宽）。

    成功返回 AdaptedFile；不写任何持久化存储、不缓存跨任务结果。
    """
    safe_name = _sanitize_file_name(file_name)
    normalized_mime = normalize_mime_type(mime_type)

    # 闸口 1：MIME 白名单分派。不支持类型不进入转换器，也不计算内容指纹
    if normalized_mime not in SUPPORTED_MIME_TYPES:
        _logger.warning("来源文件类型不支持：file=%s mime=%s", safe_name, normalized_mime)
        raise EasyFillError(
            CODE_FILE_UNSUPPORTED,
            FILE_UNSUPPORTED_MESSAGE,
            status_code=400,
            retryable=False,
            details={"file_name": safe_name},
        )

    # 内容指纹先于转换计算：语义绑定原始来源字节流，与适配成败无关，
    # 与 MarkItDown 版本解耦（幂等与文件集合指纹消费方依赖该口径）
    content_hash = hashlib.sha256(content).hexdigest()

    # 图片类占位分支：不做 OCR，产出自明占位文本（非空，天然通过完整性校验）
    if normalized_mime in ("image/png", "image/jpeg"):
        adapted_text = f"[图片材料 {safe_name}：未做 OCR 提取，图片内容未进入模型上下文]"
        _logger.debug(
            "图片材料按占位符通过适配：file=%s mime=%s bytes=%d",
            safe_name,
            normalized_mime,
            len(content),
        )
        return AdaptedFile(
            file_name=safe_name,
            text=adapted_text,
            content_length=len(adapted_text),
            content_hash=content_hash,
        )

    stream_info = StreamInfo(
        mimetype=normalized_mime,
        extension=_extension_of(safe_name),
    )
    try:
        result = _default_converter().convert(io.BytesIO(content), stream_info=stream_info)
        adapted_text = result.text_content
    except Exception as exc:
        # 转换器异常类型不可枚举（pdfminer 语法错误、zip 损坏、openpyxl 解析
        # 失败、解码错误等），统一归一 FILE_UNREADABLE；日志只记异常类型名，
        # 异常原文可能含内部路径与内容片段，不得进入常规日志
        _logger.warning(
            "来源文件适配失败：file=%s mime=%s bytes=%d error_type=%s",
            safe_name,
            normalized_mime,
            len(content),
            type(exc).__name__,
        )
        raise EasyFillError(
            CODE_FILE_UNREADABLE,
            FILE_UNREADABLE_MESSAGE,
            status_code=400,
            retryable=False,
            details={"file_name": safe_name},
        ) from exc

    # pdf 专属前置集成【2026-09 xlsx/PDF 多模态批次】：页渲染判定必须插在
    # "转换结果为空或贫乏"与抛错之间——纯扫描 PDF 以合成引导文本绕过闸口 2
    # 的阻断（行为变更核心）；纯文字/损坏路径不受影响（渲染空结果原样返回）。
    # 轻量模式跳过整段渲染（声明侧只供一致性守卫，约 100ms/页的渲染由权威
    # 侧唯一执行），embedded_images 保持空元组。
    embedded_images: tuple[EmbeddedImage, ...] = ()
    lightweight_pdf = normalized_mime == "application/pdf" and not include_multimodal
    if normalized_mime == "application/pdf" and include_multimodal:
        adapted_text, embedded_images = _integrate_pdf_page_renders(
            safe_name, adapted_text, content
        )

    # 闸口 2：产出完整性（非空可读）校验，失败由 completeness 归一 FILE_UNREADABLE
    # （纯扫描 PDF 的合成引导文本非空，天然通过）。轻量模式的 pdf 分支例外：
    # 跳过页渲染后纯扫描件文字层为空属预期，不在此抛错——文件级成败由权威侧
    # （默认模式）裁决；非 pdf 分支的空产出仍照常拦截（与默认模式同口径，
    # 声明侧对空白 txt/docx/xlsx 的既有失败行为不得放宽）。
    if not lightweight_pdf:
        adapted_text = ensure_adapted_text_readable(safe_name, adapted_text)

    # docx 专属后处理【2026-09 多模态批次】：提取文档内嵌图片并把 MarkItDown 的
    # data URI 省略占位重写为"文档名#媒体名"可关联标记；同一份提取结果既驱动
    # 占位符重写（本函数）也驱动 embedded_images 挂载（generate_output 据此组
    # payload.images 分片），两端命名同源。pdf/xlsx/txt 不经过该链路（保持空）。
    # 轻量模式跳过提取与重写：占位保持 MarkItDown 原始形态（声明侧不消费）。
    if include_multimodal and normalized_mime == _DOCX_MIME_TYPE:
        extraction = extract_embedded_images(content)
        adapted_text = _rewrite_docx_image_placeholders(safe_name, adapted_text, extraction)
        # ExtractedImage → EmbeddedImage 三字段同名同义映射（契约值对象隔离）
        embedded_images = tuple(
            EmbeddedImage(
                file_name=image.file_name,
                mime_type=image.mime_type,
                data=image.data,
            )
            for image in extraction.extracted
        )

    # xlsx 专属后处理【2026-09 xlsx/PDF 多模态批次】：嵌入图按工作表归属把
    # 占位行插入对应 sheet 段落之后（工作簿级/定位失败降级为文末"另附"清单），
    # 同一份提取结果驱动占位与挂载，两端命名同源（工作簿名#媒体名）。
    # 轻量模式跳过提取与占位插入：表格文本照旧，不产生任何多模态产物。
    elif include_multimodal and normalized_mime == _XLSX_MIME_TYPE:
        extraction = extract_xlsx_embedded_images(content)
        adapted_text = _append_xlsx_image_placeholders(safe_name, adapted_text, extraction)
        embedded_images = tuple(
            EmbeddedImage(
                file_name=image.file_name,
                mime_type=image.mime_type,
                data=image.data,
            )
            for image in extraction.extracted
        )

    _logger.debug(
        "来源文件适配完成：file=%s mime=%s bytes=%d adapted_chars=%d embedded_images=%d",
        safe_name,
        normalized_mime,
        len(content),
        len(adapted_text),
        len(embedded_images),
    )
    return AdaptedFile(
        file_name=safe_name,
        text=adapted_text,
        content_length=len(adapted_text),
        content_hash=content_hash,
        embedded_images=embedded_images,
    )
