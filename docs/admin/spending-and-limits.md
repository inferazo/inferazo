# Usage, spending and limits

For workspace owners and admins who want to see what is used, what can cost money and what is capped.

## The Usage page

**Usage** (`/usage`, under Workspace in the sidebar) shows what the workspace used: Ask, bots, routines, email,
invoices and the rest. Admins see everyone; members see only their own questions and the bot runs they started.

- **Range:** Last 7, 30 or 90 days, or your own From and To dates (at most 400 days). Days are in the workspace's
  time zone.
- **Filters (admins):** one bot, one person.
- **Totals:** bot runs, model calls and tokens. On your own server also model (GPU) time and the cost of paid outside
  models. On Inferazo Cloud, cost.
- **Chart:** tokens per day on your own server, cost per day on Inferazo Cloud.
- **Tables:** by bot, by person (admins), and by model (source, calls, prompt tokens, answer tokens, model time,
  cost).
- **Export CSV:** the same range, one line per day, bot, person and model.

Models on your own server cost nothing per call, so there you see tokens and model time. Cost appears only for paid
outside models (OpenRouter, when an admin allows it under [Model sources](model-sources.md)).

## Spending limits

Admins set limits at the bottom of the Usage page under **Set a limit**.

| Setting             | Options                                        |
| ------------------- | ---------------------------------------------- |
| For                 | Whole workspace, a bot, or a person            |
| Amount              | $0.01 to $1,000,000                            |
| Period              | per day or per month, on the workspace's clock |
| Email admins at 80% | off unless ticked                              |

- There is one limit per target and period. Saving again replaces it.
- A limit is checked before every model call: the call reserves its estimated cost first, and is refused if that
  would pass a limit.
- **At 80%** a warning shows on Usage, and admins get an email if the box is ticked.
- **At 100%** model calls stop until the period resets. Bots end the run as "paused: budget", routines are skipped
  with the reason shown, and Ask says the limit is reached. The API answers 402 with code `spend_limit_reached`.
- Warnings, stops and limit changes are in the [activity log](activity-log.md).
- Members see the workspace's limits and their own, and cannot change them.

Limits count dollars. On your own server local models cost nothing, so limits only count paid outside models.

## Inferazo Cloud

- **14 days** from when the workspace is made. After that requests answer 402 "Your 14-day trial has ended".
- **$2 model spend cap** per workspace, fixed. Each model call reserves an estimate first and is settled at the cost
  the provider reports. When the cap is reached, requests answer 402 "Spend cap reached" with the amounts (API code
  `spend_cap_reached`). Settings and Usage show the meter.
- Admins can add limits per bot or per person under the cap, but no workspace limit.
- **Media per day** (UTC), per workspace: 10 pictures, 1 clip, 20 speech items. Each is also reserved against the
  cap first.

## On your own server

There is no built-in cap. Nothing stops spending on outside models unless you set a limit above. To keep cloud use
in check: allow OpenRouter only for the uses you need (Model sources), set a workspace limit, and watch the
**Cloud on** badge on Status.

## Limits on bots

Set per bot on its form:

| Limit                            | Default | Range |
| -------------------------------- | ------- | ----- |
| Sends per day (rolling 24 hours) | 20      | 0–500 |
| Minutes per run                  | 10      | 1–60  |
| Tool calls per run               | 40      | 1–200 |

When the send cap is reached the bot is told "Daily send cap reached (N in 24 hours). Nothing was sent." Connectors
also have their own daily caps: 20 sends and 50 calendar events by default.

## Other limits

| Area            | Limit                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------- |
| Triggers        | Trial: 10 runs an hour each (4 for a watched page). Own server: 60 an hour (120 for webhooks).                |
| Bot email       | Incoming mail to one bot. Trial: 20 an hour. Own server: 200.                                                 |
| Chat apps       | Messages per connection. Trial: 60 an hour, 20 from one person. Own server: 600 an hour, 120 from one person. |
| API keys        | 1–600 requests a minute per key (default 60).                                                                 |
| Agent computers | One task per workspace at a time; 30 steps; 15 minutes on your own server, 5 in the trial.                    |
| Code workspace  | 10 minutes and 60 model calls per task.                                                                       |
