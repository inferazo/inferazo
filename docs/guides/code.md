# Code

For people who write or change code with Inferazo, and admins who decide where it runs.

**Ask → Code** (`/ask/code`) is one of two things, depending on the server:

| Where              | What you get                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| On your own server | The **code workspace**: projects, a coding agent, an editor, a live preview, changes and a pull request. On by default. |
| On Inferazo Cloud  | A **coding chat** on the trial's model. The workspace and repository tasks are off unless the operator turns them on.   |

No Compose profile is needed. The switches are environment variables on the `web` service:

| Variable                 | Default | Effect                                                                                          |
| ------------------------ | ------- | ----------------------------------------------------------------------------------------------- |
| `CODE_WORKSPACE`         | on      | `0` turns the workspace off; Ask → Code is then the coding chat with repository tasks below it. |
| `CODE_WORKSPACE_IN_SAAS` | `0`     | `1` turns the workspace on on Inferazo Cloud.                                                   |
| `CODING_IN_SAAS`         | unset   | `1` lets repository tasks run on Inferazo Cloud.                                                |

## The code workspace

The screen has the project picker and the chat with the agent, the file tree and editor, and three tabs: **Preview**,
**Changes** and **Terminal**. On a phone these are tabs in one column.

### Projects

**New project** offers:

| Source            | Notes                                                                                                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Template          | Static HTML + JS, React + Vite, Next.js, Python FastAPI.                                                                                                                                                                                                             |
| Upload a zip      | Up to 20 MB (`CODE_WS_ZIP_MB`), 200 MB unpacked, 5,000 files.                                                                                                                                                                                                        |
| GitHub / GitLab   | Paste an access token for one repository, or **Sign in with GitHub / GitLab** when the operator set `CODE_GITHUB_CLIENT_ID` / `CODE_GITHUB_CLIENT_SECRET` or `CODE_GITLAB_CLIENT_ID` / `CODE_GITLAB_CLIENT_SECRET`. A clone may be up to 300 MB (`CODE_WS_REPO_MB`). |
| Public repository | Cloned without a token, read-only: no pull request.                                                                                                                                                                                                                  |

A workspace may hold 200 projects on your own server and 10 in the trial (`CODE_WS_MAX_PROJECTS`). A repository token
is encrypted, used only by the web app to clone, push and open the pull request, and never given to the sandbox or
shown again. Deleting a project removes its files, history and token.

### The agent

Type what you want in "Ask the agent to build, fix or explain something…". Each request is a task. You see what the
agent reads, edits and runs as it works, and **Stop** ends it. A task may run 10 minutes (`CODE_WS_TASK_MINUTES`) and
make 60 model calls (`CODE_WS_TASK_CALLS`).

The agent is the open-source pi coding agent. It runs inside the project's sandbox and reaches the model only
through a relay the web app serves, so no key enters the sandbox. On your own server the model is the office's own
model unless an admin chose another source for coding. In the trial it is an open model through OpenRouter's
zero-data-retention providers, counted against the spend cap.

Some things stop and ask you first, as a card headed **Needs your approval**:

| The agent wants to                                 | What happens                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Install a new package                              | Package registries are closed while the agent works. **Allow install** reruns the task with them open. |
| Reach another host                                 | Only the registries, github.com and gitlab.com are allowed. Approving adds the host for this project.  |
| Delete more than 10 files (`CODE_WS_DELETE_LIMIT`) | The files are put back and a card asks.                                                                |

### Editor, preview, changes, terminal

- **Editor:** files the agent edits reload. Files that are not text, or over 1 MB, are not shown.
- **Preview:** the project's own dev server, shown in a frame that cannot read your sign-in or call Inferazo.
- **Changes:** each changed file with its diff. **Accept** or **Revert** per file, or **Accept all** / **Revert
  all**.
- **Create pull request:** edit the title and text the agent wrote, then **Approve and create**. Inferazo pushes a
  new branch named `inferazo/…` and opens the pull or merge request. It never pushes to the default branch, never
  forces, and never merges.
- **Terminal:** the commands the agent ran with their output, the preview server's log and the install log. On your
  own server you can also run a command when the agent is idle. Inferazo Cloud shows the log only.

### The sandbox and its limits

One container per open project, with no network of its own, a read-only system, 1 GB of memory and 1 CPU
(`CODE_WS_MEMORY_MB`, `CODE_WS_CPUS`). It stops after 15 idle minutes (`CODE_WS_IDLE_MINUTES`). A workspace may run 4
at once on your own server and 1 in the trial (`CODE_WS_PER_TENANT`); opening another project stops the oldest.

In the trial, uploading code or connecting a repository first asks you to accept a notice: the code is processed by
an open model through OpenRouter's zero-data-retention providers and stored in your workspace until you delete it.
Don't connect code you can't share with a trial.

## Coding chat and repository tasks

When the workspace is off, Ask → Code is a chat for code questions on the workspace's model, like [Chat](chat.md).

Below it, on your own server, are **Repository tasks**: an older, simpler flow. An admin connects repositories and
picks the model in **Coding settings** (`/code/settings`): GitHub, GitLab, a Gitea server, or any git server over
HTTPS. Sandbox internet is **None**, or **Package mirror only, after approval** when the operator runs a mirror
(`CODING_MIRROR_NETWORK`). A member gives a task on a repository; the agent works in a locked container for up to 15
minutes a turn (`CODING_TURN_SECONDS`) and hands back a diff. Approving it pushes a new branch `inferazo/…` and opens
the merge request. Nothing is merged. Members see their own tasks; admins see all.

On Inferazo Cloud the page says "Repository tasks run on your own server".

## Related

- For a bot that runs commands, see the terminal in [Computers](computers.md).
- Model choice: [Model sources](../admin/model-sources.md).
