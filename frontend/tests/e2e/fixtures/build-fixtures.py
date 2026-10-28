"""生成不含真实个人信息、可由后端适配器读取的确定性 DOCX / PDF 夹具。"""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent


def write_docx(name: str):
    """最小合法 OOXML；内容带文件名使不同资料的 Hash 不会误判重复。"""
    parts = {
        "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        "_rels/.rels": '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        "word/document.xml": f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{name}：合成测试学生的项目申请与实习经历，无真实个人信息。</w:t></w:r></w:p></w:body></w:document>',
    }
    with ZipFile(ROOT / name, "w", ZIP_DEFLATED) as archive:
        for part, content in parts.items():
            item = ZipInfo(part, date_time=(2026, 1, 1, 0, 0, 0))
            item.compress_type = ZIP_DEFLATED
            archive.writestr(item, content)


def write_pdf(name: str, index: int):
    """单页标准 PDF，显式 xref/stream 长度；编号使独立资料拥有独立内容摘要。"""
    content = f'BT /F1 12 Tf 72 720 Td (Synthetic EasyFill document {index}. Student A. Score 95.) Tj ET'.encode()
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>', b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', b'<< /Length ' + str(len(content)).encode() + b' >>\nstream\n' + content + b'\nendstream']
    data = bytearray(b'%PDF-1.4\n')
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f'{number} 0 obj\n'.encode() + obj + b'\nendobj\n')
    xref = len(data)
    data.extend(f'xref\n0 {len(objects)+1}\n0000000000 65535 f \n'.encode())
    for offset in offsets:
        data.extend(f'{offset:010d} 00000 n \n'.encode())
    data.extend(f'trailer\n<< /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
    (ROOT / name).write_bytes(data)


for docx in ['个人简历.docx', '实习证明.docx', '推荐信-模拟Provider拒绝.docx']:
    write_docx(docx)
for index, pdf in enumerate(['成绩单.pdf', '家庭情况说明.pdf', '本科成绩单.pdf', '实习证明-模拟AI超时.pdf'], 1):
    write_pdf(pdf, index)
