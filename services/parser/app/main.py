import os

from fastapi import Body, FastAPI, File, HTTPException, Response, UploadFile

from .parse import UnsupportedFile, parse
from .render import MIME, SpecError, render

MAX_BYTES = int(os.environ.get("PARSER_MAX_BYTES", str(50 * 1024 * 1024)))

app = FastAPI(title="inferazo-parser", docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/parse")
async def parse_file(file: UploadFile = File(...)):
    data = await file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="File too large")
    try:
        result = parse(file.filename or "upload", data)
    except UnsupportedFile as e:
        raise HTTPException(status_code=415, detail=str(e)) from e
    except Exception as e:  # parsing errors are reported, never crash the worker
        raise HTTPException(status_code=422, detail=f"Could not parse file: {type(e).__name__}") from e
    return result.to_dict()


@app.post("/render")
def render_file(payload: dict = Body(...)):
    """Office file from a structured spec (app/render.py). No code runs: the spec is data, checked and capped."""
    fmt = str(payload.get("format", ""))
    try:
        data = render(fmt, payload.get("spec"), payload.get("brand"))
    except SpecError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:  # a bad spec is reported, never crashes the worker
        raise HTTPException(status_code=422, detail=f"Could not make the file: {type(e).__name__}") from e
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="The file would be too large")
    return Response(content=data, media_type=MIME[fmt])
