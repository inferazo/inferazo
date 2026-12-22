# Linear

For workspace owners and admins who let bots and people read and work on Linear issues.

The Linear connector is Inferazo's own code (Apache-2.0). It talks to Linear's API (`api.linear.app`) directly with a
personal API key you make. Nothing goes through a third party.

## What it can do

| Tool            | Kind   | What it does                                                                   |
| --------------- | ------ | ------------------------------------------------------------------------------ |
| `search_issues` | read   | Find issues by words in the title or description, optionally in one team.      |
| `get_issue`     | read   | One issue (e.g. `ENG-12`) with its description and comments.                   |
| `list_teams`    | read   | Team keys, names and each team's workflow states.                              |
| `create_issue`  | change | A new issue in a team, with a state, priority and assignee if given.           |
| `update_issue`  | change | Title, description, priority, state (by name) or assignee (by email, or none). |
| `add_comment`   | change | A comment on an issue.                                                         |
| `archive_issue` | change | Archive an issue. It can be restored in Linear.                                |

## Make the key

Use an account that sees only what bots should see. A separate member account is best: its changes show under its
own name.

1. Sign in to Linear as that account.
2. **Settings → Security & access → Personal API keys → New API key**.
3. Name it `Inferazo`. Choose **Read** if bots should only read, or **Read** and **Write** if they may change issues.
   Limit it to the teams bots need.
4. **Create**, then copy the key (it starts `lin_api_`) once.

A Linear workspace admin can switch personal API keys off for members; if the button is missing, ask them.

## Connect it

**Apps → Connect an app → Business apps → Linear**: paste the key and **Save and test**. The key is stored encrypted
and never shown again. The test lists the teams.

## Changes and approvals

New Linear connectors only read. To let bots and people create, change, comment on or archive issues, switch on
**Allow changes** on the connector's page (and make the key with Write); then give each bot **read and act** under
**Bots that may use it**. A bot's changes follow its approval settings (see [Approvals](../approvals.md)): by default a
person approves each one.

## Why a key and not a Linear sign-in app

A Linear OAuth app is registered in Linear for one callback address. A key made by your own Linear member works the
same on any install, needs no app setup or review, and stays the office's own key.

## On app.inferazo.com

The connector works on app.inferazo.com.

## Troubleshooting

| Message                             | What to do                                                         |
| ----------------------------------- | ------------------------------------------------------------------ |
| `Authentication required`           | The key is wrong or was revoked: make a new one and connect again. |
| `Linear: … not allowed` on a change | The key was made Read only: make one with Write.                   |
| `No state "…". Possible: …`         | Use one of the listed state names of that issue's team.            |
| `No Linear user with the email …`   | Use the email the person signs in to Linear with.                  |
| `No Linear team …`                  | Use the team key (e.g. `ENG`), see `list_teams`.                   |
