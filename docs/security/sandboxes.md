# Sandboxes

For admins and security reviewers who want to know what a bot, a coding agent or an agent computer can reach.

A model can be talked into trying things it should not. So nothing a model drives runs in the app itself. Each kind of work gets its own locked container, and none of them holds the Docker socket.

## The Docker proxy

Only one container, `docker-proxy`, mounts the Docker socket. The worker and the web app ask it to start sandboxes. It refuses anything outside a fixed shape:

- only allow-listed images;
- read-only root filesystem, user 65534, not privileged, every capability dropped, no new privileges;
- no host folders except a per-run scratch area, no devices, no host namespaces, no published ports;
- memory, CPU and process caps;
- a network that is either none or an allow-listed internal network.

It also only lets a caller touch containers it started itself.

## Bot runs

| Property          | Value                                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Lifetime          | One container per run, removed afterwards                                                                                     |
| Network           | `inferazo-bots`, an internal network with no route out                                                                        |
| What it can reach | Only the worker's broker, which forwards model calls and tool calls and checks each one against the bot's rules and approvals |
| Filesystem        | Read-only root, a 64 MB no-exec `/tmp`, no volumes                                                                            |
| User              | 65534, no capabilities                                                                                                        |
| Memory            | 512 MB (`BOT_SANDBOX_MEMORY_MB`)                                                                                              |
| CPU               | 1 (`BOT_SANDBOX_CPUS`)                                                                                                        |
| Processes         | 128                                                                                                                           |
| Time              | The bot's own time limit, plus 30 seconds before the container is killed                                                      |

A bot never holds a connector's key. It asks the broker to make the call, and the gateway adds the key on the server side.

## Agent computers

A bot's desktop runs in its own container (compose profile `computers`). See [Computers](../guides/computers.md).

- Only the desk image, at most 1.5 GB of memory, 1 CPU and 512 processes.
- `/tmp` and the home folder are in memory. The only disk is an optional downloads volume, which belongs to one workspace.
- Its only way out is `desk-egress`, a proxy that allows only the sites an admin listed and checks the address on every request.
- One desktop per workspace at a time.

## Code workspaces and coding tasks

See [Code](../guides/code.md).

- No network at all. The model, the allowed package hosts and the preview are reached through sockets the web app serves.
- At most 1 GB of memory, 1 CPU and 512 processes by default.
- Only the project's own folders are mounted.
- Git history and any repository token stay in the web app. The sandbox never sees them.

## Custom MCP servers run as a local command

On your own server an admin can add an MCP server that runs as a command. It runs in the `mcp-sandbox` image: user 65534, read-only root, temporary files only, no host folders, and no network unless the admin picks one the Docker proxy allows. See [Apps](../admin/connectors.md).

## Web search

SearXNG sits on an internal network. Its only way out is `search-egress`, which lets through the search engines' hosts only.

Hosted search services an admin connects are called through `provider-egress`, which lets through those services' hosts only. See [Web search](../admin/web-search.md).

## Built pages

A page a bot builds is shown in a sandboxed frame served under `/pf/`, with its own content security policy. See [Pages](../guides/pages.md) and the `/pf/` note in [Reverse proxy](../self-hosting/reverse-proxy.md).

## What a sandbox does not protect against

- A bot using a tool it was given, within its rules. Limit that with [approvals and rules](../admin/approvals.md).
- A person with an admin account.
- Someone with root on the server.
