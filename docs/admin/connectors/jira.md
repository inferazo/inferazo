# Jira

For workspace owners and admins who let bots and people read and work on Jira issues.

The Jira connector is Inferazo's own code (Apache-2.0). It talks to your Jira directly with a token you make: Jira
Cloud (`yourfirm.atlassian.net`) or Jira Data Center / Server on your own network. Nothing goes through a third party.

## What it can do

| Tool               | Kind   | What it does                                                                     |
| ------------------ | ------ | -------------------------------------------------------------------------------- |
| `search_issues`    | read   | Find issues by words, or with a JQL query. Newest change first.                  |
| `get_issue`        | read   | One issue: summary, status, people, labels, description and the last 5 comments. |
| `list_projects`    | read   | Project keys and names.                                                          |
| `create_issue`     | change | A new issue in a project (Task unless another type is named).                    |
| `update_issue`     | change | Summary, description, priority or labels.                                        |
| `add_comment`      | change | A comment on an issue.                                                           |
| `transition_issue` | change | Move an issue to another status by name, e.g. Done.                              |
| `assign_issue`     | change | Assign to a person (email on Cloud, user name on Data Center), or to nobody.     |

There is no delete tool: a deleted Jira issue can't be brought back, so bots close issues with `transition_issue`.

## Make the token

Use an account that sees only what bots should see. A separate service account is best: its changes show under its
own name, and you can take its access away without touching a person's account.

**Jira Cloud**

1. Sign in to [id.atlassian.com](https://id.atlassian.com) as that account.
2. **Security → Create and manage API tokens → Create API token**. Name it `Inferazo`, pick an expiry, copy the token
   once.

**Jira Data Center / Server (8.14 or newer)**

1. Sign in to Jira as that account.
2. Your avatar → **Profile → Personal Access Tokens → Create token**. Name it `Inferazo`, set an expiry, copy it once.

## Connect it

**Apps → Connect an app → Business apps → Jira**:

| Field              | What to type                                                       |
| ------------------ | ------------------------------------------------------------------ |
| Jira address       | `https://yourfirm.atlassian.net`, or your Data Center address      |
| Email (Jira Cloud) | The Atlassian account's email. **Leave it empty for Data Center.** |
| API token / PAT    | The token from above. Stored encrypted, never shown again.         |

With an email Inferazo uses Jira Cloud's REST API v3 (email and token); without one it uses the Data Center REST API v2
with the personal access token. **Save and test** reads the project list.

## Least privilege

The token has exactly the account's own Jira permissions. Give that account **Browse Projects** on the projects bots
may read. Add **Create Issues**, **Edit Issues**, **Transition Issues**, **Assign Issues** and **Add Comments** only on
the projects where bots may change things.

## Changes and approvals

New Jira connectors only read. To let bots and people create, edit, comment, move or assign issues, switch on **Allow
changes** on the connector's page; then give each bot **read and act** under **Bots that may use it**. A bot's changes
follow its approval settings (see [Approvals](../approvals.md)): by default a person approves each one.

## Why a token and not a Jira sign-in app

Atlassian's OAuth apps are registered in Atlassian's developer console and are tied to one public address. A token made
by your own Jira admin works the same on any install, needs no app review, and stays the office's own key.

## On app.inferazo.com

The connector works on app.inferazo.com with Jira Cloud (or a Jira on a public `https` address). Addresses on a
private network are refused there.

## Troubleshooting

| Message                           | What to do                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `HTTP 401 … not authenticated`    | The token is wrong or expired, or an email was given for a Data Center token. |
| `HTTP 404 … Issue does not exist` | The account can't see that issue: check its project permissions.              |
| `No transition "…". Possible: …`  | Use one of the names listed; workflows differ per project.                    |
| `… it redirects elsewhere`        | Type the final address (e.g. with `https://` and the right path).             |
| `No single Jira user matches …`   | Use the person's exact email (Cloud) or user name (Data Center).              |
