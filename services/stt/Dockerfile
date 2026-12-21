FROM python:3.12-slim
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
ARG STT_MODEL=small.en
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/venv UV_NO_CACHE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 HF_HOME=/models/.hf STT_MODEL_DIR=/models/whisper STT_MODEL=${STT_MODEL}
RUN useradd -r -u 10001 stt && mkdir -p /models /srv && chown stt /models /srv
WORKDIR /srv
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY --chown=stt app ./app
COPY --chown=stt download_models.py ./
USER stt
# Whisper small.en for faster-whisper (~480 MB), baked in; offline at run time. English only: the app offers only
# English in calls with it (see app/main.py for the multilingual "small" timings and how to switch).
RUN /venv/bin/python download_models.py && rm -rf /models/.hf
ENV HF_HUB_OFFLINE=1 PATH=/venv/bin:$PATH
EXPOSE 8092
HEALTHCHECK --interval=10s --timeout=3s --retries=12 CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8092/health')"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8092", "--workers", "1"]
