# Tasks: the team's board

For everyone in the workspace, and admins who want to know what bots may do on the board.

**Tasks** (`/tasks`, under Workspace in the sidebar) is the board of the space you are in (each space has its own). Every member of the space sees it, adds
cards and moves them.

## A card

| Field  | Notes                                                                                               |
| ------ | --------------------------------------------------------------------------------------------------- |
| Title  | Up to 200 characters.                                                                               |
| Notes  | Plain text, up to 10,000 characters. Bots add dated lines here ("17 Dec, Kimi: Sent the reminder"). |
| Status | **To do**, **Doing**, **Waiting on a person** or **Done**.                                          |
| Owner  | A member, a bot, or **Nobody yet**.                                                                 |
| Due    | A day. A late card is marked in red, one due today in amber.                                        |
| Links  | Up to 10. A chat, a page, a doc, a room, or a web address. Paste the address.                       |
| About  | The email address of the outside person the card is about (optional).                               |

Press **New task**, or open a card by its title to change it. Any member can change any card. The person who added
a card, owners and admins can delete it.

The board shows up to 500 open cards and the 100 most recently finished ones.

## Board and list

- **Board**: four columns. Drag a card to another column, or onto another card to put it above that card. The menu on
  each card moves it without a mouse.
- **List**: the same cards in a table, soonest due first inside each status.
- Filters: whose cards (everyone's, mine, people's, bots', nobody's, one person, one bot) and when they are due (late,
  today, the next 7 days, no due day).

## Giving a card to a bot

Choose a bot as the owner of a card that is in **To do** and save. The bot starts on it at once, with the card's
title, notes, due day and links as its instruction, and the card moves to **Doing**.

- When the bot finishes, it moves the card to **Done** and adds a one-sentence note of what it did.
- When it needs you (a decision, missing information), it moves the card to **Waiting on a person** and says what it
  needs in the notes.
- When it stops to wait for an approval, the card waits in **Waiting on a person** until someone decides in
  **Approvals**, then goes back to **Doing**.
- If the run fails or is stopped, the card goes to **Waiting on a person**. Open it to see what the run said, and
  press **Have the bot do it again** to try once more.
- A card you drag yourself stays where you put it.

You can only give a card to a bot you may use (see bot sharing in [Bots](bots.md)). The work counts toward spending
limits like any other run.

## What bots may do

A bot that can reach **Task board** (on for new bots; an admin changes it in the bot's "Can reach" list) has three
tools:

| Tool           | What it does                                                              | Kind  |
| -------------- | ------------------------------------------------------------------------- | ----- |
| `tasks.list`   | Lists the cards: title, status, owner, due day and the start of the notes | Read  |
| `tasks.create` | Adds a card                                                               | Write |
| `tasks.update` | Moves a card, adds a note, changes the title, due day or owner            | Write |

With **Read** access a bot gets only the list. A bot gives a card to itself or to a member (by email address), never
to another bot. The two write tools follow the bot's approval settings like any other write: a bot whose writes
need approval waits in **Approvals** first, and the approval says what it would do ("move to Done"). See
[Approvals](../admin/approvals.md).

Every change to a card, by a person or a bot, is in the [Activity log](../admin/activity-log.md) with the card's
title and what changed, never its notes.

## Hosted and own server

The board works the same on your own server and on app.inferazo.com. On app.inferazo.com, giving a card to a bot needs an
active plan, like any other bot run, and the run counts against the plan's AI allowance.
