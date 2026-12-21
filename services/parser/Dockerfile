FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/venv UV_NO_CACHE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 HF_HOME=/models/.hf INDRA_OCR_MODEL_DIR=/models/indra-tiny
# DejaVu fonts (Bitstream Vera licence, a font file, not code) so PDFs made by /render print any script.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
RUN useradd -r -u 10001 parser && mkdir -p /models /srv && chown parser /models /srv
WORKDIR /srv
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY --chown=parser download_models.py ./
USER parser
# Indra Tiny weights (Apache-2.0, under 1 MB), baked in; offline at run time.
RUN /venv/bin/python download_models.py && rm -rf /models/.hf
COPY --chown=parser app ./app
ENV HF_HUB_OFFLINE=1 PATH=/venv/bin:$PATH
EXPOSE 8090
HEALTHCHECK --interval=10s --timeout=3s --retries=12 CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8090/health')"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8090", "--workers", "1"]
