"""adaptation 模块单元测试（计划阶段 5 步骤 5 验收）。

覆盖四组断言：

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
4. 负向架构断言：adaptation 两模块源码不存在持久化/检索/网络写路径，
   对 src 的依赖只允许 errors 与包内 completeness，docstring 显式声明
   "不产生 DocumentUnit/Fact/Embedding/索引"。
"""

import dataclasses
import hashlib
import re
from pathlib import Path

import pytest

import src.agent.adaptation.markitdown_adapter as adapter_module
from src.agent.adaptation.markitdown_adapter import (
    SUPPORTED_MIME_TYPES,
    AdaptedFile,
    adapt_source_file,
)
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

# 被测模块源码路径（负向架构断言的扫描对象）
ADAPTATION_SOURCE_FILES = [
    Path(__file__).resolve().parents[2] / "src" / "agent" / "adaptation" / "markitdown_adapter.py",
    Path(__file__).resolve().parents[2] / "src" / "agent" / "adaptation" / "completeness.py",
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
    """docx：标题与段落文本（含中文与标记串）进入适配产物。"""
    content = _read_golden("sample.docx")
    result = adapt_source_file("sample.docx", GOLDEN_MIME_TYPES["sample.docx"], content)
    assert "合同来源文档" in result.text
    assert "EF-2026-DOCX" in result.text
    assert "乙方：上海应用技术大学" in result.text


def test_adapt_xlsx_golden_file_keeps_sheet_and_cells() -> None:
    """xlsx：sheet 名以标题形式、单元格值以表格行形式进入适配产物。"""
    content = _read_golden("sample.xlsx")
    result = adapt_source_file("sample.xlsx", GOLDEN_MIME_TYPES["sample.xlsx"], content)
    assert "报价明细" in result.text
    assert "EF-2026-XLSX" in result.text
    assert "资料整理服务" in result.text
    assert "4500" in result.text


def test_adapt_png_golden_file_honest_outcome() -> None:
    """png：诚实双分支——非空适配文本，或显式 FILE_UNREADABLE 文件级失败。

    markitdown 的图片转换只提取 EXIF 元数据与多模态 LLM 描述（不含 OCR）；
    本机无 exiftool、未配置 LLM，几何图形样本预期走 FILE_UNREADABLE 分支。
    双分支写法保证：未来环境具备元数据/描述能力时测试仍以真实验证通过，
    当前环境则验证"空产出必须显式失败"的契约，不伪造通过。
    """
    content = _read_golden("sample.png")
    try:
        result = adapt_source_file("sample.png", GOLDEN_MIME_TYPES["sample.png"], content)
    except EasyFillError as error:
        assert error.code == CODE_FILE_UNREADABLE
        assert error.details == {"file_name": "sample.png"}
    else:
        assert result.text.strip() != ""
        assert result.file_name == "sample.png"


# ---- 契约形状与确定性 -----------------------------------------------------------


def test_adapted_file_shape_is_frozen() -> None:
    """AdaptedFile 是冻结契约：字段集合（来源标识/文本/长度/哈希）不得漂移。"""
    field_names = {field.name for field in dataclasses.fields(AdaptedFile)}
    assert field_names == {"file_name", "text", "content_length", "content_hash"}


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
    """对 src 包的依赖白名单：仅允许 errors 与包内 completeness。

    adaptation 不 import persistence/providers/workflows/api（分层约束），
    保证本层不可能触发任何持久化写路径。
    """
    allowed = {"src.errors", "src.agent.adaptation.completeness"}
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
