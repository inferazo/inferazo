# Packs and the Library

For workspace owners and admins who add ready-made work to the workspace.

## Packs (`/packs`)

A pack switches on a piece of work and adds what it needs: saved prompts, document templates, settings (for example
email or invoice categories), routine templates and site playbooks. Only admins switch packs on and off. Switching
one on runs a quick test with the workspace's model first, and it only switches on if the test passes. The Demo
portal pack has no model test: each of its playbooks has its own check. Switching a pack off deletes its saved
prompts, templates and bot presets and puts its settings back; records already stored (invoices, notes, documents,
drafts) are kept.

| Core pack                   | What it does                                       |
| --------------------------- | -------------------------------------------------- |
| Document Q&A with citations | Built into Ask.                                    |
| Invoice extraction          | Read invoices, check them, export approved ones.   |
| Clinical notes              | The clinical consultation template in Scribe.      |
| Email triage and drafts     | Sort a shared mailbox and save draft replies.      |
| Demo portal playbooks       | Site playbooks for the agent computer demo portal. |

| Industry pack       | Includes                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Clinic              | Document Q&A, Clinical notes, Email triage, clinic routine templates and playbooks; allows DICOM downloads on agent computers. |
| Law firm            | Document Q&A, Email triage, the legal client interview template, law routine templates and playbooks.                          |
| Accounting practice | Invoice extraction, Document Q&A, Email triage, accounting routine templates and playbooks.                                    |

Some pack cards list **bot presets**. Turning them into bots automatically is not available yet; make the bot
yourself in Bots (the Library's ready-made bots are a quicker start).

## Library (Admin → Library, `/library`)

One page with tabs **Bots**, **Skills**, **Routines**, **Packs**, **Site playbooks** and **Apps**. It is listed in
the sidebar for admins. Only admins install, add and approve.

| Tab            | What it holds                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Bots           | Ready-made bots to install, **Bring in a bot** and **Add a community item**.                                            |
| Skills         | Ready-made skills. Installing one adds a workspace skill every bot may use (switch it off per bot).                     |
| Routines       | Ready-made routines. **Use** opens the Routines gallery; the routine is added to a bot, paused.                         |
| Packs          | The packs above, with **Open in Packs**.                                                                                |
| Site playbooks | Tested steps for using a website on a bot's computer. Made under Agent computers ([Playbooks](../guides/playbooks.md)). |
| Apps           | A pointer to [Apps](connectors.md), where apps are connected.                                                           |

### Where items come from

| Source         | Shown as               | Who adds it                                                                                                                                                         |
| -------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inferazo       | Inferazo · verified    | Ships with the release.                                                                                                                                             |
| This workspace | your workspace         | **Share as template** on a bot's settings. It shows as "waiting for approval" until an admin approves it under **Waiting for approval** (Preview, Approve, Reject). |
| Community      | community · unverified | An admin pastes a public GitHub address of a bot file, a SKILL.md or a folder of skills under **Add a community item**.                                             |

**Signed items.** Inferazo's bots and skills are signed with Ed25519. The signature and each item's hash are checked
every time the Library loads. A changed item shows "failed signature check" and cannot be installed; if the
catalog's signature itself fails, none of them can.

**Share as template** copies a bot's instructions, its own skills and its scheduled routines. It never copies the
bot's apps, keys, memory or conversations.

**Community items** are fetched by your server through a fixed allow-list and never run when added. They stay
labelled unverified everywhere, and nothing is installed until an admin installs it. Read the preview before
installing one.

### Install and uninstall

**Preview** shows what an install adds: the bot's instructions, which actions wait for a person, the skills it uses,
its routines (always added **paused**) and the apps it works with. Nothing is connected for it: allow apps per bot.
**Install again** makes another copy. **Uninstall**, under **Installed from the Library**, removes what the install
added.

### Bot files

**Download bot file** on a bot's settings saves a JSON file (format `inferazo.bot/1`): name, instructions, avatar,
which actions wait for approval, send cap, its own skills and routines. No workspace ids, connectors or secrets.
Bring it into another install under **Library → Bots → Bring in a bot** (at most 4 MB, preview first); it is added
as a new bot with its routines paused. A Claude Code agent file (`.md` with `name` and `description`) is also
accepted. Other assistants' exports are not.

## Skills

Skills are written ways of doing tasks, in the open Agent Skills format (a folder with a `SKILL.md`). They are
managed under **Ask → Bots → Skills** (`/ask/bots/skills`).

| Kind                      | Who adds it                                                   | On for a bot by default                                  |
| ------------------------- | ------------------------------------------------------------- | -------------------------------------------------------- |
| Built-in office skills    | Ships with the release                                        | Yes                                                      |
| Workspace                 | Admins                                                        | Yes                                                      |
| Yours (personal)          | Any member, for themselves                                    | No. Its owner switches it on per bot.                    |
| A bot's own               | Admins, or saved from a chat once an admin accepts the card   | Yes, that bot only                                       |
| Taught and site playbooks | Teach a task, packs, or an admin in Settings → Bot's computer | Yes, for their bot (or every bot when saved without one) |

- Add one with **New skill**, or **Import** a `.zip` (one skill folder or many, for example a Claude Code skills
  folder), a single `SKILL.md`, or a public GitHub folder. Imports never run anything.
- Limits: `SKILL.md` at most 64 KB; a zip at most 10 MB.
- A bot's **Knowledge** switches skills on and off for that bot.
- Taught tasks and site playbooks are listed on the Skills page under **Taught and site playbooks** and on a bot's
  **Knowledge**, with the same switch. They are changed in Settings → Bot's computer, not here. A site playbook whose weekly
  check is failing is left out ("bots do not use it until it is fixed"). See [Site playbooks](../guides/playbooks.md).
- A skill never skips an approval and gives no new tools: every tool call still goes through scopes, caps and
  approvals.

See [Bots](../guides/bots.md).
