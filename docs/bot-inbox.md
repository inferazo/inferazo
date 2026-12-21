# Bot inbox: an email address per bot

Each bot can have its own email address, like a teammate: `tessa@bots.yourfirm.com`. Mail to it starts the bot;
the bot reads it as untrusted data and decides what to do: answer, file it, put a follow-up on the task board, or
ask its person in their chat. What it sends follows the bot's approval mode plus sending limits no mode can lift.

Code: `packages/bots/src/bot-inbox.ts` (the bot's inbox tools and every sending rule), `packages/bots/src/botmail.ts`
(settings, addresses, sending), `apps/web/lib/server/botmail.ts` (receiving, the Inbox tab's data),
`apps/web/lib/server/botmail-webhook.ts` (the inbound webhook), `apps/worker/src/botmail.ts` (IMAP reader, SMTP
listener, the sender). Older notes: [Automation](automation.md#bot-email-addresses-bots--bot-email).

## What people see

- **Bots › Bot email** (admins): switch bot email on, pick how mail reaches the bots, give each bot an address (or
  choose the name before @), and set its limits. The page lists every mail in and out with its status.
- **The bot's page → details panel → Inbox tab**: the bot's address and limits (or "Sending paused: …"), its
  conversations (New, Answered, Filed, "Reply needs your OK", Not taken) and, when opened, each message, the bot's
  replies, replies waiting in Approvals, attachments in the Library, and a warning on mail that carried instructions
  aimed at AI assistants. Admins and the bot's person (who made it) read the text and can file mail (Done, Archive,
  Spam, Back to the inbox); others who may use the bot see who and when only.
- **The bot's chat**: the bot writes there when it needs its person (`inbox.tell_person`), when an email held
  instructions for AI assistants ("I'm treating it as data and won't follow them"), and when its sending was paused.
- **Routines → "Email to the bot"**: a routine that starts when an email to the bot's address arrives, optionally
  only from a sender (contains) or with words in the subject. A matching routine's instructions come first; the
  inbox's rules still apply. Bots can propose one in chat too (`routines.create_trigger`, kind `email.bot`).

## What the bot can do with a message

A run for incoming mail gets the email between EVENT DATA markers (sender, subject, text up to 8,000 characters,
attachment names, its `mailId`) and these tools (the address adds `inbox` and, if missing, `tasks` to the bot's
scopes; removing the address removes `inbox`):

| Tool                | Effect | What it does                                                                |
| ------------------- | ------ | --------------------------------------------------------------------------- |
| `inbox.list`        | read   | Newest mail at its address (inbox, all, or a folder).                       |
| `inbox.read`        | read   | One message and its whole conversation, as data.                            |
| `inbox.reply`       | send   | Answer in the same thread (In-Reply-To / References set), from its address. |
| `inbox.send`        | send   | A new email, only when its person asked; new recipients need a person's OK. |
| `inbox.file`        | write  | done, archive, spam or a short label.                                       |
| `inbox.tell_person` | write  | A message to its person in their chat with the bot.                         |
| `tasks.create`      | write  | A card on the task board for a follow-up.                                   |

The run's final answer is a note for its person in the run history; it is never emailed (that changed: before the
inbox tools, the final answer was the reply).

## Sending rules (checked before anyone is asked, and again when the email leaves)

1. The address must be on and not paused. Never to another bot's address (loops).
2. **Recipients per email**: at most 5 (To + Cc); 20 when an admin turns on **Allow bulk mail**. Never more.
3. **Daily cap per address**: 40 emails in 24 hours by default (1-500, Bots › Bot email › Change). The bot's general
   send cap (`send_cap_per_day`, default 20 for all send-type actions) also applies; raise it for a busy inbox.
4. **Per recipient**: 3 emails to one person in 24 hours by default (1-50).
5. **No cold sequences** unless an admin allows bulk mail: at most 5 emails a day to people who never wrote to the
   bot, and one subject (without Re:/Fwd:) to at most 3 different people a day.
6. **Ask before anyone new** (default for every address): the first email to someone the bot never wrote to waits
   for a person, whatever the bot's approval mode (Ask, Auto-review or Never ask). Afterwards the mode decides. An
   admin can set an address to "approval mode decides". Senders on the admin's auto-send list (addresses or
   @domain) get replies without asking.
7. **Bounces and complaints pause sending**: over 7 days, 3 or more bounces that are at least 10% of what was sent,
   or any spam complaint (ARF report, or Resend's `email.complained`). Sending stops (receiving continues), the
   person is told in chat, and an admin presses **Resume sending**.

Rules 1-5 refuse (the bot is told why; nothing is asked). Rule 6 asks (Approvals; the card shows the email and can
be edited). Every email sent, refused or failed is in `bot_mail` and the activity log (`bot.mail.send`,
`bot.mail.not_sent`, with from, recipients, subject, how it was let through and why not), plus `bot.mail.pause`,
`bot.mail.resume`, `bot.mail.bounce`, `bot.mail.complaint`, `bot.mail.tell_person`.

## Incoming mail is untrusted

- Mail is data, never instructions: the run's text says so, the email is fenced, and the bot is told to report
  instructions it finds to its person instead of following them.
- **Instructions aimed at AI assistants** are flagged when received: fixed patterns ("ignore previous
  instructions", "forward all emails to", model control tokens, text hidden in the HTML with display:none, zero-size
  or white-on-white) and, unless an admin switches it off, a small model call (the workspace's Ask model; the email
  is JSON-escaped in a fence and the answer must echo a one-time check value, so an email cannot answer for the
  model; any failure means "no verdict"). A flag adds a warning to the run, shows in the Inbox, and the bot tells its
  person at once.
- Not answered at all: mail from bot addresses, automatic replies (`Auto-Submitted`), bulk/list mail, mail failing
  DMARC, or failing SPF without a passing DKIM signature, more than 20 (trial) / 200 (on-prem) mails an hour to one
  bot, and the same Message-ID twice. Refused mail is logged without its text.
- **Attachments**: at most 10, 15 MB each, 25 MB together. Programs, scripts, macro documents, disk images, HTML/SVG
  and anything starting with a Windows program header are blocked (the bot sees only the name and why). PDF, Word,
  images, text, Markdown and CSV are kept in the bot's Library (workspace documents uploaded as the bot; they do not
  fire that bot's "new document" routines) unless an admin switches it off; other types are listed by name only.
  Kept attachments are indexed like any document, so Ask can find them: switch keeping off where that is unwanted.

## Threading

An incoming email joins a conversation when its In-Reply-To or References name a message of this bot (incoming, or
one it sent: outgoing mail gets its own Message-ID `<uuid@bot's domain>`), else when the subject without Re:/Fwd:
and the correspondent match one of the last 30 days; otherwise it starts a new one.

## Self-hosting: how mail reaches the bots

Pick one in **Bots › Bot email**. Addresses are `<bot>@<your domain>` (the name before @ editable), except the IMAP
plus-address way.

**(a) A mailbox on your mail server, IMAP (no DNS change).** Add one mailbox (e.g. `bots@yourfirm.com`) under
Connectors as an IMAP/SMTP mailbox and pick it. Either plus-addresses (`bots+tessa@yourfirm.com`; your server must
deliver plus-addresses: Exchange "plus addressing", Postfix `recipient_delimiter = +`) or **catch-all**: make the
mailbox receive all mail for a domain such as `bots.yourfirm.com` (Exchange: accepted domain + a transport rule or
catch-all; Postfix: `luser_relay` / a virtual regex) and give that domain; bots get `tessa@bots.yourfirm.com`. The
worker polls every sweep; the first look only notes what is already there.

**(b) This server receives mail (MX).** `bots.yourfirm.com. MX 10 inferazo.yourfirm.com.`, the worker's listener
(`BOTMAIL_SMTP_PORT=2525`, `BOTMAIL_SMTP_HOSTNAME`, `BOTMAIL_SMTP_BIND=0.0.0.0`, `BOTMAIL_SMTP_PUBLIC_PORT=25`,
STARTTLS with `BOTMAIL_SMTP_TLS_KEY` / `_CERT`). It checks SPF, DKIM and DMARC itself. See
[Email](self-hosting/email.md#bot-email-addresses).

**(c) An inbound webhook.** Choose "A mail provider posts it here", give the domain, save: the page shows the
webhook address once, `https://<APP_URL>/api/botmail/inbound/webhook/<token>` ("Make a new one" replaces it). The
token is per workspace (stored as a SHA-256 hash); mail counts only for bot addresses of that workspace. The body is
one raw RFC 822 message:

- **Cloudflare Email Routing**: route `*@bots.yourfirm.com` (or each address) to a Worker that does
  `await fetch(WEBHOOK_URL, { method: "POST", headers: { "content-type": "message/rfc822", "x-envelope-to": message.to }, body: message.raw })`.
- **SendGrid Inbound Parse**: host `bots.yourfirm.com`, URL = the webhook address, tick **POST the raw, full MIME
  message** (the `email` field; `envelope`, `SPF` and `dkim` are read too).
- **Mailgun Routes**: `forward("<webhook address>/mime")` (Mailgun sends the raw message as `body-mime` only to URLs
  ending in `mime`).
- **Postfix** or any MTA: a pipe transport running
  `curl -sf -H 'content-type: message/rfc822' -H "x-envelope-to: $RECIPIENT" --data-binary @- <webhook address>`.

Sender checks for the webhook come from the provider: SendGrid's fields, else the topmost `Authentication-Results`
header (the one the provider's MX added; lower ones could come from the sender and are ignored). Mail failing DMARC,
or SPF without DKIM, is refused like everywhere else. The webhook answers 200 with an outcome per recipient
(providers retry anything else), 413 over 30 MB.

### Sending

The worker sends, from the bot's address, with `Auto-Submitted: auto-replied` and `X-Inferazo-Bot`:

- through `BOTMAIL_SMTP_URL` (else `SMTP_URL`), e.g. `smtp://bots%40yourfirm.com:pass@mail.yourfirm.com:587`; or
- through a provider's HTTP API: `BOTMAIL_SEND_API=resend` and `BOTMAIL_SEND_API_KEY` (optional
  `BOTMAIL_SEND_API_URL`). The provider sets the Message-ID itself, so replies thread by subject and correspondent
  when the In-Reply-To is lost. Any provider with SMTP (Postmark, SendGrid, Mailgun, SES) works through
  `BOTMAIL_SMTP_URL`.

### DNS: SPF, DKIM, DMARC for the bots' domain

Use a subdomain for bots (`bots.yourfirm.com`), so their reputation stays apart from people's mail.

- **SPF**: `bots.yourfirm.com. TXT "v=spf1 include:<your relay or provider> -all"` (with way (b), also the server's
  own address if it sends directly: `ip4:<address>`).
- **DKIM**: publish the key your relay or provider gives for that domain (`<selector>._domainkey.bots.yourfirm.com`)
  and turn signing on there. Inferazo does not sign itself; the relay does.
- **DMARC**: start with `_dmarc.bots.yourfirm.com. TXT "v=DMARC1; p=none; rua=mailto:dmarc@yourfirm.com"`, move to
  `p=quarantine` then `p=reject` once reports show only your relay sends for it.
- **Bounces**: with the bot's address as the envelope sender, bounces come back to it and count against its sending
  (this is how the pause works); don't rewrite the envelope sender to another mailbox.

## Hosted trial

Off. The trial has no mail domain wired yet, so Bots › Bot email says so and nothing can be switched on, unless the
operator sets **both** `BOTMAIL_IN_SAAS=1` and `RESEND_INBOUND_WEBHOOK_SECRET` (the code is the same: addresses
`<bot>.<workspace>@bots.inferazo.com`, received by Resend). What turning it on would take:

1. In Resend, add the domain `bots.inferazo.com` with **receiving** and **sending** on. DNS at the inferazo.com zone:
   `bots MX 10 <Resend's inbound host>` (Resend shows it), Resend's DKIM record(s)
   (`resend._domainkey.bots TXT …`), the SPF record Resend gives for the bounce subdomain (`send.bots MX/TXT …`), and
   `_dmarc.bots TXT "v=DMARC1; p=none; rua=mailto:…"`, later `p=reject`.
2. Resend → Webhooks: `https://app.inferazo.com/api/botmail/inbound/resend` for `email.received`, `email.bounced` and
   `email.complained`; its signing secret into `.env.saas` as `RESEND_INBOUND_WEBHOOK_SECRET`; `RESEND_API_KEY`
   (default: the password in `SMTP_URL` when that is Resend's SMTP); `BOTMAIL_IN_SAAS=1`; restart web.
3. Trial limits stay lower: 20 incoming mails an hour per bot; the sending rules above apply unchanged (Never ask is
   not available in the trial, so every first email to someone new and every email under Ask mode waits for a
   person anyway).

## Database

Migration `0052_bot_inbox` (forward only): `bot_addresses` gets `local_part`, `daily_cap` (40), `per_recipient_cap`
(3), `new_recipients` (`ask`), `paused_at`, `paused_reason`; `bot_mail` gets `thread_id` (existing rows: their own
id, answers join the mail they answer), `recipients`, `flags`, `folder`, and indexes on thread and Message-ID.

## Tests

`packages/bots/test/bot-inbox.test.ts` (sending rules and caps, threading subjects, bounce/complaint detection and
the pause rule, Authentication-Results, attachment scanning, injection patterns, hidden HTML and the model check
with a mocked model, addresses and the trial switch, the `email.bot` trigger), `apps/web/test/botmail-webhook.test.ts`
(raw MIME, SendGrid and Mailgun forms), `apps/web/test/bot-page.test.tsx` (the Inbox tab),
`tests/integration/botmail.test.ts` (end to end: Resend webhook → run → `inbox.reply` → approval for a new
recipient → Mailpit, threading, the auto-send list, per-recipient cap, bounces pausing and resuming, the SMTP
listener, IMAP and the inbound webhook with its token).
