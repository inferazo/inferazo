# HubSpot

For workspace owners and admins who let bots and people read and work on HubSpot contacts, companies and deals.

The HubSpot connector is Inferazo's own code (Apache-2.0). It talks to HubSpot's CRM API directly with the office's
own key: a private app's token, or a sign-in through the office's own HubSpot app. Nothing goes through a third party.

## What it can do

| Tool             | Kind   | What it does                                                                    |
| ---------------- | ------ | ------------------------------------------------------------------------------- |
| `search_records` | read   | Find contacts, companies or deals by words (name, email, domain). Newest first. |
| `get_record`     | read   | One record with its main fields and linked companies, contacts or deals.        |
| `list_notes`     | read   | The notes on a record, newest first, as plain text.                             |
| `create_record`  | change | A new contact, company or deal.                                                 |
| `update_record`  | change | Change fields on a record.                                                      |
| `add_note`       | change | A note on a contact, company or deal.                                           |
| `delete_record`  | change | Move a record to HubSpot's recycle bin (restorable there for 90 days).          |

## Two ways to connect

Pick one. Both keep the key on your server, encrypted.

### A private app token (simplest)

1. In HubSpot as a **super admin**: **Settings → Integrations → Private apps → Create a private app**. Name it
   `Inferazo`.
2. **Scopes**: tick `crm.objects.contacts.read`, `crm.objects.companies.read` and `crm.objects.deals.read`. Tick the
   matching `.write` scopes only if bots may change records.
3. **Create app**, then copy the **Access token** (`pat-…`).
4. In Inferazo: **Apps → Connect an app → Business apps → HubSpot**, paste it under **Or paste a private app token**,
   and **Save and test**.

### A sign-in with the office's own HubSpot app

Use this when people should connect with their own HubSpot sign-in.

1. In a HubSpot **developer account** (developers.hubspot.com): **Apps → Create app**.
2. **Auth → Redirect URL**: paste the address shown in the wizard, `<APP_URL>/connectors/callback/hubspot`.
3. **Scopes**: the same as above (`oauth` is added for you).
4. Copy the app's **Client ID** and **Client secret** into the wizard's **Sign in with the office's own app** box and
   **Save app keys** (stored encrypted, never shown again).
5. **Sign in and connect**, pick the HubSpot account, and approve.

The app stays unlisted: only accounts you sign in with use it, and HubSpot does not review it.

## Changes and approvals

New HubSpot connectors only read. To let bots create, change, note or delete, switch on **Allow changes** on the
connector's page. With the sign-in, **Sign in again** afterwards so HubSpot grants the `.write` scopes (they are asked
for only when Allow changes is on). Then give each bot **read and act** under **Bots that may use it**. Deleting
always waits for a person; other changes follow the bot's approval settings (see [Approvals](../approvals.md)).

## On app.inferazo.com

The connector works on app.inferazo.com (HubSpot is a public service).

## Troubleshooting

| Message                                | What to do                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `Authentication credentials not found` | The token was revoked or mistyped: make a new one and paste it again.             |
| `This app hasn't been granted all …`   | Tick the missing scope on the private app (or sign in again after Allow changes). |
| `object must be contacts, companies …` | Only those three objects are supported.                                           |
| `Object not found`                     | The record was deleted or merged, or the id is from another HubSpot account.      |
