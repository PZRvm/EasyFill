"""MarkItDown 逐文件内容适配服务（backend-structure §1/§4/§5 Adaptation 层）。

按声明的 MIME 把单份来源文件字节流交给 MarkItDown 转成模型可读文本，覆盖
五类来源：application/pdf、docx、xlsx、text/plain、image/png、image/jpeg。
逐文件独立转换、独立成败：任一文件失败即抛 EasyFillError，不做跳过、不做
降级、不自动重试；整批原子语义（任一文件失败整批失败）由调用方——步骤 8
的生成工作流与服务层——组合，本模块"抛出即算"单文件失败。

错误归一口径（与冻结契约一致）：
- MIME 不在支持集 → FILE_UNSUPPORTED（HTTP 400，转换器不启动）；
- 二进制损坏或 MarkItDown 转换抛出任何异常 → FILE_UNREADABLE（HTTP 400）；
- 适配产出 strip 后为空 → FILE_UNREADABLE（completeness.ensure_adapted_text_readable）。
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
import threading
from dataclasses import dataclass

from markitdown import MarkItDown, StreamInfo

from src.agent.adaptation.completeness import ensure_adapted_text_readable
from src.errors import CODE_FILE_UNREADABLE, CODE_FILE_UNSUPPORTED, EasyFillError

_logger = logging.getLogger(__name__)

# 支持集即 MIME 分派白名单：不在集合内的声明直接归一 FILE_UNSUPPORTED，
# 不进入 MarkItDown（防止其宽松回退链——如把损坏文件当纯文本/zip 展开——
# 吞掉本应文件级失败的场景）
SUPPORTED_MIME_TYPES: frozenset[str] = frozenset(
    {
        "text/plain",
        "application/pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "image/png",
        "image/jpeg",
    }
)

# 对外固定脱敏文案：不含转换器内部异常与文件内容（契约测试直接断言）
FILE_UNSUPPORTED_MESSAGE = "来源文件类型不在支持范围内"
FILE_UNREADABLE_MESSAGE = "来源文件无法读取：文件损坏或适配失败"


@dataclass(frozen=True)
class AdaptedFile:
    """单份来源文件的适配产物（纯内存值对象，无任何持久化语义）。

    - file_name：来源标识，已净化为纯文件名（不含任何路径成分）；
    - text：MarkItDown 适配出的模型可读文本，完整表示、不截断、不摘要；
    - content_length：适配文本长度（字符数），供容量复核按适配后实际内容精算；
    - content_hash：原始来源字节流的 SHA-256 hex，供文件集合指纹/幂等判断
      （绑定"来源文件内容"而非适配器实现版本，保证跨版本可复现）。
    """

    file_name: str
    text: str
    content_length: int
    content_hash: str


def normalize_mime_type(mime_type: str) -> str:
    """规范化 MIME：剥离参数段（如 ;charset=utf-8）、去首尾空白并转小写。

    multipart 上传侧的 Content-Type 可能携带 charset 参数，分派键必须是
    规范化后的主类型，避免同一类型因参数差异被判为不支持。
    """
    return mime_type.split(";", 1)[0].strip().lower()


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


def adapt_source_file(file_name: str, mime_type: str, content: bytes) -> AdaptedFile:
    """把单份来源文件字节流适配为模型可读文本（本模块对外唯一入口）。

    逐文件独立成败，三类文件级失败均抛 EasyFillError（details 只含 file_name）：
    1. 规范化 MIME 不在 SUPPORTED_MIME_TYPES → FILE_UNSUPPORTED；
    2. MarkItDown 转换抛出任何异常（损坏 PDF/DOCX/XLSX、解压失败、解码失败
       等）→ 统一归一 FILE_UNREADABLE；
    3. 适配产出 strip 后为空 → FILE_UNREADABLE（completeness 校验）。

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

    # 闸口 2：产出完整性（非空可读）校验，失败由 completeness 归一 FILE_UNREADABLE
    adapted_text = ensure_adapted_text_readable(safe_name, adapted_text)

    _logger.debug(
        "来源文件适配完成：file=%s mime=%s bytes=%d adapted_chars=%d",
        safe_name,
        normalized_mime,
        len(content),
        len(adapted_text),
    )
    return AdaptedFile(
        file_name=safe_name,
        text=adapted_text,
        content_length=len(adapted_text),
        content_hash=content_hash,
    )
