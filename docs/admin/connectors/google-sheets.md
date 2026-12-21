# Google Sheets

For workspace owners and admins who let bots and people read and update Google Sheets.

## What it can do

| Tool                  | Reads or changes | What it does                                              |
| --------------------- | ---------------- | --------------------------------------------------------- |
| `find_spreadsheets`   | reads            | Finds spreadsheets by name (through Drive's file list).   |
| `read_sheet`          | reads            | A spreadsheet's title and tabs.                           |
| `read_range`          | reads            | The values in a range, at most 500 rows and 10,000 cells. |
| `append_rows`         | changes          | Adds rows after the last row of a table.                  |
| `update_range`        | changes          | Overwrites the cells of a range.                          |
| `delete_range_values` | changes          | Empties the cells of a range; the formatting stays.       |
| `add_sheet`           | changes          | Adds a tab.                                               |

Values are written as they are, never as formulas: a cell that starts with `=` stays text. That keeps a bot from
planting a formula that fetches or links to other places.

The tools that change things are offered only when **Allow changes** is on for the connector. Each bot then still
needs "read and act", and each change follows the approval rules. See [Approvals](../approvals.md).

## Before you start

You need the Google Cloud project and OAuth client you made for Gmail or Drive (see
[Apps: connectors](../connectors.md)). Sheets uses the same client. If you have none yet, follow
**Connect an app → Google Workspace** first.

## Steps

1. Open **console.cloud.google.com** and pick the office's Inferazo project.
2. **APIs & Services → Library**: enable the **Google Sheets API**, and the **Google Drive API** if it is not on
   yet (finding spreadsheets uses it).
3. **APIs & Services → OAuth consent screen** (user type **Internal**) → **Data access → Add or remove scopes**, and
   add:
   - `https://www.googleapis.com/auth/spreadsheets.readonly`
   - `https://www.googleapis.com/auth/drive.metadata.readonly` (names of files only, not their content)
   - `https://www.googleapis.com/auth/spreadsheets` only if bots or people may change sheets.
4. In Inferazo: **Admin → Apps → Connect** on the Google Sheets card (or **Connect an app → Google Workspace**), then
   **Connect Google Sheets**.
5. Sign in with the account that can open the sheets. The server lists one spreadsheet to check the connection.

The sign-in comes back to `<APP_URL>/connectors/callback/google`, the redirect URI already on the OAuth client.

## Allowing changes

The write scope is asked for at sign-in. To allow changes: add the `spreadsheets` scope (step 3), turn **Allow
changes** on on the connector's page, then press **Sign in again**.

## Who may use it

On the connector's page, give each bot **no**, **read** or **read and act**, and choose which spaces may use the
app. Everyone's own session starts with the read tools only.

## Inferazo Cloud

On Inferazo Cloud what bots read or write passes through Inferazo Cloud and Google's servers. Don't use real
client data there. On your own server, your server talks to Google directly with your office's own keys.

## When something goes wrong

| What you see                                    | What to do                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `HTTP 403 … has not been used in project`       | Enable the Google Sheets API (step 2).                                           |
| `HTTP 403 … insufficient authentication scopes` | Add the scope (step 3) and sign in again.                                        |
| `HTTP 400 … Unable to parse range`              | The tab name is wrong; `read_sheet` lists the tabs.                              |
| "Not an A1 range"                               | Ranges look like `Sheet1!A1:D20`; quote tab names with spaces: `'Q4 Sales'!B:B`. |
| `find_spreadsheets` finds nothing               | The signed-in account can't see the sheet; share it with that account.           |
