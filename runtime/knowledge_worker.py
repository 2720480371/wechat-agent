"""Local parser boundary. Only the uploaded file path is read; no WeChat history.

Text/PDF parsers and fixed-size chunking: AstrBot abf6830719, AGPL-3.0-or-later.
See vendor/astrbot/NOTICE.md. DOCX uses python-docx, not a chat model.
"""
import asyncio
import io
import json
import sys
from pathlib import Path

from vendor.astrbot.chunking.fixed_size import FixedSizeChunker
from vendor.astrbot.parsers.text_parser import TextParser


async def main():
    request = json.load(sys.stdin)
    name = request["name"]
    content = Path(request["path"]).read_bytes()
    extension = Path(name).suffix.lower()
    if extension in (".txt", ".md", ".markdown", ".csv", ".json"):
        text = (await TextParser().parse(content, name)).text
    elif extension == ".pdf":
        from vendor.astrbot.parsers.pdf_parser import PDFParser
        text = (await PDFParser().parse(content, name)).text
        if not text.strip():
            raise ValueError("PDF 未提取到文字，可能是扫描件；本产品尚未配置文档 OCR，请上传可提取文本的 PDF。")
    elif extension == ".docx":
        from docx import Document
        doc = Document(io.BytesIO(content))
        text = "\n".join([p.text for p in doc.paragraphs] + [" | ".join(c.text for c in row.cells) for t in doc.tables for row in t.rows])
    else:
        raise ValueError("不支持此文件格式；请使用 TXT、Markdown、文本 PDF 或 DOCX。")
    if not text.strip():
        raise ValueError("文档没有可索引的文字。")
    chunks = await FixedSizeChunker(request["chunkSize"], request["overlap"]).chunk(text)
    if len(chunks) > 1000:
        raise ValueError("单份资料超过 1000 个片段，请拆分资料或增大分块长度。")
    print(json.dumps({"textLength": len(text), "chunks": chunks}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
        sys.exit(1)
