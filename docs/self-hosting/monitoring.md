# Monitoring and health

For the person who keeps the Inferazo server running.

## Health check

```bash
curl -s https://ai.yourfirm.example/api/health      # {"ok":true}
```

It only says the web app answers. Point your uptime monitor at it.

## Status page (Workspace → Status)

Everyone in the workspace can open `/status`. It refreshes every 30 seconds and calls no model.

- **Headline:** "All services running", or which services do not answer.
- **Figures:** the model in use and where it runs, people active today, answers today, the last good backup,
  computers running.
- **Services:** Web app (with version), Document reader (the parser), Search encoder (the embedder, with its model),
  Search index (Qdrant, with version), Model server (a free `GET /models`) and App connections. Each probe waits at
  most 3 seconds. Speech to text is not probed.
- **Connectors:** each one's state and last error.
- **Update available:** the newest verified bundle.
- **Cloud on:** a red badge when OpenRouter is allowed for any use.
- **Hardware (admins only):** card memory per GPU, system memory, processor threads and file disk. Graphics cards
  show only if the web container can run `nvidia-smi` (see [Requirements](requirements.md#what-the-setup-wizard-checks)).
- **Versions:** app, build (`GIT_SHA`), Node, Qdrant, parser and embedder.

## Logs

Every service logs to the container's output. The web app and worker write one JSON object per line with `time`,
`level`, `msg` and `tenant_id` (`-` for lines that belong to no workspace). They go nowhere else. `LOG_LEVEL` sets
the detail ([Configuration](configuration.md#address-ports-and-images)).

```bash
C="docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem"
$C ps
$C logs -f --tail=100 web
$C logs -f --tail=100 worker
docker stats --no-stream $(docker ps -q --filter label=com.docker.compose.project=inferazo)
```

Ship them with your usual log collector if you have one. The app does not write document text, questions or
answers to the server log. One exception: with `MAIL_TRANSPORT=log` the full text of every email (sign-in links and
scheduled report emails included) is written to the log instead of being sent. Use `smtp` in production.

## Activity log to your security system

For an audit trail outside the server, forward the activity log to syslog or a webhook. See
[Activity log](../admin/activity-log.md).

## What to watch

| Watch                                               | Why                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Free disk on the files volume and the backup folder | Uploads, recordings and backups grow.                                               |
| The last good backup on the Status page             | The nightly backup stops quietly if the folder fills up.                            |
| The model server's response time                    | Slow answers are almost always the model server. The acceptance report measures it. |
| The update log `/var/log/inferazo-update.log`       | Failed signed updates are reported there and on the Updates page.                   |
| Memory of the host                                  | Each bot run, agent computer and Code project starts its own container.             |
