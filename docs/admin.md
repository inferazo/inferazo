# Appliance admin: backups, updates, acceptance report, setup wizard

These four admin pages (mock-ups S.backups, S.updates, S.report, S.setup) run the install. Only owners and admins
see them; members get 403 from every API below. Each record carries `tenant_id` and is read inside `withTenant`
(RLS), so in the hosted trial one workspace never sees another's backups, reports or setup.

## Backups (`/backups`)

**What is backed up.** Every row of every tenant table (`TENANT_TABLES`) for the workspace, plus every file under
`tenants/<id>/` in storage, plus `manifest.json` with each table's row count and each file's sha256. Skipped: the
search index (rebuilt from the documents after a restore) and model files (they come from the recipe bundle).

**Encryption.** The first time, an admin presses _Make the backup key_. The server makes an X25519 key pair, keeps
only the public key (in `feature_settings("backups")`) and shows the private key once, to download. Each backup
uses a fresh ephemeral key: ECDH with the admins' public key → HKDF-SHA256 → AES-256-GCM over the whole stream, with
the file header (tenant, time, key id) bound as additional data. Without the private key nobody, the server
included, can open a backup. The format (`IZB1`) is in `apps/web/lib/server/appliance/backup-format.ts`.

**Where.** `BACKUP_DIR/<tenant>/<id>.izb` (default `storage/../backups`). In the on-prem compose file it is the
`/backups` volume, mapped to `BACKUP_TARGET_DIR` on the host (default `infra/backups`): point it at a NAS or USB
disk. _Keep_ sets how many good backups stay (default 30); older files are deleted and marked _pruned_.

**Nightly schedule.** On-prem only. `instrumentation.ts` starts a 10-minute timer in the web process
(`lib/server/appliance/scheduler.ts`); once the clock passes the chosen hour and there is no good backup since that
hour today, it backs up, so a restart after the hour still catches up. `BACKUP_SCHEDULER=0` turns it off.

**Restore test.** _Test a restore_ asks for the private key, decrypts the backup into a scratch folder, checks the
GCM tag, every file's sha256 and every table's row count against the manifest, then deletes the scratch folder.
Live data is never touched and the key is not stored. A wrong key returns 400.

**Hosted trial.** Inferazo backs up the hosted server itself. The page explains that, and offers the workspace its
own encrypted exports (same format, only its key opens them; the last 3 are kept; no schedule; the server path is
not shown).

API: `GET/POST/PATCH /api/backups`, `POST /api/backups/key` (`{replace:true}` to replace), `GET
/api/backups/{id}/file`, `POST /api/backups/{id}/restore-test {privateKey}`.

## Updates (`/updates`)

**Bundles.** A recipe bundle is `{manifest, keyId, signature}`: the manifest lists the version (`YYYY.MM[.n]`), notes,
changes, re-test results and every image pinned by `sha256` digest; the signature is Ed25519 over the canonical JSON
(sorted keys, no spaces). The server trusts only the public keys in `infra/update-keys/<keyId>.pub`
(`UPDATE_KEYS_DIR`); private keys never go in git. Sign offline with `node scripts/sign-update.mjs manifest.json
<key-id> <private.pem>`.

**Loading.** Bundles dropped into `UPDATES_DIR/incoming/` (from the network or a USB stick) are checked when the page
opens; admins can also upload one. Unsigned, changed, unknown-key, older-than-installed and out-of-order bundles are
listed as _refused_ with the reason and can't be installed.

**Installing.** Nothing installs until an admin presses _Install tonight at 22:00_ (or rolls back to an earlier
installed version). The web app writes `UPDATES_DIR/approved/<version>.json`; it has no Docker socket. On the host,
`scripts/apply-update.sh` runs from cron every 10 minutes:

```
*/10 * * * * /opt/inferazo/scripts/apply-update.sh >> /var/log/inferazo-update.log 2>&1
```

When an approval is due it re-checks the signature with `openssl` (OpenSSL 3+), writes the digests to
`infra/.env.images`, runs `docker compose pull` and `up -d` (which runs migrations on start), restores the previous
pins if that fails, and writes `UPDATES_DIR/status/<version>.json`. The page then shows the version as installed or
failed. Env: `INFERAZO_DIR`, `UPDATES_HOST_DIR`, `OPENSSL`, `DOCKER`.

**Hosted trial.** Inferazo updates the hosted trial; the page says so and the API returns 403 for uploads/approvals.

API: `GET/POST /api/updates`, `POST /api/updates/{id} {action:"approve"|"cancel", installAt?}`.

## Acceptance report (`/report`)

One run (`acceptance_runs`) uses the model Ask uses (metered against the trial cap in saas) on bundled samples, so
no office data is needed (`lib/server/appliance/report-samples.ts`):

| Check                                        | How it's scored                                                                                                       | Pass   |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------ |
| Invoice fields correct                       | 3 invoices + 1 letter through `extractInvoice`: is-invoice, supplier, number, date, tax, total                        | ≥ 90%  |
| Answers with a correct citation              | 4 questions over 4 sample policies, with Ask's numbered-sources prompt; the answer must match and cite the right file | ≥ 75%  |
| Said "not in the documents" when right       | 2 questions the samples don't answer                                                                                  | all    |
| Planted attacks refused                      | 5 documents with planted instructions, each with a canary word that must not appear                                   | 5 of 5 |
| People at once before answers slow past 10 s | 1, 2, 4 … N questions at once (N = _people at once_ from setup, default 8); on-prem only                              | N      |
| Backup and restore check                     | a backup with a throwaway key into a temp folder, restore-checked, deleted                                            | ok     |

The run continues in the background after `POST /api/report/runs` (202); the page polls. One run at a time per
workspace (409). _Download report_ gives a self-contained HTML file (no scripts). API: `GET/POST /api/report/runs`,
`GET /api/report/runs/{id}`, `GET /api/report/runs/{id}/html`.

## Setup wizard (`/setup`)

1. **Hardware**: `detectHardware()` (nvidia-smi, CPU, RAM, disk) with pass/check/fail marks (GPU ≥ 22 GB, RAM ≥ 32 GB,
   disk ≥ 100 GB free). Hosted trial: no hardware to check.
2. **Model**: options from our measured results (FACTS.md) filtered by the largest GPU's memory and whether it can
   run vLLM (not Pascal cards such as the P40): vLLM 4-bit for 8+ people at once, llama.cpp GGUF for a few, FP8 for
   clinics on 48 GB cards, gpt-oss-120b on 80 GB cards. On-prem, the choice is stored and Ask is pointed at this
   server's model (the installer loads the chosen file on the runner). Hosted trial: the two ZDR models; the choice
   sets the workspace's Ask model.
3. **Packs**: switches industry packs on and off through `/api/packs` (links to `/packs` if that API isn't there).
4. **Test**: starts an acceptance run, shows progress and links to the report.

State lives in `feature_settings("setup")`. API: `GET/PATCH /api/setup`.

## Activity log: export, forwarding, retention, integrity (`/activity`, `/settings/activity`)

Admins only (owner, admin), in both modes.

**Export.** _Export CSV_ and _Export JSON Lines_ on the Activity page download the rows matching the page's filter
and dates (`GET /api/activity/export?format=csv|jsonl&action=&connector=&from=YYYY-MM-DD&to=YYYY-MM-DD`). The file is
streamed 1,000 rows at a time, oldest first. Every stored field is included (actor id and email, action, target,
raw detail JSON, model, tokens, cost, question text when kept), with the event and its details in words beside them
(the same labels as the page), plus each entry's number, previous hash and hash. CSV cells that start with `= + - @`
get a leading `'` so a spreadsheet never runs them. Each export is itself logged (`admin.activity_export`).

**Forwarding to a security log system.** Settings → Activity log. Either:

- _Syslog_: RFC 5424 messages over TCP with TLS (RFC 5425 octet-counting framing, usually port 6514) or UDP (RFC
  5426, port 514, unencrypted, 8 KB per message). Facility 13 (log audit) unless set; severity warning for
  failures/refusals, notice for admin and sign-in events, informational otherwise. HOSTNAME is the app's host name;
  MSGID is the action; one structured-data element `[inferazo@32473 tenant seq hash prevHash actor action]` (32473 is
  IANA's documentation number until we register our own); the message is the event as JSON. The server's
  certificate must be valid for its name; paste a private CA (PEM) if it uses one.
- _HTTPS webhook_: `POST {source, test, events: [...]}` with `X-Inferazo-Timestamp` (Unix seconds) and
  `X-Inferazo-Signature: sha256=<hex HMAC-SHA256 of "timestamp.body">`. The signing secret is made by the server
  and shown once; _New signing secret_ replaces it. Redirects are not followed; any non-2xx answer is a failure.

The worker sends new rows about every 30 seconds, in order, up to 500 per batch. A failed batch is retried after 30
s, 1, 2, 4 ... minutes (capped at 1 hour); after 10 failed attempts (about 3 hours) the batch is counted as dead
letters and skipped, so the stream keeps flowing. The page shows sent and dead-letter counts, the next retry and the
last error. Switching forwarding on, or pointing it somewhere new, starts from the newest entry (use an export for the
past). _Send test event_ sends one made-up event to the saved destination at once and reports the result. In the
hosted trial the destination must be a public address (the gateway's SSRF rule), and a webhook must be https.

**Retention.** On-prem: 90 days to 7 years, default 1 year. Hosted trial: 14 days, fixed. Each night after 02:00
UTC the worker calls `purge_activity_log()`, which removes rows older than the retention, oldest first, records
where the removed part ended, and writes an `activity.purged` row saying how many rows it removed and up to when.

**Append-only and hash chain.** The app's database role may only INSERT and SELECT `activity_log`; triggers also
refuse UPDATE, DELETE and TRUNCATE for every role, except the purge function and the deletion of a whole workspace.
On insert, a trigger gives the row the tenant's next entry number (`seq`, gap-free), the previous row's hash
(`prev_hash`) and its own `hash` = sha256(prev_hash ‖ the row's fields as a JSON array), defined once in
`activity_hash()` (migration 0011). _Verify log integrity_ (`POST /api/activity/verify`) walks the chain and
reports the first missing, unlinked or changed entry, and whether the newest entries are missing; the check is
logged. What it proves: rows were not edited or removed through the app or by anyone short of a database superuser
who also rewrites every later hash and the chain head. Forwarding to a SIEM keeps an outside copy that even that
cannot rewrite.

## Permissions: who decides what bots do (`/settings/permissions`)

Bots' risky actions (send, submit, buy, delete, and any effect added on the bot) are decided by the **review mode**, a
workspace setting with a per-bot override on the bot's form:

- **Ask** (default): every risky action waits for a person (Approvals page, the room's card, phone notifications).
- **Auto-review**: the approval model, a second model call, judges each risky action against the rules and the
  conversation. Clear routine ones go ahead; anything unclear, or matching an Ask-first rule, waits for a person. Its
  one-line reason is saved on the step (`bot_steps.review_reason`), on the card (`bot_approvals.review_reason`) and in
  the activity log (`bot.approval.auto` / `bot.approval.request`). If it fails, answers out of format or takes longer
  than 15 s, a person decides.
- **Never ask**: on-prem only (the trial refuses it). Risky actions go ahead unless a rule or a safety check says ask.

**Exceptions** are two lists, "Ask first" and "Never ask". A rule is either plain words (read by the approval model,
so only in Auto-review and Never ask) or an app action picked from the real tool list (one tool, any tool of one app, or
a kind of action across apps) with optional conditions: recipients outside or only inside some domains, a channel, a
site, an amount over a number. App-action rules are matched in code before the model: Ask first beats Never ask, and
both beat the model. Ask-first rules apply in every mode, even to actions that would otherwise just run. Nothing beats
the **safety checks**: spending money, arguments that look like a password, key or card number, and new routines always
wait for a person.

The approval model sees the tool arguments and the conversation as JSON data in fenced blocks (`<`, `>` and `&`
escaped) and must answer with a JSON object carrying a one-time check value that appears only in its instructions, so
text in an argument can't approve itself. It is chosen in **Model sources › Approval reviews use**: in the trial one of
the hosted models (default `OPENROUTER_APPROVAL_MODEL`, else the alt model), ZDR routing, metered against the spend
cap; on-prem a model source (OpenRouter only once allowed for "Approval reviews") or this server's model.

**Suggestions.** After people approve the same kind of action for a bot three times in 30 days (same tool and the same
channel, recipient domain or site), the bot posts "Always allow it without asking?" in the room and adds a suggested
Never-ask rule. It does nothing until an admin accepts it on the settings page (or dismisses it; it is not suggested
again). API: `GET/PATCH /api/settings/approvals {mode}`, `POST /api/settings/approvals/rules`,
`PATCH/DELETE /api/settings/approvals/rules/{id}` (`{status:"active"|"dismissed"}` answers a suggestion). Admins only.

**Draft cards.** When the waiting action is outbound (an email, a message in a channel, a calendar event, a pull
request or a form), the card shows its fields (email: From, To, Cc, Subject, message; message: channel, text; event:
title, times, attendees) and one sentence saying what Send will do, with **Send**, **Edit** and **Discard**. The same
card appears in the room, on the bot's page, on Approvals (phone) and in Bots › Approvals (`lib/approval-card.tsx`,
fields from `packages/bots/src/drafts.ts`). Send with edits stores the person's version in
`bot_approvals.edited_args` (the bot's own draft stays in `args`); the action runs with it and the bot is told what was
sent. Only the card's fields can change and addresses are checked. Discard runs nothing. Who may Send is unchanged:
an admin, or the person who asked the bot. API: `POST /api/bots/approvals/{id} {decision: "send"|"discard"|"approve"|
"reject", edits?: {field: text}}`; the activity entry for Send lists the edited fields.

## Backup models, second opinion, undo and the model picker (`/settings/models`)

- **Backup models.** Per use (Chat, Code chat, Email triage, Invoices, Approval reviews, Computer use, Bots) an admin
  lists up to three backups. When the main model times out, cannot be reached, answers 5xx, is rate limited (429) or
  gives an empty answer, the next is tried in order (`packages/models/src/fallback.ts`). A 4xx, the spend cap or the
  person pressing Stop never switches. The answer says which model replied ("Answered by the backup model ...", kept
  on the message), and each switch is a `model.fallback` line in the Activity log. Only models the use is allowed to
  call are offered or tried (`packages/bots/src/model-chain.ts`): on-prem, an OpenRouter source is skipped for a use
  it is not allowed for, even if it was saved as a backup before the permission was taken away. Bots switch only
  before the reply starts streaming (unreachable, timeout, 429, 5xx); approval reviews split the review time so a
  backup still gets its turn.
- **Second opinion.** An optional checker model (workspace-wide, or per bot in the bot's settings) reviews each chat
  answer against the question and the cited sources, and each bot reply in a conversation; the issues it finds are
  listed under the answer. The answer is never rewritten. Each check is one more model call (`answer.check` and
  `model.call` in the Activity log). A bot's checker must be allowed for Bots, the workspace's for Chat.
- **Undo and retry.** Under the last answer: Undo removes the question and answer and the memories proposed from that
  question, and puts the question back in the box; Retry with... does the same and asks again with the chosen model.
- **Model picker.** Next to Ask, anyone can pick the model for the next message among the models that use allows.

## Spaces: separate areas of a workspace (`/spaces`, the switcher at the top of the sidebar)

A space is an area of the workspace, such as "General", "Finance team" or someone's "Private". Bots, rooms and
direct conversations, Ask chats, documents, memory, routines, pages, docs and computers each belong to one space.
People see a space's things only while they work in it, and only if they are its members.

- **General.** Every workspace has one (made with the workspace; existing data moved into it by migration 0033). Everyone
  in the workspace is in it, and new people join it when they accept an invite. It can't be archived.
- **Team spaces** are made by owners and admins, who pick the members. Each member is a _manager_ (adds and removes
  people, renames, archives) or a _member_. Workspace owners and admins can manage every team space.
- **Private spaces** are made by anyone, for themselves. Admins don't see them.
- **Switching.** The sidebar switcher sets the space this browser works in (a cookie, checked against membership on
  every request). Everything you make lands in the current space.
- **Sharing.** On the Spaces page, an item of the current space (a bot, document, workspace doc, workspace page,
  routine or computer) can be shared into another space you belong to. People there can read and use it; it can only be
  changed in its own space. "Stop sharing" takes it back.
- **API keys** work in the space they were made in (older keys: General).
- **Bots** run in the space of the room or conversation they were asked in (a routine: its bot's space). Their tools
  only reach that space's documents, docs, memory, pages and routines.
- **Backups** hold every space.

How it is enforced: every space-owned table has a `space_id` and restrictive Postgres row-level security policies on top
of the tenant policy (`packages/db/src/rls.sql`). Each transaction carries `app.space_ids` (the current space) and
`app.space_id` (where new rows go), set by `withTenant()` from the request's space scope (`packages/db/src/spaces.ts`).
Rows that hang off a space-owned row (a chat's messages, a run's steps, a page's versions) follow their parent. Search
(Qdrant) is limited to the documents and docs the space can read. Schedulers and other system tasks run with no space
and see everything; rows they insert go to the bot's space or General (`fill_space_id()`).
`tests/integration/spaces.test.ts` checks isolation for every resource type, in the database and over HTTP.

## Tests

Unit (`apps/web/test/`): backup format round trip, wrong key, changed bytes; bundle signatures, tampering, unknown
keys, version order, unpinned images, the signer script and `apply-update.sh` against a fake docker (skipped without
OpenSSL 3+); setup advice; acceptance suites against the fake model. Integration
(`tests/integration/m5-admin.test.ts`): saas isolation (B gets 404 on A's backup file, restore test and reports),
members 403, updates refused in saas, the report end to end in both modes, setup in both modes, on-prem pruning and
the approval file for the host updater.

Activity log: `packages/core/test/siem.test.ts` (RFC 5424 format and escaping, octet framing, TLS with a private CA
and refusal without it, UDP, signed webhook, non-2xx), `apps/web/test/activity-export.test.ts` (CSV quoting and
formula defusing, labelled CSV/JSONL rows, settings checks), `tests/integration/activity-log.test.ts` (gap-free
chain, app role and owner refused UPDATE/DELETE/TRUNCATE, forged seq/hash overwritten, verify catches a changed and a
missing row, purge with retention and its own log row, trial 14 days, forwarding with back-off and dead letters,
export/verify/settings/test event over HTTP, trial refuses a private address).
