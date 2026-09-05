"""pdf_pages 渲染器单元测试（2026-09 xlsx/PDF 嵌入图多模态批次步骤 3）。

覆盖四组断言（计划步骤 3 验收口径）：

1. 纯扫描 PDF（PIL 多图现场生成，无文字层）：逐页判定"文字贫乏 + 含大幅
   图片"、全部页渲染、PNG 魔数与尺寸下限（150 DPI 换算）；
2. 文字 PDF（golden sample.pdf，有文字层且无大幅图像对象）：每页文字量达标
   → 0 页渲染、verdict 如实说明"不满足判定"；
3. 注入式四象限判定：``_decide_page(text_chars, image_ratio)`` 纯函数直接
   测试——有字无图→不渲染 / 无字有图→渲染 / 有字有大图→渲染 / 无字无图
   （空白页）→不渲染，外加双阈值边界；
4. 页上限与防御：monkeypatch PDF_MAX_RENDERED_PAGES 为小值后只渲染前 N 页
   且其余 verdict 带"超页上限"原因；损坏字节流返回空结果不抛错。

全部夹具现场生成或取 Golden Files，不依赖真实文件、Flask、数据库与外部
Provider（测试稳定性纪律）。
"""

import hashlib
import io
from pathlib import Path

import pypdfium2 as pdfium
import pytest
from PIL import Image

from src.agent.adaptation.pdf_pages import (
    PDF_PAGE_IMAGE_AREA_RATIO,
    PDF_TEXTLESS_PAGE_CHARS,
    PageRender,
    PdfPagesResult,
    _decide_page,
    render_pdf_pages,
)

# Golden Files 夹具目录（与 test_adaptation.py 同口径）
GOLDEN_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "golden"

# 确定性的高熵二进制垃圾：模拟损坏的 PDF 字节流
CORRUPT_BYTES = hashlib.sha256(b"easyfill-corrupt-pdf-fixture").digest() * 2

# PNG 魔数（8 字节）：渲染产物格式的硬校验
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

# 扫描页夹具的页面尺寸（PDF 点）：640x480，150 DPI 下渲染约 1334x1001 像素
SCAN_PAGE_SIZE = (640, 480)


def _read_golden(name: str) -> bytes:
    """读取 Golden File 原始字节；夹具缺失时给出可操作的修复提示。"""
    path = GOLDEN_DIR / name
    assert path.is_file(), f"缺少夹具 {path}，请先运行 tests/fixtures/golden/generate_fixtures.py"
    return path.read_bytes()


def _build_scanned_pdf(page_count: int) -> bytes:
    """现场生成纯扫描 PDF：每页一张整页纯色位图（PIL 保存多页 PDF）。

    无文字层 + 每页一个面积占比 100% 的图像对象——同时命中双维度判定，
    与真实扫描件（拍照/扫描成图的 PDF）的对象结构一致。
    """
    pages = [
        Image.new("RGB", SCAN_PAGE_SIZE, color=(index * 60, 100, 150))
        for index in range(page_count)
    ]
    buffer = io.BytesIO()
    pages[0].save(buffer, format="PDF", save_all=True, append_images=pages[1:])
    return buffer.getvalue()


def _build_blank_page_pdf() -> bytes:
    """现场生成单页空白 PDF（pypdfium2）：无文字、无任何页对象。

    四象限中"无字无图"的端到端夹具——空白页渲染无信息量，必须不渲染。
    """
    document = pdfium.PdfDocument.new()
    document.new_page(200, 200)
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


# ---- 纯扫描 PDF：逐页判定 + 渲染产物 ---------------------------------------------


def test_scanned_pdf_marks_every_page_text_poor_and_renders_all() -> None:
    """纯扫描 PDF：每页判定文字贫乏且含大幅图片，全部页渲染并按 1 起始编号。"""
    result = render_pdf_pages(_build_scanned_pdf(page_count=3))

    assert isinstance(result, PdfPagesResult)
    # verdict 完整覆盖 3 页（无论渲染与否每页一条）
    assert [v.page_number for v in result.verdicts] == [1, 2, 3]
    for verdict in result.verdicts:
        assert verdict.text_chars == 0
        assert verdict.text_chars < PDF_TEXTLESS_PAGE_CHARS  # 文字贫乏判定命中
        assert verdict.large_image is True  # 整页图像对象 → 含大幅图片
        assert verdict.rendered is True
        assert verdict.reason == "文字贫乏且含大幅图片"
    # 渲染页数与页码顺序
    assert [r.page_number for r in result.renders] == [1, 2, 3]
    assert all(isinstance(r, PageRender) for r in result.renders)


def test_rendered_page_png_has_magic_and_minimum_dimensions() -> None:
    """渲染产物是合法 PNG 且尺寸符合 150 DPI 换算下限（640pt 页 ≈ 1333px 宽）。"""
    result = render_pdf_pages(_build_scanned_pdf(page_count=1))
    assert len(result.renders) == 1

    png_bytes = result.renders[0].png_bytes
    # PNG 魔数硬校验（进入多模态分片前的格式契约）
    assert png_bytes.startswith(PNG_MAGIC)
    assert len(png_bytes) > 1000
    # PIL 可解码，且宽高不低于 150/72 换算的理论值（允许取整误差）
    image = Image.open(io.BytesIO(png_bytes))
    expected_width = SCAN_PAGE_SIZE[0] * 150 / 72
    expected_height = SCAN_PAGE_SIZE[1] * 150 / 72
    assert image.width >= expected_width - 2
    assert image.height >= expected_height - 2


# ---- 文字 PDF：零渲染回归 ---------------------------------------------------------


def test_text_pdf_with_golden_fixture_renders_nothing() -> None:
    """golden sample.pdf：每页文字量达标且无大幅图像对象 → 0 页渲染。

    纯文字层链路零回归（计划阶段退出清单：文字层 PDF 不进渲染通道）。
    """
    result = render_pdf_pages(_read_golden("sample.pdf"))

    assert result.renders == ()
    assert len(result.verdicts) == 1
    verdict = result.verdicts[0]
    assert verdict.page_number == 1
    assert verdict.text_chars >= PDF_TEXTLESS_PAGE_CHARS  # reportlab 样本 122 字符
    assert verdict.large_image is False
    assert verdict.rendered is False
    assert verdict.reason == "文字量充足且无大幅图片，未渲染"


# ---- 注入式四象限判定（纯函数） ---------------------------------------------------


def test_decide_page_four_quadrants() -> None:
    """双维度四象限：有字无图→不渲染 / 无字有图→渲染 / 有字有大图→渲染 /
    无字无图（空白页）→不渲染。"""
    # 有字无图：文字通道已足够
    assert _decide_page(text_chars=200, image_ratio=0.0) is False
    # 无字有图：扫描页（文字层缺失但页面承载图像）
    assert _decide_page(text_chars=0, image_ratio=0.5) is True
    # 有字有大图：图文混排页——文字与大图并存互不替代，仍渲染
    assert _decide_page(text_chars=200, image_ratio=0.5) is True
    # 无字无图：空白页渲染无信息量，不渲染
    assert _decide_page(text_chars=0, image_ratio=0.0) is False


def test_decide_page_threshold_boundaries() -> None:
    """双阈值边界：文字量阈值（30 字符）与图像面积占比阈值（15%）两侧翻转。"""
    # 文字量阈值：29 渲染 / 30 不渲染（页内存在小图但未达大幅口径时同理）
    assert _decide_page(text_chars=PDF_TEXTLESS_PAGE_CHARS - 1, image_ratio=0.05) is True
    assert _decide_page(text_chars=PDF_TEXTLESS_PAGE_CHARS, image_ratio=0.05) is False
    # 图像面积阈值：占比未达 15% 不因图像存在而渲染（文字充足时）
    below = PDF_PAGE_IMAGE_AREA_RATIO - 0.001
    assert _decide_page(text_chars=200, image_ratio=below) is False
    assert _decide_page(text_chars=200, image_ratio=PDF_PAGE_IMAGE_AREA_RATIO) is True
    # 文字贫乏但完全无图像对象（ratio == 0）：空白页口径，不渲染
    assert _decide_page(text_chars=0, image_ratio=0.0) is False


def test_blank_page_pdf_is_not_rendered() -> None:
    """空白页 PDF（无文字、无页对象）：四象限"无字无图"的端到端验证。"""
    result = render_pdf_pages(_build_blank_page_pdf())

    assert result.renders == ()
    assert len(result.verdicts) == 1
    verdict = result.verdicts[0]
    assert verdict.text_chars == 0
    assert verdict.large_image is False
    assert verdict.rendered is False
    assert verdict.reason == "文字贫乏但无图像对象（空白页），未渲染"


# ---- 页上限与防御口径 ------------------------------------------------------------


def test_page_cap_renders_only_first_pages_with_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """页上限护栏：上限降为 2 后 5 页扫描 PDF 只渲染前 2 页，其余 verdict
    带原因标注（诚实标注：不假装模型看得见超限页）。"""
    monkeypatch.setattr("src.agent.adaptation.pdf_pages.PDF_MAX_RENDERED_PAGES", 2)
    result = render_pdf_pages(_build_scanned_pdf(page_count=5))

    # 只渲染前 N 页；verdict 仍完整覆盖全部页
    assert [r.page_number for r in result.renders] == [1, 2]
    assert len(result.verdicts) == 5
    for verdict in result.verdicts[:2]:
        assert verdict.rendered is True
    for verdict in result.verdicts[2:]:
        assert verdict.rendered is False
        assert verdict.reason.startswith("超过页渲染上限")
        assert verdict.reason.endswith("未附上")
        # 判定信息保留：超限页依旧是扫描页，供上层占位说明
        assert verdict.large_image is True


def test_corrupt_bytes_return_empty_result_without_raising() -> None:
    """损坏字节流：pypdfium2 打开失败归一为空结果（renders/verdicts 皆空），
    不抛错——文件级 FILE_UNREADABLE 归一步骤留给适配层。"""
    result = render_pdf_pages(CORRUPT_BYTES)

    assert isinstance(result, PdfPagesResult)
    assert result.renders == ()
    assert result.verdicts == ()
