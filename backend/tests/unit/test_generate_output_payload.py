"""generate_output 节点载荷契约测试（2026-09-04 终验回归 + 2026-09 嵌入图批次）。

真实百炼冒烟曾发现 sources 只传文件名导致模型输出与材料无关（Mock 确定性
回显掩盖缺陷）；本测试用间谍 Provider 锁死载荷必须携带逐文件适配正文。

【2026-09 嵌入图批次】追加：payload.images 同时承载顶层图片与 docx 内嵌
图片，嵌入图条目名"文档名#媒体名"与适配文本占位符 [图片k：…] 一一同源对应
（计划 6.3 命名红线）；超限嵌入图不进分片。

【2026-09 xlsx/PDF 页图批次】追加：PDF 页图（embedded_images 的"第N页.png"
来源）与顶层图混排时，条目名"{pdf名}#第N页.png"与适配文本占位符
[图片N：…] 同源对应（正则机械比对，与 docx 用例同一口径）。

【2026-09 总载荷护栏批次】追加：全部图片按声明序累计原图字节，累计将超
MAX_TOTAL_IMAGE_BYTES 的尾部图片不进分片，且被弃图片名以"实际未附上"标注
追加到对应来源 content 末尾（占位符承诺"已随请求附上"后必须如实改口）。
"""

from __future__ import annotations

import base64
import re
from typing import Any

from src.agent.adaptation.embedded_images import MAX_EMBEDDED_IMAGE_BYTES
from src.agent.adaptation.markitdown_adapter import EmbeddedImage
from src.agent.workflows.nodes import generate_output as generate_output_module
from src.agent.workflows.nodes.generate_output import (
    WorkflowMarkdownResult,
    build_generate_output_node,
)
from src.agent.workflows.state import WorkflowRunContext
from src.api.tasks.service.task_service import GenerationContext


def _run_context(provider: _SpyProvider) -> WorkflowRunContext:
    """构造仅满足 generate_output 节点消费面的运行上下文（依赖以哑元填充）。"""
    ctx = WorkflowRunContext(
        context=GenerationContext(
            task_id="task-1",
            task_type="generate",
            analysis_version=2,
            prompt="请总结材料",
            provider_binding={},
            request_id="req_test",
        ),
        declared_files=(),
        session_factory=object(),  # type: ignore[arg-type]
        registry=object(),  # type: ignore[arg-type]
        file_store=object(),  # type: ignore[arg-type]
        tasks=object(),  # type: ignore[arg-type]
        checkpoints=object(),  # type: ignore[arg-type]
    )
    ctx.provider = provider  # type: ignore[assignment]
    return ctx


class _Adapted:
    """最小适配产物替身（与 AdaptedFile 鸭子契约对齐，含嵌入图字段）。"""

    def __init__(
        self,
        file_name: str,
        text: str,
        embedded_images: tuple[EmbeddedImage, ...] = (),
    ) -> None:
        self.file_name = file_name
        self.text = text
        self.content_hash = "0" * 64
        self.embedded_images = embedded_images


class _Record:
    """最小来源字节视图替身（与 SourceFileRecord 消费面对齐）。"""

    def __init__(self, file_name: str, mime_type: str, content: bytes) -> None:
        self.file_name = file_name
        self.mime_type = mime_type
        self.content = content


class _SpyProvider:
    """记录载荷并回放确定性 markdown 的假 Provider。"""

    def __init__(self) -> None:
        self.captured: dict[str, Any] | None = None

    def structured_generate(self, *, operation, payload, response_schema):
        self.captured = payload
        return WorkflowMarkdownResult(markdown="# ok")


def test_generate_payload_carries_full_adapted_content():
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))

    result = node(
        {
            "adapted_files": [
                _Adapted("材料A.txt", "预算四万五千六百元，工期两个月。"),
                _Adapted("材料B.pdf", "交付物为三个模块。"),
            ]
        }
    )

    assert result == {"markdown": "# ok"}
    captured = provider.captured
    assert captured["prompt"] == "请总结材料"
    assert captured["analysis_version"] == 2
    # 核心：逐文件携带完整适配正文，而非仅文件名
    assert [s["file_name"] for s in captured["sources"]] == ["材料A.txt", "材料B.pdf"]
    assert captured["sources"][0]["content"] == "预算四万五千六百元，工期两个月。"
    assert captured["sources"][1]["content"] == "交付物为三个模块。"


def test_generate_payload_empty_sources_still_valid():
    provider = _SpyProvider()
    build_generate_output_node(_run_context(provider))({})
    assert provider.captured is not None
    assert provider.captured["sources"] == []


def test_generate_payload_attaches_image_parts_as_data_urls():
    """图片来源【2026-09 多模态】：占位文本进 sources，原始字节以 base64 data URL
    进 images 分片；超限大图不进分片（保持占位文本的诚实口径）。"""
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))

    small_bytes = b"fake-jpeg-bytes"
    oversized = b"x" * (MAX_EMBEDDED_IMAGE_BYTES + 1)

    node(
        {
            "adapted_files": [
                _Adapted("个人照.jpg", "[图片材料 个人照.jpg：未做 OCR 提取]"),
                _Adapted("材料.pdf", "正文内容"),
                _Adapted("大图.png", "[图片材料 大图.png：未做 OCR 提取]"),
            ],
            "source_files": [
                _Record("个人照.jpg", "image/jpeg", small_bytes),
                _Record("材料.pdf", "application/pdf", b"pdf-bytes"),
                _Record("大图.png", "image/png", oversized),
            ],
        }
    )

    captured = provider.captured
    # 文本来源照旧；图片占位文本仍在 sources（模型感知文件存在）
    assert [s["file_name"] for s in captured["sources"]] == [
        "个人照.jpg",
        "材料.pdf",
        "大图.png",
    ]
    # 小图进 images 分片：data URL 前缀 + base64 可逆
    assert len(captured["images"]) == 1
    part = captured["images"][0]
    assert part["file_name"] == "个人照.jpg"
    assert part["data_url"].startswith("data:image/jpeg;base64,")
    assert base64.b64decode(part["data_url"].split(",", 1)[1]) == small_bytes
    # 超限大图不进分片（诚实占位文本仍由 sources 承载）


def test_generate_payload_without_images_has_no_images_key():
    """纯文本任务不产生 images 键：载荷契约对文本 Provider 保持原形。"""
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))
    node({"adapted_files": [_Adapted("a.txt", "正文")]})
    assert "images" not in provider.captured


def test_generate_payload_merges_embedded_images_named_like_placeholders():
    """混合场景【2026-09 嵌入图批次】：1 顶层图 + 1 带嵌入图的 docx。

    断言三件事（计划步骤 4 验收）：
    1. images 同时含两类条目：顶层图用原文件名、嵌入图用"文档名#媒体名"；
    2. 适配文本占位符 [图片k：文档名#媒体名，…] 引用的名字与 images 条目名
       一一同源对应（6.3 命名红线，机械提取比对而非字符串巧合）；
    3. 超限嵌入图不进分片（节点侧按导入常量防御兜底）。
    """
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))

    doc_name = "带图文档.docx"
    media_name = "image1.png"
    embedded_bytes = b"embedded-png-bytes"
    oversized_bytes = b"y" * (MAX_EMBEDDED_IMAGE_BYTES + 1)
    top_level_bytes = b"top-level-jpeg-bytes"
    # 占位符文本按适配层重写口径构造（成功项命名"文档名#媒体名"）
    adapted_text = (
        f"文档正文开头。\n\n[图片1：{doc_name}#{media_name}，已随请求附上，内容与本文档相关]"
    )

    node(
        {
            "adapted_files": [
                _Adapted("个人照.jpg", "[图片材料 个人照.jpg：未做 OCR 提取]"),
                _Adapted(
                    doc_name,
                    adapted_text,
                    embedded_images=(
                        EmbeddedImage(
                            file_name=media_name,
                            mime_type="image/png",
                            data=embedded_bytes,
                        ),
                        # 防御用例：超限字节即便混入 embedded_images 也不得进分片
                        EmbeddedImage(
                            file_name="big.png",
                            mime_type="image/png",
                            data=oversized_bytes,
                        ),
                    ),
                ),
            ],
            "source_files": [_Record("个人照.jpg", "image/jpeg", top_level_bytes)],
        }
    )

    captured = provider.captured
    images = captured["images"]
    # 1. 两类条目共存且顺序确定：顶层图在前、嵌入图在后
    assert [part["file_name"] for part in images] == ["个人照.jpg", f"{doc_name}#{media_name}"]
    assert images[0]["data_url"] == (
        "data:image/jpeg;base64," + base64.b64encode(top_level_bytes).decode("ascii")
    )
    assert images[1]["data_url"] == (
        "data:image/png;base64," + base64.b64encode(embedded_bytes).decode("ascii")
    )
    # 2. 占位符引用的"文档名#媒体名"与 images 条目名一一对应（同源命名红线）
    source_text = next(s["content"] for s in captured["sources"] if s["file_name"] == doc_name)
    referenced_names = set(re.findall(r"\[图片\d+：([^#，]+#[^，]+)，已随请求附上", source_text))
    assert referenced_names == {f"{doc_name}#{media_name}"}
    assert referenced_names <= {part["file_name"] for part in images}
    # 3. 超限嵌入图不进分片（诚实口径由适配层占位符承担，此处不送字节）
    assert all("big.png" not in part["file_name"] for part in images)


def test_generate_payload_names_pdf_page_images_like_placeholders():
    """混合来源【2026-09 xlsx/PDF 页图批次】：顶层图 + 带页图的 pdf adapted。

    页图条目名"{pdf名}#第N页.png"（embedded_images 的 file_name 为"第N页.png"）
    与适配文本占位符 [图片N：…] 一一同源对应（6.3 命名红线，正则机械比对，
    与 docx 用例同一口径）；页图 data URL 走 image/png 通道。
    """
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))

    pdf_name = "扫描件.pdf"
    page_one_bytes = b"page-1-png-bytes"
    page_two_bytes = b"page-2-png-bytes"
    top_level_bytes = b"top-level-jpeg-bytes"
    # 占位符文本按适配层纯扫描合成口径构造（引导首行 + 逐页占位）
    adapted_text = (
        f"文档：{pdf_name}（扫描件，无文字层；以下按页附图）\n\n"
        f"[图片1：{pdf_name}#第1页.png，已随请求附上，内容与本文档相关]\n\n"
        f"[图片2：{pdf_name}#第2页.png，已随请求附上，内容与本文档相关]"
    )

    node(
        {
            "adapted_files": [
                _Adapted("个人照.jpg", "[图片材料 个人照.jpg：未做 OCR 提取]"),
                _Adapted(
                    pdf_name,
                    adapted_text,
                    embedded_images=(
                        EmbeddedImage(
                            file_name="第1页.png",
                            mime_type="image/png",
                            data=page_one_bytes,
                        ),
                        EmbeddedImage(
                            file_name="第2页.png",
                            mime_type="image/png",
                            data=page_two_bytes,
                        ),
                    ),
                ),
            ],
            "source_files": [_Record("个人照.jpg", "image/jpeg", top_level_bytes)],
        }
    )

    captured = provider.captured
    images = captured["images"]
    # 顶层图在前、页图在后，条目名"{pdf名}#第N页.png"（file_name 为"第N页.png"）
    assert [part["file_name"] for part in images] == [
        "个人照.jpg",
        f"{pdf_name}#第1页.png",
        f"{pdf_name}#第2页.png",
    ]
    assert images[1]["data_url"] == (
        "data:image/png;base64," + base64.b64encode(page_one_bytes).decode("ascii")
    )
    assert images[2]["data_url"] == (
        "data:image/png;base64," + base64.b64encode(page_two_bytes).decode("ascii")
    )
    # 占位符引用的页图名与 images 条目名一一对应（同源命名红线，机械比对）
    source_text = next(s["content"] for s in captured["sources"] if s["file_name"] == pdf_name)
    referenced_names = set(re.findall(r"\[图片\d+：([^#，]+#[^，]+)，已随请求附上", source_text))
    assert referenced_names == {f"{pdf_name}#第1页.png", f"{pdf_name}#第2页.png"}
    assert referenced_names <= {part["file_name"] for part in images}


def test_generate_payload_total_budget_not_exceeded_zero_impact(monkeypatch):
    """总载荷护栏回归 a)：合计未超上限时零影响。

    monkeypatch 把总上限压到 20 字节，构造顶层图 8B + 嵌入图 12B 恰好压满
    预算（累计等于上限不算"将超"，边界应放行）。断言：全部图片照旧进分片、
    sources content 与适配正文逐字一致、不出现任何"实际未附上"标注行。
    """
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))
    monkeypatch.setattr(generate_output_module, "MAX_TOTAL_IMAGE_BYTES", 20)

    top_bytes = b"a" * 8
    embedded_bytes = b"b" * 12
    doc_name = "带图文档.docx"
    adapted_text = f"正文。\n\n[图片1：{doc_name}#image1.png，已随请求附上，内容与本文档相关]"

    node(
        {
            "adapted_files": [
                _Adapted("个人照.jpg", "[图片材料 个人照.jpg：未做 OCR 提取]"),
                _Adapted(
                    doc_name,
                    adapted_text,
                    embedded_images=(
                        EmbeddedImage(
                            file_name="image1.png",
                            mime_type="image/png",
                            data=embedded_bytes,
                        ),
                    ),
                ),
            ],
            "source_files": [_Record("个人照.jpg", "image/jpeg", top_bytes)],
        }
    )

    captured = provider.captured
    # 恰好压满预算（8 + 12 = 20）：全部图片进分片，声明序不变
    assert [part["file_name"] for part in captured["images"]] == [
        "个人照.jpg",
        f"{doc_name}#image1.png",
    ]
    # 零影响：content 逐字等于适配正文，无任何"实际未附上"标注行
    contents = {s["file_name"]: s["content"] for s in captured["sources"]}
    assert contents["个人照.jpg"] == "[图片材料 个人照.jpg：未做 OCR 提取]"
    assert contents[doc_name] == adapted_text


def test_generate_payload_truncates_tail_images_by_total_budget(monkeypatch):
    """总载荷护栏 b)：超总量按声明序截断尾部图片并在对应 content 如实标注。

    monkeypatch 总上限为 20 字节，构造声明序载荷（顶层图在前、两文档嵌入图
    随后）：
    - 顶层 首图.jpg(8B) 进；顶层 尾图.jpg(15B) 累计将超 → 弃（顶层图无占位符
      承诺"已附上"，标注统一落到最后一个来源）；
    - 甲文档 image1(6B)/image2(5B) 进、image3(3B) 累计将超 → 弃；
    - 乙文档 image1(1B) 恰好压满 20B 进、image2(1B) 超出 → 弃。
    断言：images 条目与序符合声明序截断且累计原图字节恰为上限；各文档被弃
    图名（"文档名#媒体名"，与占位符同源）出现在对应 content 末尾标注行；
    顶层被弃名出现在最后一个来源 content 末尾。
    """
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))
    monkeypatch.setattr(generate_output_module, "MAX_TOTAL_IMAGE_BYTES", 20)

    doc_a = "甲文档.docx"
    doc_b = "乙文档.docx"

    def _image(name: str, size: int) -> EmbeddedImage:
        """按指定字节数构造最小嵌入图替身（字节值仅用于总量累计）。"""
        return EmbeddedImage(file_name=name, mime_type="image/png", data=b"i" * size)

    node(
        {
            "adapted_files": [
                _Adapted(
                    doc_a,
                    f"[图片1：{doc_a}#image1.png，已随请求附上，内容与本文档相关]",
                    embedded_images=(
                        _image("image1.png", 6),
                        _image("image2.png", 5),
                        _image("image3.png", 3),
                    ),
                ),
                _Adapted(
                    doc_b,
                    f"[图片1：{doc_b}#image1.png，已随请求附上，内容与本文档相关]",
                    embedded_images=(
                        _image("image1.png", 1),
                        _image("image2.png", 1),
                    ),
                ),
            ],
            "source_files": [
                _Record("首图.jpg", "image/jpeg", b"a" * 8),
                _Record("尾图.jpg", "image/jpeg", b"b" * 15),
            ],
        }
    )

    captured = provider.captured
    images = captured["images"]
    # 声明序截断：顶层在前、甲文档嵌入图随后、乙文档嵌入图最后；无被弃名混入
    assert [part["file_name"] for part in images] == [
        "首图.jpg",
        f"{doc_a}#image1.png",
        f"{doc_a}#image2.png",
        f"{doc_b}#image1.png",
    ]
    # 进入分片的原图字节累计恰好压满上限（8 + 6 + 5 + 1 = 20）
    attached = sum(len(base64.b64decode(part["data_url"].split(",", 1)[1])) for part in images)
    assert attached == 20

    contents = {s["file_name"]: s["content"] for s in captured["sources"]}
    # 甲文档：被弃嵌入图名（文档名#媒体名，与占位符同源）追加到 content 末尾一行
    assert contents[doc_a].endswith(
        f"（说明：因请求总载荷上限，以下图片实际未附上：{doc_a}#image3.png）"
    )
    # 乙文档是最后一个来源：先落自身被弃标注，顶层被弃名随后统一追加到末尾
    assert f"（说明：因请求总载荷上限，以下图片实际未附上：{doc_b}#image2.png）" in contents[doc_b]
    assert contents[doc_b].endswith("（说明：因请求总载荷上限，以下图片实际未附上：尾图.jpg）")


def test_generate_payload_top_level_drop_without_sources_is_silent(monkeypatch):
    """取舍负向用例：无任何来源时顶层图被总护栏丢弃——静默丢弃、不报错。

    顶层图占位文本只声明"未做 OCR 提取"，本就未承诺"已随请求附上"，模型感
    知不到承诺；且 sources 为空时没有承载标注的正文条目，凭空造来源或把标注
    塞进 prompt 都不合适——节点对该场景保持静默（实现内注释记录该取舍）。
    """
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))
    monkeypatch.setattr(generate_output_module, "MAX_TOTAL_IMAGE_BYTES", 5)

    node({"adapted_files": [], "source_files": [_Record("孤图.jpg", "image/jpeg", b"a" * 8)]})

    captured = provider.captured
    assert captured["sources"] == []
    assert "images" not in captured
