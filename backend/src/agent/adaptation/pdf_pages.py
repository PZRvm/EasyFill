"""PDF 页级渲染器（2026-09 xlsx/PDF 嵌入图多模态批次）。

模块职责：输入 PDF 字节流，按页做双维度判定（文字量 + 大幅图像对象面积占比），
仅对"文字贫乏页"或"含大幅图片页"渲染 PNG——供适配层挂载到
``AdaptedFile.embedded_images`` 进入多模态分片。纯函数、无状态、不触碰任何
持久层与工作流/Provider 模块。

安全纪律：渲染出的页图字节仅随请求栈进入 Provider 请求体（base64 data URL
分片），与提示词原文、嵌入图片同一口径——禁入日志/检查点/任何持久层。

护栏常量（页渲染护栏唯一来源，契约点 B 冻结）：
- PDF_MAX_RENDERED_PAGES：单个 PDF 最多渲染的页数（≤ 既有单文档 9 张嵌入图上限）；
- PDF_RENDER_DPI：渲染分辨率（150 DPI 平衡清晰度与 token 消耗）；
- PDF_TEXTLESS_PAGE_CHARS：每页文字字符数低于该值视为"文字贫乏页"（扫描页）；
- PDF_PAGE_IMAGE_AREA_RATIO：页内图像对象 bbox 面积占页面比例的阈值（含大幅
  图片页判定；装饰性小图/logo 因面积占比天然被排除）。
"""

from __future__ import annotations

import io
import logging
from dataclasses import dataclass

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from pdfminer.high_level import extract_pages
from pdfminer.layout import LTTextContainer

_logger = logging.getLogger(__name__)

PDF_MAX_RENDERED_PAGES = 8
PDF_RENDER_DPI = 150
PDF_TEXTLESS_PAGE_CHARS = 30
PDF_PAGE_IMAGE_AREA_RATIO = 0.15

# pypdfium2 的页面坐标系以 72dpi 为基准（1 单位 = 1/72 英寸），渲染 scale
# 由目标 DPI 换算：scale = PDF_RENDER_DPI / 72
_PDFIUM_BASE_DPI = 72.0


@dataclass(frozen=True)
class PageRender:
    """成功渲染、将随请求附上的页图（纯内存值对象）。

    - page_number：1 起始页码，是多模态分片命名（{pdf名}#第N页.png）与
      占位符的共享键；
    - png_bytes：PNG 编码字节。安全口径：仅随请求栈进入 Provider 请求体，
      禁入日志/检查点/任何持久层。
    """

    page_number: int
    png_bytes: bytes


@dataclass(frozen=True)
class PageVerdict:
    """单页判定结论：无论是否渲染，每个可判定页都有一条（诚实标注原则）。

    - text_chars：pdfminer 计得的该页文字字符数（解析中断按 0 计）；
    - large_image：是否存在面积占比达 PDF_PAGE_IMAGE_AREA_RATIO 的图像对象；
    - rendered：该页是否真的产出了页图；
    - reason：面向模型/用户的结论——渲染页说明触发维度（扫描页/大幅图片页），
      未渲染页如实说明原因（不满足判定/超页上限/渲染异常）。
    """

    page_number: int
    text_chars: int
    large_image: bool
    rendered: bool
    reason: str


@dataclass(frozen=True)
class PdfPagesResult:
    """渲染汇总：verdicts 覆盖全部页（含未渲染页），renders 只含成功页。

    PDF 打不开（损坏字节流）时两者皆空——调用方据此维持 FILE_UNREADABLE
    原口径；打开成功但全部渲染页失败时 renders 为空、verdicts 仍完整
    （不把坏文件伪装成可读，也不静默丢页信息）。
    """

    renders: tuple[PageRender, ...] = ()
    verdicts: tuple[PageVerdict, ...] = ()


def render_pdf_pages(pdf_bytes: bytes) -> PdfPagesResult:
    """输入 PDF 字节流，按页双维度判定并渲染需要视觉通道的页（对外唯一入口）。

    流程：pypdfium2 打开（任何异常归一为"渲染失败"，返回空结果）→ pdfminer
    单遍计得逐页文字量 → 逐页图像对象面积占比 → ``_decide_page`` 判定 →
    满足判定的页按 PDF_RENDER_DPI 渲染 PNG（PIL 编码）。渲染成功数达到
    PDF_MAX_RENDERED_PAGES 后的页跳过并带原因；单页渲染异常不阻断其余页。

    纯函数、无状态：不读文件系统、不落任何持久层，页图字节只在内存与返回
    值中流转（日志仅允许页码与计数）。
    """
    try:
        pdf = pdfium.PdfDocument(io.BytesIO(pdf_bytes))
    except Exception as exc:
        # 损坏容器/非 PDF 字节流等：只记异常类型名（异常原文可能含内部细节），
        # 返回全空结果——调用方的文件级错误归一脚步在适配层完成
        _logger.debug("PDF 打开失败，页渲染返回空结果：error_type=%s", type(exc).__name__)
        return PdfPagesResult()

    # with 保证 pdfium 句柄与其派生页对象统一释放（页对象由文档 _add_kid 托管）
    with pdf:
        page_count = len(pdf)
        text_chars_per_page = _count_text_chars(pdf_bytes, page_count)
        renders: list[PageRender] = []
        verdicts: list[PageVerdict] = []
        for index in range(page_count):
            page_number = index + 1
            text_chars = text_chars_per_page[index]
            try:
                image_ratio = _image_area_ratio(pdf[index])
            except Exception as exc:
                # 页加载/对象枚举失败按"无图像内容"参与判定（宁漏勿滥），不放大故障
                _logger.debug(
                    "第 %d 页图像对象统计失败：error_type=%s", page_number, type(exc).__name__
                )
                image_ratio = 0.0
            large_image = image_ratio >= PDF_PAGE_IMAGE_AREA_RATIO

            # 判定不满足：文字量充足（或空白页）→ 不渲染，占位如实标注
            if not _decide_page(text_chars, image_ratio):
                verdicts.append(
                    PageVerdict(
                        page_number=page_number,
                        text_chars=text_chars,
                        large_image=large_image,
                        rendered=False,
                        reason=_skipped_reason(text_chars),
                    )
                )
                continue

            # 页数护栏：达到渲染上限后的页逐页标注"超页上限未附上"
            if len(renders) >= PDF_MAX_RENDERED_PAGES:
                verdicts.append(
                    PageVerdict(
                        page_number=page_number,
                        text_chars=text_chars,
                        large_image=large_image,
                        rendered=False,
                        reason=f"超过页渲染上限（{PDF_MAX_RENDERED_PAGES} 页），未附上",
                    )
                )
                continue

            png_bytes = _render_page_png(pdf, index)
            if png_bytes is None:
                # 单页渲染失败：其余页继续（不因一页异常放弃整份扫描件）
                verdicts.append(
                    PageVerdict(
                        page_number=page_number,
                        text_chars=text_chars,
                        large_image=large_image,
                        rendered=False,
                        reason="渲染异常，未附上",
                    )
                )
                continue
            renders.append(PageRender(page_number=page_number, png_bytes=png_bytes))
            verdicts.append(
                PageVerdict(
                    page_number=page_number,
                    text_chars=text_chars,
                    large_image=large_image,
                    rendered=True,
                    # 触发维度说明需要的是"是否文字贫乏"布尔值，不是字符数本身
                    reason=_rendered_reason(text_chars < PDF_TEXTLESS_PAGE_CHARS, large_image),
                )
            )

        _logger.debug(
            "PDF 页渲染完成：pages=%d rendered=%d skipped=%d",
            page_count,
            len(renders),
            page_count - len(renders),
        )
        return PdfPagesResult(renders=tuple(renders), verdicts=tuple(verdicts))


def _decide_page(text_chars: int, image_ratio: float) -> bool:
    """逐页双维度判定纯函数（注入式单测的直接靶点，四象限口径）。

    - 含大幅图片页（image_ratio ≥ PDF_PAGE_IMAGE_AREA_RATIO）→ 渲染：图文
      混排页的照片由此检出，文字量充足也渲染（文字与大图并存、互不替代）；
    - 文字贫乏页（text_chars < PDF_TEXTLESS_PAGE_CHARS）且页内确实存在图像
      内容（image_ratio > 0）→ 渲染：扫描页文字层缺失但整页承载图像；
    - 有字无图（文字充足且无大幅图片）→ 不渲染（文字通道已足够）；
    - 无字且无任何图像对象（image_ratio == 0）→ 空白页不渲染：渲染产物无
      信息量，白耗 token 与页渲染配额。
    """
    if image_ratio >= PDF_PAGE_IMAGE_AREA_RATIO:
        return True
    return text_chars < PDF_TEXTLESS_PAGE_CHARS and image_ratio > 0


def _rendered_reason(text_poor: bool, large_image: bool) -> str:
    """渲染页的触发维度说明（供步骤 4 区分"扫描页/大幅图片页"的另附口径）。"""
    if text_poor and large_image:
        return "文字贫乏且含大幅图片"
    if large_image:
        return "含大幅图片页"
    return "文字贫乏页"


def _skipped_reason(text_chars: int) -> str:
    """未满足判定页的原因：区分"文字充足"与"文字贫乏但空白"两种口径。"""
    if text_chars < PDF_TEXTLESS_PAGE_CHARS:
        return "文字贫乏但无图像对象（空白页），未渲染"
    return "文字量充足且无大幅图片，未渲染"


def _count_text_chars(pdf_bytes: bytes, page_count: int) -> list[int]:
    """pdfminer 单遍轻量逐页字符计数（只数长度，不产出全文）。

    与 MarkItDown 的全文提取刻意不复用（计划风险表：页判定内联轻量提取，
    避免与全文结果的解析语义耦合）。解析中断时保留已得计数、未覆盖页按 0
    参与判定——0 字符倾向渲染，视觉通道兜底文字层不可解析的页。
    """
    counts = [0] * page_count
    try:
        # extract_pages 惰性逐页产出布局树，整份文档只解析一遍
        for index, layout in enumerate(extract_pages(io.BytesIO(pdf_bytes))):
            if index >= page_count:
                break  # 以 pypdfium2 的页数为权威（渲染与判定共用同一分页）
            counts[index] = sum(
                len(element.get_text())
                for element in layout
                if isinstance(element, LTTextContainer)
            )
    except Exception as exc:
        _logger.debug("pdfminer 逐页文字量统计中断：error_type=%s", type(exc).__name__)
    return counts


def _image_area_ratio(page: pdfium.PdfPage) -> float:
    """计算页内最大单个图像对象面积占页面比例。

    - 取最大值而非求和：多个装饰性小图拼满阈值不代表存在"大幅图片"
      （图标墙误判口径，计划风险表）；
    - bbox 与页面矩形求交后再算面积：越界/放样过头的对象不得把占比推过 1；
    - 无有效 bounds 的对象不计入（宁漏勿滥：部分嵌入图对象取不到边界，
      宁可漏检也不把占比算虚高）。
    """
    try:
        width, height = page.get_size()
    except pdfium.PdfiumError:
        return 0.0
    if width <= 0 or height <= 0:
        return 0.0
    page_area = width * height
    max_ratio = 0.0
    try:
        # 只枚举图像类型对象（文本/路径/阴影不参与大幅图片判定）
        image_objects = page.get_objects(filter=(pdfium_c.FPDF_PAGEOBJ_IMAGE,))
        for obj in image_objects:
            try:
                left, bottom, right, top = obj.get_bounds()
            except pdfium.PdfiumError:
                continue  # 该对象无有效 bounds：不计入面积统计
            clipped_width = min(right, width) - max(left, 0.0)
            clipped_height = min(top, height) - max(bottom, 0.0)
            if clipped_width <= 0 or clipped_height <= 0:
                continue
            max_ratio = max(max_ratio, clipped_width * clipped_height / page_area)
    except pdfium.PdfiumError:
        return 0.0
    return max_ratio


def _render_page_png(pdf: pdfium.PdfDocument, page_index: int) -> bytes | None:
    """按 PDF_RENDER_DPI 渲染单页为 PNG 字节；任何异常返回 None（归一渲染失败）。

    scale 换算：pdfium 默认 72dpi，scale = PDF_RENDER_DPI / 72（150 DPI 时
    约 2.08，A4 纵向页约得 1240×1754 像素）。
    """
    try:
        page = pdf[page_index]
        buffer = io.BytesIO()
        page.render(scale=PDF_RENDER_DPI / _PDFIUM_BASE_DPI).to_pil().save(buffer, format="PNG")
        return buffer.getvalue()
    except Exception as exc:
        _logger.debug("第 %d 页渲染失败：error_type=%s", page_index + 1, type(exc).__name__)
        return None
