"""Runs against the built image when STT_TEST_URL is set (docker run -p 58092:8092 inferazo/stt), else
in-process (needs the Whisper weights in STT_MODEL_DIR). The accuracy check needs the scribe smoke clip:
SCRIBE_AUDIO_DIR=~/.cache/inferazo/scribe (s00_sore_throat.wav from the clinical-scribe test set)."""
import io
import os
import wave
from pathlib import Path

import pytest

if os.environ.get("STT_TEST_URL"):
    import httpx

    client = httpx.Client(base_url=os.environ["STT_TEST_URL"], timeout=300)
else:
    from fastapi.testclient import TestClient

    from app.main import app

    client = TestClient(app)
AUDIO = Path(os.path.expanduser(os.environ.get("SCRIBE_AUDIO_DIR", "~/.cache/inferazo/scribe")))


def test_health():
    assert client.get("/health").json()["engine"] == "faster-whisper"


def test_rejects_empty_and_garbage():
    assert client.post("/v1/audio/transcriptions", files={"file": ("a.wav", b"")}).status_code == 400
    r = client.post("/v1/audio/transcriptions", files={"file": ("a.wav", b"not audio at all" * 10)})
    assert r.status_code == 422


def test_silence_gives_little_text():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\x00\x00" * 16000 * 2)
    r = client.post("/v1/audio/transcriptions", files={"file": ("s.wav", buf.getvalue())})
    assert r.status_code == 200, r.text
    assert len(r.json()["text"]) < 40


@pytest.mark.skipif(not (AUDIO / "s00_sore_throat.wav").exists(), reason="scribe smoke clip not downloaded")
def test_sore_throat_clip():
    data = (AUDIO / "s00_sore_throat.wav").read_bytes()
    r = client.post("/v1/audio/transcriptions", files={"file": ("s00.wav", data)})
    assert r.status_code == 200, r.text
    text = r.json()["text"].lower()
    for heard in ("throat", "penicillin", "azithromycin"):
        assert heard in text, heard


@pytest.mark.skipif(not (AUDIO / "s00_sore_throat.wav").exists(), reason="scribe smoke clip not downloaded")
def test_word_timings_for_captions():
    data = (AUDIO / "s00_sore_throat.wav").read_bytes()
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("s00.wav", data)},
        data={"response_format": "verbose_json", "timestamp_granularities[]": "word"},
    )
    assert r.status_code == 200, r.text
    words = r.json()["words"]
    assert len(words) > 10
    assert all(w["end"] >= w["start"] for w in words)
    assert [w["start"] for w in words] == sorted(w["start"] for w in words)
    # Without the option there are no words (the scribe path is unchanged).
    plain = client.post("/v1/audio/transcriptions", files={"file": ("s00.wav", data)}, data={"response_format": "verbose_json"})
    assert plain.json()["words"] is None


def test_silence_with_words_asked():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\x00\x00" * 16000)
    r = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("s.wav", buf.getvalue())},
        data={"response_format": "verbose_json", "timestamp_granularities[]": "word"},
    )
    assert r.status_code == 200, r.text
    assert isinstance(r.json()["words"], list)
