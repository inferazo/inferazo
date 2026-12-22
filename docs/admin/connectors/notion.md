# Notion

For workspace owners and admins who let bots and people read and write Notion pages and databases.

The Notion connector is Inferazo's own code (Apache-2.0). It talks to Notion's API (`api.notion.com`) directly with
an internal integration you make in your own Notion workspace. Nothing goes through a third party.

The integration sees **only the pages and databases someone shared with it**, so the office decides exactly what bots
can reach, page by page.

## What it can do

| Tool               | Kind   | What it does                                                                       |
| ------------------ | ------ | ---------------------------------------------------------------------------------- |
| `search`           | read   | Find shared pages and databases by words in the title.                             |
| `read_page`        | read   | A page as plain text: title, properties and its blocks (sub-pages are named only). |
| `query_database`   | read   | Rows of a database, with a Notion filter and sorts if given.                       |
| `create_page`      | change | A page under a page, or a row in a database, with a title and paragraphs.          |
| `append_page_text` | change | Add paragraphs at the end of a page.                                               |
| `update_page`      | change | A page's title or properties (status, dates and other database fields).            |
| `archive_page`     | change | Move a page to Notion's trash (restorable there for 30 days).                      |

Pages and databases can be given by id or by their Notion link. Long pages are read up to about 20,000 characters.

## Make the integration

1. In Notion: **Settings → Connections → Develop or manage integrations** (or open notion.so/profile/integrations).
2. **New integration**: name `Inferazo`, pick the workspace, type **Internal**, **Save**.
3. Under **Capabilities** tick **Read content**. Tick **Update content** and **Insert content** only if bots may write.
   Choose **No user information**.
4. Copy the **Internal Integration Secret** (it starts `ntn_` or `secret_`).
5. Share what bots may use: open each page or database in Notion, **••• → Connections → Inferazo**. Sub-pages come
   with their parent.

Only a Notion workspace owner can make the integration; any page's owner can then share that page with it.

## Connect it

**Apps → Connect an app → Business apps → Notion**: paste the secret and **Save and test**. The secret is stored
encrypted and never shown again. The test runs one search.

## Changes and approvals

New Notion connectors only read. To let bots and people create pages, add text, change properties or archive pages,
switch on **Allow changes** on the connector's page (and tick the integration's Update and Insert capabilities); then
give each bot **read and act** under **Bots that may use it**. A bot's changes follow its approval settings (see
[Approvals](../approvals.md)): by default a person approves each one.

## On app.inferazo.com

The connector works on app.inferazo.com.

## Troubleshooting

| Message                                                | What to do                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `HTTP 401 … API token is invalid`                      | Copy the secret again; it changes if someone refreshed it.  |
| `HTTP 404 … Make sure the relevant pages … are shared` | Share the page with the integration (••• → Connections).    |
| `HTTP 403 … Insufficient permissions`                  | Tick Update / Insert content on the integration.            |
| `properties are for rows of a database`                | Give `parentType: database` with the database's id.         |
| `filter must be an object`                             | Use Notion's filter shape, e.g. `{"property": "Stage", …}`. |
