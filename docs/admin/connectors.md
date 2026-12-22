# Apps: connectors and custom MCP servers

For workspace owners and admins who connect mail, calendars, files and other apps for bots and people.

**Admin → Apps** (`/connectors`) is the apps catalog. It used to be called Connectors; the address is the same.
Only Inferazo's own connectors and open-source MCP servers with an OSI licence can be connected. Every call to an
app, by a bot or a person, goes through one gateway that checks scopes, caps and approvals, and is written to the
activity log (filterable by connector). The gateway is itself an MCP endpoint, `<APP_URL>/api/mcp`: under **Bots and
scripts that use the gateway** on the Apps page an admin makes a token (shown once) for a bot or script, which then
sees only the tools granted to it on each connector's page.

## Finding and connecting an app

- **Search apps and skills**: type a word. Matching apps show as cards, and matching skills are listed under
  **Skills** with a link to all skills.
- **Categories**: All, Email & calendar, Files, Chat, CRM & sales, Finance & accounting, Health, Legal, Projects &
  tasks, Support, Notes & data, Developer, Password managers, Office systems.

Each card shows the app's category, how it connects, its licence, the open-source server's repository when there is
one, and where its data goes.

| How it connects        | What it means                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------- |
| Inferazo connector     | Built in (Apache-2.0). **Connect** opens the wizard at that app's tab.                 |
| Open-source MCP server | A vetted server from the catalog, run on your server. See the catalog section below.   |
| Built in               | **Open** goes to where it is set up: chat apps under Ask → Bots → Chat apps, or Packs. |
| Not connectable yet    | Marked **planned**. The card says why. Not available yet.                              |

Planned today: FHIR health records, MySQL (read-only) and Bitwarden / Vaultwarden. The Legal category has no
connectable app yet; its card opens Packs.

**Connect** opens **Connect an app** (`/connectors/new`), a step-by-step wizard with a tab per kind: Microsoft 365,
Google Workspace, Business apps, Own mail server (IMAP), Folder on the server, Slack and Other apps. The **Add your own
MCP server** card opens `/connectors/new/mcp`.

Where the data goes, as the card says it:

- On your own server, for a company's service (Microsoft, Google, Slack, Xero and the like): your server talks to
  the app directly with your office's own keys; nothing goes through Inferazo. For an app on your network: it stays
  on your network.
- On app.inferazo.com: what bots read or send with the app passes through app.inferazo.com and, for a company's
  service, that company's own servers.

## Connected apps

Once something is connected, the Apps page starts with **Connected**, grouped by app.

- **Several accounts per app.** **Add another account** (or **Add account** on the card) runs the same wizard
  again. Each account is its own connector with its own page.
- **Bots that may use it.** For each bot: **no**, **read** or **read and act**. This is the same setting as the
  bot's "Can reach" list. "Read and act" lets the bot use the app's write tools too.
- **Approvals.** **Each bot's setting** (the default) follows the bot, then the workspace. **Ask every time**,
  **Auto-review** or **Never ask** decide that app's actions for every bot. Never ask is on your own server only.
  Safety checks and Ask-first rules always win. See [Approvals](approvals.md).

Changes to an app's approval setting and to a bot's access are in the [Activity log](activity-log.md).

## Built-in connectors

| Connector                      | Access it asks for                                          | Notes                                             |
| ------------------------------ | ----------------------------------------------------------- | ------------------------------------------------- |
| Office mail server (IMAP/SMTP) | the mailbox password                                        | Sending needs an SMTP host too.                   |
| Gmail                          | `gmail.modify`                                              | Google Workspace, with the office's own app keys. |
| Outlook mail                   | `Mail.ReadWrite` (plus `Mail.Send` when sending is allowed) | Microsoft 365, the office's own app keys.         |
| Google Calendar                | read events, or edit when creating is allowed; free/busy    |                                                   |
| Outlook Calendar               | `Calendars.Read` or `Calendars.ReadWrite`                   |                                                   |
| Google Drive                   | `drive.readonly`                                            |                                                   |
| OneDrive                       | `Files.Read.All`                                            |                                                   |
| Folder on the server           | read-only                                                   | Own server only. Reads `OFFICE_FILES_DIR`.        |

For Microsoft 365 and Google the wizard walks through making an app registration in your own tenant: steps,
permissions, and the redirect URL to paste, `<APP_URL>/connectors/callback/microsoft` or
`<APP_URL>/connectors/callback/google`. Keys and tokens are sealed with the install key and never shown again.

### Business apps

Also Inferazo's own code, under **Connect an app → Business apps** (SharePoint, Google Sheets and Google Contacts
are on the Microsoft 365 and Google Workspace tabs, with the same app keys as mail). Each has its own guide with the
exact setup steps on the app's side:

| Connector                                               | How it connects                                     | Guide                                               |
| ------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------- |
| HubSpot (contacts, companies, deals, notes)             | private app token, or sign-in with the office's app | [hubspot.md](connectors/hubspot.md)                 |
| Salesforce (accounts, contacts, leads, opportunities)   | sign-in with the office's Connected App             | [salesforce.md](connectors/salesforce.md)           |
| CalDAV calendar (Nextcloud, Fastmail, iCloud, Radicale) | address, user name, app password                    | [caldav.md](connectors/caldav.md)                   |
| CardDAV contacts                                        | address, user name, app password                    | [carddav.md](connectors/carddav.md)                 |
| Nextcloud / WebDAV files                                | address, user name, app password                    | [nextcloud-files.md](connectors/nextcloud-files.md) |
| SharePoint sites, libraries and lists                   | Microsoft 365 sign-in (`Sites.Read.All`)            | [sharepoint.md](connectors/sharepoint.md)           |
| Google Sheets                                           | Google sign-in (`spreadsheets.readonly`)            | [google-sheets.md](connectors/google-sheets.md)     |
| Google Contacts                                         | Google sign-in (`contacts.readonly`)                | [google-contacts.md](connectors/google-contacts.md) |
| Jira (Cloud or Data Center)                             | API token or personal access token                  | [jira.md](connectors/jira.md)                       |
| Linear                                                  | personal API key                                    | [linear.md](connectors/linear.md)                   |
| Notion                                                  | internal integration secret                         | [notion.md](connectors/notion.md)                   |
| Airtable                                                | personal access token                               | [airtable.md](connectors/airtable.md)               |
| Zendesk                                                 | agent email and API token                           | [zendesk.md](connectors/zendesk.md)                 |

They all work the same way:

- **They start read-only.** Tools that create, change or delete are offered only after an admin switches on **Allow
  changes** on the connector's page. For sign-in apps the write permission is asked for only then: **Sign in again**
  after switching. Sending, deleting and other risky actions still wait for a person (the bots' approval rules).
- **Spaces that may use it.** On the connector's page, tick spaces to keep it to those: only bots and people working
  in a ticked space see it. No ticks means every space. Private spaces can't be picked.
- **On and off.** **Switch off** stops every call without removing the keys.
- **Keys** (tokens, app passwords, OAuth tokens) are sealed with the install key per workspace and connector, never
  shown again, and never sent anywhere but the app itself. Addresses an admin types (CalDAV, Nextcloud, Jira Data
  Center) must be `https` on app.inferazo.com and may be on the office network only on your own server; redirects
  from them are not followed.
- **Tests**: every connector is tested against a stand-in of the app's API (`packages/gateway/test/`), so a change to
  one can be checked without a real account.

## Scopes: who may use what

Each connector's page has a scope for everyone's own session and one per bot you give access to:

- **Read-only** or **Read and write**. Write tools are refused on a read-only scope.
- New connectors start with reading on, mail drafts on, and sending and other writes off.
- **Allow sending** and **Allow creating events** add those tools.
- **Daily caps:** 20 sends and 50 calendar events by default.
- **Needs a person's approval:** any tool you tick waits for a person. Waiting calls show on the Apps page
  under **Waiting for a person** and on [Approvals](approvals.md).

## Vetted open-source MCP servers (catalog)

On your own server you can add servers from the built-in catalog (`packages/gateway/catalog.json`, OSI licences
only): Twenty CRM, QuickBooks Online, Xero, Slack, GitHub, GitLab, PostgreSQL (read-only) and a folder server. The
Apps page lists each with its licence and whether we tested it. Of these, Twenty CRM is the one we have tested.

To add one: press **Connect** on its card (or **Connect an app → Other apps**), pick the app, paste the key it asks for (the page says where the key
comes from), **Save and start it**. It runs in a locked container started through the Docker socket proxy and starts
with read-only tools for everyone; give bots more on the connector's page. The images are built with
`scripts/build-mcp-images.sh`. Off on app.inferazo.com.

## Add your own MCP server

**Apps → Add your own MCP server → Add MCP server** (`/connectors/new/mcp`):

- **Remote:** a Streamable HTTP or SSE address, with no auth, a key in a header, or OAuth (discovery, dynamic client
  registration, PKCE; callback `<APP_URL>/connectors/callback/mcp`). Redirects are not followed. On app.inferazo.com
  only `https` addresses on public hosts are accepted, checked when saved and again at connect time.
- **Local command (own server only):** a stdio server run in the `mcp-sandbox` image: user 65534, read-only root,
  temporary files only, no host folders, and no network unless you pick one the Docker socket proxy allows. Settings
  it needs go in as `NAME=value` lines, stored encrypted. Another container image runs only if the server's operator
  allow-listed it.

Tools the server does not mark read-only count as write tools; granting one to a bot or person turns approval on for
it by default.

## Chat apps

Chat with bots from Microsoft Teams, Slack, WhatsApp Business and Telegram, and starting them from GitHub, is not
connected on the Apps page. Its card, **Teams, Slack, WhatsApp, Telegram and GitHub**, opens the place where admins
connect them: **Ask → Bots → Chat apps** (`/ask/bots/chat`), each with the office's own app or bot, and link people to
workspace members. See [Chat apps](../guides/chat-apps.md).

## Password managers for agent computers

On your own server an admin can connect Bitwarden or Vaultwarden, or a 1Password Connect server, under **Settings → Vault →
Logins → Connect a password manager**, then add a login whose password is fetched from one item. The login is read just in time for each
sign-in and nothing is kept. Not available on app.inferazo.com. See [Agent computers](../guides/computers.md).

## Removing

Removing a connector deletes its sealed keys, and bots that used it lose its tools.
