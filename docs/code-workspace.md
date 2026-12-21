# Ask → Code workspace

`/ask/code` is a coding workspace in the style of Cursor or the Claude Code apps, on open models: a project, an agent
that edits it while you watch, an editor, a live preview, the changes file by file, and a pull request at the end.

- **Left:** the project picker and the task chat. Each request starts a task; the agent's thinking line, each tool
  call ("edited src/App.jsx", "ran npm test") with its input and output, and its answer stream in as it works.
  Stop ends the task. Approval cards appear here.
- **Middle:** the file tree and a CodeMirror 6 editor (MIT). Files the agent edits light up and reload in the editor
  (unless you have unsaved edits, then you choose). Ctrl/Cmd+S saves.
- **Right:** Preview (the project's dev server in an iframe, reloading on HMR or after each task; URL bar, open in a new
  tab), Changes (each file that differs from the base, with its diff; accept or revert per file; Create pull
  request), Terminal (the commands the agent ran with their output, the preview server's log, the install log;
  on an install you can also run a command).
- **Phones:** one column with tabs (Chat, Files, Preview, Changes, Terminal).

When the workspace is off (the hosted trial by default) `/ask/code` stays the code chat it was.

## Projects

- **Templates:** static HTML/JS, React + Vite (Vitest), Next.js (node:test), Python FastAPI (pytest). Each has a
  preview command and tests the agent is told to run.
- **Zip upload:** up to `CODE_WS_ZIP_MB` (20) MB, 200 MB unpacked, 5,000 files; `node_modules`, `.git`, `.venv` are
  skipped and paths that escape are refused.
- **GitHub / GitLab:** a fine-grained token the person pastes (GitHub: one repository, Contents and Pull requests
  read/write; GitLab: a project access token with `api` + `write_repository`), or "Sign in with GitHub/GitLab"
  when the operator has set up a GitHub App / GitLab OAuth app (`CODE_GITHUB_CLIENT_ID/SECRET`,
  `CODE_GITLAB_CLIENT_ID/SECRET`; callback `<APP_URL>/api/code/oauth/<github|gitlab>/callback`). The person picks
  one repository; it is cloned (shallow) into the project and the agent works on a new branch `inferazo/<name>-<id>`.
  The token is sealed with the tenant's key (`sealFor`, the existing secret store), used only by the web process for
  clone, push and the pull request, never sent to the sandbox, never returned, never logged (git errors are
  scrubbed). **Create pull request** is the approval: the person edits the title and body the agent wrote, the
  server commits, pushes the branch (refusing if it already exists on the remote: never forced, never the default
  branch) and opens the PR/MR. Nothing is merged. A public repository can be cloned without a token, read-only.
- **Trial notice:** in the hosted trial, zip uploads and repositories need the person to accept "This is a hosted
  trial. Code you connect is processed by Qwen4 through OpenRouter's zero-data-retention providers and stored in
  your workspace until you delete it. Don't connect code you can't share with a trial." (`codeWorkspaceNotice` in
  `lib/privacy.ts`). Installs show no such warning.
- **Delete** stops the sandbox and removes the folder (files, git history, snapshots), the sealed token and every
  row (tasks, messages, steps, approvals cascade).

## The agent

The pi coding agent (`@earendil-works/pi-coding-agent` 1.10.0, MIT) runs inside the sandbox with its read, write,
edit, grep, find, ls and bash tools, offline, no extensions/skills/MCP. Its model is the workspace's code model:
Qwen4 35B-A3B through OpenRouter with ZDR routing forced in the hosted trial (metered against the $2 cap, every call
reserved first), the office's local model on an install. pi reaches the model only through a relay on
`/sock/model.sock` that the web process serves (`coding/relay.ts`); no key enters the sandbox. Instructions: read
before editing, keep changes small, run the tests/build after changing code and fix failures, never touch git.

Limits: `CODE_WS_TASK_MINUTES` (10) per task, `CODE_WS_TASK_CALLS` (60) model calls per task, Stop kills the agent's
process group.

**Approval gates** (cards in the chat; decisions are in the activity log):

| Gate                                                 | How it is enforced                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New dependencies                                     | The package registries are closed at the egress proxy during agent turns, so an install fails; the agent's `NEED_PACKAGE:` line or the refused install becomes a card. "Allow install" reruns the task with the registries open. The template's own dependencies install when the sandbox starts (registries open for that only). |
| Network beyond the allow-list                        | Hosts other than the registries and github.com/gitlab.com are refused; the host becomes a card; approving adds it to this project's list.                                                                                                                                                                                         |
| Deleting more than `CODE_WS_DELETE_LIMIT` (10) files | After the turn the server compares snapshots; the files are put back and a card asks.                                                                                                                                                                                                                                             |
| Creating the pull request                            | Only from the person's "Approve and create".                                                                                                                                                                                                                                                                                      |

## Sandbox

One long-lived container per active project, started only through the Docker socket proxy
(`packages/docker-proxy`, role `code-workspace`, image allow-list `DOCKER_PROXY_CODE_IMAGES`). The proxy refuses any
other image in that role and that image in any other role, and requires: no network (`NetworkMode: none`), the
image's own command, exactly three volume sub-folder mounts (`/work`, `/sock`, `/home/iz`) plus tmpfs `/tmp`,
read-only root, all capabilities dropped, no-new-privileges, init, ≤1 GB memory (= swap), ≤1 CPU, ≤512 processes, uid
65534, tenant and project labels, and at most `DOCKER_PROXY_CODE_PER_TENANT` running per tenant. Exec is limited to
the image's helpers (`iz-agent`, `iz-setup`, `iz-run`, `iz-stop`, `iz-dev`) with no environment and no TTY.

Everything the sandbox talks to is a unix socket in its `/sock` folder, served by the web process: the model relay,
an HTTP CONNECT egress proxy (allow-list; private addresses always refused), and the preview (the dev server's port
bridged by socat). Idle sandboxes stop after `CODE_WS_IDLE_MINUTES` (15); the hosted trial runs one per workspace
(opening another project stops the older one), installs four.

The image (`infra/workspace/Dockerfile`): Node 24, Python 3.12, git, ripgrep, curl, build tools, pi 1.10.0, the helper
scripts. Built on the GPU box and pushed to GHCR with the others (`infra/scripts/build-push.sh`, service
`code-workspace`).

## Preview

Path-based: `/ask/code/preview/<projectId>/<key>/`, where the key is random per sandbox start. Next rewrites the path
to the in-process preview server on `127.0.0.1:3091` (`CODE_PREVIEW_PORT`, fixed at build time), which proxies HTTP
and websockets (Vite/Next HMR) to the project's socket. The page runs as an opaque origin
(`Content-Security-Policy: sandbox allow-scripts allow-forms …`, no `allow-same-origin`), so code in it cannot read
the app's cookies or call the app's API as the person; cookies are stripped both ways, `localStorage`,
`sessionStorage` and `document.cookie` are shimmed in memory, and only the app may frame it. The templates take the
base path from `$IZ_BASE` (Vite `base`, Next `basePath`, uvicorn `--root-path`); for a server that cannot, tick
"strip the base path" in Preview settings.

Optional isolated origin: set `CODE_PREVIEW_DOMAIN` (e.g. `preview.inferazo.com`) to serve previews from their own
host, which lets them keep real storage. That needs a wildcard DNS record `*.preview.inferazo.com` → the server, a
wildcard certificate (DNS-01, e.g. Cloudflare), and an nginx server block for `*.preview.inferazo.com` proxying to
the web port with the websocket upgrade headers. Path-based previews need no DNS or nginx change.

## Persistence

Postgres (tenant RLS): `code_projects`, `code_project_tasks`, `code_project_messages`, `code_project_steps`,
`code_project_approvals` (migration `0015_code_workspace`). Files: the `codespace` volume
(`/codespace/<tenant>/p-<hash>/{work,sock,home,repo.git}`); `repo.git` lives outside the sandbox's mounts and holds
the base, the accepted commits and a before/after snapshot per task (`refs/inferazo/snap/<task>/…`), which Changes,
revert and the delete gate use. A template's first install writes a lock file; it is accepted into the base, so
Changes shows only what the agent or the person changed. Before a sandbox stops, `iz-stop open` makes what it wrote
removable by the web app (pip creates `~/.local` as 0700), so deleting a project removes all its files.

## Configuration

| Variable                                                       | Default                          |                                                           |
| -------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------- |
| `CODE_WORKSPACE`                                               | on                               | `0` turns the workspace off                               |
| `CODE_WORKSPACE_IN_SAAS`                                       | `0`                              | `1` turns it on in the hosted trial                       |
| `CODE_WS_IMAGE`                                                | `inferazo/code-workspace:latest` | must equal the proxy's `DOCKER_PROXY_CODE_IMAGES` entry   |
| `CODE_WS_DIR`, `CODE_WS_VOLUME`                                | `<scratch>/codespace`, none      | the folder and the named volume it is (compose sets both) |
| `CODE_WS_MEMORY_MB`, `CODE_WS_CPUS`                            | 1024, 1                          | per sandbox                                               |
| `CODE_WS_IDLE_MINUTES`                                         | 15                               |                                                           |
| `CODE_WS_PER_TENANT`                                           | 1 trial / 4 install              | running sandboxes per workspace                           |
| `CODE_WS_MAX_PROJECTS`                                         | 10 in the trial                  |                                                           |
| `CODE_WS_TASK_MINUTES`, `CODE_WS_TASK_CALLS`                   | 10, 60                           |                                                           |
| `CODE_WS_DELETE_LIMIT`                                         | 10                               |                                                           |
| `CODE_WS_ZIP_MB`, `CODE_WS_REPO_MB`                            | 20, 300                          |                                                           |
| `CODE_GITHUB_CLIENT_ID/SECRET`, `CODE_GITLAB_CLIENT_ID/SECRET` | none                             | sign-in buttons                                           |
| `CODE_PREVIEW_DOMAIN`                                          | none                             | isolated preview origin                                   |

## Tests

- Unit: `apps/web/test/codespace.test.ts` (sandbox spec accepted by the proxy policy, egress allow-list, preview
  headers and proxying, snapshots/diff/revert, zip, pi event stream, PR against a mocked GitHub API, token
  scrubbing, OAuth state), `packages/docker-proxy/test/code-workspace.test.ts` (other images, options and exec
  refused).
- Integration: `tests/integration/code-workspace.test.ts` (saas server, in-process fake sandbox: template → task
  with the fake model → preview serves the edit → diff → revert/accept → package, delete and network gates → Stop →
  tenant isolation → zip → GitHub token connect → PR from `inferazo/…` into main, main untouched → the token in no
  response, row, log or file → delete).
- Real Docker: `apps/web/test/codespace.docker.test.ts` (`RUN_DOCKER_WORKSPACE=1`, image `CODE_WS_TEST_IMAGE`,
  default `inferazo/code-workspace:dev`): the real image behind the docker proxy, the real pi agent editing through
  the relay with a scripted model, the preview, diff and revert, no network but the egress socket, the proxy refusing
  other images/options/exec, the limits and the memory used.

## Shared terminal

`packages/terminal` holds what any sandbox terminal needs: `StreamDemux` (Docker's exec stream), the
`TerminalEvent` the server sends (`terminalEvent`, `sseFrame`, `parseSse`), `trimLog`/`stripAnsi`, and
`@inferazo/terminal/react`'s `TerminalView` (xterm.js 6, MIT, with an optional command line). The workspace's
Terminal tab uses it; agent computers can use the same component and protocol.
