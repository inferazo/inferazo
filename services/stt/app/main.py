"""OpenAI-shaped /v1/audio/transcriptions on CPU, so consultation audio never leaves our server.

Engine: faster-whisper 1.2.1 (MIT) / CTranslate2 (MIT), the build our clinical-scribe test ran
(FACTS.md "Offline clinical scribe on 2x P40", 16 Dec 2026). The test's winner is Cohere Transcribe 2
(1.97% WER, Apache-2.0, 2B parameters); it needs PyTorch and a GPU to be fast, so on-prem installs point
STT_URL at a server running it, and this small CPU service is the hosted trial's engine and the on-prem
fallback. Whisper in that test: large-v3 4.12% WER, large-v3-turbo 7.34%, both MIT. The default here is
the smaller small.en (int8 on CPU), which the test did not measure; STT_MODEL selects another Whisper size.
Model weights are baked into the image; at run time the service is offline (HF_HUB_OFFLINE=1).

small.en is English only. Voice calls offered French, Swahili, Japanese and "Detect automatically" with it, and it
turned French into English-sounding nonsense. Measured 18 Dec 2026 (faster-whisper 1.2.1 from uv.lock, int8,
cpu_threads=4, beam 5, on an Apple M1 Pro; a 9.5 s English and an 8.7 s French clip, best of 3):
  small.en  English 4.3-4.6 s; French with detection: detected "en", garbled
  small     English 5.1 s (language given), 6.7 s (detected); French 5.1 s, detected "fr", correct
  large-v3-turbo: not measured (the 1.6 GB download stalled); it is larger and slower than small on CPU.
Neither size gets a 10 s turn under the ~2 s we wanted for calls on CPU, and small is ~15-50% slower than small.en,
so the default stays small.en and the app offers English only with it (apps/web/lib/bot-call.ts languagesFor; a
test reads this Dockerfile's STT_MODEL). Set STT_MODEL=small (or point STT_URL at a GPU server) for other languages:
the language list then follows the model.
"""

import io
import os
import tempfile
import threading
import time

from fastapi import FastAPI, File, Form, HTTPException, Response, UploadFile

MODEL = os.environ.get("STT_MODEL", "small.en")
COMPUTE = os.environ.get("STT_COMPUTE_TYPE", "int8")
THREADS = int(os.environ.get("STT_THREADS", "4"))
MAX_BYTES = int(os.environ.get("STT_MAX_BYTES", str(200 * 1024 * 1024)))
# /v1/audio/extract takes the clinician's file as uploaded (a phone video can be hundreds of MB) and gives back
# only its sound, so its limits are the product's: 500 MB and 60 minutes.
EXTRACT_MAX_BYTES = int(os.environ.get("STT_EXTRACT_MAX_BYTES", str(500 * 1024 * 1024)))
MAX_SECONDS = float(os.environ.get("STT_MAX_SECONDS", "3600"))
TOO_LONG = "Files up to 60 minutes / 500 MB"

_lock = threading.Lock()
_model = None


def model():
    global _model
    with _lock:
        if _model is None:
            from faster_whisper import WhisperModel

            _model = WhisperModel(
                MODEL,
                device="cpu",
                compute_type=COMPUTE,
                cpu_threads=THREADS,
                download_root=os.environ.get("STT_MODEL_DIR", "/models/whisper"),
            )
        return _model


app = FastAPI(title="inferazo-stt", docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
def health():
    return {"ok": True, "engine": "faster-whisper", "model": MODEL, "compute_type": COMPUTE}


@app.post("/v1/audio/transcriptions")
def transcriptions(
    file: UploadFile = File(...),
    model_name: str | None = Form(None, alias="model"),
    language: str | None = Form("en"),
    prompt: str | None = Form(None),
    response_format: str = Form("json"),
    clip_start: float | None = Form(None),
    clip_end: float | None = Form(None),
    timestamp_granularities: list[str] | None = Form(None, alias="timestamp_granularities[]"),
):
    data = file.file.read(MAX_BYTES + 1)
    if not data:
        raise HTTPException(status_code=400, detail="empty audio")
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="audio too large")
    suffix = os.path.splitext(file.filename or "")[1][:8] or ".bin"
    want_words = "word" in (timestamp_granularities or []) and response_format == "verbose_json"
    with tempfile.NamedTemporaryFile(suffix=suffix) as tmp:
        tmp.write(data)
        tmp.flush()
        t0 = time.time()
        try:
            m = model()
        except Exception as e:  # weights missing or unreadable: the server's fault, not the audio's
            raise HTTPException(status_code=503, detail=f"speech model not available: {e}") from e
        try:
            segments, info = m.transcribe(
                tmp.name,
                language=language or None,
                beam_size=5,
                vad_filter=False,
                initial_prompt=prompt or None,
                # A window of a long recording (the worker transcribes 10 minutes at a time to show progress).
                clip_timestamps=[clip_start, clip_end] if clip_start is not None and clip_end is not None else "0",
                # Word times for captions (Ask -> Create), as OpenAI's API asks for them.
                word_timestamps=want_words,
            )
            segments = list(segments)
            segs = [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()} for s in segments]
            words = (
                [
                    {"start": round(w.start, 2), "end": round(w.end, 2), "word": w.word.strip()}
                    for s in segments
                    for w in (s.words or [])
                    if w.word.strip()
                ]
                if want_words
                else None
            )
        except Exception as e:  # undecodable audio
            raise HTTPException(status_code=422, detail=f"could not read the audio: {e}") from e
    text = " ".join(s["text"] for s in segs).strip()
    if response_format == "text":
        return text
    return {
        "text": text,
        "language": info.language,
        "duration": round(info.duration, 2),
        "model": f"faster-whisper/{MODEL}",
        "segments": segs if response_format == "verbose_json" else None,
        "words": words,
        "seconds": round(time.time() - t0, 2),
    }


def extract_audio(src: str) -> tuple[bytes, float]:
    """The first sound track of any audio or video file as 16 kHz mono FLAC, and its length in seconds.

    PyAV (FFmpeg's libraries, already in this image for faster-whisper) decodes and resamples; nothing else is kept.
    Raises ValueError with a sentence for people when there is no sound track or it is too long.
    """
    import av

    with av.open(src) as inp:
        streams = [s for s in inp.streams if s.type == "audio"]
        if not streams:
            raise ValueError("The file has no sound track")
        stream = streams[0]
        declared = float(stream.duration * stream.time_base) if stream.duration and stream.time_base else None
        if declared is None and inp.duration:
            declared = inp.duration / 1_000_000
        if declared is not None and declared > MAX_SECONDS + 1:
            raise ValueError(TOO_LONG)
        out_buf = io.BytesIO()
        with av.open(out_buf, "w", format="flac") as out:
            ost = out.add_stream("flac", rate=16000, layout="mono")
            resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
            samples = 0
            for frame in inp.decode(stream):
                for f in resampler.resample(frame):
                    samples += f.samples
                    if samples > (MAX_SECONDS + 1) * 16000:
                        raise ValueError(TOO_LONG)
                    for pkt in ost.encode(f):
                        out.mux(pkt)
            for f in resampler.resample(None):
                samples += f.samples
                for pkt in ost.encode(f):
                    out.mux(pkt)
            for pkt in ost.encode(None):
                out.mux(pkt)
    return out_buf.getvalue(), samples / 16000


@app.post("/v1/audio/extract")
def extract(file: UploadFile = File(...)):
    """Any audio or video file in, its sound as 16 kHz mono FLAC out (X-Duration-Seconds: its length)."""
    with tempfile.NamedTemporaryFile(suffix=os.path.splitext(file.filename or "")[1][:8] or ".bin") as tmp:
        copied = 0
        while chunk := file.file.read(1024 * 1024):
            copied += len(chunk)
            if copied > EXTRACT_MAX_BYTES:
                raise HTTPException(status_code=413, detail=TOO_LONG)
            tmp.write(chunk)
        if copied == 0:
            raise HTTPException(status_code=400, detail="empty file")
        tmp.flush()
        try:
            flac, seconds = extract_audio(tmp.name)
        except ValueError as e:
            raise HTTPException(status_code=413 if str(e) == TOO_LONG else 422, detail=str(e)) from e
        except Exception as e:  # not a media file PyAV can read
            raise HTTPException(status_code=422, detail=f"could not read the file: {e}") from e
    return Response(
        content=flac,
        media_type="audio/flac",
        headers={"X-Duration-Seconds": f"{seconds:.2f}"},
    )


