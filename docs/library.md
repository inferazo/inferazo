# Library

Settings → Library (admins; everyone may look). One page with tabs **Bots**, **Skills**, **Routines**, **Packs**,
**Site playbooks** and **Apps**.

## Where items come from

| Source                                                                           | Shown as               | Who adds it                                                                         |
| -------------------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------- |
| Inferazo (`packages/bots/src/library.ts`, the built-in skills)                   | Inferazo · verified    | ships with the release, Ed25519-signed                                              |
| This workspace ("Share as template" on a bot)                                    | your workspace         | anyone who can manage the bot; an admin approves it before others see or install it |
| Community (a public GitHub address of a bot file, a SKILL.md or a skills folder) | community · unverified | admins only                                                                         |

Routine templates are the Routines gallery's (`apps/web/lib/routine-templates.ts`); the Library lists them and
"Use" opens the gallery. Packs install from the Packs page. Site playbooks are the ones Agent computers keep (Teach a task, packs, admins).

## Signature

`libraryManifest()` hashes every catalog item and built-in skill (canonical JSON, SHA-256); the manifest is signed
with Ed25519. `verifyLibrary()` checks the signature with the public key in `LIBRARY_KEYS` and then each item's
hash. An item that fails is shown as "failed signature check" and cannot be installed; a bad manifest signature
fails them all. After changing `library.ts` or `skills-builtin.ts`, re-sign:

```bash
pnpm exec tsx scripts/sign-library.ts ~/.config/inferazo/library-signing/inferazo-library-2026.key
```

The private key is kept offline (never in the repo). A unit test fails while the signature is stale.

## Install and uninstall

Install copies the item into the workspace after a preview of what it adds: the bot's instructions, which actions
wait for a person, its skills, its routines (always added **paused**) and the apps it works with (nothing is
connected for it; allow apps per bot on the Apps page). Installing again makes another copy ("Front Desk 2").
Uninstall deletes what the install added (the bot with its skills and routines, or the skill).

## Bot files

"Download bot file" on a bot's settings saves `<name>.inferazo-bot.json` (format `inferazo.bot/1`): name,
instructions, avatar, which actions wait for approval, send cap, its own skills and its routines. No workspace ids,
connectors or secrets. Bring it into another install under Library → Bots → Bring in a bot (preview first). A
Claude Code subagent file (`.md` with `name`/`description` front matter) is also accepted; other assistants' exports
are not, as their formats are not documented.
