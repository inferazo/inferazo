# Status

Mock-up page **S.status** (`/status`, API `GET /api/status`). One look at whether everything is up.

## What it shows

- **Headline:** "All services running", or which services are not answering.
- **KPIs:** the model loaded (Ask's model and where it runs), people active today (distinct people in this
  workspace's activity log since midnight, server time), answers today (`ask.question` entries), last successful
  backup (`backup_runs`; "By Inferazo" in the hosted trial).
- **Services:** web app (and its version), parsing (`PARSER_URL/health`), embedder (`EMBEDDER_URL/health`, with its
  model), search index (Qdrant `/`, with its version), model server (`<base>/models` of Ask's source: OpenRouter in
  saas, the workspace's chosen source or `LOCAL_MODEL_URL` on-prem), MCP gateway (this workspace's connectors and
  how many external app servers are running for it).
- **Connectors:** each of this workspace's connectors, with its state and last error.
- **Update available:** the newest verified or approved bundle from `update_bundles`, linking to Updates.
- **Cloud on:** a red badge on-prem when an OpenRouter source is enabled for any use, with those uses.
- **Hardware (admins, on-prem only):** GPU memory per GPU (nvidia-smi), system RAM, CPU threads and file disk.
- **Versions:** app, `GIT_SHA`, Node, Qdrant and any version the parser/embedder report.

## Decisions

- **Host details are for admins on-prem only.** Members see services, KPIs and versions. In the hosted trial the
  machine is shared, so its RAM, disk and GPUs are not shown to any tenant (`hostHidden`).
- Probes run from the web process, in parallel, with a 3-second timeout each, so a hung service shows "no answer
  in 3 s" instead of hanging the page. The page refreshes every 30 seconds.
- Nothing on the page calls a model: the model probe is a GET of `/models`, which costs nothing.
- Counts and connectors come from the signed-in person's workspace only (RLS plus explicit `tenant_id` filters).

## Tests

- Unit: `apps/web/test/computers-status.test.ts` (up/down/timeout with a fake fetch, the headline, nvidia-smi CSV).
- Integration: `tests/integration/m5-computers.test.ts` (saas: every service up, no host details, per-tenant
  connectors; on-prem: the admin sees the host and the local model, a member does not).
