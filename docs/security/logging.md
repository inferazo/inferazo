# What is logged, and what never is

For admins and security reviewers.

Inferazo keeps two kinds of record: the activity log, which is the workspace's audit trail, and the containers' own logs, which are for the person who runs the server.

## The activity log

**Admin → Activity log** (`/activity`). Full details, export, forwarding and retention: [Activity log](../admin/activity-log.md).

| Recorded                                           | Not recorded                                                                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Who did something, when, and what kind of event    | The text of questions, unless an admin turns on **Settings → Keep question text in the activity log** (off by default) |
| The target: a document, bot, connector, key        | Answers                                                                                                                |
| Model calls: model, tokens, cost                   | Document contents                                                                                                      |
| Bot runs and steps, approvals and who decided      | Passwords, keys and sign-in codes typed into the app                                                                   |
| Connector calls                                    | Values typed into a [secure form](../guides/forms.md)                                                                  |
| Admin changes, sign-ins, exports of the log itself | Saved site passwords a bot types on its [computer](../guides/computers.md)                                             |

API calls are logged the same way, under the key's name. See [API overview](../api/overview.md#what-is-recorded).

The app's database role can add and read log rows but cannot edit or delete them. Rows leave only through the nightly retention purge or when a whole workspace is deleted, and each row is chained to the one before it so a change can be detected.

## Container logs

The web app and the worker write JSON lines to their container's output, and nowhere else. Each line carries the workspace's id, so lines can be filtered per workspace. The other services write their own plain logs the same way. Reading them: [Monitoring](../self-hosting/monitoring.md).

No log line is sent to Inferazo or any other outside service. If you want the audit trail in your own security log system, set up forwarding in [Activity log](../admin/activity-log.md).

## Things kept for a short time

| Item                                       | Kept                                               |
| ------------------------------------------ | -------------------------------------------------- |
| Audio of a spoken question or dictation    | Not kept                                           |
| A value typed into a bot's secure form     | Wiped within 10 minutes                            |
| A code typed for a computer's sign-in page | Not kept                                           |
| Hosted trial: site sign-ins on a computer  | Never kept; the computer is wiped after every task |

Scribe recordings, computer recordings and chat history have their own retention. See [Scribe](../guides/scribe.md), [Computers](../guides/computers.md) and [Chat](../guides/chat.md).

## Secrets at rest

Connector keys, model-source keys and saved site passwords are stored encrypted. The keys that protect them come from the server's environment, not the database. See [Secrets](../self-hosting/secrets.md).

## Content at rest

Chats, bot conversations, memory, documents, uploaded files, recordings, meeting audio and transcripts, bot email and pages are stored encrypted (AES-256-GCM) with a key per workspace, which can be rotated and can live in Vault or the workspace's own Vault. See [Encryption at rest](encryption-at-rest.md).
