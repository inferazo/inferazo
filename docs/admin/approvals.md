# Approvals and rules

For workspace owners and admins who decide what bots may do without asking a person.

Bots read freely within what they are allowed to reach. Actions with an effect (send, submit, buy, delete, and any
other effect you add on a bot) can wait for a person. **Settings → Permissions** (`/settings/permissions`, also `/settings/approvals`) decides how, for apps and for
the steps a bot takes on its computer.

## Review modes

The workspace has one mode; each bot can override it on its form ("Who approves").

| Mode                         | What happens                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ask every time** (default) | Every risky action waits for a person.                                                                                                                                                                                                                                                                                                                                      |
| **Auto-review**              | A second model call (the approval model) judges each risky action against your rules and the conversation. Clear routine ones go ahead; anything unclear, or matching an Ask-first rule, waits for a person. Its one-line reason is saved on the step, the card and the activity log. If it fails, answers out of format or takes longer than 15 seconds, a person decides. |
| **Never ask**                | Only on your own server. Risky actions go ahead unless a rule or a safety check says ask.                                                                                                                                                                                                                                                                                   |

The approval model is chosen in **Settings → Model sources → Approval reviews use**. On app.inferazo.com it is one
of the hosted models and counts against the spend cap.

## Exceptions: Ask first and Never ask

Two lists of rules. A rule is either:

- **In plain words**, read by the approval model. Plain Ask-first rules are read in Auto-review and Never ask; plain
  Never-ask rules in Auto-review only. Or
- **Pick an app action** from the real tool list (one tool, any tool of one app, or a kind of action across apps),
  with optional conditions: recipients outside or only inside some domains, a channel, a site, an amount over a
  number. Or
- **On the bot's computer**: an action and/or a site ("Post replies" on x.com, "Send messages" on dashboard.tawk.to).
  Plain-words rules naming a site or app ("Send emails to ann@firm.example in Gmail") apply on the computer too. How
  they match: docs/computers.md, "Approvals on the computer".

App-action rules are checked in code before any model: **Ask first beats Never ask, and both beat the model.**
App-action Ask-first rules apply in every mode. A rule is for every bot or for one bot.

## Safety checks always win

Whatever the mode and rules, these always wait for a person: spending money; arguments that look like a password,
key or card number; using a saved payment card (Settings → Vault → Payments); and new routines a bot creates. On a
bot's computer the same floor holds payments and purchases, card or bank numbers, password and security changes
and closing or deleting an account, file uploads and saving a download to the Library, and each sign-in unless
the login has **Sign in without asking**. Other held steps on the computer (sends, form submits, deletes) follow
the mode and the rules.

## App permissions

Each app's tools also have their own approval setting on **Connectors**; an app's setting comes first, then the
bot's, then the workspace's.

## Suggestions

When people approve the same kind of action for a bot three times in 30 days (same tool and same channel, recipient
domain or site), the bot asks in the room "Always allow it without asking?" and a suggested Never-ask rule appears in
Settings → Permissions. Nothing changes until an admin accepts it. Dismissed suggestions are not made again.

## Who can approve

An admin, or the person who asked the bot. Only an admin can approve a new routine. In chat apps (Teams, Slack,
WhatsApp, Telegram), only the people the admin listed as approvers for that connection
([Chat apps](../guides/chat-apps.md)). Waiting approvals lapse after 24 hours.

## Where approvals appear

The same card shows in the bot room, on the bot's page, on **Approvals** (phone-first, `/approvals`) and in
**Bots → Approvals**. For outbound drafts (an email, a channel message, a calendar event, a pull request, a form) the
card shows the fields and what Send will do, with **Send**, **Edit** and **Discard**. Edited fields are what is sent,
and the activity entry lists them.

## Phone notifications

Each person turns these on for their own device on the Approvals page (**Phone notifications → Turn on for this
device**). There is nothing for an admin to set up: the server makes its own push keys on first use. A notification
is sent for new approvals and @mentions and carries only a count, never content. On your own server, `PUSH_LOOP=0`
turns sending off. See [Phone approvals](../guides/phone-approvals.md).

## Secure forms

A bot that needs something it must not see (a 2-step code, a one-off password, an account or ID number) asks with a
secure form instead of an approval. The run pauses and a card appears in the conversation and on Approvals.

- Who can fill it: an admin, or the person who asked the bot. A form from an agent computer's sign-in page: admins
  only.
- At most 6 fields. The person has 1 hour to fill it.
- What is typed goes only to the bot's next step, is used once and is wiped within 10 minutes. No model sees it.
- The activity log records that a form was asked for and filled, never the values.
- There is no switch to turn forms off.

See [Forms](../guides/forms.md).

Every decision is in the activity log: who decided, or which rule, the approval model or a safety check.
