"""Office files made from a spec (/render) open again in the parser (/parse): every format, the brand, the caps,
and formulas that could reach outside the file written as text."""
import base64
import io
import zipfile

from fastapi.testclient import TestClient

from app.main import app
from app.render import safe_formula

client = TestClient(app)

DOC = {
    "title": "Quarterly report",
    "subtitle": "Prepared for the partners",
    "blocks": [
        {"type": "heading", "level": 1, "text": "Summary"},
        {"type": "paragraph", "text": "Revenue grew **12%** with *steady* costs. Café naïve 日本語."},
        {"type": "bullets", "items": ["First point", "Second point"]},
        {"type": "numbered", "items": ["Step one", "Step two"]},
        {"type": "table", "header": ["Item", "Amount"], "rows": [["Fees", "1200"], ["Costs", "800"]]},
        {"type": "quote", "text": "Plan well."},
        {"type": "code", "text": "x = 1"},
        {"type": "page_break"},
        {"type": "heading", "level": 2, "text": "Next steps"},
        {"type": "rule"},
        {"type": "evil", "text": "dropped"},
    ],
}
SHEET = {
    "title": "Budget",
    "sheets": [
        {
            "name": "Q1",
            "columns": ["Item", "Amount"],
            "rows": [["Rent", 1000], ["Pay", 2500.5], ["Total", "=SUM(B2:B3)"], ["Link", '=HYPERLINK("http://x","y")'],
                     ["Dde", "=cmd|' /C calc'!A0"]],
        },
        {"name": "Notes", "columns": [], "rows": [["free text"]]},
    ],
}
SLIDES = {
    "title": "Pitch",
    "subtitle": "2027 plan",
    "slides": [
        {"title": "Why now", "bullets": ["Market is ready", "We are ready"], "notes": "Say it slowly"},
        {"title": "Numbers", "table": {"header": ["Year", "Sales"], "rows": [["2026", "10"], ["2027", "20"]]}},
    ],
}
def _png() -> str:
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGB", (40, 20), (17, 34, 51)).save(out, "PNG")
    return base64.b64encode(out.getvalue()).decode()


LOGO = _png()
BRAND = {"name": "Acme Law", "color": "#112233", "accent": "#445566", "font": "Georgia", "logo": LOGO}


def make(fmt, spec, brand=BRAND):
    r = client.post("/render", json={"format": fmt, "spec": spec, "brand": brand})
    assert r.status_code == 200, r.text
    return r.content


def parse(name, data):
    r = client.post("/parse", files={"file": (name, data)})
    assert r.status_code == 200, r.text
    return r.json()


def test_docx_opens_in_parser_with_brand():
    data = make("docx", DOC)
    body = parse("r.docx", data)
    text = body["pages"][0]["text"]
    assert "Quarterly report" in text and "Revenue grew 12% with steady costs" in text
    assert body["pages"][0]["tables"][0] == [["Item", "Amount"], ["Fees", "1200"], ["Costs", "800"]]
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        styles = z.read("word/styles.xml").decode()
        assert "Georgia" in styles and "112233" in styles
        assert any(n.startswith("word/media/") for n in z.namelist())  # the logo
    assert "dropped" not in text


def test_pdf_opens_in_parser():
    data = make("pdf", DOC)
    assert data[:5] == b"%PDF-"
    body = parse("r.pdf", data)
    joined = "\n".join(p["text"] for p in body["pages"])
    assert len(body["pages"]) == 2  # the page break
    assert "Quarterly report" in joined and "Revenue grew 12%" in joined and "Next steps" in joined


def test_markdown():
    md = make("md", DOC).decode()
    assert md.startswith("# Quarterly report")
    assert "| Item | Amount |" in md and "- First point" in md and "1. Step one" in md
    assert parse("r.md", md.encode())["pages"][0]["text"].startswith("# Quarterly report")


def test_xlsx_opens_in_parser_and_keeps_only_safe_formulas():
    data = make("xlsx", SHEET)
    body = parse("b.xlsx", data)
    assert body["kind"] == "xlsx" and len(body["pages"]) == 2
    rows = body["pages"][0]["tables"][0]
    assert rows[0] == ["Item", "Amount"] and rows[1] == ["Rent", "1000"]
    from openpyxl import load_workbook

    ws = load_workbook(io.BytesIO(data))["Q1"]
    assert ws["B4"].value == "=SUM(B2:B3)" and ws["B4"].data_type == "f"
    assert ws["B5"].data_type == "s" and ws["B6"].data_type == "s"  # HYPERLINK and DDE stay text
    assert ws["A1"].fill.fgColor.rgb.endswith("112233")


def test_pptx_opens_in_parser():
    data = make("pptx", SLIDES)
    body = parse("p.pptx", data)
    assert body["kind"] == "pptx" and len(body["pages"]) == 3
    assert "Pitch" in body["pages"][0]["text"]
    assert "Market is ready" in body["pages"][1]["text"] and "Notes: Say it slowly" in body["pages"][1]["text"]
    assert body["pages"][2]["tables"][0][1] == ["2026", "10"]


def test_bad_input():
    assert client.post("/render", json={"format": "exe", "spec": {}}).status_code == 400
    # garbage spec still makes a valid (empty) file; garbage brand falls back to defaults
    data = make("docx", {"blocks": "nope"}, {"color": "red", "font": "<script>", "logo": "!!"})
    assert "Document" in parse("x.docx", data)["pages"][0]["text"]


def test_formula_rules():
    assert safe_formula("=SUM(A1:A3)")
    assert safe_formula("=ROUND(B2*1.16,2)")
    assert safe_formula('=IF(A1>10,"big","small")')
    assert not safe_formula('=HYPERLINK("http://evil","x")')
    assert not safe_formula("=cmd|' /C calc'!A0")
    assert not safe_formula("=[1]Sheet1!A1")
    assert not safe_formula("=WEBSERVICE(A1)")
