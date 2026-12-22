# Requirements

For the person who picks or prepares the server that Inferazo will run on.

Inferazo runs as a set of Docker containers on one Linux server. The language model runs beside it, on the same
machine or on another one in your network, in any server that speaks the OpenAI API (vLLM, llama.cpp's
`llama-server`, Ollama). Everything else (search index, document parser, embedder, speech to text) runs on the CPU.

## Software

| Need                                                               | Notes                                                                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux with Docker Engine and the Compose plugin (`docker compose`) | The install uses `infra/docker-compose.onprem.yml`.                                                                                                                 |
| A model server that speaks the OpenAI API                          | vLLM, `llama-server` or Ollama (`http://host:11434/v1`). See [Models](models.md).                                                                                   |
| Linux kernel 6.7 or newer                                          | Only for the bot terminal on agent computers (it uses Landlock ABI 4). On older kernels the terminal refuses to run and the bot is told why. Everything else works. |
| `openssl` 3 and `python3` on the host                              | Only for signed updates (`scripts/apply-update.sh`).                                                                                                                |
| A host name and a TLS certificate                                  | Needed for passkeys, phone notifications and the installable app. See [DNS, TLS and reverse proxy](reverse-proxy.md).                                               |

## What the setup wizard checks

**Admin → Setup wizard** (`/setup`) reads the server's hardware and marks each item:

| Item                                | Pass            | Warning            | Fail          |
| ----------------------------------- | --------------- | ------------------ | ------------- |
| Graphics card memory (largest card) | 22 GB or more   | a card under 22 GB | no card found |
| System memory                       | 32 GB or more   | 16–31 GB           | under 16 GB   |
| Processor                           | 8 cores or more | fewer than 8       | —             |
| Free disk (where files are stored)  | 100 GB or more  | 40–99 GB           | under 40 GB   |

The thresholds come from `apps/web/lib/server/appliance/setup.ts`.

The wizard looks for graphics cards by running `nvidia-smi` inside the web container. The on-prem compose file gives
that container no graphics card, so the card check reads "No NVIDIA graphics card is visible to Inferazo on this
server." even when the server has one, and always when the model runs on another machine. Giving the web container
access to the card is not set up in the compose file yet. Processor, memory and disk are read correctly.

## Picking a model for the number of people

The wizard offers four model setups and recommends one from the largest card and the number of people you expect to
ask questions at the same moment. "People at once" is not head count. Our own team-size planning assumes that at most
about a third of staff ask at the same moment; that is a working assumption, not a measurement.

| Setup                               | Card memory needed | Best for                 | What we measured                                                                                                                                                          |
| ----------------------------------- | ------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Qwen4 35B-A3B, Q4 GGUF on llama.cpp | 22 GB              | 1–4 people at once       | One person: about 96 tokens a second on an A40, 70 on an RTX 4090 (shorter documents only). Runs on older cards such as the Tesla P40. 90.6/100 on our office-task tests. |
| Qwen4 35B-A3B, 4-bit on vLLM        | 32 GB              | 8 or more people at once | 16 people at once, all together: A40 505, L40S 720, RTX 6000 Ada 776, RTX 5090 1,101, H100 1,703 tokens a second. 91.0/100.                                               |
| Qwen4 35B-A3B, FP8 on vLLM          | 48 GB              | clinics on 48 GB cards   | 97.0/100 on our clinic tests (4-bit: 92.6). 16 people at once on one L40S: 567 tokens a second.                                                                           |
| gpt-oss-120b, MXFP4                 | 80 GB              | the highest quality      | 95.8/100 on our office-task tests. The model file is 63 GB.                                                                                                               |

vLLM does not run on Pascal cards (Tesla P40, P100, GTX 10xx); the wizard offers llama.cpp for those. On two Tesla
P40 cards we measured Qwen4 35B-A3B (Q4) at about 43 tokens a second for one person; it needs about 22 GB of card
memory, so one 24 GB card holds it, and a second card did not make it write faster.

These are single runs on our test machines and rented cards (December 2026). They are a guide, not a promise. After
installing, run the [acceptance report](../admin/setup-and-acceptance.md): it measures how many people at once your
own server serves before answers take longer than 10 seconds.

## Memory used by the Inferazo containers

app.inferazo.com runs the same containers with these memory limits (from `infra/docker-compose.saas.yml`). The
on-prem compose file does not set limits on most services, so use this as a starting point for the CPU side only;
the model server is extra.

| Container                                   | Limit on app.inferazo.com |
| ------------------------------------------- | ------------------------- |
| web                                         | 1.5 GB                    |
| parser (PDF, scans, Word)                   | 2 GB                      |
| embedder                                    | 1.5 GB                    |
| postgres                                    | 1 GB                      |
| qdrant (search index)                       | 1 GB                      |
| worker (bots, routines, Scribe jobs)        | 768 MB                    |
| stt (speech to text)                        | 2 GB                      |
| searxng                                     | 512 MB                    |
| docker-proxy                                | 128 MB                    |
| desk-egress, search-egress, provider-egress | 256 MB each               |

On top of that, while they run:

- each bot run: one sandbox container, 512 MB and 1 CPU by default (`BOT_SANDBOX_MEMORY_MB`, `BOT_SANDBOX_CPUS`);
- each agent computer: up to 1.5 GB, 1 CPU (one per workspace at a time);
- each open Code project: up to 1 GB, 1 CPU (4 at once by default on-prem);
- each coding-agent turn (Coding area): 2 GB by default (`CODING_SANDBOX_MEMORY_MB`);
- the meeting bot: 1.5 GB, 1 CPU.

## Disk

- The seven images app.inferazo.com runs (web, worker, bot sandbox, parser, embedder, speech to text, desktop) are
  about 6.3 GB unpacked. An install also pulls the Code sandbox image and, if you use them, the meeting bot and MCP
  sandbox images; we have no measured size for those. The parser, embedder and speech-to-text images carry their
  models.
- Model files are separate and live with your model server. Qwen4 35B-A3B at Q4 is about 20 GiB of weights;
  gpt-oss-120b is 63 GB.
- Uploaded documents, recordings, generated media and backups grow with use. Put backups on a different disk or a
  NAS (see [Backups](backups.md)).

We have not published sizing for CPU-only installs with no graphics card. A CPU-only model server works with any
OpenAI-compatible URL, but we have no measured numbers for it.
