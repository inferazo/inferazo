# Pages

For anyone who wants to keep an answer as a page, build a small page by asking, make a page with live data, or share
one.

**Pages** (`/pages`) holds three kinds of page:

| Kind           | What it is                                                                                        | How it is made                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **Report**     | The text of an answer, shown as a readable, printable page.                                       | **Publish as a page** under an answer in Ask, or under a routine's run. A routine can also publish each result.    |
| **Built page** | One self-contained web page: a dashboard, calculator, checklist, form layout or formatted report. | **Build a page** on `/pages`, **Build a page from this** under an answer in Ask, or a bot saving one during a run. |
| **Live page**  | Tables and charts of live data, buttons that run a routine or ask a bot, and forms that save.     | **Make a live page** on `/pages`, or ask a bot ("make me a page tracking open invoices with a refresh button").    |

## Building a page by asking

On `/pages`, under **Build a page**, say what the page should be (up to 4,000 characters) and press **Build**. It
can take up to a minute. Under **Give it data (optional JSON it can read)** you can paste JSON; the page reads that
snapshot and never reads workspace data live. Data is limited to 200 KB and a page to 400 KB.

The page is written by the workspace's Ask model. On app.inferazo.com that call counts against the spend cap.

A built page runs in a locked frame. It has no network at all, cannot post forms, cannot open links away, and cannot
read your sign-in or call Inferazo. So a form on a built page is a layout only: it can calculate and keep its own
state in the browser, but it cannot send what is typed anywhere. To collect a code or a number safely, bots use
[secure forms](forms.md).

## Live pages

A built page only has the snapshot it was given. A **live page** reads your data each time it is opened. It is made of
blocks, and you can only pick blocks from the list below. A live page has no code of its own, so nobody can put a
script on it.

| Block  | What it does                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Table  | Rows from a [Data](data.md) source (a saved question, or a read-only query you write) or from a connector tool that only reads. |
| Chart  | The same, drawn as bars or a line.                                                                                              |
| Button | Runs a routine, or asks a bot a question you wrote. The bot's answer appears under the button.                                  |
| Form   | Up to 12 fields. What is sent either adds a row to a table made in Inferazo, or starts a routine with the values as data.       |
| Text   | A heading or a note, in Markdown.                                                                                               |

**Making one.** On `/pages`, press **Start** under **Make a live page**. Give it a title, then use **Add a block** to
pick a type and what it reads or runs. You only see the Data sources, routines, bots and connector tools you can use.
A form can make a new table for what is sent ("Form that adds a row to a new table"); it is added to Data and has a
`sent_at` and a `sent_by` column. **The blocks as JSON** shows the whole page, and you can edit it there. Every save is
checked again on the server, and each save is a new version.

**Asking a bot.** Every bot can make a live page (the tools are `pages.live_options` and `pages.save_live`). It can
only bind blocks to what the person who started the run may use. A bot can never open a block to people with a link.

**When data refreshes.** Tables and charts load when the page opens. **Refresh** loads them again. A block with a
refresh time (5 minutes to a day) reloads on its own while the page stays open.

**Whose permissions.** Each block runs as whoever opens the page:

- A table or chart shows only data that person could see in Data or through their connectors. If they can't see it,
  the block says so. They never see the owner's rows.
- A button or form starts its run as the person who pressed it. Approvals work as in chat: anything that needs an
  approval waits for one. Only the person who pressed it sees the result.
- Only the person who made the page sees its queries and prompts. Other people see only the results.

**Limits.** A person can load 60 tables or charts a minute on a page, press 6 buttons or forms a minute, and 100 a
day. Runs a button starts count against the spend cap like any other bot run. On app.inferazo.com they stop when the
subscription ends.

**Live pages and links.** Someone with a link is not signed in, so by default every live block asks them to sign in.
The page's owner can open single blocks to people with a link: under **People with a link**, tick **Run "…" as me for
people with a link**. That block then runs as the owner, with the owner's access, in the page's space, and any
approval comes to the owner. Changing a ticked block's query, action or fields unticks it, so a changed query is never
shown to link visitors without the owner ticking it again. A link has tighter limits: 20 reads and 3 presses a minute
per visitor, and 50 presses a day for the whole link. A form on a link records "Link visitor" as `sent_by`.

Admins can switch live blocks off for the whole workspace: **Settings → Live blocks on pages**. Off means live pages
still open, but no block runs. Saving blocks and each button press or form are in the activity log.

## Pages made by bots

Every bot can save a built page (the tool is `pages.save`) when someone asks it for one. The page belongs to the
person who started the run and to the bot. Saving again under the same title makes a new version. Admins see a bot's
pages from the bot's settings, or at `/pages?bot=<bot id>`.

A routine can turn each result into a report: in **Routines and triggers**, tick **Also publish each result as a new
version of a report page (shared in the workspace)**. You may add addresses to email it to, up to 20. Workspace
members get the report with a link to the page. Outside addresses get the report text only, and only if an admin
allowed them in **Settings** ("Scheduled reports may also be emailed to", addresses or `@domains`). See
[Bots](bots.md#routines-and-triggers).

## Editing and versions

- **Built pages:** type a change in **Edit by asking** ("add a total row, make it darker…") and press **Change**.
  Each change is a new version.
- **Reports** are not edited in place. Publishing again from a routine adds a version.
- **Versions** lists every version with its note and date. Open an old one to look at it; **Restore** makes it the
  newest version (nothing is lost).
- **Delete page** removes the page, its versions and its links.

## Who can see and change a page

| Who                       | Can                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------- |
| The person who made it    | Open, change, share, delete.                                                       |
| Everyone in the workspace | Open it, once **Everyone in the workspace can open it** is ticked under **Share**. |
| Admins                    | Open and change any bot's page.                                                    |
| Someone with a link       | Open that page without signing in. Live blocks run only if the owner allowed it.   |

## Sharing by link

Under **Share**, **Link for people outside** makes a link of the form `<your address>/s/<token>`.

| Option              | Notes                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| expires in … days   | 1 to 365. Empty means no expiry on your own server. On app.inferazo.com a link always expires within 14 days. |
| Password (optional) | At least 6 characters. The visitor is asked for it before the page opens.                                   |
| **Revoke**          | Stops a link at once.                                                                                       |

The link is shown once: copy it then. Inferazo stores only a hash of it. The list under **Share** shows each link's
state (Open, Expired, Revoked), whether it has a password, and its views. A visitor sees the page with "Shared from
Inferazo. Read-only." A dead link shows "This link doesn't open".

Admins can switch link sharing off for the whole workspace: **Settings → Share pages by link**. Off means no new
links, and existing links stop opening.

Publishing, building, editing, restoring, sharing, making and revoking links, and deleting are all in the activity
log.

## Not available yet

- Editing a report's text in place.
- Live data inside a built page (built pages stay sealed off; use a live page).
- Refreshing a live page on a schedule when nobody has it open (use a routine with a report page for that).
