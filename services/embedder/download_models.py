"""Pre-download the embedding model at image build time; the service then runs with HF_HUB_OFFLINE=1."""
from app.main import model

m = model()
print("embedder ready:", len(next(iter(m.embed(["warm up"])))), "dims")
