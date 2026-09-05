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

【2026-09 SSE 流式改造批次步骤 4】追加：注入 event_sink 后 generate_output
改走 structured_generate_stream——delta 顺序转发、累积文本 == final.markdown、
sink 抛异常不影响主流程（日志告警继续）、delta 原文禁入 captured（只记字数）、
流未以 final 收尾归一 PROVIDER_INVALID_OUTPUT；不注入 sink 时保持非流式调用。

【2026-09 SSE 流式改造批次步骤 6】追加：chunk 间协作取消——任务置 cancelled
后流式消费在下一个 chunk 检查点抛 GenerationCancelledError（取消信号不被
delta 出口的吞错防御吞掉）、取消前的增量已转发、取消后的增量不投放、上游
流被显式关闭（生成器 finally 可观测）、时间片节流窗口内不重复查库（取消
只在窗口边界生效）、正常完成路径同样确定性地关闭上游流。
"""

from __future__ import annotations

import base64
import json
import logging
import re
from typing import Any

import pytest

from src.agent.adaptation.embedded_images import MAX_EMBEDDED_IMAGE_BYTES
from src.agent.adaptation.markitdown_adapter import EmbeddedImage
from src.agent.providers.base import StreamDelta, StreamFinal
from src.agent.workflows.graph import GenerationCancelledError
from src.agent.workflows.nodes import generate_output as generate_output_module
from src.agent.workflows.nodes.generate_output import (
    WorkflowMarkdownResult,
    build_generate_output_node,
)
from src.agent.workflows.state import WorkflowRunContext
from src.api.tasks.service.task_service import STATUS_CANCELLED, GenerationContext
from src.errors import EasyFillError


class _TaskRow:
    """remote_task 替身：仅暴露取消检查消费的 status 字段。"""

    def __init__(self, status: str) -> None:
        self.status = status


class _MutableTaskRepository:
    """状态可变的任务仓储替身：chunk 间取消检查的观察/注入缝【SSE 步骤 6】。

    流式分支现在真实消费 ctx.tasks.find_by_id（读 remote_task.status 做取消
    检查），既有用例经本替身返回非取消态（find_by_id → None = 任务不可见 =
    未取消），断言语义零变化。
    """

    def __init__(self, status: str | None = None) -> None:
        self.status = status

    def find_by_id(self, task_id: str) -> _TaskRow | None:
        if self.status is None:
            return None
        return _TaskRow(self.status)


def _run_context(
    provider: Any,
    event_sink: Any | None = None,
    tasks: Any | None = None,
) -> WorkflowRunContext:
    """构造仅满足 generate_output 节点消费面的运行上下文（依赖以哑元填充）。

    event_sink 为 None 时不注入（节点应保持非流式路径，与生产无消费方口径一致）。
    tasks 缺省为"未取消"替身（流式分支的 chunk 间取消检查消费面）。
    """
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
        tasks=tasks if tasks is not None else _MutableTaskRepository(),  # type: ignore[arg-type]
        checkpoints=object(),  # type: ignore[arg-type]
    )
    ctx.provider = provider  # type: ignore[assignment]
    if event_sink is not None:
        ctx.event_sink = event_sink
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


class _SpyStreamProvider:
    """记录载荷并按构造注入的事件序列回放的假流式 Provider（SSE 步骤 4）。"""

    def __init__(self, events: list[Any]) -> None:
        self._events = events
        self.stream_captured: dict[str, Any] | None = None
        self.generate_called = False

    def structured_generate(self, *, operation, payload, response_schema):
        # 无 sink 路径的回归防线：流式替身被误走非流式方法时显式留痕
        self.generate_called = True
        return WorkflowMarkdownResult(markdown="# ok")

    def structured_generate_stream(self, *, operation, payload, response_schema):
        self.stream_captured = payload
        yield from self._events


class _SpySink:
    """记录全部调用的间谍事件出口（调用序即转发序）。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def __call__(self, event: str, data: dict[str, Any]) -> None:
        self.calls.append((event, dict(data)))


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


# ============================================================================
# SSE 流式改造批次步骤 4：event_sink 流式分支（spy sink 用例）
# ============================================================================

_STREAM_MARKDOWN = "第一行\n第二行\n第三行"


def _stream_provider() -> _SpyStreamProvider:
    """三块 delta + 单块 final 的确定性流式替身（累积还原 _STREAM_MARKDOWN）。"""
    return _SpyStreamProvider(
        [
            StreamDelta(text="第一行\n"),
            StreamDelta(text="第二行\n"),
            StreamDelta(text="第三行"),
            StreamFinal(result=WorkflowMarkdownResult(markdown=_STREAM_MARKDOWN)),
        ]
    )


def test_stream_sink_forwards_deltas_in_order_and_accumulates_to_final():
    """注入 spy sink：delta 按流内顺序逐条转发，载荷只携带增量原文。"""
    provider = _stream_provider()
    sink = _SpySink()
    node = build_generate_output_node(_run_context(provider, event_sink=sink))

    result = node({"adapted_files": [_Adapted("材料A.txt", "预算四万五千六百元。")]})

    # 产物以 final 为权威（已过 Schema 校验），继续既有产出路径
    assert result == {"markdown": _STREAM_MARKDOWN}
    assert sink.calls == [
        ("delta", {"text": "第一行\n"}),
        ("delta", {"text": "第二行\n"}),
        ("delta", {"text": "第三行"}),
    ]
    # 累积文本 == final.markdown（流式契约：拼接可还原全文）
    assert "".join(data["text"] for _, data in sink.calls) == _STREAM_MARKDOWN
    # 流式分支收到与非流式完全一致的冻结载荷（sources 携带完整适配正文）
    assert provider.stream_captured is not None
    assert provider.stream_captured["prompt"] == "请总结材料"
    assert provider.stream_captured["sources"] == [
        {"file_name": "材料A.txt", "content": "预算四万五千六百元。"}
    ]
    assert provider.generate_called is False


def test_stream_sink_carries_identical_multimodal_payload():
    """多模态载荷零回归（流式分支）：顶层图片分片原样进入流式请求载荷。"""
    provider = _stream_provider()
    node = build_generate_output_node(_run_context(provider, event_sink=_SpySink()))

    image_bytes = b"stream-jpeg-bytes"
    node(
        {
            "adapted_files": [_Adapted("个人照.jpg", "[图片材料 个人照.jpg：未做 OCR 提取]")],
            "source_files": [_Record("个人照.jpg", "image/jpeg", image_bytes)],
        }
    )

    captured = provider.stream_captured
    assert [part["file_name"] for part in captured["images"]] == ["个人照.jpg"]
    assert captured["images"][0]["data_url"] == (
        "data:image/jpeg;base64," + base64.b64encode(image_bytes).decode("ascii")
    )


def test_stream_sink_failure_does_not_break_generation(caplog):
    """坏 sink 不毁任务：出口抛异常只记告警，生成继续并以 final 产出。"""
    provider = _stream_provider()

    def _bad_sink(event: str, data: dict[str, Any]) -> None:
        raise RuntimeError("sink down")

    node = build_generate_output_node(_run_context(provider, event_sink=_bad_sink))

    with caplog.at_level(logging.WARNING, logger="src.agent.workflows.nodes.generate_output"):
        result = node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    assert result == {"markdown": _STREAM_MARKDOWN}
    # 日志告警继续：单条转发失败被记录（不含增量原文）
    warnings = [record for record in caplog.records if record.levelno == logging.WARNING]
    assert any("delta 事件出口异常" in record.getMessage() for record in warnings)


def test_stream_branch_keeps_delta_text_out_of_captured():
    """安全负向：delta 原文禁入 captured（与 prompt/markdown 同列），只记字数。"""
    provider = _stream_provider()
    ctx = _run_context(provider, event_sink=_SpySink())
    node = build_generate_output_node(ctx)

    node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    # captured 序列化后不含任何 delta 原文片段（检查点摘要的潜在来源）
    captured_text = json.dumps(ctx.captured, ensure_ascii=False, default=str)
    for fragment in ("第一行", "第二行", "第三行"):
        assert fragment not in captured_text
    # 摘要只记字数：唯一新增元信息为增量字符数（数值，等于产物字符数）
    assert ctx.captured.get("delta_character_count") == len(_STREAM_MARKDOWN)
    assert all(isinstance(value, int) for value in ctx.captured.values())


def test_stream_without_final_raises_invalid_output():
    """协议防御：流未以 final 收尾（或 final 形状不符）归一 PROVIDER_INVALID_OUTPUT。"""
    provider = _SpyStreamProvider([StreamDelta(text="半截输出")])
    node = build_generate_output_node(_run_context(provider, event_sink=_SpySink()))

    with pytest.raises(EasyFillError) as exc_info:
        node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    assert exc_info.value.code == "PROVIDER_INVALID_OUTPUT"
    assert exc_info.value.status_code == 502
    assert exc_info.value.details["reason"] == "stream_final_missing"


def test_without_sink_keeps_non_streaming_call():
    """无 sink 回归防线：默认不注入时保持非流式调用（替身未实现流式方法，
    若节点误走流式分支将以 AttributeError 显式失败）。"""
    provider = _SpyProvider()
    node = build_generate_output_node(_run_context(provider))

    result = node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    assert result == {"markdown": "# ok"}
    assert provider.captured is not None
    assert provider.captured["sources"] == [{"file_name": "材料A.txt", "content": "正文"}]


# ============================================================================
# chunk 间协作取消【SSE 流式改造批次步骤 6】
# ============================================================================


class _ClosableStreamProvider:
    """带"取消注入点 + 关流观察口"的流式替身。

    - ``flip_to_cancelled_after`` 个 delta 产出后、产出下一个事件前把仓储替身
      状态翻转为 cancelled——模拟"消费循环进行中用户取消落库"的竞态时序；
    - ``closed`` 由生成器 finally 置位：节点是否显式关闭上游流（close 触发
      GeneratorExit → finally 执行）的确定性观察口，不依赖 GC 时机；
    - ``yielded_after_cancel`` 记录翻转后仍被拉取的事件数：中止语义下必须
      停止消费（拉取第 N+1 个事件即计入，随后节点在检查点抛出取消信号）。
    """

    def __init__(
        self,
        events: list[Any],
        tasks: _MutableTaskRepository,
        *,
        flip_to_cancelled_after: int | None,
    ) -> None:
        self._events = events
        self._tasks = tasks
        self._flip_after = flip_to_cancelled_after
        self.closed = False
        self.yielded_after_cancel = 0
        self._flipped = False

    def structured_generate_stream(self, *, operation, payload, response_schema):
        try:
            produced = 0
            for event in self._events:
                if (
                    self._flip_after is not None
                    and produced >= self._flip_after
                    and not self._flipped
                ):
                    # 消费方拿到前 N 个事件后、本事件产出前：取消落库
                    self._tasks.status = STATUS_CANCELLED
                    self._flipped = True
                if self._flipped:
                    self.yielded_after_cancel += 1
                produced += 1
                yield event
        finally:
            self.closed = True


def _cancel_stream_events() -> list[Any]:
    """五块 delta + final 的事件序列（充足的事件数保证中止点后仍有残留）。"""
    return [
        StreamDelta(text="第一行\n"),
        StreamDelta(text="第二行\n"),
        StreamDelta(text="第三行\n"),
        StreamDelta(text="第四行\n"),
        StreamDelta(text="第五行"),
        StreamFinal(
            result=WorkflowMarkdownResult(markdown="第一行\n第二行\n第三行\n第四行\n第五行")
        ),
    ]


def test_stream_cancel_between_chunks_raises_and_closes_upstream(monkeypatch):
    """chunk 间取消：下一个检查点抛取消信号，已转发增量止步、上游流被关闭。

    - 节流窗口置 0（逐事件检查）获得确定性时序；
    - 取消信号是 GenerationCancelledError（沿节点调用栈上抛，由 runner 的取消
      分支完成 Provider 取消面登记 + cancelled 检查点——等价节点边界中止）；
    - 信号不经过 _forward_delta 的吞错防御（本用例 sink 正常，防御面由
      既有"坏 sink 不毁任务"用例单独锁定，二者互不掩盖）。
    """
    monkeypatch.setattr(generate_output_module, "CANCEL_CHECK_INTERVAL_SECONDS", 0.0)
    tasks = _MutableTaskRepository()
    provider = _ClosableStreamProvider(_cancel_stream_events(), tasks, flip_to_cancelled_after=2)
    sink = _SpySink()
    ctx = _run_context(provider, event_sink=sink, tasks=tasks)
    node = build_generate_output_node(ctx)

    with pytest.raises(GenerationCancelledError):
        node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    # 取消落库前的两条增量已转发；取消生效后的增量一律不投放（进度不撒谎）
    assert [data["text"] for _, data in sink.calls] == ["第一行\n", "第二行\n"]
    # 上游流被显式关闭（finally 观察口），且中止后只多拉取了一个事件用于触发检查
    assert provider.closed is True
    assert provider.yielded_after_cancel == 1
    # 中止路径不产出 markdown、不登记 delta 字数（captured 无产物语义字段）
    assert "delta_character_count" not in ctx.captured


def test_stream_cancel_check_first_event_before_any_delta(monkeypatch):
    """首个事件前必查一次：流刚开始任务已取消时，任何增量都不投放。"""
    monkeypatch.setattr(generate_output_module, "CANCEL_CHECK_INTERVAL_SECONDS", 0.0)
    tasks = _MutableTaskRepository(STATUS_CANCELLED)
    provider = _ClosableStreamProvider(_cancel_stream_events(), tasks, flip_to_cancelled_after=None)
    sink = _SpySink()
    node = build_generate_output_node(_run_context(provider, event_sink=sink, tasks=tasks))

    with pytest.raises(GenerationCancelledError):
        node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    assert sink.calls == []
    assert provider.closed is True


def test_stream_cancel_check_throttled_within_time_slice(monkeypatch):
    """时间片节流锁定：窗口内不重复查库，取消只在窗口边界生效。

    节流窗口拉满（1 小时）后，首查（首个事件前必查）通过、随后取消落库，
    剩余 chunk 全部照常转发并以 final 正常完成——这是"每 N 秒最多一次主键
    读"取舍的行为锁定：取消检测延迟上界 = 节流窗口 + 下一个 chunk 间隔。
    """
    monkeypatch.setattr(generate_output_module, "CANCEL_CHECK_INTERVAL_SECONDS", 3600.0)
    tasks = _MutableTaskRepository()
    provider = _ClosableStreamProvider(_cancel_stream_events(), tasks, flip_to_cancelled_after=1)
    sink = _SpySink()
    node = build_generate_output_node(_run_context(provider, event_sink=sink, tasks=tasks))

    result = node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    # 窗口内未被取消打断：五条 delta 全部转发、final 正常产出
    assert result == {"markdown": "第一行\n第二行\n第三行\n第四行\n第五行"}
    assert len(sink.calls) == 5
    assert provider.closed is True


def test_stream_closed_after_normal_completion():
    """正常完成路径同样确定性关闭上游流（耗尽后的 close 为幂等 no-op）。"""
    provider = _ClosableStreamProvider(
        _cancel_stream_events(), _MutableTaskRepository(), flip_to_cancelled_after=None
    )
    node = build_generate_output_node(_run_context(provider, event_sink=_SpySink()))

    result = node({"adapted_files": [_Adapted("材料A.txt", "正文")]})

    assert result["markdown"].startswith("第一行")
    assert provider.closed is True
