# Inferazo

<img src="apps/web/public/icons/logo-512.png" alt="Inferazo" width="96" align="right" />

Private AI bots for your office, on open models. Each bot has a name, a job, a memory and its own tools: it answers
from your documents with citations, searches the web, works your mail and calendar, runs routines on a schedule,
asks other bots for help, uses its own browser desktop, and waits for a person before it sends, books, deletes or
signs in anywhere.

It runs two ways from one codebase:

- **On your own server** (`onprem`): one workspace, invite-only, answering with a model you run (vLLM, llama.cpp,
  Ollama, or any OpenAI-compatible address). Chats, files and the bots' work stay in your building. Free.
- **Hosted** (`saas`): run by us at [app.inferazo.com](https://app.inferazo.com), with chat models
  through zero-data-retention providers. [Pricing](https://app.inferazo.com/pricing).

Leaving is one click either way: the whole workspace exports as one zip.

## See it work

[![Inferazo demo: three bots split a research question, ask before they add a task, and one uses its own browser](docs/media/inferazo-demo.jpg)](https://youtu.be/O-bmB1bq8FE)

Two minutes, no sound ([watch on YouTube](https://youtu.be/O-bmB1bq8FE), or the [MP4](docs/media/inferazo-demo.mp4)): one message to a room of three bots, Lead hands parts to
Scout and Writer, Writer asks before it adds a task to the board, a bot works a card and writes its answer on it, and
Scout opens Hacker News on its own computer, with the recording of that run.

## Download

| App              | Get it                                                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mac (Apple chip) | [Inferazo_0.1.3_arm64.dmg](https://github.com/inferazo/inferazo/releases/latest/download/Inferazo_0.1.3_arm64.dmg), signed and notarized ([release notes](https://github.com/inferazo/inferazo/releases/latest)) |
| Web              | [app.inferazo.com](https://app.inferazo.com), or your own server                                                                                                                                                 |
| Server images    | `ghcr.io/inferazo/inferazo-stack-*`, public, amd64 and arm64 ([install](docs/self-hosting/install.md))                                                                                                           |

Windows, Linux and phone apps are not published yet.

## Install on your own server

Docker Compose, about half an hour once a model server is running:
[docs/self-hosting/install.md](docs/self-hosting/install.md). Read
[Requirements](docs/self-hosting/requirements.md) first. There is also a desktop app for Mac
([docs/desktop.md](docs/desktop.md)) that starts an install on the same computer or connects to a server.

All documentation (getting started, self-hosting, admin and user guides, API, security) starts at
[docs/README.md](docs/README.md); the app shows the same pages under Help (`/help`).

## Quick start (development)

Needs Node 24+, pnpm 11, Docker, and [uv](https://docs.astral.sh/uv/) for the Python services' own tests.

```bash
pnpm install
cp infra/.env.example .env          # fill APP_SECRET and BETTER_AUTH_SECRET (openssl rand -base64 32)
docker compose -f infra/docker-compose.dev.yml up -d --wait   # Postgres, Qdrant, parser, embedder, STT
pnpm db:migrate
pnpm dev                            # http://localhost:3000
pnpm --filter @inferazo/worker dev  # bots, routines and scribe jobs (BOT_SANDBOX=inprocess in dev)
```

Sign in with any email: in development the magic link is printed to the `pnpm dev` terminal
(`mail link for ...`). In onprem mode the first person to sign in owns the workspace; everyone else needs an
invitation. For Ask to answer, set `LOCAL_MODEL_URL` / `LOCAL_MODEL_NAME` (onprem), or `INFERAZO_MODE=saas` with
`OPENROUTER_API_KEY`.

The first `docker compose up` builds the parser (~0.8 GB) and embedder (~1.3 GB) images with their models baked in.

## Layout

| Path                | What                                                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`          | Next.js (App Router): sign-in, onboarding, Ask with citations, Documents, Users, Settings → Model sources, Activity log, plus routes and placeholders for every page in the plan's mock-ups                                     |
| `packages/core`     | config (`INFERAZO_MODE`), JSON logger with `tenant_id` on every line, tenant-prefixed file storage, secret encryption                                                                                                           |
| `packages/db`       | Drizzle schema, migrations, row-level-security policies, spend meter, activity log                                                                                                                                              |
| `packages/auth`     | better-auth: email magic link, organisations = tenants, roles owner/admin/member                                                                                                                                                |
| `packages/models`   | one OpenAI-compatible provider interface: `openrouter` (ZDR routing always on, metered against the cap) and `local`                                                                                                             |
| `packages/rag`      | chunking, Qdrant store filtered by `tenant_id`, parser client, answer prompt with numbered citations                                                                                                                            |
| `packages/bots`     | bots on pi agent core: run loop (`runner.ts`, bundled into the sandbox image), broker (model + tool proxy, rules, approvals), Docker sandbox, Postgres job queue, routines, rooms                                               |
| `packages/scribe`   | consultation notes: STT client, the SOAP prompt, dose checks, export                                                                                                                                                            |
| `apps/worker`       | the bot broker and job loop: bot runs in sandboxes, routines, approval expiry, scribe jobs, audio retention                                                                                                                     |
| `services/stt`      | Python FastAPI: faster-whisper small.en int8 on CPU, OpenAI-shaped `/v1/audio/transcriptions`                                                                                                                                   |
| `packages/gateway`  | MCP gateway: connectors (mail, calendar, files; IMAP/SMTP, Gmail, Microsoft Graph, Drive, OneDrive, server folder), own-key OAuth, sealed keys, scopes, caps, approvals, call log, vetted external MCP servers (`catalog.json`) |
| `services/parser`   | Python FastAPI: PDF (pdfplumber), scans and images (Indra Tiny OCR, CPU), DOCX (python-docx)                                                                                                                                    |
| `services/embedder` | Python FastAPI: BAAI/bge-base-en-v1.5 on CPU (fastembed/ONNX), OpenAI-shaped `/v1/embeddings`                                                                                                                                   |
| `infra/`            | `docker-compose.dev.yml`, `docker-compose.saas.yml`, `docker-compose.onprem.yml`, `docker-compose.test.yml`, `.env.example`                                                                                                     |
| `tests/integration` | API, RLS, Qdrant, spend-cap, parser tests against the docker test stack                                                                                                                                                         |

## Tests

```bash
pnpm lint && pnpm typecheck
pnpm test                    # unit (vitest)
pnpm test:integration        # docker test stack + two real Next servers (saas and onprem) + fake model server
pnpm licenses:check          # (CI: .github/workflows/ci.yml) fails on non-OSI or copyleft dependencies not in licenses/exceptions.json
# Python services: download the models once (outside the repo), then point the tests at them
(cd services/parser && INDRA_OCR_MODEL_DIR=~/.cache/inferazo/indra-tiny uv run python download_models.py && INDRA_OCR_MODEL_DIR=~/.cache/inferazo/indra-tiny uv run pytest)
(cd services/stt && docker build -t inferazo/stt:dev . && docker run -d --rm -p 58092:8092 inferazo/stt:dev \
  && STT_TEST_URL=http://localhost:58092 uv run --group dev pytest)
(cd services/embedder && EMBEDDER_CACHE_DIR=~/.cache/inferazo/fastembed uv run python download_models.py && EMBEDDER_CACHE_DIR=~/.cache/inferazo/fastembed uv run pytest)
```

A real OpenRouter call (one tiny request, under $0.05) is gated:
`RUN_OPENROUTER_LIVE=1 OPENROUTER_KEY_FILE=/path/to/key pnpm test:live-openrouter`.

Ask quality on the 24-question company set (needs a running app with `MAIL_TRANSPORT=outbox`, an empty database and
a model): `BASE=http://localhost:3010 OUTBOX=/abs/outbox OUT=run.json node tests/ask-eval/run.mjs && python3
tests/ask-eval/score.py run.json`.

CI: `.github/workflows/ci.yml` runs lint, typecheck, unit and integration tests on every push to main and every
pull request. It never pushes images or deploys.

## Security

Tenant isolation (row-level security in Postgres, per-tenant Qdrant filters and storage keys), encryption at rest
with workspace keys, approvals before any outside action, and microVM desktops on app.inferazo.com are described in
[docs/security](docs/security). Please report vulnerabilities privately through this repository's **Security → Report a vulnerability**, not in a
public issue.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party licences are listed under
[licenses/](licenses) and checked in CI (`pnpm licenses:check`).
