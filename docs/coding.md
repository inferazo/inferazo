# Coding area (M5: S.code, S.codetask, S.coderepos)

Staff give a coding agent a task on one of the office's repositories. The agent works in a locked sandbox on the
server's model and hands back a diff. A person approves it; only then does the server push a **new branch** and open a
**merge request**. Nothing here pushes to the default branch or merges.

## Pages

| Page                                                    | Route              | Who                                                |
| ------------------------------------------------------- | ------------------ | -------------------------------------------------- |
| Coding (new task + task list)                           | `/code`            | everyone (members see their own tasks, admins all) |
| Task (chat, steps, requests, diff, approve)             | `/code/tasks/[id]` | the task's author and admins                       |
| Coding settings (repos, agent, model, sandbox internet) | `/code/settings`   | admins                                             |

## API

| Method       | Path                                    | Notes                                                                                                                         |
| ------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| GET / PUT    | `/api/code/settings`                    | PUT admin only: `{sourceId, model, internet: "none"\|"mirror"}`                                                               |
| GET / POST   | `/api/code/repos`                       | POST admin only: `{provider, fullName, token, apiBase?, cloneUrl?}`; the server reaches the repo with the token before saving |
| DELETE       | `/api/code/repos/:id`                   | admin only                                                                                                                    |
| GET / POST   | `/api/code/tasks`                       | POST `{repoId, prompt, title?}`; 403 `runs_on_your_server` on the hosted trial                                                |
| GET / DELETE | `/api/code/tasks/:id`                   | DELETE = discard (nothing pushed, work tree deleted)                                                                          |
| POST         | `/api/code/tasks/:id/messages`          | follow-up `{text}`; the agent continues in the same work tree                                                                 |
| POST         | `/api/code/tasks/:id/requests/:eventId` | answer a package request `{allow}`; allow needs the mirror and an admin                                                       |
| POST         | `/api/code/tasks/:id/approve`           | push `inferazo/<slug>-<id6>` and open the merge request                                                                       |

Every action writes the activity log (`code.repo_add`, `code.repo_remove`, `code.settings`, `code.task_start`,
`code.message`, `code.request_decision`, `code.approve`, `code.discard`, and one `model.call` per turn with tokens and
cost). Rows carry `tenant_id` under RLS; every query also filters by tenant; another workspace's ids return 404.

## Repositories and tokens

| Provider                            | Token to create                                                                         | Merge request                                |
| ----------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------- |
| GitHub                              | fine-grained PAT or App token for the chosen repos: Contents + Pull requests read/write | `POST /repos/{o}/{r}/pulls`                  |
| GitLab (gitlab.com or self-managed) | project access token, Developer, `api` + `write_repository`                             | `POST /projects/:id/merge_requests`          |
| Office git server (Gitea)           | access token with repository read/write; API address `…/api/v1`                         | `POST /repos/{o}/{r}/pulls`                  |
| Any git server over HTTPS           | push access                                                                             | branch push only; a person opens the request |

The token is sealed with the install key, bound to the tenant and repository id (`sealFor(tenant, "code_repo:<id>")`),
and never returned (the UI shows `…last4`). It is used only by the web process, for one git command at a time, through
`GIT_CONFIG_*` environment variables (`http.extraHeader`), so it is never written to a git config, a URL or the
sandbox. HTTPS only (onprem may also use http on the office network); URLs with credentials are refused; on the hosted
service the host must be public (`assertAllowedHost`). SSH remotes are not supported.

## How a turn runs

1. First turn: the server clones the default branch with `--separate-git-dir`, so the agent gets a work tree whose
   repository (config, hooks) is outside its reach. Host git always runs with explicit `--git-dir/--work-tree`, hooks
   off (`core.hooksPath=/dev/null`), `protocol.ext` off, no credential helper.
2. The server starts a **model relay** on a unix socket in a fresh short folder: `POST /v1/chat/completions` only,
   model pinned to the configured one, key added by the server, ZDR routing forced for OpenRouter
   (`provider.zdr=true, data_collection=deny`), every call metered against the spend cap (`PgSpendMeter`), at most
   300 calls per turn.
3. The sandbox (`infra/sandbox/code.Dockerfile`, pi 1.10.0) is started through the Docker socket proxy
   (`packages/docker-proxy`) with no network, read-only root, tmpfs `/tmp`, all capabilities dropped,
   `no-new-privileges`, uid 65534, memory/CPU/pid caps, and two mounts (sub-folders of the `inferazo_scratch`
   volume on-prem, `CODING_SCRATCH_DIR` / `CODING_SCRATCH_VOLUME`): the work tree at
   `/work` and the socket folder at `/sock`. Inside, socat maps `127.0.0.1:11434` to the socket and pi runs
   `-p --mode json --offline --no-session` with a generated `models.json` (`apiKey: "relay"`).
4. pi's JSON events become the step list (`ran npm test`, `edited intake/validate.ts`); its final text becomes the reply.
   A line `NEED_PACKAGE: <name>` becomes a request card and the task waits (`needs_you`).
5. The server recomputes the diff against the base commit (up to 400 kB shown).

Follow-ups re-run pi (no session) with the task, the conversation so far and the new message, in the same work tree.

## Package mirror

Sandbox internet is **None** by default. If the operator runs a package mirror (Verdaccio / devpi) on a Docker network
and sets `CODING_MIRROR_NETWORK` (plus `CODING_MIRROR_NPM`, `CODING_MIRROR_PIP`), an admin can choose "Package mirror
only, after approval". Then an admin's "Allow" on a request re-runs the turn on that network only, with the registry
settings; the decision is logged. Without a mirror, only "No" is possible.

## Approve

`commitAndPush` refuses anything but `inferazo/<slug>` (and never the default branch or main/master/trunk/develop/
production/release), checks with `ls-remote` that the branch does not exist yet, commits with `--no-verify`, and pushes
`<sha>:refs/heads/<branch>` without force. Then it opens the merge request into the default branch. No merge endpoint
is ever called. The work tree is deleted after approval or discard.

## Model

Hosted trial: OpenRouter ZDR models (`saasModels()`), metered against the $2 cap. Onprem: the server's own model by
default, or any model source; picking an OpenRouter source in Coding settings adds `code` to that source's allowed
uses (`code` is now one of `USES` in model sources).

The agent is **pi** (`@earendil-works/pi-coding-agent`, MIT). In our harness comparison on Qwen4 35B-A3B it passed
5/5 coding jobs and 12/12 tool cases with a 6 s median, using about 6x fewer input tokens (80,186 vs about 490-500k)
than Claude Code or opencode. opencode is shown as the alternative, not installed.

## Hosted trial

`runsHere("code")` is false in saas unless the operator sets `CODING_IN_SAAS=1`: the pages show the "runs on your own
server" explanation and the task API answers 403 `runs_on_your_server`. Repositories can still be connected.

## Environment

| Variable                                                          | Default                   |                                                                                                     |
| ----------------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| `CODING_RUNNER`                                                   | docker                    | `fake` = in-process deterministic agent (tests)                                                     |
| `CODING_SANDBOX_IMAGE`                                            | `inferazo/code-sandbox:1` | build with `docker build -f infra/sandbox/code.Dockerfile -t inferazo/code-sandbox:1 infra/sandbox` |
| `CODING_SANDBOX_MEMORY_MB`, `CODING_SANDBOX_USER`                 | 2048, 1000:1000           |                                                                                                     |
| `CODING_TURN_SECONDS`                                             | 900                       | the container is killed after this                                                                  |
| `CODING_RUN_DIR`                                                  | OS temp                   | socket folders (keep the path short)                                                                |
| `CODING_MIRROR_NETWORK`, `CODING_MIRROR_NPM`, `CODING_MIRROR_PIP` | unset                     | package mirror                                                                                      |
| `CODING_IN_SAAS`                                                  | unset                     | run coding on the hosted service                                                                    |
| `CODING_ALLOW_LOCAL_REMOTES`                                      | unset                     | tests only: allow `file://` and local hosts                                                         |

## Tests

- `apps/web/test/coding.test.ts` (11): a local bare repo (clone, git dir outside the work tree, token absent from
  config, diff ignores a planted `.git` pointer, push of the new branch only, main untouched, refusals of
  main/master/develop/other prefixes/existing branch), fake GitHub/GitLab/Gitea APIs (right head/base, auth headers,
  no merge call), docker arguments (no network, read-only, caps, only two mounts, no credential), pi event parsing,
  the relay (model pin, ZDR, key, metering, 402 at the cap, 404 for other paths), the saas demo state.
- `tests/integration/m5-coding.test.ts` (9): the whole flow over HTTP with a bare repo and a fake GitHub API, ZDR on
  the model calls, follow-ups, package requests, tenant isolation, member/admin roles, approve.

Not covered by automated tests: a real pi run inside Docker (needs the image and a model).
