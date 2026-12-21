# Inferazo Cloud: plans, limits and billing

Inferazo Cloud is the hosted service at app.inferazo.com (`INFERAZO_MODE=saas`). Running Inferazo on your own server
(`onprem`) is free and has none of this: no plans, no limits from us, nothing to pay.

## Plans

All prices and allowances live in one file, `packages/core/src/plans.ts` (`PLANS`, `TOPUP_PACKS`, `CLOUD_DESKTOPS`),
versioned by `PLANS_VERSION`. **The current numbers are placeholders**: change them there, bump the version, and the
pricing page, the Plan & billing page, the limits and the emails all follow.

| Plan     | Price (placeholder)                      | AI usage / month  | Computer-hours / month | Desktops at once | Members          | Files  |
| -------- | ---------------------------------------- | ----------------- | ---------------------- | ---------------- | ---------------- | ------ |
| Trial    | free, 7 days                             | $2 (whole trial)  | 5                      | 2 (server-wide)  | 3                | 1 GB   |
| Personal | $12/month, $120/year                     | $6                | 30                     | 1                | 1                | 10 GB  |
| Pro      | $39/month, $390/year                     | $24               | 120                    | 2                | 1                | 50 GB  |
| Team     | $89/month for 3, +$15/member; yearly 10× | $54 (+$10/member) | 250 (+30/member)       | 4                | 3 included, more | 200 GB |

Yearly is 10 × monthly (two months free). "AI usage" is model cost at our cost basis (what OpenRouter charges us), so
the allowance is honest about what a plan really buys. Every plan also sets bots, routines, sends a day per bot, and the
switches the trial does not have: Vault and saved logins, bot email addresses, and the Connect relay.

Every plan stores chats, files, memory, recordings and email encrypted with the workspace's own
data key ([Encryption at rest](security/encryption-at-rest.md)). **Team** adds bring your own key: the data keys are
wrapped by a key in the customer's own Vault or OpenBao (`byok` in `packages/core/src/plans.ts`, entitlement `byok`).

**Top-ups** (placeholder prices): +20 computer-hours ($8), +$10 AI usage ($12). Prepaid, for the current billing month
only, never automatic. There is no post-paid overage anywhere: when an allowance runs out, the bot stops and says so in
the chat with a link to Settings → Plan & billing.

## What each state allows

| State    | Meaning                                             | Access                                                     |
| -------- | --------------------------------------------------- | ---------------------------------------------------------- |
| trialing | free trial (`plan = trial`, before `trial_ends_at`) | the trial's limits                                         |
| active   | paid and current                                    | the plan                                                   |
| past_due | a renewal payment failed                            | the plan for 7 days from the first failure, then read-only |
| canceled | cancel asked for, or the provider ended it          | the plan until the period paid for ends, then read-only    |
| expired  | trial over, plan over, or paused                    | read-only + export                                         |

Read-only means: everything can be opened and exported; bots, routines, computer tasks, uploads and edits are refused
with a message that says why and links to the plan page. `core/plans.ts accessOf` decides; `tenants.ts
assertTrialActive` (kept name) applies it wherever runs and writes were already refused at the trial's end.

## How it is enforced

- **One lookup:** `apps/web/lib/server/entitlements.ts` `entitlements(tenantId)` → plan, access, limits (null on an
  install = unlimited) and switches (vault, savedLogins, botEmail, relay). Gates that used to ask
  `INFERAZO_MODE === "saas"` for a feature now ask this: the Vault (web `vault.ts`, the gateway's `PgVault`), saved
  logins and the sign-in tool (`computer-logins.ts`, `computer-sessions.ts`), bot email (`botmail.ts`), sends a day and
  Library size (`computer-settings.ts`), files per bot computer, desktops at once (`computer-runtime.ts planSlot`), and
  bots, routines and members. On an install nothing changes.
- **Not plan-dependent (security floors):** private and internal addresses refused, our own hosts and the deny list,
  hard-floor approvals, CAPTCHA hand-off, robots.txt and pacing, zero-data-retention models only. Same for every plan.
- **AI usage:** reuses the existing atomic spend meter. `tenant_settings.spend_cap_usd` = the plan's monthly allowance
  (Team per seat) + this month's AI top-ups; `spent_usd` restarts at 0 when a new billing period starts (renewal or
  plan change). `model_usage` keeps every call for the Usage page. The "used up" message comes from
  `aiUsedUpMessage`.
- **Computer time:** metered from `computer_sessions` (start to finish, by the minute, clipped to the billing month;
  queued tasks do not count). Checked before a desktop starts (`assertComputerTime`): a new task, waking a computer,
  and a queued task when its turn comes. A task already running finishes (at most the session limit over).

## Payments (Kelviq)

`PaymentProvider` (`apps/web/lib/server/billing/provider.ts`) with two implementations: Kelviq (`kelviq.ts`) and a fake
for tests and development (`fake.ts`). Kelviq is the merchant of record (VAT and sales tax, receipts, disputes).
We store no card data; our customer id at Kelviq is the workspace id.

- Checkout: `POST /api/billing/checkout {plan, interval, seats}` → Kelviq hosted checkout (`POST /checkout/` with the
  plan identifier and `MONTHLY`/`YEARLY`; Team passes a `seats` feature quantity).
- Top-ups: `POST /api/billing/topup {pack}` → a one-time Kelviq plan (`ONE_TIME`), with `metadata.pack`.
- Invoices and payment method: `POST /api/billing/portal` → Kelviq's customer portal, signed in.
- Cancel at period end / undo: `POST /api/billing/cancel {resume?}`.
- Webhook: `POST /api/billing/webhook/kelviq`. The signature (`webhook-id`, `webhook-timestamp`, `webhook-signature:
  v1,<hex HMAC-SHA256 of "id.timestamp.body">`, 5 minutes tolerance) is checked on the raw body first; a bad one is 401.
  Each event is recorded in `billing_events` by (provider, event id) and applied once: a replay answers `duplicate`. An
  event older than the newest one applied changes nothing (`ignored_old`), so a late "active" cannot undo a newer
  "canceled". A failure while applying returns 500 and forgets the event, so Kelviq's retry applies it.
- Mapping: `subscription.created/updated/plan_changed/resumed` → the subscription's status, plan (by identifier),
  interval, billing period and seats; `end_date` set while active = cancel at period end; `subscription.cancelled` →
  canceled (until `end_date`); `subscription.paused` → expired; `invoice.payment_failed` → past_due;
  `checkout.completed` with our `metadata.pack` → top-up. Kelviq has no "renewed" or "expired" event: a renewal is a
  new billing period on `subscription.updated`.

### What to set up in Kelviq (the operator)

1. Products and plans, one plan per paid plan, each with a monthly and a yearly price matching `plans.ts`:
   Personal, Pro, Team, and Cloud desktops (the add-on for self-hosted servers, docs/cloud-desktops.md). Team: a per-unit feature with identifier `seats` (or set `KELVIQ_SEATS_FEATURE`).
2. Two one-time plans for the top-ups: +20 computer-hours, +$10 AI usage.
3. A webhook endpoint `https://app.inferazo.com/api/billing/webhook/kelviq` with at least: `subscription.created`,
   `subscription.updated`, `subscription.cancelled`, `subscription.plan_changed`, `subscription.paused`,
   `subscription.resumed`, `invoice.payment_failed`, `checkout.completed`. Copy its signing secret.
4. A server API key. Test everything first in Kelviq's sandbox (`KELVIQ_API_URL=https://sandboxapi.kelviq.com/api/v1`,
   sandbox keys, card 4242 4242 4242 4242).
5. Set the env vars (below) on the hosted server only. Never commit them.

| Variable                                                                              | What                                                                          |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `BILLING_PROVIDER`                                                                    | `kelviq` (default when `KELVIQ_API_KEY` is set), `fake` (tests/dev), `off`    |
| `KELVIQ_API_KEY`                                                                      | server API key                                                                |
| `KELVIQ_WEBHOOK_SECRET`                                                               | the endpoint's signing secret (`kq_whsec_...`)                                |
| `KELVIQ_API_URL`                                                                      | default `https://api.kelviq.com/api/v1`                                       |
| `KELVIQ_PLAN_PERSONAL`, `KELVIQ_PLAN_PRO`, `KELVIQ_PLAN_TEAM`, `KELVIQ_PLAN_DESKTOPS` | Kelviq plan identifiers                                                       |
| `KELVIQ_PLAN_TOPUP_HOURS20`, `KELVIQ_PLAN_TOPUP_AI10`                                 | one-time plan identifiers of the top-ups                                      |
| `KELVIQ_SEATS_FEATURE`                                                                | Team's per-member feature identifier (default `seats`)                        |
| `FAKE_BILLING_SECRET`                                                                 | fake provider only: signs its checkout links and webhooks                     |
| `BILLING_LOOP`, `BILLING_LOOP_MS`                                                     | `0` turns off trial reminders and due deletions; interval (default 5 minutes) |

## Pages

- `/pricing` (public): plans, top-ups, FAQ (privacy, data export, self-host free forever, cancel any time).
- `/cloud/start` (public, stable): sign up or sign in → create the workspace → Settings → Plan & billing. The desktop
  app's "Inferazo Cloud" choice opens this URL.
- Settings → Plan & billing (`/settings/billing`): plan, renewal, usage bars, top-ups, invoices, change plan, cancel,
  export, move to your own server, delete.
- A line above every page when the workspace is read-only, a payment failed, or the trial ends within 3 days.
- Trial reminders: emails to owners and admins 3 days and 1 day before the trial ends (`trialReminderTick`, through
  the app's normal mail path; each sent once, claimed in `tenant_settings.trial_reminders`).

## Your data

- **Export:** Settings → Plan & billing → Export workspace (`POST /api/workspace/export`): one zip with every workspace
  table as JSON (bots, chats and messages, rooms, routines, pages, docs, memories, contacts, Library, Vault metadata)
  and every stored file. Secret columns read `[not exported]`. With a passphrase (12+ characters) the Vault's values
  are included in `vault-secrets.enc`, re-encrypted to it (scrypt + AES-256-GCM; format in the zip's README). Works in
  every state, read-only included, and on an install.
- **Move to your own server:** docs/move-to-your-own-server.md.
- **Delete:** the owner types the workspace's name; everything is deleted after 30 days (files, then every row by the
  `delete_due_workspace` database function, which checks the date again). Until then "Keep the workspace" undoes it.
  A subscription is set to cancel at its period end when deletion is asked for.

## Gaps

- Prices and allowances are placeholders.
- Members over a plan's seat count are refused at invite; Team seat changes after checkout go through Kelviq's portal
  (the webhook updates `seats`).
- No one-step import of the export zip into an install yet (docs/move-to-your-own-server.md lists the manual steps).
- Abandoned trial workspaces are read-only after the trial but not deleted automatically.
- Computer time counts session wall-clock time; desktops woken without a task (a person looking) count only through
  the check at wake, not by the minute.
