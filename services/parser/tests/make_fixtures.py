"""Builds the small parser fixtures (committed). Text is invented. Run: uv run python tests/make_fixtures.py"""
from pathlib import Path

import docx
from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).parent / "fixtures"
OUT.mkdir(exist_ok=True)

LINES = ["Harbor Legal lease summary", "Notice period: 90 days written notice", "Break fee: three months rent"]


def pdf_with_text(lines: list[str]) -> bytes:
    """A minimal born-digital PDF (Helvetica text layer), written by hand so no PDF library is needed."""
    content = "BT /F1 14 Tf 72 720 Td 18 TL " + " ".join(f"({l}) Tj T*" for l in lines) + " ET"
    objs = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(content)} >>\nstream\n{content}\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = b"%PDF-1.4\n"
    offsets = []
    for i, o in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{o}\nendobj\n".encode()
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return out


def text_image(lines: list[str]) -> Image.Image:
    img = Image.new("L", (1400, 120 + 90 * len(lines)), 255)
    d = ImageDraw.Draw(img)
    font = ImageFont.load_default(size=48)
    for i, line in enumerate(lines):
        d.text((60, 60 + 90 * i), line, fill=0, font=font)
    return img


(OUT / "lease.pdf").write_bytes(pdf_with_text(LINES))
img = text_image(["INVOICE KC-2291", "Total due 312.00"])
img.save(OUT / "invoice.png")
img.convert("RGB").save(OUT / "scanned.pdf", "PDF", resolution=150)

doc = docx.Document()
doc.add_paragraph("Expense policy")
doc.add_paragraph("Meals are reimbursed up to 40 per day.")
t = doc.add_table(rows=2, cols=2)
t.cell(0, 0).text, t.cell(0, 1).text = "Item", "Limit"
t.cell(1, 0).text, t.cell(1, 1).text = "Hotel", "180"
doc.save(OUT / "policy.docx")
print("fixtures written to", OUT)
