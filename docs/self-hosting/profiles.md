# Optional services (Compose profiles)

For the person who runs the server and decides which parts of Inferazo to switch on.

`infra/docker-compose.onprem.yml` starts the core services by default. Agent computers and the meeting bot need one
more profile.

## Always started

| Service                         | What it does                                                                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web`                           | The app and its API. Runs database migrations on each start.                                                                                                                                                                 |
| `worker`                        | Bot runs, routines, triggers, Scribe jobs, bot email, activity forwarding, and the outgoing connections for chat apps (Slack Socket Mode, Telegram long polling).                                                            |
| `postgres`                      | All workspace data, with row-level security.                                                                                                                                                                                 |
| `qdrant`                        | The search index for documents and memories.                                                                                                                                                                                 |
| `parser`                        | Reads PDFs, Word files, scans and photos (text recognition on the CPU).                                                                                                                                                      |
| `embedder`                      | Turns text into search vectors on the CPU (BAAI/bge-base-en-v1.5).                                                                                                                                                           |
| `stt`                           | Speech to text on the CPU (faster-whisper small.en).                                                                                                                                                                         |
| `searxng`, `search-egress`      | Private web search for Ask's Web switch and Deep research. SearXNG reaches only the search engines' hosts through `search-egress`.                                                                                           |
| `provider-egress`               | The web app's only way out to hosted search services an admin connected (Exa, Brave Search API, Tavily and others). Allows nothing until a service is switched on. See [Web search](../admin/web-search.md#search-services). |
| `docker-proxy`                  | The only container with the Docker socket. Starts sandboxes for bots, Code, custom MCP servers, desktops and the meeting bot, and refuses anything else.                                                                     |
| `bot-sandbox`, `code-workspace` | Exit at once. They only make sure the sandbox images are on the server.                                                                                                                                                      |

## `computers` profile

```bash
docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem --profile computers up -d
```

Adds:

| Service       | What it does                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desk`        | Pulls the desktop image; exits at once.                                                                                                                           |
| `desk-egress` | The desktops' and the meeting bot's only way out. Lets through only the sites an admin allowed.                                                                   |
| `desk-proxy`  | Shows a desktop's live screen and terminal to signed-in staff, on `127.0.0.1:3090` (`DESK_PROXY_PORT`). Route `/desk/` to it ([reverse proxy](reverse-proxy.md)). |

Needed for: **a bot's computer** (agent computers used from the chat, Teach a task, site playbook checks) and the **meeting bot** (Ask →
Scribe → Meetings).

## Things that need no profile but need setup

| Feature                                      | What it needs                                                                                                                                                                      |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pictures, clips, speech                      | Your own image, video or speech service, set by an admin in Ask → Images and Ask → Voice. Nothing is bundled. See [Images](../guides/images.md) and [Voice](../guides/voice.md).   |
| Vetted external MCP servers (catalog)        | The `docker` runner. Each server's image is built on the host with `bash scripts/build-mcp-images.sh <catalog id>` (needs `node` and `docker`).                                    |
| Bot email at your own domain                 | `BOTMAIL_SMTP_PORT=2525` and port 25 published ([Email](email.md)).                                                                                                                |
| Chat apps (Slack, Teams, WhatsApp, Telegram) | Their paths under `/api/chat/` reachable from the internet, or Slack Socket Mode and Telegram long polling, which need no public address. See [Chat apps](../guides/chat-apps.md). |
| Webhook triggers                             | `/api/hooks/*` reachable by whoever calls them.                                                                                                                                    |
| Signed updates                               | `scripts/apply-update.sh` in the host's cron ([Upgrading](upgrading.md)).                                                                                                          |

## Images the compose file does not pull

The compose file pulls the images of its own services. These three are started on demand through `docker-proxy`
and have no service in the file, so `docker compose pull` does not fetch them. Get them onto the server once, and
again after each update:

| Image                                                   | Used by                                                        | How                                                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `ghcr.io/mwitiderrick/inferazo-stack-meetbot:<tag>`     | The meeting bot                                                | `docker pull` it at your `INFERAZO_TAG`.                                                            |
| `ghcr.io/mwitiderrick/inferazo-stack-mcp-sandbox:<tag>` | Command-line MCP servers added by hand (Apps → Add MCP server) | `docker pull` it at your `INFERAZO_TAG`.                                                            |
| `inferazo/code-sandbox:1`                               | The Coding area's agent                                        | Build it: `docker build -f infra/sandbox/code.Dockerfile -t inferazo/code-sandbox:1 infra/sandbox`. |
