# Model sources

For workspace owners and admins who choose which model answers what.

**Settings → Model sources** (`/settings/models`).

## On your own server

"This server" is the model in `LOCAL_MODEL_URL` ([Models](../self-hosting/models.md)). You can add more sources:

| Kind                                       | What it is                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| **Another computer on the office network** | Any OpenAI-compatible server. Starts allowed for Ask.                                           |
| **OpenRouter**                             | The office's own OpenRouter key. Zero-retention providers only. Starts allowed for **nothing**. |

Each source has a name, an address, an optional key (stored encrypted, never shown again), its models, a default
model, the uses it is allowed for, and an on/off switch.

### Uses

A source on the office network can be ticked **Allowed for Ask**. For an OpenRouter source, tick each use it may
serve; the page says what leaves the office for each:

| Use              | What goes to OpenRouter when allowed        |
| ---------------- | ------------------------------------------- |
| Ask              | questions and the passages found for them   |
| Email triage     | email text                                  |
| Invoices         | invoice text                                |
| Approval reviews | a bot's planned action and the conversation |
| Code chat        | pasted code                                 |
| Computer use     | screenshots of the agent computer           |
| Bots             | a bot's conversation and tool results       |

Then choose:

- **Ask uses**: the source for Ask.
- **Approval reviews use**: the source and model for Auto-review ([Approvals](approvals.md)).

Choosing OpenRouter for a use it is not allowed for is refused ("OpenRouter is not allowed for this use"). Allowing
OpenRouter for Scribe is not available yet; it stays on local models.

### OpenRouter rules on your own server

- Every request is sent with `provider: {data_collection: "deny", zdr: true}`: only providers that agree not to
  store or train on the data are used.
- No attribution headers are sent.
- Calls are metered and logged with their cost. There is no built-in cap; set a
  [spending limit](spending-and-limits.md) if you want one.
- While OpenRouter is allowed for any use, the Status page shows a red **Cloud on** badge listing those uses, and the
  privacy note under each affected answer says it went to OpenRouter.

## Backup models

The **Backup models** card lists each use (Chat (Ask), Code chat, Email triage, Invoices, Approval reviews, Computer
use, Bots) with up to three backups, tried in order.

- A backup is tried when the main model takes too long, cannot be reached, has a server error, is rate limited or
  answers with nothing. A refused request, a spending limit or the person pressing Stop never switches models.
- Only models the use is allowed to call are offered or tried. An OpenRouter source appears only where OpenRouter
  is allowed for that use.
- The answer says which model replied ("Answered by the backup model ..."), and each switch is in the activity log.
- With one source only, there is nothing to pick: add another model source first.

## A model per bot

Each bot can run on its own model, and each routine too ([Bots](../guides/bots.md#a-model-per-bot)). The picker
lists the models allowed for **Bots** above: this server's model and each switched-on source on the office network,
and an OpenRouter source only when it is allowed for Bots. A bot can also have one backup model of its own, tried
before the backups for Bots.

**All bots → Members' bots → Models members may pick** limits the models members choose for their own bots (every
model allowed for bots until you untick one). Admins can always pick any model allowed for bots. Spending limits
and the Usage page price each call at the model that answered.

## Second opinion

The **Second opinion** card picks a checker model (off by default). It reviews each chat answer against the question
and its sources and lists possible issues under the answer. It never changes the answer. Each check is one more model
call, shown in the activity log. A bot can have its own checker on its form (**Second opinion on replies**); it must
be a model allowed for Bots.

## The model picker in Ask

Next to the message box anyone can pick the model for the next message, among the models Ask is allowed to use.
Under the last answer, **Undo** removes the question and answer and puts the question back in the box, and
**Retry with…** asks again with another model. Admins control the list through the uses above.

## On app.inferazo.com

Adding sources is not possible. Admins pick one of the hosted open models for Ask (Qwen4, `qwen/qwen4-35b-a3b`, by
default; Gemma 4, `google/gemma-4-26b-a4b-it`; Mistral 5 Nano, `mistralai/mistral-5-nano`), all through OpenRouter's
zero-retention providers and counted against the plan's AI allowance. Anyone can also pick one of them for a single message in the
model picker. The backups are the other hosted open models.

Bots can each pick one of these models too, shown with their price per million tokens ([Bots](../guides/bots.md#a-model-per-bot)).

Mistral 5 Nano is the cheapest of the three ($0.042 per million tokens in, $0.12 out; 1M-token context) and has
not yet been through our office-task tests. Its weights are under Mistral's own licence (below), which lets a
business use it; on app.inferazo.com Inferazo only passes your requests to providers that host it.

## Thinking

There is no workspace-wide thinking switch. Each bot has a **Thinking** setting (the model's default, Off, Low or
High; see [Bots](../guides/bots.md)), sent to the provider in its own words. Where a short answer is needed (Scribe
notes, computer steps, some checks), Inferazo asks the model not to think, on every kind of local server; see
[Models](../self-hosting/models.md#tool-calls-and-thinking). If a model still spends its whole budget thinking,
change its chat template on the model server.
