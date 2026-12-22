# Zendesk Support

For workspace owners and admins who connect Zendesk Support tickets for bots and people.

The Zendesk connector is Inferazo's own code (Apache-2.0). It talks to the Zendesk REST API from your server as one
agent, with an API token that you make. No other company sits in between.

## What bots can do

| Tool                | Reads or changes | What it does                                                                          |
| ------------------- | ---------------- | ------------------------------------------------------------------------------------- |
| `search_tickets`    | reads            | Tickets with some words and/or a status, newest first.                                |
| `get_ticket`        | reads            | One ticket with its conversation; internal notes are marked as such.                  |
| `create_ticket`     | changes          | A new ticket. Zendesk may email the requester that it was received.                   |
| `update_ticket`     | changes          | Status, priority, assignee or tags. Sends nothing to the customer by itself.          |
| `reply_to_ticket`   | changes (sends)  | A public reply. **Zendesk emails it to the customer.**                                |
| `add_internal_note` | changes          | An internal note that only agents see.                                                |
| `delete_ticket`     | changes          | Moves a ticket to Zendesk's deleted tickets, where an admin can restore it (30 days). |

A public reply and an internal note are separate tools on purpose: bots treat `reply_to_ticket` as sending, so it
waits for a person like an email does, while a note does not reach the customer.

## Make an API token

1. In Zendesk open **Admin Center → Apps and integrations → APIs → Zendesk API**.
2. On **Settings**, switch **Token access** on.
3. Press **Add API token**, describe it as `Inferazo`, and copy the token. Zendesk shows it once.
4. Pick the agent the bot will act as. An API token works with that agent's role, so the least-privilege way is a
   dedicated agent (for example `support-bot@yourfirm.example`) whose role sees only the groups bots may handle.
   Everything the bot does shows in Zendesk under that agent's name.

## Connect it in Inferazo

**Apps → Connect an app → Zendesk Support**:

| Field                       | What to enter                                                         |
| --------------------------- | --------------------------------------------------------------------- |
| Zendesk subdomain           | `yourfirm` from `yourfirm.zendesk.com` (the full address also works). |
| Agent email the bot acts as | The agent's sign-in email.                                            |
| API token                   | The token from above. Encrypted on the server, never shown again.     |

**Save and test** runs one ticket search as a check. The result shows on the connector's page and in the Activity log.

## Allow changes and approvals

New Zendesk connectors start read-only: the change tools are not offered at all. To let bots work on tickets, open the
connector's page and switch **Allow changes** on. Then give a bot **read and act** under **Bots that may use it**.

Each change follows the approval rules: the app's own approval setting, else the bot's, else the workspace's.
`reply_to_ticket` counts as sending and `delete_ticket` as deleting, so both wait for a person unless a rule says
otherwise. A common setup is **Ask every time** for the app, or an Ask-first rule on `reply_to_ticket` only. See
[Approvals](../approvals.md).

## On app.inferazo.com

The connector runs on app.inferazo.com too. What bots read and write passes through app.inferazo.com and Zendesk's servers.

## Troubleshooting

| What you see                           | What to do                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------- |
| `HTTP 401 … Couldn't authenticate you` | Token access is off, the token was removed, or the email is not that agent's.    |
| `HTTP 403 …`                           | The agent's role may not do that (for example delete tickets, or see the group). |
| `HTTP 404 … RecordNotFound`            | No ticket with that number, or the agent can't see it.                           |
| `HTTP 429`                             | Zendesk's rate limit for your plan: the bot should try again later.              |
| The subdomain is refused               | Type only the first part of `yourfirm.zendesk.com`; custom host names won't do.  |
