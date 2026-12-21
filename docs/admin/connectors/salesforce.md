# Salesforce

For workspace owners and admins who connect Salesforce for bots and people.

The Salesforce connector is Inferazo's own code (Apache-2.0). It signs in with your office's own Connected App (or
External Client App) and talks to the Salesforce REST API from your server. The sign-in goes from Salesforce straight
to your server; no other company holds a working credential.

## What bots can do

| Tool              | Reads or changes | What it does                                                                                                              |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `search_records`  | reads            | Words across accounts, contacts, leads, opportunities and cases; or one object's records whose fields equal given values. |
| `get_record`      | reads            | One record with all its fields.                                                                                           |
| `describe_object` | reads            | An object's fields: name, label, type, whether it can be set, picklist values.                                            |
| `create_record`   | changes          | A new record of any object the signed-in user may create.                                                                 |
| `update_record`   | changes          | New values for some fields of a record.                                                                                   |
| `delete_record`   | changes          | Deletes a record. Salesforce keeps it in the Recycle Bin for 15 days.                                                     |
| `add_task`        | changes          | Logs a completed activity (a Task: a call, a meeting, a note) on a record.                                                |

Bots never write SOQL or SOSL. Inferazo builds every query from words or from field = value pairs, checks object and
field names, and escapes every value, so a bot can't use a search to read more than it asked for.

## Make the Connected App

Done once by a Salesforce admin (Customize Application permission). About 15 minutes, plus Salesforce's wait of up to
10 minutes before a new app works.

1. In Salesforce open **Setup → App Manager → New Connected App**. (Newer orgs: **New External Client App**; the
   settings are the same.)
2. **Connected App Name:** `Inferazo`. Give a contact email.
3. Tick **Enable OAuth Settings**.
4. **Callback URL:** `<APP_URL>/connectors/callback/salesforce`. The wizard shows the exact address to copy.
5. **Selected OAuth Scopes:**
   - **Manage user data via APIs (api)**
   - **Perform requests at any time (refresh_token, offline_access)**
6. Tick **Require Proof Key for Code Exchange (PKCE)** and **Require Secret for Web Server Flow**.
7. Save. Then **Manage Consumer Details** and copy the **Consumer Key** and **Consumer Secret**.
8. Optional but recommended: under **Manage → Edit Policies**, set **Permitted Users** to "Admin approved users are
   pre-authorized" and add only the profile or permission set of the user who will sign in.

## Connect it in Inferazo

**Apps → Connect an app → Salesforce**:

1. Paste the **Consumer Key** as the client ID and the **Consumer Secret** as the client secret.
2. **Login host:** `login.salesforce.com` for production, `test.salesforce.com` for a sandbox, or your My Domain
   (`yourfirm.my.salesforce.com`). Nothing else is accepted.
3. Press **Save keys**, then **Connect Salesforce** and sign in with the Salesforce user the bots will act as.

Keys and tokens are encrypted on the server and never shown again. After the sign-in the server reads the Account
object's fields once as a check; the result shows on the connector's page and in the Activity log.

## Least privilege

Salesforce has no read-only API scope: the `api` scope lets the app do what the signed-in user may do. So:

- Sign in as a dedicated integration user whose profile or permission sets see only the objects and fields bots need,
  read-only where that is enough.
- Keep **Allow changes** off in Inferazo unless bots must change records (see below).

## Allow changes and approvals

New Salesforce connectors start read-only: the change tools are not offered at all. To let bots change records, open
the connector's page and switch **Allow changes** on. Then give a bot **read and act** under **Bots that may use
it**.

Each change follows the approval rules: the app's own approval setting, else the bot's, else the workspace's.
`delete_record` counts as a delete, so it waits for a person unless a rule says otherwise. See
[Approvals](../approvals.md).

## Inferazo Cloud

The connector runs on Inferazo Cloud too. What bots read and write passes through Inferazo Cloud and Salesforce's
servers. Use a sandbox or a Developer Edition org, not real client data.

## Troubleshooting

| What you see                                               | What to do                                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Salesforce refused the sign-in: invalid_client_id`        | The app is less than 10 minutes old, or the key was mistyped.                                        |
| `… redirect_uri_mismatch`                                  | The Callback URL must be exactly `<APP_URL>/connectors/callback/salesforce`.                         |
| `… invalid_grant` / `expired access/refresh token`         | The sign-in was revoked or the refresh-token policy expired it: press **Sign in again**.             |
| `Salesforce gave an unexpected instance address`           | The org answered with an address outside salesforce.com / force.com; contact us with the address.    |
| `HTTP 401 … Session expired or invalid`                    | The session was ended in Salesforce; Inferazo renews it on the next call, else sign in again.        |
| `HTTP 403 … INSUFFICIENT_ACCESS` or `API_DISABLED_FOR_ORG` | The user's profile lacks that access, or the edition has no API (Professional needs the API add-on). |
| `HTTP 400 … INVALID_FIELD`                                 | The field is not on that object or the user can't see it: check `describe_object`.                   |
