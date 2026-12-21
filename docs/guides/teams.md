# Bots working together

For admins who set up bots, and for anyone who asks them for help in a room.

Several bots can work on one request. A **coordinator** bot splits the request into pieces, hands each piece to the
bot that fits it, waits for their answers and writes one combined reply. Bots are grouped by **department**, each
with a **lead**, and shown on the **team map** (`/ask/bots/team`, Bots › Team).

## Group chats

A room can list up to 10 bots and any number of people. A bot answers when it is @mentioned, or when its
coordinator hands it work. A room with no bots listed lets every bot of the space answer when named.

Bots work together in two ways: any bot can ask another bot of the workspace and carry on from its answer
([Bots asking bots](bots.md#bots-asking-bots)), and a coordinator hands pieces of a request to the bots of its team
and combines their answers (below). Both count towards the same 12 hand-offs per request.

`@Finance` (a department's name) goes to that department's lead. If a bot has the same name as a department, the bot
is meant.

## Team fields on a bot

On a bot's page (Bots › Manage › Edit), under **Team**:

| Field       | What it does                                                                              |
| ----------- | ----------------------------------------------------------------------------------------- |
| Department  | Groups the bot on the team map, e.g. "Finance". `@Finance` goes to the department's lead. |
| Role        | A few words other bots read, e.g. "Bookkeeper".                                           |
| Reports to  | The bot's lead, in the same space. A bot cannot report to itself or in a circle.          |
| Coordinator | It may hand pieces of a request to its team and collect their answers.                    |

A department's lead is the bot in it that reports to nobody in the department (a coordinator first).

## How a hand-off works

- A coordinator's team is the bots that report to it, the bots of its department and the bots listed in the room it
  was asked in. All are in the same space.
- Each piece runs as the other bot's own run, in the same room, for the same person. That bot uses only its own apps,
  follows its own approvals and limits, and its spend is counted on its own runs.
- If a helper's action needs approval (sending, submitting, buying, deleting, or anything your rules say), the helper
  waits for a person as usual, and the coordinator waits for the helper.
- A person who may not use a bot cannot reach it through a coordinator either.
- Limits: hand-offs go at most 2 levels deep, at most 6 per run and 12 per request. A bot is never handed work by a
  request it is already part of, and never hands work to itself.
- Stopping the coordinator's run also stops the work it handed out.
- Every hand-off is in the activity log ("A bot handed part of a request to another bot", and when it finished, with
  what it cost).

## Goal → team

Admins can write a goal on the team map ("Close the books every month and chase late payers") and press **Propose a
team**. The workspace's Ask model proposes a lead and 2 to 5 bots, each with a role, a job and the apps it may use,
taken from the space's existing bots, the Library's bot templates or written new. If the model cannot answer, a team
is built from the goal's words and the Library instead (the page says which).

Nothing is made until you press **Accept and make the team**. You can rename the department and bots, change roles
and jobs, remove or add bots first. New bots are made in the space you are working in; existing bots keep their own
job and apps and only join the team. Accepting is all or nothing: if a name is taken, nothing is made.
