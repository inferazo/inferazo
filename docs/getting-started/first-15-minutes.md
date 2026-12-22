# Your first 15 minutes

For the first person in a new workspace: the owner of a fresh server, or someone starting a workspace on app.inferazo.com.

You will make the workspace, give it a model, ask a question about a document, make a bot and invite a colleague.

Before you start on your own server, the install must be finished and the app must open in a browser. See [Install](../self-hosting/install.md).

## 1. Sign in and name the workspace (2 minutes)

1. Open your Inferazo address and enter your email. There are no passwords: you get a link that works once and expires after 10 minutes.
2. On **Name your workspace**, type your office's name and press **Create workspace**.

On your own server the first person to sign in becomes the owner, and there is one workspace. After that the server is invite-only.

## 2. Give it a model (3 minutes)

- **app.inferazo.com:** nothing to do. It comes with its models.
- **Own server:** open **Admin → Setup wizard** (`/setup`). It checks the hardware, recommends a model setup, and runs a test. Model sources are managed in **Settings → Model sources** (`/settings/models`).

Details: [Setup wizard and acceptance report](../admin/setup-and-acceptance.md), [Model sources](../admin/model-sources.md), [Models for self-hosting](../self-hosting/models.md).

## 3. Upload a document and ask about it (3 minutes)

1. Open **Documents** (`/documents`) and press **Upload files**. PDF, Word, text, Markdown, CSV, scans and photos are accepted, up to 25 MB each.
2. Wait for the file to show **Searchable**.
3. Open **Ask** (`/ask`) and ask something the document answers.

The answer carries numbered citations. Select one to see the passage it came from. If the documents do not hold the answer, Ask says so.

A document is searchable by everyone in the space you upload it in. In **General** that is the whole workspace, so
use a team or private space for files only some people may read. More in [Chat](../guides/chat.md) and
[Spaces](../admin/spaces.md).

## 4. Make your first bot (5 minutes)

1. Open **Ask → Bots** and choose **New bot**.
2. Give it a name and write its job in plain words, for example: "Each morning, list the invoices in our documents that are due this week."
3. Under **Can reach**, leave everything at **No access** except what the job needs. **Workspace documents: Read** is enough for the example.
4. Save, then talk to it in the chat room by @mentioning its name.

Actions with an effect, such as sending or deleting, wait for a person's approval. More in [Bots](../guides/bots.md) and [Approvals](../admin/approvals.md).

To let a bot reach mail, calendars or files, connect them first in **Admin → Apps**. See [Apps](../admin/connectors.md).

## 5. Invite people (2 minutes)

1. Open **Admin → Users** and choose **Add**.
2. Type the address and pick **Member** or **Admin**.

The invitation is emailed and expires after 48 hours. On your own server, email must be set up first: see [Email](../self-hosting/email.md). More in [Users and roles](../admin/users-and-roles.md).

## What to do next

The **Get started** checklist on Status, Ask and Documents tracks these steps (a model source, a document, a bot, an
invite, a routine) until all are done or you dismiss it.

| If you want to                         | Read                                                         |
| -------------------------------------- | ------------------------------------------------------------ |
| Sign in with your office's accounts    | [Single sign-on](../admin/sso.md)                            |
| Decide what bots may do without asking | [Approvals and rules](../admin/approvals.md)                 |
| Cap what the workspace spends          | [Usage and spending limits](../admin/spending-and-limits.md) |
| Approve from your phone                | [Phone approvals](../guides/phone-approvals.md)              |
| Schedule a bot                         | [Bots](../guides/bots.md)                                    |
| Back the server up                     | [Backups](../self-hosting/backups.md)                        |
