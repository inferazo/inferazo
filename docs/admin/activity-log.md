# Activity log, export and forwarding

For workspace owners and admins who need an audit trail.

**Admin → Activity log** (`/activity`) lists what happened in the workspace: sign-ins, uploads, questions, model
calls (with tokens and cost), bot runs and steps, approvals, connector calls, admin changes, computer sessions and
more. Filter with **Show** (a kind of event or one connector) and the From and To dates.

## What is recorded, and what is not

- Recorded: who, when, what kind of event, its target and details, the model, tokens and cost.
- **Not recorded by default: the text of questions.** Turn on **Settings → Keep question text in the activity log**
  to keep it (also prompt and speech text for Images and Voice).
- Never recorded: passwords and keys typed into the app, sign-in codes, document contents, answers. A secure
  in-chat form is logged only as "form filled" with the number of fields.

## Export

**Export CSV** or **Export JSON Lines** downloads the rows matching the filter and dates, oldest first: every stored
field, the event in words, and each entry's number and hashes. Cells starting with `= + - @` get a leading `'` so a
spreadsheet never runs them. Each export is itself logged.

## Forwarding to your security log system

**Settings → Activity log: retention and forwarding.** Pick one:

- **Syslog:** RFC 5424 over TCP with TLS (usually port 6514) or UDP (port 514, unencrypted). Severity is warning for
  failures and refusals, notice for admin and sign-in events, informational otherwise. The facility is 13 (log
  audit) unless you set another. Paste a private CA if your server uses one.
- **HTTPS webhook:** `POST {source, test, events:[...]}` with `X-Inferazo-Timestamp` and
  `X-Inferazo-Signature: sha256=<HMAC-SHA256 of "timestamp.body">`. The signing secret is shown once.

New entries go out about every 30 seconds, in order, up to 500 at a time. A failed batch is retried with growing
waits (up to an hour); after 10 failures (about 3 hours) it is counted as dead letters and skipped. The page shows
sent and dead-letter counts and the last error. Forwarding starts from the newest entry; use an export for the past.
**Send test event** checks the destination. On app.inferazo.com the destination must be a public address and a
webhook must be https.

## Retention

Set under **How long entries are kept** on the same settings page.

|                | Kept for                                                  |
| -------------- | --------------------------------------------------------- |
| Own server     | 90 or 180 days, or 1, 2, 3, 5 or 7 years. Default 1 year. |
| app.inferazo.com | 14 days, fixed.                                         |

Each night after 02:00 UTC older rows are removed and a row records how many and up to when.

## Tamper evidence

The app's database role can only add and read log rows; the database refuses edits and deletes for every role
except the nightly purge and deleting a whole workspace. Each row carries a number, the previous row's hash and its
own hash. **Verify log integrity** walks the chain and reports the first missing, unlinked or changed entry. This
shows rows were not changed through the app or by anyone short of a database superuser who also rewrites every later
hash. Forwarding to a SIEM keeps a copy outside the server that even that cannot rewrite.
