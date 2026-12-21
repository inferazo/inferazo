# Cloud desktops: bot computers on Inferazo Cloud for your own server

Bots on your own Inferazo server normally get their computers from that server (Docker desktops, docs/computers.md).
If you would rather not run desktops there (a small server, no Docker, a laptop install), you can rent them on
Inferazo Cloud instead. Everything else stays on your server.

## What passes through our cloud, and what does not

| Passes through Inferazo Cloud                                 | Stays on your server                               |
| ------------------------------------------------------------- | -------------------------------------------------- |
| The web pages your bots open, and the traffic to those sites  | Chats, rooms and messages                          |
| The desktops' screens: screenshots, the live view, recordings | Files, documents, the Library and memories         |
| Files the bot downloads or uploads during a task (briefly)    | The models and every prompt (the bot's reasoning)  |
| A saved password, only while it is typed into a sign-in page  | The Vault and saved logins (stored encrypted here) |
| Sign-in cookies, only if you choose "Keep bots signed in"     | Your settings, approvals and the activity log      |

A saved password is sent to the cloud desktop through the secure sign-in path at the moment it is filled and is not
stored on our side. With "Keep bots signed in" off (the default), every task on a cloud desktop starts signed out
and the bot's saved logins are filled again each time; with it on, the browser's cookies are kept in that
desktop's home on our cloud until you unlink.

## Set up

1. On Inferazo Cloud (app.inferazo.com, or the `/cloud/start` link): sign up, and add **Cloud desktops** in
   Settings → Plan & billing (any paid plan includes it too, sharing that plan's computer-hours).
2. There, under **Linked servers**, press **Make a pair code**. It works once, for 10 minutes.
3. On your server: Settings → Bot's computer → **Desktops** → **Inferazo Cloud desktops** → type the code → Link.

From then on, every bot's computer task starts on a cloud desktop. Switch back to **This server** at any time;
**Unlink** (on either side) stops the cloud desktops and deletes their homes on our cloud.

## How it works

- Pairing trades the code for a token. Our side keeps only its SHA-256; your server keeps it sealed with its own
  key (`cloud_desk_accounts.token_enc`). Every call to `https://app.inferazo.com/api/cloud-desk/v1/...` carries it.
- Your server's desk runner (`apps/web/lib/server/desk.ts` `SwitchingDeskRunner`) starts the workspace's desktops
  on the cloud (`cloud-desks/client.ts` `RemoteDeskRunner`): start, the bot's steps (screenshot, click, type,
  open_url, approved held steps), files, recordings, home snapshots, Reset and Update all go over that API. The
  agent loop, the model calls, approvals and the step log run on your server as before.
- Each bot computer has one persistent home on our cloud (files, and sign-ins if kept), keyed by your server's
  computer, with snapshots, Reset and Update like a local one.
- **Inferazo Connect still works:** a task whose person routes the bot's browsing through their own computer runs
  on your server's own desktops (the route lives in your server's egress proxy).
- The live view opens a link our cloud signs (10 minutes), straight to the cloud desktop's screen.
- No terminal on cloud desktops.

## What our cloud enforces, whatever your server asks

- **Isolation:** every cloud desktop is its own KVM microVM on our server (Firecracker under its jailer, a
  firewall that lets it reach only our egress proxy, a control service outside Docker), so a page that breaks
  Chromium still cannot reach our server, its databases or other customers' desktops.
  security/desk-isolation.md (internal, not published).

- **Allowance:** the cloud account's computer-hours (the add-on's 30 a month, a plan's hours, plus top-ups),
  counted by the minute from every cloud desktop of every linked server. Checked when a desktop starts and on every
  step: past it, the desktop stops and the bot reports the message with a link to top up. No overage, ever.
- **Desktops at once:** the plan's number, across all linked servers.
- **Sites:** our egress proxy with our floors: never private or internal addresses, never our own services, the
  server's deny list on top, a transfer budget per desktop. robots.txt is honoured and pages per site are paced
  when the bot opens an address.
- **Sends:** approved held steps (sending a form, pressing send/pay/delete) count against a sends-a-day cap per
  account.
- **CAPTCHA hand-off:** when a screen shows a CAPTCHA or bot check, clicks and typing are refused until a person
  takes over through the live view.
- **Stopping:** Unlink; the cloud workspace's **Stop all cloud desktops** switch (stops every running one and
  refuses new ones until allowed again); the operator's `CLOUD_DESKS=0`.
- **Audit:** pair codes, links, starts, stops, views, take-overs, unlinks and the kill switch are in the cloud
  workspace's activity log; your server's log keeps its own entries.

## Billing

The **Cloud desktops** add-on (placeholder: $10 a month or $100 a year, 30 computer-hours, 2 desktops at once, 40
sends a day) is the plan `desktops` in `packages/core/src/plans.ts` (Kelviq plan `KELVIQ_PLAN_DESKTOPS`). Any paid
plan (Personal, Pro, Team) may link servers too. More hours: the same prepaid top-ups as the hosted plans.

## Settings (env)

| Where          | Variable                 | Default                    | What                                              |
| -------------- | ------------------------ | -------------------------- | ------------------------------------------------- |
| Your server    | `CLOUD_DESKS_URL`        | `https://app.inferazo.com` | The cloud to link to                              |
| Your server    | `CLOUD_DESKS_ALLOW_HTTP` | off                        | Allow a plain-http cloud address (tests only)     |
| Inferazo Cloud | `CLOUD_DESKS`            | on                         | `0` switches cloud desktops off for every account |
| Inferazo Cloud | `CLOUD_DESKS_ROBOTS`     | on                         | `0` skips fetching robots.txt (tests only)        |

## Tests

`tests/integration/cloud-desktops.test.ts`: the onprem test server links to the saas test server (both with the fake
desk runner): pair, a task on a cloud desktop with an approved send, metering, hours used up and a top-up, the kill
switch, the floors (terminal, private addresses, bot checks, other accounts' desktops), switching back and unlinking.

## Gaps

- Cloud desktops do not start until the desk host is installed on our server (`desks_not_isolated` otherwise).

- Home snapshots restore through one request (fine for homes of a few hundred MB; a resumable upload would be better
  for big homes).
- Download and live-view traffic goes over our cloud's own link; no regional choice yet.
- The live view's take-over clears a bot check for the rest of that desktop's run.
