# Troubleshooting

For the person who runs the Inferazo server when something does not work.

Start with **Status** (`/status`) and the logs:
`docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem logs --tail=200 web worker`.

## Install and start

| What you see                                         | What to check                                                                                                                             |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `set APP_SECRET` (or another variable) when starting | A required value is empty in `infra/.env.onprem`. See [Configuration](configuration.md#secrets-and-database).                             |
| The web container restarts                           | Read its log. A failed migration stops it before the server starts; check that `POSTGRES_PASSWORD` matches the database volume.           |
| `bot-sandbox` and `code-workspace` show as exited    | Normal. They only pull images.                                                                                                            |
| Image pull refused                                   | Log in to the registry (`docker login ghcr.io`) with the token you were given, or build locally ([Install](install.md#4-get-the-images)). |

## Signing in

| What you see                                          | What to check                                                                                                                                                                     |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No sign-in email                                      | `MAIL_TRANSPORT` is `log` (the link is in the web log), or `SMTP_URL` is wrong, or the server refuses the sender `no-reply@localhost` (see [Email](email.md#the-sender-address)). |
| "This server is invite-only. Ask your administrator." | Someone already owns the workspace. An admin must invite this address. Invitations expire after 48 hours.                                                                         |
| The link does not work                                | Links work once and expire after 10 minutes. Some mail scanners open links; ask for a new one.                                                                                    |
| Passkeys refused                                      | `APP_URL` must be HTTPS with a host name, not an IP. Passkeys made for another host name do not work.                                                                             |
| Admins can't use email links                          | "Passkey or SSO for admins" is on. Use a passkey, SSO, or the break-glass owner.                                                                                                  |

## Answers

| What you see                                 | What to check                                                                                                                                                                           |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model server "no answer in 3 s" on Status    | `LOCAL_MODEL_URL` must be reachable from inside the containers (not `localhost`). Test with `curl <url>/models` from the host.                                                          |
| Answers are empty or stop early              | The model may spend its budget thinking. See [Models](models.md#tool-calls-and-thinking).                                                                                               |
| "That isn't in your workspace's documents"   | Ask in Documents mode answers only from documents. Check the file shows **Searchable** on the Documents page, or use Documents first / General if an admin allows it.                   |
| A document says "Could not read"             | It may be password-protected or damaged. Scans are read by text recognition and take a few seconds a page.                                                                              |
| Web and Deep research switches are missing   | "Allow web search" is off, or no search service is set.                                                                                                                                 |
| Searches fail or return nothing              | Free search engines throttle busy addresses. In our tests DuckDuckGo answered with a CAPTCHA and Brave with "too many requests" while Bing answered. Check `search-egress` in the logs. |
| 403 "OpenRouter is not allowed for this use" | An admin chose OpenRouter for something it is not allowed for. Tick the use in Model sources or pick another source.                                                                    |

## Bots and sandboxes

| What you see                                                                | What to check                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bot runs never start                                                        | The worker and `docker-proxy` must be running. The worker's log names the refusal if the proxy rejects a sandbox (for example an image not in `DOCKER_PROXY_IMAGES`, which must match `BOT_SANDBOX_IMAGE` exactly). |
| "daily send limit reached"                                                  | The bot sent its daily maximum ("Sends per day", default 20). An admin can raise it on the bot.                                                                                                                     |
| A bot action waits                                                          | It needs approval. See **Approvals**.                                                                                                                                                                               |
| Agent computers don't start                                                 | Start the stack with `--profile computers`. Only one computer runs per workspace at a time.                                                                                                                         |
| The meeting bot, a hand-added MCP server or the Coding agent does not start | Its image is not on the server. See [images the compose file does not pull](profiles.md#images-the-compose-file-does-not-pull).                                                                                     |
| The Setup wizard says no graphics card is visible                           | The web container cannot run `nvidia-smi`. See [Requirements](requirements.md#what-the-setup-wizard-checks).                                                                                                        |
| The live screen stays blank                                                 | `/desk/` must be routed to the desk proxy with WebSocket headers ([reverse proxy](reverse-proxy.md)).                                                                                                               |
| The bot terminal says it cannot run                                         | It needs Linux 6.7 or newer on the host (Landlock).                                                                                                                                                                 |
| Built pages show blank                                                      | Your proxy adds `X-Frame-Options` or its own CSP to `/pf/`. Remove them for that path.                                                                                                                              |

## Backups and updates

| What you see               | What to check                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| No backup last night       | The key exists? The backup folder is writable and not full? `BACKUP_SCHEDULER` not `0`?                                          |
| An update stays "approved" | `scripts/apply-update.sh` is not in the host's cron, or cannot see the same updates folder. Read `/var/log/inferazo-update.log`. |
| A bundle is "refused"      | The page gives the reason: unsigned, changed, unknown key, older than installed, or out of order.                                |

## Still stuck

Collect the Status page, the last 200 lines of the `web` and `worker` logs (read them first: with `MAIL_TRANSPORT=log` they hold email text), and the
version from Status, and send them to your Inferazo contact.
