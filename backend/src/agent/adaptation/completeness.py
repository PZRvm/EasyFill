"""适配产出完整性校验（backend-structure §4 Adaptation 层职责）。

MarkItDown 适配完成后、结果交给容量复核前，必须先确认产出"非空且覆盖文件
可读内容"。该契约的可实现代理是：适配文本 strip 后非空——产出为空意味着
没有任何可读内容被提取出来（空文件、无可读元数据的图片、损坏容器的常见
结局均为空产出）。

失败归一：产出为空统一抛 FILE_UNREADABLE（HTTP 400、不可重试），details
只放净化后的 file_name 用于文件级定位，禁止携带路径与文件内容正文。

负向保证：本模块只做纯内存字符串校验，没有任何持久化写路径，也不产生
DocumentUnit/Fact/Embedding/FTS/向量索引（架构上即满足，见模块导入面）。
"""

from src.errors import CODE_FILE_UNREADABLE, EasyFillError

# 对外固定脱敏文案：不透出转换器内部异常原文（原文只允许进服务端日志）
FILE_UNREADABLE_EMPTY_OUTPUT_MESSAGE = "来源文件无法读取：适配产出为空或不包含可读内容"


def ensure_adapted_text_readable(file_name: str, adapted_text: str) -> str:
    """校验单份文件的适配产出非空可读，失败抛 FILE_UNREADABLE。

    - adapted_text 为空串、None 或仅含空白字符（空格/换行/制表符等）都视为
      "无可读内容"，因为 MarkItDown 对空文本流会产出空串或纯换行；
    - 校验通过时原样返回适配文本：适配层不截断、不摘要、不裁剪，完整性
      校验只做"读得到内容"的判定，不改动内容本身；
    - file_name 由调用方（markitdown_adapter）预先净化为纯文件名，本函数
      不再接触任何路径形态，保证 details 中永不出现路径。
    """
    if not adapted_text or not adapted_text.strip():
        raise EasyFillError(
            CODE_FILE_UNREADABLE,
            FILE_UNREADABLE_EMPTY_OUTPUT_MESSAGE,
            status_code=400,
            retryable=False,
            details={"file_name": file_name},
        )
    return adapted_text
