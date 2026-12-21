"""Audio extraction for uploaded videos (/v1/audio/extract): no Whisper weights needed, runs in CI too."""
import io
from pathlib import Path

import av
from fastapi.testclient import TestClient

from app import main
from app.main import app

client = TestClient(app)
FIX = Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "scribe"


def test_video_becomes_16k_mono_flac():
    data = (FIX / "tiny_video.mp4").read_bytes()
    r = client.post("/v1/audio/extract", files={"file": ("clip.mp4", data, "video/mp4")})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "audio/flac"
    assert abs(float(r.headers["x-duration-seconds"]) - 3.0) < 0.2
    with av.open(io.BytesIO(r.content)) as f:
        s = f.streams.audio[0]
        assert s.rate == 16000
        assert s.channels == 1
        assert not f.streams.video


def test_video_without_sound_is_refused_plainly():
    data = (FIX / "no_sound.mp4").read_bytes()
    r = client.post("/v1/audio/extract", files={"file": ("silent.mp4", data, "video/mp4")})
    assert r.status_code == 422
    assert r.json()["detail"] == "The file has no sound track"


def test_too_long_or_too_big_says_the_limits(monkeypatch):
    monkeypatch.setattr(main, "MAX_SECONDS", 1.0)
    data = (FIX / "tiny_video.mp4").read_bytes()
    r = client.post("/v1/audio/extract", files={"file": ("clip.mp4", data, "video/mp4")})
    assert r.status_code == 413
    assert r.json()["detail"] == "Files up to 60 minutes / 500 MB"
    monkeypatch.setattr(main, "EXTRACT_MAX_BYTES", 100)
    r = client.post("/v1/audio/extract", files={"file": ("clip.mp4", data, "video/mp4")})
    assert r.status_code == 413


def test_garbage_and_empty():
    assert client.post("/v1/audio/extract", files={"file": ("a.mp4", b"")}).status_code == 400
    assert client.post("/v1/audio/extract", files={"file": ("a.mp4", b"not media" * 50)}).status_code == 422
