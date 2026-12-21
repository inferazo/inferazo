# Google Contacts

For workspace owners and admins who let bots and people look up and keep Google Contacts.

## What it can do

| Tool              | Reads or changes | What it does                                              |
| ----------------- | ---------------- | --------------------------------------------------------- |
| `search_contacts` | reads            | Finds contacts by name, email, phone or company.          |
| `get_contact`     | reads            | One contact.                                              |
| `list_contacts`   | reads            | The contacts, most recently changed first, page by page.  |
| `create_contact`  | changes          | Adds a contact.                                           |
| `update_contact`  | changes          | Changes a contact. The fields given replace the old ones. |
| `delete_contact`  | changes          | Deletes a contact. Google keeps it in Trash for 30 days.  |

These are the signed-in account's own contacts. The company directory (everyone else in your Google Workspace) is
not included: your people are already in Inferazo, and reading the directory needs a wider scope.

The tools that change things are offered only when **Allow changes** is on for the connector. Each bot then still
needs "read and act", and each change follows the approval rules: deleting always waits for a person unless a rule
says otherwise. See [Approvals](../approvals.md).

## Before you start

You need the Google Cloud project and OAuth client you made for Gmail or Drive (see
[Apps: connectors](../connectors.md)). Contacts uses the same client.

## Steps

1. Open **console.cloud.google.com** and pick the office's Inferazo project.
2. **APIs & Services → Library**: enable the **People API**.
3. **APIs & Services → OAuth consent screen** (user type **Internal**) → **Data access → Add or remove scopes**, and
   add `https://www.googleapis.com/auth/contacts.readonly`, or `https://www.googleapis.com/auth/contacts` if bots or
   people may add, change or delete contacts.
4. In Inferazo: **Admin → Apps → Connect** on the Google Contacts card (or **Connect an app → Google Workspace**),
   then **Connect Google Contacts**.
5. Sign in with the account whose contacts bots may use, for example a shared front-desk account. The server lists
   one contact to check the connection.

The sign-in comes back to `<APP_URL>/connectors/callback/google`.

## Allowing changes

The write scope is asked for at sign-in. To allow changes: add the `contacts` scope (step 3), turn **Allow
changes** on on the connector's page, then press **Sign in again**.

## Who may use it

On the connector's page, give each bot **no**, **read** or **read and act**, and choose which spaces may use the
app. Everyone's own session starts with the read tools only.

## Inferazo Cloud

On Inferazo Cloud what bots read or write passes through Inferazo Cloud and Google's servers. Don't use real
client data there. On your own server, your server talks to Google directly with your office's own keys.

## When something goes wrong

| What you see                                    | What to do                                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| `HTTP 403 … People API has not been used`       | Enable the People API (step 2).                                                    |
| `HTTP 403 … insufficient authentication scopes` | Add the scope (step 3) and sign in again.                                          |
| A new contact is not found right away           | Google's search catches up within a few minutes; `list_contacts` shows it at once. |
| `HTTP 400 … etag`                               | Someone changed the contact meanwhile; ask the bot to try again.                   |
