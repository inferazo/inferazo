# Inferazo documentation

Inferazo is a private AI workspace an office runs on its own server, or uses hosted at app.inferazo.com. These pages cover both. In the app they are under **Help** in the sidebar footer (`/help`).

Every page starts with a line saying who it is for. Where app.inferazo.com and your own server differ, the page says so.

## Getting started

| Page                                                           | What it covers                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| [What Inferazo is](getting-started/what-is-inferazo.md)        | The product in one page, and who does what                   |
| [Hosted or own server](getting-started/trial-or-own-server.md) | The two ways to run it, side by side                         |
| [Your first 15 minutes](getting-started/first-15-minutes.md)   | Workspace, model, first document, first bot, inviting people |

## Self-hosting

| Page                                                      | What it covers                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------- |
| [Requirements](self-hosting/requirements.md)              | Hardware, operating system, what the setup wizard checks          |
| [Install](self-hosting/install.md)                        | Docker Compose, step by step                                      |
| [Configuration](self-hosting/configuration.md)            | Every environment variable                                        |
| [Profiles](self-hosting/profiles.md)                      | Optional parts such as agent computers                            |
| [Reverse proxy](self-hosting/reverse-proxy.md)            | DNS, TLS, nginx, websockets, the `/pf/` note                      |
| [Models](self-hosting/models.md)                          | Local model servers, model sources, OpenRouter on your own server |
| [Email](self-hosting/email.md)                            | Sign-in links, invitations, bot email                             |
| [Storage](self-hosting/storage.md)                        | Where files, the database and the index live                      |
| [Backups](self-hosting/backups.md)                        | Backing up and restoring                                          |
| [Upgrading](self-hosting/upgrading.md)                    | Updates and rolling back                                          |
| [Restricted networks](self-hosting/restricted-network.md) | Every outbound connection, by feature                             |
| [Secrets](self-hosting/secrets.md)                        | The keys, what each protects, rotating them                       |
| [Monitoring](self-hosting/monitoring.md)                  | Health checks, the Status page, logs                              |
| [Troubleshooting](self-hosting/troubleshooting.md)        | Common problems and what to check                                 |

## Admin guide

| Page                                                                | What it covers                                                          |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [Setup wizard and acceptance report](admin/setup-and-acceptance.md) | Bringing a new server into use                                          |
| [Users and roles](admin/users-and-roles.md)                         | Inviting, roles, removing people                                        |
| [Spaces](admin/spaces.md)                                           | Separate areas for teams and private work, members, sharing             |
| [Single sign-on](admin/sso.md)                                      | Microsoft Entra ID, Okta, any OIDC provider                             |
| [SCIM](admin/scim.md)                                               | Automatic user setup from your directory                                |
| [Encryption](admin/encryption.md)                                   | Key status, rotating keys, your own key, encrypting existing data       |
| [Passkeys](admin/passkeys.md)                                       | Signing in with a fingerprint, face, device PIN or security key         |
| [Remote access](admin/remote-access.md)                             | Using your own server outside the office: modes, tunnel, devices        |
| [Approvals and rules](admin/approvals.md)                           | What bots may do without asking                                         |
| [Usage and spending limits](admin/spending-and-limits.md)           | The Usage page and limits                                               |
| [Activity log](admin/activity-log.md)                               | Audit trail, export, forwarding, retention                              |
| [Apps](admin/connectors.md)                                         | The apps catalog: mail, calendar, files, other apps, custom MCP servers |
| [Model sources](admin/model-sources.md)                             | Which model does which work, backup models                              |
| [Web search](admin/web-search.md)                                   | Turning it on or off, how it is fenced                                  |
| [Packs and the Library](admin/packs-and-library.md)                 | Bots, skills, routines, packs, playbooks and apps to install            |

## User guides

| Page                                         | What it covers                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| [Chat](guides/chat.md)                       | Documents, the web, deep research, memory                                   |
| [Bots](guides/bots.md)                       | Making and using bots, rooms, routines and triggers, bot email, voice calls |
| [Pages](guides/pages.md)                     | Reports, built pages, live pages with data and buttons, sharing             |
| [Import](guides/import.md)                   | Bots, memories and chats from ChatGPT, Claude and Grok                      |
| [Tasks](guides/tasks.md)                     | The team's board, and giving cards to bots                                  |
| [Contacts](guides/contacts.md)               | People and companies, their timeline, imports                               |
| [Mail and Calendar](guides/mail-calendar.md) | Connected mailboxes and calendars, bots' drafts and events                  |
| [Bots working together](guides/teams.md)     | Group chats, coordinators, departments, the team map and Goal → team        |
| [Scribe](guides/scribe.md)                   | Notes from recordings                                                       |
| [Meetings](guides/meetings.md)               | The meeting bot and meeting notes                                           |
| [Voice](guides/voice.md)                     | Text to speech, speech to text                                              |
| [Images](guides/images.md)                   | Pictures and short clips                                                    |
| [Create](guides/create.md)                   | Carousels, short videos, clips and captions from plain words                |
| [Library](guides/library.md)                 | Everything made in the workspace                                            |
| [Data](guides/data.md)                       | Questions about a database or a spreadsheet, saved reports                  |
| [Code](guides/code.md)                       | The coding agent and code workspaces                                        |
| [Computers](guides/computers.md)             | Sites, sign-ins, the vault, downloads, terminal, taking over                |
| [Own connection](guides/own-connection.md)   | Bots browse through your own internet connection (Inferazo Connect)         |
| [Desktop app](desktop.md)                    | The Mac, Windows and Linux app: servers, Connect built in, This computer    |
| [Playbooks](guides/playbooks.md)             | Teaching a bot a task on a website                                          |
| [Secure forms](guides/forms.md)              | Codes and one-off passwords a bot asks for                                  |
| [Chat apps](guides/chat-apps.md)             | Teams, Slack, WhatsApp, Telegram                                            |
| [Phone approvals](guides/phone-approvals.md) | Approving from your phone                                                   |

## API

| Page                            | What it covers                               |
| ------------------------------- | -------------------------------------------- |
| [API overview](api/overview.md) | Keys, scopes, endpoints, limits, errors      |
| [API examples](api/examples.md) | Working calls with curl and an OpenAI client |

## Security and privacy

| Page                                                                   | What it covers                                                                         |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [What leaves the server](security/what-leaves-the-server.md)           | Where each kind of work runs, in each mode                                             |
| [Sandboxes](security/sandboxes.md)                                     | What bots, coding agents and agent computers can reach                                 |
| [What is logged](security/logging.md)                                  | The activity log, container logs, what is never recorded                               |
| [Encryption at rest](security/encryption-at-rest.md)                   | Workspace keys, Vault and your own key, rotation, crypto-shredding, search trade-offs  |
| [Bots' computers: acceptable use](security/computer-acceptable-use.md) | What the computer will not do (CAPTCHAs, spam, scraping), its limits, prohibited use   |
| Desktop isolation (internal, not published)                            | How the hosted service keeps each bot computer in its own microVM, and the escape test |

## Internal notes

These are the engineering notes the pages above were written from. They are in the repository, not in the app's Help: [admin](admin.md), [automation](automation.md), [bot inbox](bot-inbox.md), [coding](coding.md), [code workspace](code-workspace.md), [computers](computers.md), [data](data.md), deploy (internal, not published), decisions (internal, not published), [invoices and packs](invoices-and-packs.md), [library](library.md), [media and voice](media-and-voice.md), [passkeys](passkeys.md), [remote access](remote-access.md), roadmap (internal, not published), [SCIM](scim.md), [skills](skills.md), [SSO](sso.md), [status](status.md).
