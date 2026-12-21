FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/venv UV_NO_CACHE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 HF_HOME=/models/.hf EMBEDDER_CACHE_DIR=/models/fastembed
RUN useradd -r -u 10001 embedder && mkdir -p /models /srv && chown embedder /models /srv
WORKDIR /srv
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY --chown=embedder app ./app
COPY --chown=embedder download_models.py ./
USER embedder
# BAAI/bge-base-en-v1.5 (~420 MB fp32 ONNX), baked in; offline at run time.
RUN /venv/bin/python download_models.py && rm -rf /models/.hf
ENV HF_HUB_OFFLINE=1 PATH=/venv/bin:$PATH
EXPOSE 8091
HEALTHCHECK --interval=10s --timeout=3s --retries=12 CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8091/health')"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8091", "--workers", "1"]
