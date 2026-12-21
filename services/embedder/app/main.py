"""OpenAI-compatible /v1/embeddings on CPU, so document text never leaves our server (SaaS included).

Model: BAAI/bge-base-en-v1.5 (MIT), 768 dimensions, CLS pooling, normalised. It is the embedder used in
Inferazo's RAG-frameworks and vector-database tests (FACTS.md, "RAG and agent frameworks on one local model"
and "Vector databases on one box", 16 Dec 2026): Qdrant reached recall@10 0.9928 with it, and LangChain-style
1,000-character chunks scored 23/24 on the company set. We load BAAI's own fp32 ONNX export
(onnx/model.onnx in the BAAI repo) rather than fastembed's default quantised copy, to stay close to the
tested weights (the test used an f16 GGUF on llama-server).
"""

import os
import threading

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

MODEL_ID = "BAAI/bge-base-en-v1.5"
CUSTOM_NAME = "inferazo/bge-base-en-v1.5-fp32"
DIM = 768
MAX_INPUTS = int(os.environ.get("EMBEDDER_MAX_INPUTS", "256"))

_lock = threading.Lock()
_model = None


def model():
    global _model
    with _lock:
        if _model is None:
            from fastembed import TextEmbedding
            from fastembed.common.model_description import ModelSource, PoolingType

            if CUSTOM_NAME not in {m["model"] for m in TextEmbedding.list_supported_models()}:
                TextEmbedding.add_custom_model(
                    model=CUSTOM_NAME,
                    pooling=PoolingType.CLS,
                    normalization=True,
                    sources=ModelSource(hf=MODEL_ID),
                    dim=DIM,
                    model_file="onnx/model.onnx",
                    license="mit",
                )
            _model = TextEmbedding(
                model_name=CUSTOM_NAME,
                cache_dir=os.environ.get("EMBEDDER_CACHE_DIR", "/models/fastembed"),
                threads=int(os.environ.get("EMBEDDER_THREADS", "2")),
            )
        return _model


class EmbeddingRequest(BaseModel):
    input: str | list[str]
    model: str | None = None


app = FastAPI(title="inferazo-embedder", docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL_ID, "dim": DIM}


@app.post("/v1/embeddings")
def embeddings(req: EmbeddingRequest):
    texts = [req.input] if isinstance(req.input, str) else req.input
    if not texts:
        raise HTTPException(status_code=400, detail="input is empty")
    if len(texts) > MAX_INPUTS:
        raise HTTPException(status_code=413, detail=f"at most {MAX_INPUTS} inputs per request")
    if req.model and req.model not in (MODEL_ID, CUSTOM_NAME):
        raise HTTPException(status_code=400, detail=f"this server only serves {MODEL_ID}")
    vectors = list(model().embed(texts))
    return {
        "object": "list",
        "model": MODEL_ID,
        "data": [{"object": "embedding", "index": i, "embedding": v.tolist()} for i, v in enumerate(vectors)],
        "usage": {"prompt_tokens": 0, "total_tokens": 0},
    }
