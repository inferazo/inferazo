# Work views: Tasks, Contacts, Mail and Calendar

## Tasks (`/tasks`)

The team's board. Every member of the workspace sees it, adds cards and moves them.

- A card has a title, notes, a column (**To do**, **Doing**, **Waiting on a person**, **Done**), an owner (a member
  or a bot), a due day, links (a chat, a page, a doc, a room or a web address; `javascript:` and the like are
  refused) and, optionally, the email address of the outside person it is about.
- Views: **Board** (drag a card to a column or onto another card; the "Move" menu on each card does the same without
  a mouse) and **List**. Filters: owner (mine, people's, bots', nobody's, one person, one bot) and due day (late,
  today, the next 7 days, none).
- Delete: the person who added the card, owners and admins.

### Bots

- Tools `tasks.list` (read), `tasks.create` and `tasks.update` (write), under the `tasks` scope ("Task board" in a
  bot's "Can reach" list; on for new bots). They are scoped like every other tool: no scope, no tools; a read-only
  scope offers only the list; a bot whose writes wait for a person asks in Approvals first, and the card says what it
  would do ("Task "File the minutes": move to Done"). The tenant, the bot and the run come from the run, never from
  the model's arguments.
- A bot may give a card to itself or to a member (by email address), not to another bot.
- **A card given to a bot is worked.** When a person gives a card that is in To do to a bot (new, or by changing the
  owner), a run starts with the card as the instruction (trigger `task`) and the card moves to Doing. The bot moves
  it with `tasks.update` (Done with a one-sentence note, or Waiting on a person with what it needs). If the run ends
  without the bot moving the card, the card follows the run: finished → Done; failed, stopped or expired → Waiting
  on a person; paused for an approval → Waiting on a person, and back to Doing when someone approves. A card a
  person dragged somewhere stays where it was put. "Have the bot do it again" on the opened card starts another run.
- Runs need an active trial (hosted) like any other run, and count toward spending limits. Only a person who may use
  a bot (bot sharing) can hand it a card.

### Storage and log

`tasks` (migration `0042_tasks`, row-level security by `tenant_id`; `packages/db/src/work-schema.ts`). Rules:
`packages/bots/src/task-rules.ts` (pure, shared with the page) and `packages/bots/src/tasks.ts`. API:
`GET/POST /api/tasks`, `PATCH/DELETE /api/tasks/<id>`, `POST /api/tasks/<id>/start`.

Activity log: `task.create`, `task.update`, `task.delete`, `task.run`, with the card's title and what changed
(status, owner, due day), never its notes.

Spaces: each space has its own board. A card belongs to the space it was made in (cards from before spaces are in
General; `space_id` added in `0048_contacts`), and row-level security shows people and bot runs only their current
space's cards. A card can be given only to a bot of the same space.

## Contacts (`/contacts`)

A light contacts list: people and companies the office deals with. No lists, no campaigns, no sending.

- A contact has a kind (person or company), a name, an email address, a phone number, a company, tags and notes.
  **One contact per address**: an address is stored in lower case and a second contact with it is refused (adding,
  changing, a bot, an import).
- Every member reads, adds and changes contacts; the person who added one, owners and admins delete it. Search
  matches every typed word against the name, address, company, phone and tags; one tag can be picked as a filter.
- **Timeline** of the opened contact, tied by address, showing only what the viewer may already see: task cards
  about the address (the card's "About" field), bots' mail to or from it, the viewer's own Ask chats that mention
  it and the viewer's own meetings the contact was in. **Mail** is looked up when asked ("Look in connected mailboxes"):
  `search_messages` on each connected mailbox the viewer may read, through the MCP gateway as that person (their
  scope, in the activity log), never copied into the database.
- **Imports wait for an admin.** Anyone prepares one: a CSV file with a heading line (Name, or First and Last name;
  Email; Phone; Company or Organization; Tags or Labels; Notes; exports from Google Contacts and Outlook work), or
  who wrote to a connected mailbox (senders of the newest 50 messages, leaving out no-reply robots and the
  workspace's own members). Bad addresses and repeats are left out and listed. An owner or admin sees the rows,
  can leave some out, and approves or turns it down. On approval a new address becomes a contact and a known one
  gets its empty fields filled and the new tags added (what a person typed is never overwritten). A decided import
  keeps only its counts, not the rows.

### Bots

- Tools `contacts.find` (read) and `contacts.update` (effect `submit`) under the `contacts` scope ("Contacts (changes
  wait for a person)" in a bot's "Can reach" list; **off for new bots**, an admin switches it on).
- `contacts.update` adds a contact (an address not in the list yet) or changes one (by `id` or `email`): name,
  phone, company, kind, tags to add, and a dated line for the notes. It always waits for a person in Approvals; the
  card says what would change ("Change the contact Ana Reyes (a.reyes@example.com): phone ..."). The tenant and
  bot come from the run, never from the model.

### Storage and log

`contacts` and `contact_imports` (migration `0048_contacts`, row-level security by `tenant_id` and space;
`packages/db/src/work-schema.ts`; unique address per workspace). Rules: `packages/bots/src/contact-rules.ts` (pure:
CSV, senders, matching, merging) and `packages/bots/src/contacts.ts`. API: `GET/POST /api/contacts`,
`GET/PATCH/DELETE /api/contacts/<id>`, `GET /api/contacts/<id>/mail`, `GET/POST /api/contacts/imports`,
`POST /api/contacts/imports/<id>` (`{ decision: "approve" | "reject", skip?: [addresses] }`, admins).

Activity log: `contact.create`, `contact.update` (the names of the changed fields), `contact.delete`,
`contact.import_request`, `contact.import`, `contact.import_reject` (source and counts). Never notes or imported rows.

Spaces: each space has its own contacts and imports (an address is unique within a space); a bot run sees and
changes the contacts of its own space.

## Mail (`/mail`) and Calendar (`/calendar`)

Views of the mailboxes and calendars that connectors already provide (Gmail, Outlook, IMAP; Google and Outlook
calendars). **Read-only**: every read goes through the MCP gateway as the signed-in person, so they see only
connectors an admin gave them, with their scope, and each read is in the activity log under the connector. Nothing
is copied into the database and nothing is sent from these pages. No new tables.

- **Mail**: one mailbox at a time (a picker when there are several), the newest 50 messages or a search, grouped into
  threads by subject (without `Re:`/`Fwd:`; providers share no thread id). Opening a thread reads the newest message
  (`read_message`); the others on request. **Bots' drafts** waiting for approval on that mailbox (`draft_reply`,
  `send_message`) show inline on the thread they answer, or above the list when they answer no listed message,
  using the existing draft card. Send / Edit / Discard is `POST /api/bots/approvals/<id>` with its usual rules
  (admins decide all; a member only the runs they started); others see the card read-only.
- **Calendar**: a week (Monday to Sunday, in the viewer's time zone; previous / this / next week) of every calendar
  the person may read (`list_events`, up to 6 calendars), marked with:
  - **Inferazo notes**: the viewer's own meeting-bot session for that event (`meeting_sessions.event_id`), linking
    to Meetings;
  - **made by a bot**: an approved `create_event` from the last 90 days with the same title and start;
  - **waiting for approval**: a bot's `create_event` waiting for a person, at the time it asks for, with its draft
    card;
  - **a bot's routine**: every run in the week of enabled scheduled routines of bots the person may use (bot
    sharing).
- Drafts and events of a bot shared with selected people are shown only to those people, admins, and the person
  who started the run.

Code: `apps/web/lib/server/mail-calendar.ts`, `apps/web/lib/server/mailboxes.ts` (gateway calls as the person),
`apps/web/lib/mail-calendar.ts` (pure: threads, weeks). API: `GET /api/mail?box=&q=`, `GET /api/mail/<box>/<message
id>`, `GET /api/calendar?from=<ISO time>`.
