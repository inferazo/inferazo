import math

from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def emb(texts):
    r = client.post("/v1/embeddings", json={"model": "BAAI/bge-base-en-v1.5", "input": texts})
    assert r.status_code == 200, r.text
    return [d["embedding"] for d in r.json()["data"]]


def cos(a, b):
    return sum(x * y for x, y in zip(a, b))


def test_shape_and_norm():
    [v] = emb(["hello world"])
    assert len(v) == 768
    assert abs(math.sqrt(sum(x * x for x in v)) - 1) < 1e-3


def test_similar_texts_closer():
    q, a, b = emb(["What notice period does the lease require?", "Tenants must give 90 days written notice.", "The cafeteria serves lunch at noon."])
    assert cos(q, a) > cos(q, b)


def test_rejects_other_models():
    r = client.post("/v1/embeddings", json={"model": "text-embedding-3-small", "input": "x"})
    assert r.status_code == 400
