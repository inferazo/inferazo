"""Pre-download the Whisper weights at image build time; the service then runs with HF_HUB_OFFLINE=1."""
from app.main import MODEL, model

model()
print("stt ready:", MODEL)
