"""Render office files from a structured spec (Docs, gap item "documents bots and people make").

The model never writes code here: it writes a JSON spec (checked again in the web app, packages/rag/src/office.ts),
and this module turns it into a file with OSI-licensed libraries only:
  - Word (.docx):        python-docx (MIT)
  - Excel (.xlsx):       openpyxl (MIT)
  - PowerPoint (.pptx):  python-pptx (MIT; pulls in XlsxWriter BSD-2-Clause and lxml BSD-3-Clause)
  - PDF:                 ReportLab open-source toolkit (BSD-3-Clause), with DejaVu fonts when installed so text
                         outside Latin-1 prints (fonts-dejavu-core in the image; Bitstream Vera licence)
  - Markdown:            plain text

Spec shapes (anything else is dropped, every list and string is capped):
  document  {"title", "subtitle"?, "blocks": [{"type": "heading", "level": 1-3, "text"} | {"type": "paragraph", "text"}
            | {"type": "bullets"|"numbered", "items": [str]} | {"type": "table", "header": [str], "rows": [[str]]}
            | {"type": "quote"|"code", "text"} | {"type": "page_break"} | {"type": "rule"}]}
            Inline **bold**, *italic* and `code` in text.
  sheet     {"title", "sheets": [{"name", "columns": [str], "rows": [[str|number|bool|null]]}]}
            A cell starting with "=" is a formula only when it uses plain cell references and a short list of
            functions (SUM, AVERAGE, ...); anything else (external links, DDE, HYPERLINK, ...) is written as text.
  slides    {"title", "subtitle"?, "slides": [{"title", "bullets": [str], "notes"?, "table"?: {"header", "rows"}}]}

Brand (the workspace's, Settings): {"name", "color": "#RRGGBB", "accent": "#RRGGBB", "font", "logo"?: base64 PNG/JPEG}.
"""

from __future__ import annotations

import base64
import io
import os
import re
from typing import Any

FORMATS = {"docx", "xlsx", "pptx", "pdf", "md"}
KIND_OF = {"docx": "document", "pdf": "document", "md": "document", "xlsx": "sheet", "pptx": "slides"}
MIME = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "pdf": "application/pdf",
    "md": "text/markdown; charset=utf-8",
}

MAX_BLOCKS = 800
MAX_TEXT = 20_000
MAX_ROWS = 5_000
MAX_COLS = 50
MAX_SHEETS = 20
MAX_SLIDES = 100
MAX_ITEMS = 200
MAX_LOGO = 512 * 1024

FORMULA_FUNCS = {"SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA", "ROUND", "IF", "ABS", "AVERAGEIF", "SUMIF", "COUNTIF"}
_FORMULA_TOKEN = re.compile(r"[A-Z]+(?=\()|\$?[A-Z]{1,3}\$?\d{1,7}|\d+(?:\.\d+)?|\"[^\"]{0,100}\"|[-+*/(),:<>= .%&]")


class SpecError(ValueError):
    pass


def _s(v: Any, cap: int = MAX_TEXT) -> str:
    if v is None:
        return ""
    return str(v)[:cap]


def _color(v: Any, default: str) -> str:
    s = _s(v, 10).strip()
    return s.lstrip("#").upper() if re.fullmatch(r"#?[0-9A-Fa-f]{6}", s) else default


def brand_of(raw: Any) -> dict:
    b = raw if isinstance(raw, dict) else {}
    logo = None
    if isinstance(b.get("logo"), str) and b["logo"]:
        try:
            data = base64.b64decode(b["logo"], validate=True)
            if len(data) <= MAX_LOGO and (data[:8] == b"\x89PNG\r\n\x1a\n" or data[:3] == b"\xff\xd8\xff"):
                logo = data
        except Exception:
            logo = None
    font = _s(b.get("font"), 40).strip()
    if not re.fullmatch(r"[A-Za-z0-9 ]{1,40}", font or ""):
        font = "Calibri"
    return {
        "name": _s(b.get("name"), 120),
        "color": _color(b.get("color"), "1F3A5F"),
        "accent": _color(b.get("accent"), "2F80ED"),
        "font": font,
        "logo": logo,
    }


def safe_formula(v: str) -> bool:
    """A formula we write as a formula: plain references, numbers, quoted text and allowed functions only."""
    body = v[1:]
    if not body or len(body) > 300 or "!" in body or "[" in body:
        return False
    pos = 0
    for m in _FORMULA_TOKEN.finditer(body.upper()):
        if m.start() != pos:
            return False
        tok = m.group(0)
        if re.fullmatch(r"[A-Z]+", tok) and tok not in FORMULA_FUNCS:
            return False
        pos = m.end()
    return pos == len(body)


# ------------------------------------------------------------------------------------------------- inline text

_INLINE = re.compile(r"(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)")


def runs(text: str) -> list[tuple[str, bool, bool, bool]]:
    """**bold**, *italic*, `code` -> (text, bold, italic, code) pieces."""
    out: list[tuple[str, bool, bool, bool]] = []
    for part in _INLINE.split(text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            out.append((part[2:-2], True, False, False))
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            out.append((part[1:-1], False, False, True))
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            out.append((part[1:-1], False, True, False))
        else:
            out.append((part, False, False, False))
    return out


def plain(text: str) -> str:
    return "".join(r[0] for r in runs(text))


# ------------------------------------------------------------------------------------------------- spec cleaning


def _rows(v: Any, cols: int | None = None) -> list[list[Any]]:
    rows = []
    for r in (v if isinstance(v, list) else [])[:MAX_ROWS]:
        if not isinstance(r, list):
            continue
        cells = []
        for c in r[: cols or MAX_COLS]:
            cells.append(c if c is None or isinstance(c, (int, float)) else _s(c, 2000))
        rows.append(cells)
    return rows


def clean_document(spec: Any) -> dict:
    s = spec if isinstance(spec, dict) else {}
    blocks = []
    for b in (s.get("blocks") if isinstance(s.get("blocks"), list) else [])[:MAX_BLOCKS]:
        if not isinstance(b, dict):
            continue
        t = b.get("type")
        if t == "heading":
            lvl = b.get("level") if b.get("level") in (1, 2, 3) else 2
            blocks.append({"type": t, "level": lvl, "text": _s(b.get("text"), 300)})
        elif t in ("paragraph", "quote", "code"):
            blocks.append({"type": t, "text": _s(b.get("text"))})
        elif t in ("bullets", "numbered"):
            items = [_s(i, 2000) for i in (b.get("items") or [])[:MAX_ITEMS] if isinstance(i, (str, int, float))]
            blocks.append({"type": t, "items": items})
        elif t == "table":
            header = [_s(h, 200) for h in (b.get("header") or [])[:MAX_COLS]]
            rows = [[_s(c, 2000) for c in r] for r in _rows(b.get("rows"), len(header) or None)]
            if header or rows:
                blocks.append({"type": t, "header": header, "rows": rows})
        elif t in ("page_break", "rule"):
            blocks.append({"type": t})
    return {"title": _s(s.get("title"), 200) or "Document", "subtitle": _s(s.get("subtitle"), 300), "blocks": blocks}


def clean_sheet(spec: Any) -> dict:
    s = spec if isinstance(spec, dict) else {}
    sheets = []
    for i, sh in enumerate((s.get("sheets") if isinstance(s.get("sheets"), list) else [])[:MAX_SHEETS]):
        if not isinstance(sh, dict):
            continue
        name = re.sub(r"[\[\]:*?/\\]", " ", _s(sh.get("name"), 31)).strip() or f"Sheet{i + 1}"
        columns = [_s(c, 200) for c in (sh.get("columns") or [])[:MAX_COLS]]
        sheets.append({"name": name, "columns": columns, "rows": _rows(sh.get("rows"))})
    if not sheets:
        sheets = [{"name": "Sheet1", "columns": [], "rows": []}]
    return {"title": _s(s.get("title"), 200) or "Spreadsheet", "sheets": sheets}


def clean_slides(spec: Any) -> dict:
    s = spec if isinstance(spec, dict) else {}
    slides = []
    for sl in (s.get("slides") if isinstance(s.get("slides"), list) else [])[:MAX_SLIDES]:
        if not isinstance(sl, dict):
            continue
        tbl = sl.get("table") if isinstance(sl.get("table"), dict) else None
        table = None
        if tbl:
            header = [_s(h, 200) for h in (tbl.get("header") or [])[:12]]
            rows = [[_s(c, 500) for c in r] for r in _rows(tbl.get("rows"), len(header) or 12)[:30]]
            table = {"header": header, "rows": rows}
        slides.append(
            {
                "title": _s(sl.get("title"), 200),
                "bullets": [_s(b, 500) for b in (sl.get("bullets") or [])[:20] if isinstance(b, (str, int, float))],
                "notes": _s(sl.get("notes"), 5000),
                "table": table,
            }
        )
    return {"title": _s(s.get("title"), 200) or "Presentation", "subtitle": _s(s.get("subtitle"), 300), "slides": slides}


# ------------------------------------------------------------------------------------------------- Markdown


def render_md(spec: dict, brand: dict) -> bytes:
    lines = [f"# {spec['title']}"]
    if spec["subtitle"]:
        lines += ["", f"*{spec['subtitle']}*"]
    for b in spec["blocks"]:
        lines.append("")
        t = b["type"]
        if t == "heading":
            lines.append("#" * (b["level"] + 1) + " " + b["text"])
        elif t == "paragraph":
            lines.append(b["text"])
        elif t == "quote":
            lines += ["> " + ln for ln in b["text"].split("\n")]
        elif t == "code":
            lines += ["```", b["text"], "```"]
        elif t == "bullets":
            lines += ["- " + i for i in b["items"]]
        elif t == "numbered":
            lines += [f"{n}. {i}" for n, i in enumerate(b["items"], 1)]
        elif t == "table":
            esc = lambda c: str(c).replace("|", "\\|").replace("\n", " ")  # noqa: E731
            width = max([len(b["header"])] + [len(r) for r in b["rows"]])
            header = b["header"] + [""] * (width - len(b["header"]))
            lines.append("| " + " | ".join(esc(h) for h in header) + " |")
            lines.append("|" + "---|" * width)
            for r in b["rows"]:
                lines.append("| " + " | ".join(esc(c) for c in r + [""] * (width - len(r))) + " |")
        elif t in ("rule", "page_break"):
            lines.append("---")
    return ("\n".join(lines) + "\n").encode("utf-8")


# ------------------------------------------------------------------------------------------------- Word


def render_docx(spec: dict, brand: dict) -> bytes:
    import docx
    from docx.enum.text import WD_BREAK
    from docx.shared import Pt, RGBColor

    d = docx.Document()
    color = RGBColor.from_string(brand["color"])
    normal = d.styles["Normal"]
    normal.font.name = brand["font"]
    normal.font.size = Pt(11)
    for name in ("Title", "Heading 1", "Heading 2", "Heading 3"):
        st = d.styles[name]
        st.font.name = brand["font"]
        st.font.color.rgb = color
    d.core_properties.title = spec["title"]
    d.core_properties.author = brand["name"] or "Inferazo"

    if brand["logo"]:
        try:
            d.sections[0].header.paragraphs[0].add_run().add_picture(io.BytesIO(brand["logo"]), height=Pt(28))
        except Exception:
            pass
    d.add_heading(spec["title"], level=0)
    if spec["subtitle"]:
        d.add_paragraph(spec["subtitle"], style="Subtitle")

    def fill(p, text: str):
        for t, bold, italic, code in runs(text):
            r = p.add_run(t)
            r.bold = bold or None
            r.italic = italic or None
            if code:
                r.font.name = "Courier New"

    for b in spec["blocks"]:
        t = b["type"]
        if t == "heading":
            d.add_heading(plain(b["text"]), level=b["level"])
        elif t == "paragraph":
            fill(d.add_paragraph(), b["text"])
        elif t == "quote":
            fill(d.add_paragraph(style="Quote"), b["text"])
        elif t == "code":
            p = d.add_paragraph()
            r = p.add_run(b["text"])
            r.font.name = "Courier New"
        elif t in ("bullets", "numbered"):
            for i in b["items"]:
                fill(d.add_paragraph(style="List Bullet" if t == "bullets" else "List Number"), i)
        elif t == "table":
            width = max([len(b["header"])] + [len(r) for r in b["rows"]] + [1])
            tbl = d.add_table(rows=0, cols=width)
            tbl.style = "Table Grid"
            if b["header"]:
                cells = tbl.add_row().cells
                for i, h in enumerate(b["header"]):
                    cells[i].text = ""
                    run = cells[i].paragraphs[0].add_run(plain(h))
                    run.bold = True
                    run.font.color.rgb = color
            for r in b["rows"]:
                cells = tbl.add_row().cells
                for i, c in enumerate(r):
                    cells[i].text = plain(str(c))
        elif t == "page_break":
            d.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
        elif t == "rule":
            d.add_paragraph("_" * 40)
    out = io.BytesIO()
    d.save(out)
    return out.getvalue()


# ------------------------------------------------------------------------------------------------- Excel


def render_xlsx(spec: dict, brand: dict) -> bytes:
    from openpyxl import Workbook
    from openpyxl.cell.cell import TYPE_STRING
    from openpyxl.styles import Font, PatternFill

    wb = Workbook()
    wb.remove(wb.active)
    wb.properties.title = spec["title"]
    wb.properties.creator = brand["name"] or "Inferazo"
    head_font = Font(name=brand["font"], bold=True, color="FFFFFF")
    head_fill = PatternFill("solid", fgColor=brand["color"])
    body_font = Font(name=brand["font"])
    seen: set[str] = set()
    for sh in spec["sheets"]:
        name = sh["name"]
        while name.lower() in seen:
            name = (name[:28] + "_" + str(len(seen)))[:31]
        seen.add(name.lower())
        ws = wb.create_sheet(name)
        r0 = 1
        if sh["columns"]:
            for j, c in enumerate(sh["columns"], 1):
                cell = ws.cell(row=1, column=j, value=c)
                cell.data_type = TYPE_STRING
                cell.font = head_font
                cell.fill = head_fill
                ws.column_dimensions[cell.column_letter].width = max(10, min(50, len(c) + 4))
            ws.freeze_panes = "A2"
            r0 = 2
        for i, row in enumerate(sh["rows"]):
            for j, v in enumerate(row, 1):
                cell = ws.cell(row=r0 + i, column=j)
                if isinstance(v, str) and v.startswith("=") and safe_formula(v):
                    cell.value = v
                elif isinstance(v, str):
                    cell.value = v
                    cell.data_type = TYPE_STRING  # never a formula
                else:
                    cell.value = v
                cell.font = body_font
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


# ------------------------------------------------------------------------------------------------- PowerPoint


def render_pptx(spec: dict, brand: dict) -> bytes:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.util import Inches, Pt

    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    prs.core_properties.title = spec["title"]
    prs.core_properties.author = brand["name"] or "Inferazo"
    color = RGBColor.from_string(brand["color"])
    accent = RGBColor.from_string(brand["accent"])

    def style(tf, size: int, rgb=None, bold=False):
        for p in tf.paragraphs:
            for r in p.runs:
                r.font.name = brand["font"]
                r.font.size = Pt(size)
                r.font.bold = bold or None
                if rgb is not None:
                    r.font.color.rgb = rgb

    def logo(slide):
        if brand["logo"]:
            try:
                slide.shapes.add_picture(io.BytesIO(brand["logo"]), Inches(12.0), Inches(0.25), height=Inches(0.6))
            except Exception:
                pass

    s = prs.slides.add_slide(prs.slide_layouts[0])
    s.shapes.title.text = spec["title"]
    style(s.shapes.title.text_frame, 40, color, True)
    if len(s.placeholders) > 1:
        s.placeholders[1].text = spec["subtitle"] or brand["name"]
        style(s.placeholders[1].text_frame, 20, accent)
    logo(s)

    for sl in spec["slides"]:
        layout = prs.slide_layouts[5] if sl["table"] else prs.slide_layouts[1]
        s = prs.slides.add_slide(layout)
        s.shapes.title.text = sl["title"]
        style(s.shapes.title.text_frame, 32, color, True)
        if sl["table"]:
            t = sl["table"]
            width = max([len(t["header"])] + [len(r) for r in t["rows"]] + [1])
            nrows = len(t["rows"]) + (1 if t["header"] else 0)
            shape = s.shapes.add_table(max(1, nrows), width, Inches(0.6), Inches(1.6), Inches(12), Inches(0.4) * max(1, nrows))
            grid = shape.table
            r0 = 0
            if t["header"]:
                for j, h in enumerate(t["header"]):
                    grid.cell(0, j).text = plain(h)
                r0 = 1
            for i, row in enumerate(t["rows"]):
                for j, c in enumerate(row):
                    grid.cell(r0 + i, j).text = plain(str(c))
        else:
            body = s.placeholders[1].text_frame
            for k, b in enumerate(sl["bullets"]):
                p = body.paragraphs[0] if k == 0 else body.add_paragraph()
                p.text = plain(b)
            style(body, 20)
        if sl["notes"]:
            s.notes_slide.notes_text_frame.text = sl["notes"]
        logo(s)
    out = io.BytesIO()
    prs.save(out)
    return out.getvalue()


# ------------------------------------------------------------------------------------------------- PDF

_DEJAVU = "/usr/share/fonts/truetype/dejavu"
_fonts_ready: dict[str, tuple[str, str]] = {}


def _pdf_fonts(font: str) -> tuple[str, str]:
    """(regular, bold) font names: DejaVu when installed (Unicode), else the PDF base fonts (Latin-1)."""
    serif = bool(re.search(r"serif|georgia|times|garamond|cambria", font, re.I)) and "sans" not in font.lower()
    key = "serif" if serif else "sans"
    if key in _fonts_ready:
        return _fonts_ready[key]
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    base = "DejaVuSerif" if serif else "DejaVuSans"
    reg, bold = os.path.join(_DEJAVU, f"{base}.ttf"), os.path.join(_DEJAVU, f"{base}-Bold.ttf")
    if os.path.exists(reg) and os.path.exists(bold):
        pdfmetrics.registerFont(TTFont(base, reg))
        pdfmetrics.registerFont(TTFont(base + "-Bold", bold))
        _fonts_ready[key] = (base, base + "-Bold")
    else:
        _fonts_ready[key] = ("Times-Roman", "Times-Bold") if serif else ("Helvetica", "Helvetica-Bold")
    return _fonts_ready[key]


def _pdf_inline(text: str) -> str:
    from xml.sax.saxutils import escape

    out = []
    for t, bold, italic, code in runs(text):
        e = escape(t)
        if code:
            e = f'<font face="Courier">{e}</font>'
        if bold:
            e = f"<b>{e}</b>"
        if italic:
            e = f"<i>{e}</i>"
        out.append(e)
    return "".join(out).replace("\n", "<br/>")


def render_pdf(spec: dict, brand: dict) -> bytes:
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import mm
    from reportlab.platypus import (
        HRFlowable,
        Image,
        ListFlowable,
        ListItem,
        PageBreak,
        Paragraph,
        Preformatted,
        SimpleDocTemplate,
        Spacer,
        Table,
        TableStyle,
    )

    regular, bold = _pdf_fonts(brand["font"])
    color = colors.HexColor("#" + brand["color"])
    accent = colors.HexColor("#" + brand["accent"])
    ss = getSampleStyleSheet()
    body = ParagraphStyle("body", parent=ss["BodyText"], fontName=regular, fontSize=10.5, leading=14)
    title = ParagraphStyle("title", parent=ss["Title"], fontName=bold, textColor=color, alignment=0)
    subtitle = ParagraphStyle("sub", parent=body, textColor=accent, fontSize=13, leading=17)
    heads = {
        n: ParagraphStyle(f"h{n}", parent=ss[f"Heading{n}"], fontName=bold, textColor=color) for n in (1, 2, 3)
    }
    quote = ParagraphStyle("quote", parent=body, leftIndent=12, textColor=colors.HexColor("#555555"))
    cell = ParagraphStyle("cell", parent=body, fontSize=9, leading=11)
    cell_head = ParagraphStyle("cellh", parent=cell, fontName=bold, textColor=colors.white)

    out = io.BytesIO()
    doc = SimpleDocTemplate(
        out, pagesize=A4, title=spec["title"], author=brand["name"] or "Inferazo",
        leftMargin=20 * mm, rightMargin=20 * mm, topMargin=18 * mm, bottomMargin=18 * mm,
    )
    flow: list = []
    if brand["logo"]:
        try:
            img = Image(io.BytesIO(brand["logo"]))
            ratio = img.imageWidth / max(1, img.imageHeight)
            img.drawHeight = 12 * mm
            img.drawWidth = 12 * mm * ratio
            img.hAlign = "LEFT"
            flow += [img, Spacer(1, 4 * mm)]
        except Exception:
            pass
    flow.append(Paragraph(_pdf_inline(spec["title"]), title))
    if spec["subtitle"]:
        flow.append(Paragraph(_pdf_inline(spec["subtitle"]), subtitle))
    flow.append(Spacer(1, 4 * mm))
    for b in spec["blocks"]:
        t = b["type"]
        if t == "heading":
            flow.append(Paragraph(_pdf_inline(b["text"]), heads[b["level"]]))
        elif t == "paragraph":
            flow.append(Paragraph(_pdf_inline(b["text"]), body))
        elif t == "quote":
            flow.append(Paragraph(_pdf_inline(b["text"]), quote))
        elif t == "code":
            flow.append(Preformatted(b["text"], ParagraphStyle("code", parent=body, fontName="Courier", fontSize=9)))
        elif t in ("bullets", "numbered"):
            flow.append(
                ListFlowable(
                    [ListItem(Paragraph(_pdf_inline(i), body)) for i in b["items"]],
                    bulletType="bullet" if t == "bullets" else "1",
                    bulletFontName=regular,
                )
            )
        elif t == "table":
            width = max([len(b["header"])] + [len(r) for r in b["rows"]] + [1])
            data = []
            if b["header"]:
                data.append([Paragraph(_pdf_inline(h), cell_head) for h in b["header"]] + [""] * (width - len(b["header"])))
            for r in b["rows"]:
                data.append([Paragraph(_pdf_inline(str(c)), cell) for c in r] + [""] * (width - len(r)))
            tbl = Table(data, repeatRows=1 if b["header"] else 0, hAlign="LEFT")
            style = [("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#BBBBBB")), ("VALIGN", (0, 0), (-1, -1), "TOP")]
            if b["header"]:
                style.append(("BACKGROUND", (0, 0), (-1, 0), color))
            tbl.setStyle(TableStyle(style))
            flow.append(tbl)
        elif t == "page_break":
            flow.append(PageBreak())
        elif t == "rule":
            flow.append(HRFlowable(width="100%", color=accent))
        flow.append(Spacer(1, 2 * mm))
    doc.build(flow)
    return out.getvalue()


RENDERERS = {"docx": render_docx, "xlsx": render_xlsx, "pptx": render_pptx, "pdf": render_pdf, "md": render_md}
CLEANERS = {"document": clean_document, "sheet": clean_sheet, "slides": clean_slides}


def render(fmt: str, spec: Any, brand: Any = None) -> bytes:
    if fmt not in FORMATS:
        raise SpecError(f"Unknown format: {fmt}")
    clean = CLEANERS[KIND_OF[fmt]](spec)
    return RENDERERS[fmt](clean, brand_of(brand))
