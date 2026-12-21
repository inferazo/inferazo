# Move from Inferazo Cloud to your own server

Inferazo is open source (Apache-2.0). The hosted service and an install run the same code, so a workspace can leave
Inferazo Cloud whenever you like. On your own server there are no plans or limits from us.

## 1. Export the workspace

In Inferazo Cloud: Settings → Plan & billing → **Export workspace**. You get one zip:

- `tables/<name>.json`: every row of the workspace (bots, chats and messages, rooms, routines, pages, docs, memories,
  contacts, Library entries, Vault items without values, settings). Columns holding secrets read `[not exported]`.
- `files/...`: every file the workspace stored (documents, Library files, recordings, pictures, made files).
- `vault-secrets.enc` (only if you gave a passphrase): the Vault's values, encrypted to that passphrase.
- `README.txt`: what is where, and how `vault-secrets.enc` is encrypted.

Export works in every state, also after a trial or plan ended (read-only). Keep the zip private: it holds everything.

## 2. Install Inferazo

Follow docs/self-hosting/install.md (requirements in docs/self-hosting/requirements.md). Choose your models in the setup
wizard; on your own server they can be local, so nothing leaves the building.

## 3. Bring your data in

What moves today, by hand from the zip:

- **Documents and files:** upload the files from `files/` on Documents and the Library.
- **Bots, routines and saved prompts:** recreate them from `tables/bots.json` and `tables/routines.json` (name,
  instructions, schedule). Packs bring most office bots back in one click.
- **Vault:** open `vault-secrets.enc` with your passphrase (README.txt shows how, e.g. with Node's `crypto.scryptSync`
  and AES-256-GCM) and add the items in Settings → Vault, or import a Bitwarden/1Password export there.
- **Connectors:** connect your mailboxes and apps again (their keys never leave the hosted service).

Not automated yet: a one-step import of the export zip into an install (planned; see docs/cloud-plans.md "Gaps").

## 4. Close the hosted workspace

Cancel the plan (Settings → Plan & billing → Cancel plan) and, if you want, delete the workspace: it is deleted after 30
days, and you can undo that until then.
