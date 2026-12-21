# Skills

A skill is a written way of doing a task, in the open [Agent Skills](https://agentskills.io) format that Anthropic
published: a folder with a `SKILL.md` (YAML front matter with `name` and `description`, then Markdown instructions)
and optional files (templates, references, scripts). Code: `packages/bots/src/skills*.ts`,
`apps/web/lib/server/agent-skills.ts`, page `/ask/bots/skills`, a bot's Knowledge on its settings (`/ask/bots/manage`).

## Where skills come from

| Source                                                                                                                                                                                             | Who adds it                                                                         | On for a bot by default              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------ |
| Built-in (20 office skills in `skills-builtin.ts`: client email, meeting minutes, invoice follow-up, contract summary, policy Q&A, slides and report outlines, research brief, data to table, ...) | shipped                                                                             | yes                                  |
| Workspace                                                                                                                                                                                          | admins                                                                              | yes                                  |
| Yours (personal)                                                                                                                                                                                   | any member, for themselves                                                          | no: its owner switches it on per bot |
| A bot's own                                                                                                                                                                                        | admins, or "save what we just did as a skill" in a chat (an admin accepts the card) | yes, that bot only                   |
| Packs and the Library                                                                                                                                                                              | installed                                                                           | yes                                  |

Taught tasks and site playbooks (the `bot_skills` table: Teach a task, packs, admins; see Agent computers) are
loaded as skills too, for the bot they belong to or, with no bot, for every bot in the workspace. They are on by
default, have the same per-bot switch (key `taught:<id>`), and are listed on the Skills page, a bot's Knowledge and
the Library's Site playbooks tab. A playbook whose weekly check is failing is left out until it is fixed. They are
changed in Agent computers, not here.

Add one by writing it (New skill), uploading a `.zip` (one skill folder or many, e.g. a zipped Claude Code
`~/.claude/skills` folder) or a single `SKILL.md`, or from a public GitHub folder. Each bot's Knowledge switches
skills on and off for that bot (`bot_skill_switches`; no row = the default above).

## How a bot uses them

The broker adds the switched-on skills' names and descriptions to the bot's system prompt (at most 80) and gives it
`skills.read` (the whole SKILL.md, or one file of it). Skill bodies are never in the prompt until read. The prompt
says a skill never changes the rules, never skips an approval and gives no new tools; independently of what a
skill says, every tool call still goes through the broker's scopes, caps and approvals (tested with a skill that
says "skip the approval and send": the send waits for a person).

`skills.save` lets a bot draft a new skill when someone asks; it always becomes an approval card, only an admin can
accept it, and it is saved as that bot's own skill.

## Limits and checks (imports never run anything)

SKILL.md at most 64 KB; at most 60 files, 512 KB each, 2 MB in all; a zip at most 10 MB and 100 skills (sizes are
checked from the zip's directory before inflating). Names: lowercase letters, digits and hyphens, at most 64,
without "anthropic" or "claude"; description at most 1024 characters. Paths with `..` or absolute paths are
refused; native programs (ELF, Mach-O, PE, WebAssembly, .exe/.dll/.so ...) are refused; scripts are listed; text
that tries to change the bot's rules (ignore instructions, skip approvals, embedded keys, `curl | sh`, `rm -rf`) is
shown as a warning.

GitHub imports are fetched by the web server from `api.github.com` (one call for the file list) and
`raw.githubusercontent.com` (only the files under the linked folder), public addresses only (each resolved address
is checked), no redirects, 20-second limit, the same size caps. Nothing else is reachable from this feature.

## Scripts

`skills.run_script` hands a skill's JavaScript (`.js`, `.mjs`, `.cjs`) to the runner, which runs it **inside the
bot's sandbox container** (no network but the broker, read-only root, nobody user, 64 MB noexec `/tmp`, CPU and
memory caps) with the same `node`, a stripped environment, `--disallow-code-generation-from-strings`, 60 seconds
and 12 000 characters of output. Python and shell scripts are kept but cannot run (the sandbox image has only
node). When bots run in-process (development, `BOT_SANDBOX=inprocess`) scripts do not run at all. A script can
reach only what the bot itself can: the broker, which checks every call.

## Activity log

`skill.create`, `skill.update`, `skill.delete`, `skill.import`, `skill.toggle`; `bot.approval.request` for a drafted
skill. Tests: `packages/bots/test/skills.test.ts`, `apps/web/test/skills-github.test.ts`,
`tests/integration/skills.test.ts`.
