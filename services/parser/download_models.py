"""Pre-download the Indra Tiny OCR weights (Apache-2.0) at image build time, so the running service
needs no network (HF_HUB_OFFLINE=1). Only the tiny variant is fetched."""
import os

from huggingface_hub import snapshot_download

target = os.environ.get("INDRA_OCR_MODEL_DIR", "/models/indra-tiny")
snapshot_download(repo_id="datalab-to/indra-tiny", revision="v1", local_dir=target)
print("indra-tiny ready in", target)
