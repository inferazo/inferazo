# Airtable

For workspace owners and admins who connect Airtable bases for bots and people.

The Airtable connector is Inferazo's own code (Apache-2.0). It talks to the Airtable Web API from your server with a
personal access token that you make. No other company sits in between.

## What bots can do

| Tool             | Reads or changes | What it does                                                                    |
| ---------------- | ---------------- | ------------------------------------------------------------------------------- |
| `list_bases`     | reads            | The bases this connector may use.                                               |
| `list_tables`    | reads            | A base's tables with their field names and types.                               |
| `search_records` | reads            | Records whose field contains some words (any case), or the records of a view.   |
| `get_record`     | reads            | One record by its id (`rec…`).                                                  |
| `create_records` | changes          | Up to 10 new records.                                                           |
| `update_records` | changes          | New values for some fields of up to 10 records. Fields not named stay the same. |
| `delete_records` | changes          | Deletes up to 10 records. Airtable keeps them in the base's trash for a while.  |

Bots never write Airtable formulas themselves. A search is built by Inferazo from the words and the field, with the
words escaped, so a bot can't use a search to do anything else.

## Make a personal access token

1. Sign in to Airtable as someone with creator access to the bases. Open **Builder hub → Developers → Personal access
   tokens** (airtable.com/create/tokens) and press **Create token**.
2. Name it `Inferazo`.
3. Scopes, least privilege:
   - `data.records:read` and `schema.bases:read`: always.
   - `data.records:write`: only if bots may change records.
4. Under **Access**, add only the bases bots should reach. Don't pick "All current and future bases" unless you mean
   it.
5. Press **Create token** and copy it. Airtable shows it once.

## Connect it in Inferazo

**Apps → Connect an app → Airtable**:

| Field                       | What to enter                                                                    |
| --------------------------- | -------------------------------------------------------------------------------- |
| Personal access token       | The token from above (`pat…`). Encrypted on the server, never shown again.       |
| Only these bases (optional) | Base ids, comma separated (`appAbc123…`). Empty: every base the token was given. |

The base id is in the base's address: `airtable.com/appAbc123…/…`. With a list, the connector refuses any other
base even if the token could reach it.

**Save and test** lists the bases once as a check. The result shows on the connector's page and in the Activity log.

## Allow changes and approvals

New Airtable connectors start read-only: the three change tools are not offered at all. To let bots change
records, open the connector's page and switch **Allow changes** on. Then give a bot **read and act** under **Bots that
may use it**.

Each change still follows the approval rules: the app's own approval setting, else the bot's, else the workspace's.
`delete_records` counts as a delete, so it waits for a person unless a rule says otherwise. See
[Approvals](../approvals.md).

Use the token's own scopes as the hard limit: if the token has no `data.records:write`, Airtable refuses every change
whatever Inferazo allows.

## On app.inferazo.com

The connector runs on app.inferazo.com too. What bots read and write passes through app.inferazo.com and Airtable's servers.

## Troubleshooting

| What you see                                     | What to do                                                                 |
| ------------------------------------------------ | -------------------------------------------------------------------------- |
| `HTTP 401 … Authentication required`             | The token was deleted or mistyped: make a new one and connect again.       |
| `HTTP 403 …` or a base missing from `list_bases` | The token was not given that base: edit the token's **Access**.            |
| `Base … is not one this connector may use`       | It is not in **Only these bases**: add it or connect again.                |
| `HTTP 422 … UNKNOWN_FIELD_NAME`                  | The field name is not in that table: check `list_tables`.                  |
| `HTTP 429`                                       | Airtable allows 5 calls a second per base: the bot should try again later. |
