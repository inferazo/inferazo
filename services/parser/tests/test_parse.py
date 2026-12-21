from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app

FIX = Path(__file__).parent / "fixtures"
client = TestClient(app)


def post(name: str):
    with open(FIX / name, "rb") as f:
        return client.post("/parse", files={"file": (name, f)})


def test_pdf_text_layer():
    r = post("lease.pdf")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["kind"] == "pdf"
    assert body["pages"][0]["engine"] == "pdfplumber"
    assert "Notice period: 90 days" in body["pages"][0]["text"]


def test_docx_paragraphs_and_tables():
    r = post("policy.docx")
    assert r.status_code == 200, r.text
    page = r.json()["pages"][0]
    assert "reimbursed up to 40" in page["text"]
    assert page["tables"] == [[["Item", "Limit"], ["Hotel", "180"]]]


def test_image_ocr_indra_tiny():
    r = post("invoice.png")
    assert r.status_code == 200, r.text
    page = r.json()["pages"][0]
    assert page["engine"] == "indra-tiny"
    assert "KC-2291" in page["text"].replace(" ", "")


def test_scanned_pdf_falls_back_to_ocr():
    r = post("scanned.pdf")
    assert r.status_code == 200, r.text
    page = r.json()["pages"][0]
    assert page["engine"] == "indra-tiny"
    assert "312.00" in page["text"]


def test_unsupported():
    r = client.post("/parse", files={"file": ("x.exe", b"MZ\x00\x00")})
    assert r.status_code == 415
