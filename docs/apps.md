# Apps catalog

Settings → Apps (`/connectors`, admins). The list of apps lives in `apps/web/lib/apps-catalog.ts`; the page is
`apps/web/app/(app)/connectors/catalog.tsx`, the API `/api/apps`.

## What can be connected

Only our own connectors (`packages/gateway/src/connectors`, Apache-2.0) and open-source MCP servers with an OSI
licence from the vetted list (`packages/gateway/catalog.json`, checked by `licenceOk`). A unit test
(`apps/web/test/apps-catalog.test.ts`) checks that every open-source card is a catalog entry with the same licence
and repository.

| Category             | Connectable                                                                             | How        | Licence          |
| -------------------- | --------------------------------------------------------------------------------------- | ---------- | ---------------- |
| Email & calendar     | Microsoft 365 mail and calendar, Gmail and Google Calendar, own mail server (IMAP/SMTP) | ours       | Apache-2.0       |
| Files                | OneDrive/SharePoint, Google Drive, folder on the server                                 | ours       | Apache-2.0       |
| Chat                 | Slack (korotovsky/slack-mcp-server); Teams and Slack rooms (built in)                   | oss / ours | MIT / Apache-2.0 |
| CRM & sales          | Twenty CRM (mhenry3164/twenty-crm-mcp-server)                                           | oss        | MIT              |
| Finance & accounting | QuickBooks Online (intuit/quickbooks-online-mcp-server), Xero (XeroAPI/xero-mcp-server) | oss        | Apache-2.0, MIT  |
| Developer            | GitHub (github/github-mcp-server), GitLab (zereight/gitlab-mcp), your own MCP server    | oss        | MIT              |
| Office systems       | PostgreSQL read-only (crystaldba/postgres-mcp)                                          | oss        | MIT              |

Planned (shown, not connectable; licences checked 17 Dec 2026): CalDAV (dominik1001/caldav-mcp, MIT), MySQL read-only
(designcomputer/mysql_mcp_server, MIT), FHIR health records (wso2/fhir-mcp-server, Apache-2.0), WebDAV/Nextcloud
(our own connector; the Nextcloud MCP server is AGPL-3.0, outside the list), HubSpot (our own connector), Bitwarden
(bitwarden/mcp-server, GPL-3.0: only as a separate, unmodified program). Legal has no app yet; the Law pack and
skills work on workspace documents.

## Accounts, bots and approvals

- **Several accounts per app**: each connection is its own connector (its own handle); "Add another account" runs
  the same connect flow again.
- **Which bots may use an account**: per bot, no / read / read and act. This is the bot's scope on that account
  (`bots.scopes[handle]`), the same one the bot's settings show, and the gateway is updated at once (`syncBot`).
- **The app's approval setting** (`connectors.approval_mode`): empty follows each bot's mode, then the workspace's;
  Ask every time, Auto-review, or Never ask (on your own server only, like the workspace setting) decide that app's
  actions for every bot. Safety checks and Ask-first rules still win (`judgeAction` in
  `packages/bots/src/approval-rules.ts`). Changes are in the activity log (`app.approval_mode`, `app.bot_access`).

## Trial labels

In the hosted trial every card says where its data goes (`appDataLabel` in `apps/web/lib/privacy.ts`): through the
trial and, for a company's service, that company's servers, with "don't use real client data". On your own server
it says the server talks to the app directly with the office's keys, or that the data stays on the network.
