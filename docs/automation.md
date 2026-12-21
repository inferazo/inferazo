# Automation: triggers, bot email addresses, Teams, Slack, WhatsApp and Telegram

What starts a bot besides a person in a chat room, and where bots can be reached from outside Inferazo.

## Triggers (Bots › Routines and triggers)

A trigger is a routine (`routines` table) whose `trigger` is not `schedule`. Code: `packages/bots/src/triggers.ts`
(rules, polling, firing), `packages/bots/src/worker.ts` (polls, email-draft delivery), `apps/web/lib/server/routines.ts`
(validation, webhook addresses), `apps/web/app/api/hooks/[token]/route.ts` (incoming webhooks).

| Trigger        | What starts it                                                 | Settings (`config`)                                       |
| -------------- | -------------------------------------------------------------- | --------------------------------------------------------- |
| `email.new`    | New mail in a connected mailbox (IMAP, Gmail, Outlook), polled | `connectorId`, `from`, `subjectContains`, `hasAttachment` |
| `email.bot`    | Mail to the routine's bot's own address (pushed on receipt)    | `from`, `subjectContains`                                 |
| `webhook`      | `POST /api/hooks/<token>`, JSON body (else text)               | `hmac` (signed calls only)                                |
| `document.new` | A file added to the workspace documents (after indexing)       | `nameContains`                                            |
| `watch.folder` | A new or changed file in a folder of a connected drive, polled | `connectorId`, `folder`, `nameContains`                   |
| `watch.url`    | A web page's visible text changed (GET only), polled           | `url`, `everyMinutes` (15 minutes or more)                |

Each trigger has: a bot, instructions, where the result goes (`deliver`: a room, run history only, or for email an
**email draft** answering the message, saved in the mailbox and never sent), on/off, last fired, and its history
(`trigger_events`: fired, drafted, filtered, rate_limited, busy, loop, bad_signature, error; a summary, never the
payload). Approvals, scopes and send caps apply to triggered runs exactly as to any other.

Rules:

- **Data, not instructions.** What arrived is put in the run's input between `<<<EVENT DATA` and `EVENT DATA>>>`
  (markers inside the data are neutralised) and the system prompt says not to follow instructions written there.
- **No loops.** A trigger never starts a run while one it started is still queued, running or waiting for approval
  (`busy`); mail sent from the watched mailbox itself and documents a bot put in the workspace never start that
  bot (`loop`); each trigger has an hourly limit.
- **The first look only notes.** Mail already in the mailbox, files already in the folder and the page as it is when
  the trigger is saved never fire it. Changing what a trigger watches starts afresh.
- **Webhook addresses.** The address holds a random token (only its sha256 is stored; `routine_by_hook()` finds the
  trigger and tenant). A signed trigger also has a signing secret (sealed with the install key); calls must carry
  `X-Inferazo-Signature: sha256=<hex HMAC-SHA256 of the raw body>` (GitHub's `X-Hub-Signature-256` is accepted).
  Both are shown once; "New address" makes new ones and retires the old address. Answers: 202 started, 401 bad
  signature, 404 unknown address, 409 busy or paused, 413 too big, 429 over the hourly limit, 402 trial ended.
- **Web pages** are fetched by the worker: http(s) only, a site on the workspace's allow-list (Computers → "Sites the
  computer may open"; the hosted trial: `example.com`, `en.wikipedia.org`), public addresses only in the trial,
  redirects checked again, no cookies, 2 MB and 15 seconds at most.
- **Bots may ask for a trigger in chat** (`routines.create_trigger`, effect submit): nothing exists until an admin
  approves it in Approvals; a webhook made that way gets its address when an admin clicks "Get address".

Limits: hosted trial 10 runs an hour per trigger (4 for a page), mail checked every 5 minutes, folders every 15;
on-prem 120 an hour for webhooks and 60 for the others, mail every 2 minutes, folders every 5. Webhook bodies up to
64 KB in the trial, 256 KB on-prem. The email trigger needs a connected mailbox (in the trial too).

Activity log: `routine.fire` (a trigger started a bot), `routine.draft` (an answer saved as a draft), plus the
existing `routine.create` / `routine.update` / `routine.delete`.

Deploy: migration `0014_triggers` (new columns on `routines`, table `trigger_events`, function `routine_by_hook`).
The worker needs no new settings; `/api/hooks/` must be reachable from the internet on the web host for webhooks.

## Routine templates, views and history (Bots › Routines and triggers)

- **Templates** (`apps/web/lib/routine-templates.ts`): 18 core templates (morning briefing, inbox triage with draft
  replies, weekly report from documents, topic and competitor watch, meeting prep, invoice follow-up, social carousel
  and more) plus the ones packs register through `PackDef.routines` (Clinic: patient reminder drafts, results inbox;
  Law: matter deadline check, weekly matter status; Accounting: overdue invoices, missing receipts). Each card shows what
  it does, what it needs (mailbox, calendar, drive, documents, a web page, Create), when it runs and its mode tag.
  A template whose pack is off, whose trigger has no connector, or that needs Create (until Create lands) says why.
  `POST /api/bots/routines/templates/{id}` creates the template's bot (it may read the workspace documents and the
  connected accounts the template needs) or adds to an existing bot, and always creates the routine **paused**.
- **List** grouped by bot with bot and team (room) filters; each row has its mode tag ("reads only", "reads and drafts
  only"), last and next run, and the reason the last run failed inline: out of budget, connector expired, model error,
  needs a person (`apps/web/lib/routine-status.ts`). **Calendar** shows a week or month of upcoming scheduled runs
  (`GET /api/bots/routines/calendar`); paused ones greyed.
- **Pause all** (admins, `POST /api/bots/routines/pause-all`): `tenant_settings.routines_paused`; nothing is claimed or
  fired while set, each routine keeps its own switch, so Resume all brings back exactly the ones that were on.
- **Ask for changes** (`POST /api/bots/routines/{id}/propose`): a chat with the routine's bot; it proposes a change
  (schedule, instructions, name, trigger, delivery), checked with the editor's rules and shown as before/after. Nothing
  is saved until the person presses Accept, which sends the normal PATCH.
- **Run history** (`GET /api/bots/routines/{id}/runs`): last 50 runs with status, duration, cost, output and steps.

## Usage and spending limits (Usage, `/usage`)

- Every model call is a `model_usage` row with the bot, person and run it was for and how long it took; metered calls
  with their cost, the server's own models at $0 (on-prem shows tokens and GPU time, plus any paid outside model).
  `GET /api/usage?from&to&bot&person` (members get their own use only), `GET /api/usage/export` (CSV).
- Limits (`spend_limits`, `PUT /api/usage/limits`, admins): the whole workspace, one bot or one person, per day or per
  month, on the workspace's clock. The hosted trial's $2 cap is fixed (no workspace limit there). Enforced in
  `PgSpendMeter.reserve()` before every metered model call with a reservation, under a lock on the workspace's settings
  row, so parallel runs cannot overshoot. At 80% a warning, at 100% a stop (`spend_alerts`, once per period, plus an
  activity entry); admins are emailed when the limit has "email at 80%" ticked. A bot run that is refused ends as
  `paused_budget` with the limit's message; routines over budget are skipped with the reason shown inline.

## Bot email addresses (Bots › Bot email)

Full description, sending rules and self-hosting setup: [Bot inbox](bot-inbox.md). In short: each bot can have its
own address. Mail to it starts the bot, with the email (sender, subject, text, attachment names, its `mailId`) given
as data between the EVENT DATA markers, never as instructions. The bot then uses its inbox tools: `inbox.reply`
(answers in the thread from its address, `Re:` and `In-Reply-To` set), `inbox.file`, `tasks.create`,
`inbox.tell_person`. Its final answer is a note for its person, not an email.

- **Sending follows the bot's approval mode plus fixed limits** (bot-inbox.ts): the first email to anyone new waits
  for a person whatever the mode; per address 40 emails a day and 3 per recipient by default; at most 5 recipients
  per email and no cold sequences unless an admin allows bulk mail; bounces or spam complaints pause sending until
  an admin resumes it. An admin can list senders who get answers without asking (exact addresses, or `@domain` for
  one domain, never its subdomains).
- **Never answered:** the bot's own address or any other bot address (no bot-to-bot loops), mail with
  `Auto-Submitted` other than `no`, `Precedence: bulk/list/junk`, `List-Id` / `List-Unsubscribe`, mail failing
  DMARC, or failing SPF with no passing DKIM. Bounces and spam reports are counted, not answered. Refused mail is
  logged without its text. Each bot takes at most 20 mails an hour in the trial, 200 on-prem; the same Message-ID
  twice starts nothing.
- **Attachments** are scanned (programs, scripts and macro files blocked) and allowed ones kept in the bot's Library
  (workspace documents, uploaded as the bot, so they do not fire "new document" triggers for that bot) unless the
  admin switches that off.
- Bots' outgoing mail carries `Auto-Submitted: auto-replied` and `X-Inferazo-Bot`.
- A routine can start on "an email to the bot's address" (`email.bot`, filters from / subject contains).

### Hosted trial

Off until the operator sets `BOTMAIL_IN_SAAS=1` and `RESEND_INBOUND_WEBHOOK_SECRET` (no mail domain is wired for
the trial yet; see [Bot inbox](bot-inbox.md#hosted-trial)). Addresses would look like
`<bot>.<workspace>@bots.inferazo.com` (a `-2` suffix when taken). Mail is received by Resend:

1. DNS (to do for bots.inferazo.com): `MX bots → <Resend's inbound host> 10`, plus Resend's DKIM and SPF records
   for sending from the same domain. Receiving and sending are both switched on for the domain in Resend.
2. In Resend → Webhooks, add an endpoint `https://app.inferazo.com/api/botmail/inbound/resend` for the event
   `email.received`. Put its signing secret (`whsec_…`) in `.env.saas` as `RESEND_INBOUND_WEBHOOK_SECRET`.
   Without it the endpoint refuses everything (bot email is off).
3. The web app checks the Svix signature (5-minute window), takes only recipients `@BOTMAIL_DOMAIN`
   (default `bots.inferazo.com`; other domains on the same Resend account, such as hi.inferazo.com, are
   ignored), then fetches the message and its attachments from Resend's receiving API with `RESEND_API_KEY`
   (default: the password in `SMTP_URL` when it is Resend's SMTP). Replies go out through `SMTP_URL` from the
   worker.

### On-prem: three ways, the admin picks one

The third, an inbound webhook a mail provider posts the raw message to (Cloudflare Email Routing, SendGrid Inbound
Parse, Mailgun, a Postfix pipe), and a catch-all IMAP mailbox for a whole domain are described in
[Bot inbox](bot-inbox.md#self-hosting-how-mail-reaches-the-bots).

**(a) A mailbox on your own mail server (no DNS change).** Create one mailbox for the bots, e.g.
`bots@yourfirm.com`, add it under Connectors as an IMAP/SMTP mailbox, and pick it in Bots › Bot email. Each bot
gets a plus-address of it (`bots+clerk@yourfirm.com`); check that your server delivers plus-addresses to the
mailbox (Exchange: enable plus addressing for the organisation; Postfix: `recipient_delimiter = +`). The worker
reads the mailbox every sweep (the first look only notes what is already there). Replies go through the office
relay: `BOTMAIL_SMTP_URL` (or `SMTP_URL`) on the worker, e.g. `smtp://bots%40yourfirm.com:pass@mail.yourfirm.com:587`.

**(b) This server receives mail for a domain.** Pick a domain or subdomain, e.g. `bots.yourfirm.com`; bots get
`clerk@bots.yourfirm.com`.

- DNS: `bots.yourfirm.com. MX 10 inferazo.yourfirm.com.` (a name pointing at this server), and add the office
  relay to the domain's SPF record for replies (`v=spf1 include:<your relay> -all`).
- On the worker: `BOTMAIL_SMTP_PORT=2525`, `BOTMAIL_SMTP_HOSTNAME=inferazo.yourfirm.com`, and publish port 25
  with `BOTMAIL_SMTP_BIND=0.0.0.0 BOTMAIL_SMTP_PUBLIC_PORT=25`. For STARTTLS put `key.pem` and `cert.pem` in
  `./botmail-tls` and set `BOTMAIL_SMTP_TLS_KEY=/run/botmail-tls/key.pem`,
  `BOTMAIL_SMTP_TLS_CERT=/run/botmail-tls/cert.pem`.
- The listener (nodemailer's `smtp-server`, MIT) accepts only recipients that are bot addresses of a workspace
  receiving this way (others: 550), caps messages at 25 MB (`BOTMAIL_SMTP_MAX_BYTES`) and 20 recipients, and
  checks SPF, DKIM and DMARC with `mailauth` (MIT): failing DMARC, or failing SPF without a passing DKIM
  signature, is refused with 550 before the bot sees anything.
- Replies go through the office relay as in (a).

Received mail is handed from the worker to the web app (`POST /api/botmail/inbound/raw`, with a token derived from
`APP_SECRET`, over `WEB_INTERNAL_URL`), which runs the same checks as the trial.

Activity log: `bot.mail.receive`, `bot.mail.refuse`, `bot.mail.send`, `bot.mail.not_sent`, `bot.mail.settings`,
`bot.mail.address`, `bot.mail.address_change`, `bot.mail.address_remove`, `bot.mail.bounce`, `bot.mail.complaint`,
`bot.mail.pause`, `bot.mail.resume`, `bot.mail.tell_person`.

Deploy: migrations `0019_bot_mail` (tables `bot_addresses`, `bot_mail`; functions `bot_address_lookup`,
`botmail_imap_tenants`) and `0052_bot_inbox` (limits, threads, flags, folders). Hosted: `RESEND_INBOUND_WEBHOOK_SECRET` in `.env.saas` and the Resend webhook above;
optional `RESEND_API_KEY`, `BOTMAIL_DOMAIN`. The worker now gets `SMTP_URL`, `MAIL_TRANSPORT` and
`WEB_INTERNAL_URL` (set in the compose files). Tests: `tests/integration/botmail.test.ts` (recorded Resend payloads
against a stand-in API, Mailpit for outgoing mail, the SMTP listener with a stand-in DNS resolver).

## Microsoft Teams and Slack (Bots › Chat apps)

A workspace admin connects a Teams bot or a Slack app, then maps Teams or Slack channels to rooms. In a mapped
channel an @mention of the app starts the room's bot (or the bot chosen for that channel) with the same runtime as
the room: the question is also posted in the room, the run sees the room, and the answer goes back **in the thread**
of the mention. A direct message to the app goes to the connection's default bot. Anything the bot may not do on its
own waits for approval as usual; the approval also appears in the thread as **Approve / Reject** buttons (Block Kit
in Slack, an Adaptive Card in Teams). Only the people the admin lists as approvers (Slack user ids, Teams Entra object
ids) can press them; others get "Only people the workspace admin listed as approvers can approve or reject". An
approval can still be decided in Bots › Approvals. Messages from bots (including itself), edits, unmapped channels,
other Slack workspaces and other Microsoft tenants are not answered. At most 60 messages an hour per connection in
the hosted trial, 600 on-prem, and at most 20 (hosted) / 120 (on-prem) from any one person; Slack's retries (same
event id) start nothing.

No Microsoft or Slack SDK is used: the request checks (Slack signing secret; Bot Framework JWT) and the two send
calls are small and live in `packages/bots/src/chat.ts`. (Checked for the record: botbuilder-js and @slack/bolt
are both MIT, should we ever want them.)

### Slack: what the customer registers

1. https://api.slack.com/apps → Create New App → From scratch, in their Slack workspace.
2. OAuth & Permissions → Bot Token Scopes: `app_mentions:read`, `chat:write`, `im:history`, `im:read`,
   `im:write`. Install to Workspace; copy the **Bot User OAuth Token** (`xoxb-…`).
3. Basic Information → copy the **Signing Secret**. App Home → turn on the Messages Tab ("Allow users to send
   messages") for direct messages.
4. In Inferazo: Bots › Chat apps → Connect → Slack; paste the token, the signing secret and the bot's user id
   (from the bot's profile in Slack, `U…`), list approvers, pick a default bot. Inferazo shows two URLs.
5. **Hosted (Events API)**: Event Subscriptions → on, Request URL = `https://app.inferazo.com/api/chat/slack/<id>/events`;
   Subscribe to bot events: `app_mention`, `message.im`. Interactivity & Shortcuts → on, Request URL =
   `https://app.inferazo.com/api/chat/slack/<id>/actions`.
6. **On-prem behind a firewall (Socket Mode)**: Socket Mode → on; Basic Information → App-Level Tokens → generate
   one with `connections:write` (`xapp-…`) and paste it in Inferazo with "Socket Mode" switched on. Subscribe to the
   same bot events and switch Interactivity on (no URLs needed). The worker connects out to Slack
   (`wss-*.slack.com`, `slack.com` over 443) and passes what arrives to the web app.
7. Invite the app to each channel (`/invite @YourApp`), find the channel id (channel details, bottom: `C…`) and map
   it to a room in Inferazo.

### Microsoft Teams: what the customer registers

1. Azure portal → Create a resource → **Azure Bot**. Type of App: Single Tenant (recommended) in their Microsoft
   Entra tenant; creating it makes an app registration. Copy the **Microsoft App ID** and the tenant ID.
2. The app registration → Certificates & secrets → New client secret; copy the value.
3. Azure Bot → Configuration → **Messaging endpoint** = `https://<your Inferazo address>/api/chat/teams/<id>/messages`
   (shown in Inferazo after connecting). Channels → add **Microsoft Teams**.
4. A Teams app package (manifest.json + two icons) whose `bots[0].botId` is the App ID, with scopes `personal`
   and `team`; upload it in Teams admin center (or Teams → Apps → Upload a custom app) and add it to the team.
5. In Inferazo: Bots › Chat apps → Connect → Microsoft Teams; paste the App ID, the client secret and the
   tenant ID; list approvers (Entra object ids); pick a default bot. Map a channel by its id (`19:…@thread.tacv2`,
   from "Get link to channel").

Every Teams request carries a Bot Framework JWT; Inferazo checks it against Microsoft's published keys
(`login.botframework.com` OpenID metadata, cached an hour): RS256 signature, issuer `https://api.botframework.com`,
audience = the App ID, expiry, the `serviceurl` claim equal to the activity's service URL, and the key's endorsement
for `msteams`. Replies go only to Bot Framework service hosts (`*.botframework.com`, `smba.trafficmanager.net`),
with a token from `login.microsoftonline.com/<tenant>` (client credentials). On-prem therefore needs the messaging
endpoint reachable from Microsoft over HTTPS, and outbound 443 to those hosts.

Activity log: `chat.connect`, `chat.update`, `chat.disconnect`, `chat.link`, `chat.unlink`, `chat.message`,
`chat.refuse`, plus the usual `bot.approval.approve` / `reject` (actor "<user> (Slack)" / "(Teams)").

Deploy: migration `0024_chat_channels` (tables `chat_connections`, `chat_links`, `chat_events`; functions
`chat_connection_tenant`, `chat_socket_connections`). No new settings; `/api/chat/slack/*` and `/api/chat/teams/*`
must be reachable from the internet on the web host. Secrets are sealed per connection like connector secrets.
Tests: `tests/integration/chat.test.ts` against stand-ins of Slack's Web API and the Bot Framework
(`tests/integration/fake-chat.ts`); `packages/bots/test/chat.test.ts`.

## Secure forms (a bot asks for a code, a password or a number)

Every bot has the tool `form.request` (packages/bots/src/forms.ts). When it needs a 2-step code, a one-off
password, an account, policy or ID number, it asks with a title and up to six fields (label, kind
`text | secret | code | number | choice`, why). The run pauses like an approval and the person sees a card under
the bot's message, on Approvals (phone) and in Needs attention. Secret and code fields are masked.

What the person types:

- goes to `POST /api/forms/<id>` once and is sealed (AES-256-GCM under APP_SECRET, bound to the workspace and the
  form) in `form_requests.values_enc`; no route ever returns it;
- reaches the bot only as placeholders: it is told "the person filled the form; use {{form:acct}}, {{form:code}}"
  and writes those in a later tool call's arguments. The broker puts the values in just before the call leaves for
  the gateway. The step log, the approval card and the saved transcript keep the placeholder; the gateway keeps the
  values out of its call log, refuses to hold such a call for approval (the held call would keep them) and its
  answer has them replaced by "[form value]" before the bot sees it;
- works once per value, and whatever is left is wiped 10 minutes after the form was filled (`expire_form_requests()`
  in the worker's sweep, and every read checks the time too).

The activity log says only "form filled: 2 fields". Who may fill: admins and the person whose run it is. "Not now"
tells the bot no; a form nobody fills in an hour expires and the bot is told. Tests:
`tests/integration/forms.test.ts` checks every request the fake model received, the conversation, steps, run
transcript, activity log, gateway call log and routes for the values.

## Bot sharing (Bots › a bot's settings › Sharing)

Four settings per bot, admins only (`packages/bots/src/sharing.ts`, columns on `bots`, migration `bot_sharing`):

- **Who can use it** (`access`): everyone in the workspace, or selected people and groups. Groups are the SCIM
  groups from the identity provider (`scim_groups`). Owners and admins can always use every bot. A person who may
  not use a bot does not see it in the list, cannot open its page or conversation, cannot run it (app or `/api/v1`)
  and cannot @mention it in a room (403, nothing is posted). The same rule is a database trigger on `bot_runs`
  (`check_bot_run_access` in `functions.sql`), so every run a person starts is checked whatever route made it.
  Routines, triggers, bot email and chat apps have no person and are not limited by it.
- **Conversations** (`conversations`): `private` (each person has their own conversation with the bot, as before)
  or `shared` (one conversation, `dm-<bot id>-shared`, that everyone who can use the bot sees and writes in). A
  shared conversation has no unread dot. Switching modes keeps both sets of messages; people see the one that
  matches the current setting.
- **Thinking** (`thinking`): the model's default, off, low or high. The broker adds it to every model call:
  OpenRouter gets `reasoning: { effort }` (`none` with `exclude` for off); local servers get
  `chat_template_kwargs.enable_thinking` (vLLM, llama.cpp), and Ollama also `reasoning_effort` (off uses the same
  fields as every other no-thinking call, `packages/models/src/thinking.ts`). Models that cannot reason ignore it.
- **How other bots see it** (`profile`, up to 300 characters): every bot's instructions list the other enabled
  bots (in a room with listed bots, only those) with this line, so a bot can point people to a better-suited bot.

## Quick replies, threads, message actions, Needs attention, search, preferences

- **Lettered quick replies** (`apps/web/lib/quick-replies.ts`): every bot is told it may end a reply with
  `<choices>` / `A. …` / `B. …` / `</choices>` (two to six options, 80 characters each). The room and the bot's
  conversation show them as buttons under the newest message; pressing one sends "B. the option" as the person's
  message. A block that does not fit the form is shown as plain text.
- **Message actions**: Reply (in a thread: `room_messages.reply_to` holds the thread's first message; a bot asked in
  a thread answers in it), Mark unread (per person, `POST /api/me/unread`), Copy, and Link (the page with
  `?m=<message id>`, which scrolls to and outlines the message).
- **Needs attention** (`/attention`, `GET /api/attention`, count in the sidebar): pending approvals (admins: all;
  members: for runs they started), secure forms the person may fill, their failed runs (admins also those nobody
  started), messages that @mention them and messages they marked unread. Failed runs and mentions cover 7 days and
  go with "Mark all as seen"; approvals and forms stay until dealt with.
- **Search** (`/search`, `GET /api/search?q=`): Postgres full-text (`simple` configuration, words matched as
  prefixes, GIN index `room_messages_fts_idx`) over the bots the person may use and the messages in rooms and
  conversations they can open. Other people's private conversations are never searched, also not for admins.
- **Get started** (`GET /api/me/get-started`): five steps (model source, document, bot, invite, routine) read from
  what the workspace has; shown on Status, Ask and Documents until all are done or the person dismisses it.
- **Preferences** (Profile, `GET/PATCH /api/me/prefs`, table `user_prefs`): theme (dark, light, same as the
  device), density, default bot (the Bots tab opens on it) and which push notifications the person gets
  (approvals, mentions).

## WhatsApp Business and Telegram (Bots › Chat apps)

Built the same way as Teams and Slack (`packages/bots/src/chat.ts`, `apps/web/lib/server/chat.ts`, no SDKs): a
message to the number or bot starts the default bot (Telegram groups: the group's mapped room and bot), the answer
goes back to the same chat, approvals are **buttons** (WhatsApp reply buttons; Telegram inline keyboard) that only
the listed approvers can press (WhatsApp: phone numbers with country code, digits only, as WhatsApp's `wa_id`;
Telegram: numeric user ids), the same hourly limits per connection and per person apply, and the same delivery is
taken once.

### WhatsApp Business (Cloud API): what the customer registers

The customer's own Meta app and WhatsApp Business Account; Inferazo never holds a Meta account of its own.

1. https://developers.facebook.com → My Apps → Create App → type **Business**; add the **WhatsApp** product and
   connect (or create) a WhatsApp Business Account and a phone number. WhatsApp › API Setup shows the **Phone number
   ID**.
2. Business settings → Users → System users → add one, give it the app and the WhatsApp account with
   `whatsapp_business_messaging` (and `whatsapp_business_management`), and generate a **permanent access token**.
   (The 24-hour temporary token on API Setup works for a trial only.)
3. App settings → Basic → copy the **App secret** (Inferazo checks every webhook's `X-Hub-Signature-256`, an
   HMAC-SHA256 of the body with this secret, and refuses anything else).
4. In Inferazo: Bots › Chat apps → Connect → WhatsApp; paste the phone number ID, the token and the app secret, make
   up a **verify token** (any words), list approvers, pick a default bot. Inferazo shows the webhook URL.
5. Meta app → WhatsApp › Configuration → Webhook: Callback URL = that URL
   (`https://<your Inferazo address>/api/chat/whatsapp/<id>/webhook`), Verify token = the same words; then
   **Manage** webhook fields → subscribe to `messages`.
6. Optional, for answers after 24 hours: WhatsApp Manager → Message templates → create a **Utility** template with one
   body variable, e.g. `Your answer from our assistant: {{1}}`; once Meta approves it, enter its name (and language,
   default `en_US`) on the connection.

**The 24-hour customer-service window.** WhatsApp lets a business send free-form messages (text, buttons) only within
24 hours of the person's last message. Inferazo tracks the last message from each person; an answer or approval
inside the window goes out as normal text or buttons. Outside it, Inferazo sends the admin's approved template with
the answer (cut to 1,000 characters) as its variable, or, with no template set, sends nothing and shows "Not
delivered: outside WhatsApp's 24-hour window…" in Recent messages. Approvals outside the window can't carry buttons in
a template; the template says what waits and it is decided in Bots › Approvals. The UI says this on the connection.

Loop guards: only `messages` changes for this connection's phone number id; delivery/read receipts (`statuses`,
which is all our own sends ever produce), media, reactions and anything older than a day are ignored. WhatsApp
groups are not supported (direct chats only; they go to the default bot). Outbound: `graph.facebook.com` over 443;
inbound: the webhook must be reachable from Meta over HTTPS, so WhatsApp always needs a public URL (Meta has no
polling).

### Telegram: what the customer registers

1. In Telegram, talk to **@BotFather** → `/newbot` → copy the **bot token** (`123456789:AA…`). For groups, keep
   privacy mode on (the default): the bot then only sees commands and messages that mention it or reply to it.
2. In Inferazo: Bots › Chat apps → Connect → Telegram; paste the token, list approvers (numeric Telegram user ids; a
   person can see theirs with @userinfobot), pick a default bot.
   - **Webhook** (hosted, or on-prem with a public URL): Inferazo calls `setWebhook` itself with its URL and a random
     `secret_token` it keeps sealed; Telegram sends that secret in `X-Telegram-Bot-Api-Secret-Token` on every call and
     anything without it is refused.
   - **Long polling** (on-prem only): switch on "Long polling". Inferazo removes any webhook and the worker calls
     `getUpdates` (25-second waits) and passes updates to the web app over the internal token; nothing has to be
     reachable from outside, only outbound 443 to `api.telegram.org`.
3. For a group: add the bot to the group, find the group's chat id (negative, `-100…`; e.g. forward a message to
   @userinfobot or read it from Recent messages after a mention) and map it to a room. In groups the bot answers only
   when mentioned (`@yourbot`), replied to, or sent `/ask …`.

Loop guards: messages from bots (ours included) are never answered; only text messages and our own button presses
(`iz:a:<approval id>` / `iz:r:<approval id>` callback data) are taken; anything older than a day is ignored.

Activity log: the same `chat.*` events (app "WhatsApp" / "Telegram"); approvals show "<name> (WhatsApp)" /
"(Telegram)". Deploy: no migration (the function `chat_poll_connections()` is added by the normal migrate run).
Settings for tests only: `WHATSAPP_API_URL`, `TELEGRAM_API_URL`. Tests: `tests/integration/chat-phone.test.ts`
against stand-ins in `tests/integration/fake-chat.ts`; `packages/bots/test/chat.test.ts`.
