"""Turn an uploaded file into pages of text plus tables.

Engine per input, from the Inferazo document-parsing test (FACTS.md, "Document parsing", 16 Dec 2026;
licence-safe picks only):
  - PDF with a text layer: pdfplumber (MIT). CER 6.4 with word F1 99.5 on clean PDFs, 0.067 s/page
    on CPU, about 15x faster than Tika. Tables from pdfplumber's table finder in M1.
  - Scanned PDF pages and images: Indra Tiny (indra-ocr, variant "tiny"; code and weights Apache-2.0),
    the best licence-safe CPU OCR in the test: scan CER 4.2 at 0.751 s/page. The default Indra OCR
    weights are OpenRAIL-M (not OSI) and are never loaded here.
  - DOCX: python-docx (MIT), paragraphs and tables in document order.
  - XLSX: openpyxl (MIT), one page per sheet, cell values as a table (formulas as their cached value, else text).
  - PPTX: python-pptx (MIT), one page per slide: text frames, tables and speaker notes.
  - Plain text / Markdown: decoded as UTF-8.
"""

from __future__ import annotations

import io
import os
import threading
from dataclasses import asdict, dataclass, field

MIN_TEXT_CHARS = int(os.environ.get("PARSER_MIN_TEXT_CHARS", "20"))
OCR_DPI = int(os.environ.get("PARSER_OCR_DPI", "200"))
MAX_PAGES = int(os.environ.get("PARSER_MAX_PAGES", "500"))


@dataclass
class Page:
    page: int
    text: str
    tables: list[list[list[str]]] = field(default_factory=list)
    engine: str = ""


@dataclass
class ParseResult:
    kind: str
    pages: list[Page]

    def to_dict(self) -> dict:
        return {"kind": self.kind, "pages": [asdict(p) for p in self.pages]}


class UnsupportedFile(ValueError):
    pass


_ocr_lock = threading.Lock()
_ocr = None


def _indra():
    """Load Indra Tiny once. Models come from INDRA_OCR_MODEL_DIR (pre-downloaded in the image)."""
    global _ocr
    with _ocr_lock:
        if _ocr is None:
            import indra_ocr

            model_dir = os.environ.get("INDRA_OCR_MODEL_DIR") or None
            _ocr = indra_ocr.load(
                path=model_dir,
                variant="tiny",
                threads=int(os.environ.get("PARSER_OCR_THREADS", "2")),
                math=False,
            )
        return _ocr


def _ocr_gray(gray) -> str:
    page = _indra().ocr(gray)
    return (getattr(page, "text", None) or getattr(page, "markdown", "") or "").strip()


def _clean_table(t) -> list[list[str]]:
    return [[(c or "").strip() for c in row] for row in t if row and any(c for c in row)]


def parse_pdf(data: bytes) -> ParseResult:
    import numpy as np
    import pdfplumber
    import pypdfium2 as pdfium

    pages: list[Page] = []
    pdf_doc = None
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        for i, p in enumerate(pdf.pages[:MAX_PAGES]):
            text = (p.extract_text() or "").strip()
            tables = [_clean_table(t) for t in (p.extract_tables() or [])]
            tables = [t for t in tables if t]
            if len(text) >= MIN_TEXT_CHARS:
                pages.append(Page(page=i + 1, text=text, tables=tables, engine="pdfplumber"))
                continue
            # No usable text layer: a scan. Render the page and OCR it.
            if pdf_doc is None:
                pdf_doc = pdfium.PdfDocument(data)
            bitmap = pdf_doc[i].render(scale=OCR_DPI / 72, grayscale=True)
            gray = np.ascontiguousarray(bitmap.to_numpy())
            if gray.ndim == 3:
                gray = gray[:, :, 0]
            pages.append(Page(page=i + 1, text=_ocr_gray(gray), tables=[], engine="indra-tiny"))
    return ParseResult(kind="pdf", pages=pages)


def parse_image(data: bytes) -> ParseResult:
    import cv2
    import numpy as np

    arr = np.frombuffer(data, dtype=np.uint8)
    gray = cv2.imdecode(arr, cv2.IMREAD_GRAYSCALE)
    if gray is None:
        raise UnsupportedFile("Could not decode image")
    return ParseResult(kind="image", pages=[Page(page=1, text=_ocr_gray(gray), engine="indra-tiny")])


def parse_docx(data: bytes) -> ParseResult:
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    d = docx.Document(io.BytesIO(data))
    parts: list[str] = []
    tables: list[list[list[str]]] = []
    for block in d.element.body.iterchildren():
        tag = block.tag.rsplit("}", 1)[-1]
        if tag == "p":
            t = Paragraph(block, d).text.strip()
            if t:
                parts.append(t)
        elif tag == "tbl":
            rows = [[c.text.strip() for c in r.cells] for r in Table(block, d).rows]
            rows = [r for r in rows if any(r)]
            if rows:
                tables.append(rows)
                parts.append("\n".join(" | ".join(r) for r in rows))
    return ParseResult(kind="docx", pages=[Page(page=1, text="\n\n".join(parts), tables=tables, engine="python-docx")])


def parse_xlsx(data: bytes) -> ParseResult:
    from openpyxl import load_workbook

    wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    pages: list[Page] = []
    for i, ws in enumerate(wb.worksheets[:MAX_PAGES]):
        rows: list[list[str]] = []
        for r in ws.iter_rows(values_only=True):
            cells = ["" if v is None else str(v).strip() for v in r]
            if any(cells):
                rows.append(cells)
            if len(rows) >= 20_000:
                break
        text = f"{ws.title}\n" + "\n".join(" | ".join(r) for r in rows)
        pages.append(Page(page=i + 1, text=text.strip(), tables=[rows] if rows else [], engine="openpyxl"))
    wb.close()
    return ParseResult(kind="xlsx", pages=pages)


def parse_pptx(data: bytes) -> ParseResult:
    from pptx import Presentation

    prs = Presentation(io.BytesIO(data))
    pages: list[Page] = []
    for i, slide in enumerate(list(prs.slides)[:MAX_PAGES]):
        parts: list[str] = []
        tables: list[list[list[str]]] = []
        for shape in slide.shapes:
            if shape.has_text_frame and shape.text_frame.text.strip():
                parts.append(shape.text_frame.text.strip())
            if getattr(shape, "has_table", False) and shape.has_table:
                rows = [[c.text.strip() for c in r.cells] for r in shape.table.rows]
                rows = [r for r in rows if any(r)]
                if rows:
                    tables.append(rows)
                    parts.append("\n".join(" | ".join(r) for r in rows))
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame.text.strip():
            parts.append("Notes: " + slide.notes_slide.notes_text_frame.text.strip())
        pages.append(Page(page=i + 1, text="\n\n".join(parts), tables=tables, engine="python-pptx"))
    return ParseResult(kind="pptx", pages=pages)


def parse_text(data: bytes) -> ParseResult:
    return ParseResult(kind="text", pages=[Page(page=1, text=data.decode("utf-8", errors="replace").strip(), engine="text")])


IMAGE_EXT = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}


def detect_kind(filename: str, data: bytes) -> str:
    name = filename.lower()
    if data[:5] == b"%PDF-" or name.endswith(".pdf"):
        return "pdf"
    if name.endswith(".docx") or (data[:2] == b"PK" and name.endswith(".docx")):
        return "docx"
    if name.endswith(".xlsx"):
        return "xlsx"
    if name.endswith(".pptx"):
        return "pptx"
    if any(name.endswith(e) for e in IMAGE_EXT) or data[:8] == b"\x89PNG\r\n\x1a\n" or data[:3] == b"\xff\xd8\xff":
        return "image"
    if name.endswith((".txt", ".md", ".markdown", ".csv")):
        return "text"
    raise UnsupportedFile(f"Unsupported file type: {filename}")


def parse(filename: str, data: bytes) -> ParseResult:
    kind = detect_kind(filename, data)
    return {
        "pdf": parse_pdf,
        "docx": parse_docx,
        "xlsx": parse_xlsx,
        "pptx": parse_pptx,
        "image": parse_image,
        "text": parse_text,
    }[kind](data)
