# Chat apps: Teams, Slack, WhatsApp Business, Telegram and GitHub

For admins who connect a chat app, and for people who ask bots and approve from one.

**Ask → Bots → Chat apps** (`/ask/bots/chat`). Each app is your own: your Slack app, your Azure Bot, your Meta app,
your Telegram bot or your GitHub App. Inferazo holds no account with any of them. Only admins connect and change them.

## What people can do

| In the chat app                               | What happens                                                                                                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| @mention the app in a mapped channel or group | The room's bot (or the bot chosen for that channel) answers in the thread (Slack, Teams) or in the same chat (Telegram). The question also appears in the Inferazo room. |
| Send it a direct message                      | The connection's **Default bot (direct messages)** answers.                                                                                                              |
| A bot needs approval                          | **Approve** and **Reject** buttons go only to someone who may decide; everyone else is told to decide in Inferazo (see below).                                           |
| Mention the GitHub App on an issue or PR      | The repository's bot reads the issue or pull request and answers there, after a person approves the reply (unless the repository's settings say otherwise).              |

Messages from other bots, edits and unmapped channels are not answered. WhatsApp groups are not supported: WhatsApp
chats always go to the default bot.

## Who can ask: people are linked to members

Each chat account can be linked to one member of the workspace, under **People** on the connection's card.

- **Slack, Teams and GitHub: only linked members can ask** (the default; GitHub always). The bot's run then belongs
  to that member, as if they had asked in Inferazo. An admin can switch Slack or Teams to **Anyone who can message the
  app can ask** (as before), for example for an open help channel.
- **WhatsApp and Telegram: anyone can ask** by default, because clients write there. An admin can switch to members
  only.

**Linking yourself (Slack, Teams, WhatsApp, Telegram).** Someone who is not linked and writes to the app gets a private
message (on Slack in a channel, a message only they see) with a link. They open it signed in to Inferazo, press **Show
my number**, and send the 6-digit number to the app from the same chat account, in a direct message. That links them.
The link works for 15 minutes; the number works once, only from the account that asked, and five wrong numbers end
it. A forwarded link does nothing: the number has to come back from the chat account that asked. In a Teams channel the
bot only says to message it directly, because Teams can't show a message to one person there.

**Linking by an admin.** Under **People**, an admin types the person's id in the app (Slack `U0123ABCD`, Teams Entra
object id, GitHub user number), a name, and picks the member. GitHub accounts are linked this way only (GitHub has no
private place to send a link). The GitHub user number is the `id` at `https://api.github.com/users/<login>`.

Admins unlink anyone; a member can unlink their own chat accounts. Removing someone from the workspace stops their
chat accounts working at once (a link counts only while they are a member).

## Approvals from a chat

Approve and Reject buttons appear only for someone who may decide that approval:

- a linked **admin**, for any approval;
- the linked **member who asked**, for their own run (not for a new routine or a saved skill: those are admin-only, as
  in Inferazo);
- anyone listed under **Also may press Approve** (the old approvers list, still honoured).

Everyone else gets "waiting for approval" and, if they are a linked member, a link to **Approvals** in Inferazo.

| App      | In a direct message                   | In a channel                                                                     |
| -------- | ------------------------------------- | -------------------------------------------------------------------------------- |
| Slack    | buttons, or the link                  | the thread says it is waiting (with the link); the buttons go to the asker alone |
| Teams    | a card with buttons, or the link      | the link only (Teams can't show a card to one person in a channel)               |
| WhatsApp | buttons within 24 hours, or the words | (no groups)                                                                      |
| Telegram | buttons, or the words                 | buttons only if the asker may decide                                             |
| GitHub   | nothing is posted: decide in Inferazo |                                                                                  |

A press is checked again when it arrives: someone who may not decide gets "Only an admin, or the person who asked the
bot, can approve or reject this." The decision is recorded as the linked member.

## Limits

| Messages an hour | On your own server | app.inferazo.com |
| ---------------- | ------------------ | -------------- |
| Per connection   | 600                | 60             |
| Per person       | 120                | 20             |

Over the limit the message is refused ("Too many messages from this person this hour") and shown under **Recent
messages**.

## Connecting

Press the app's name under **Connect**, fill in the fields, pick the default bot and press **Connect**. Secrets are encrypted and never shown again. Then map channels to rooms under **Channels mapped to
rooms** (channel id, label, room, and optionally a bot).

No environment variables are needed. The addresses below use your `APP_URL`, and each must be reachable from the
internet over HTTPS unless you use Socket Mode or long polling.

### Slack

| Field                         | Value                                                               |
| ----------------------------- | ------------------------------------------------------------------- |
| Bot User OAuth Token          | Starts with `xoxb-`.                                                |
| Signing Secret                | From the Slack app's Basic Information.                             |
| The app's bot user ID         | Like `U0123ABCD`.                                                   |
| Approvers                     | Slack user ids, comma separated.                                    |
| Socket Mode (own server only) | Needs an **App-Level Token (connections:write)**, starting `xapp-`. |

**The manifest.** After connecting, press **Download the Slack app manifest** on the connection's card. It has the
bot user, the scopes (`app_mentions:read`, `chat:write`, `im:history`, `im:read`, `im:write`, `users:read`), the
events (`app_mention`, `message.im`), interactivity, and either your addresses (Events API) or Socket Mode on. Make the
app from it: **api.slack.com/apps → Create New App → From a manifest**, pick your workspace, paste it. Then **Install
to Workspace**, copy the **Bot User OAuth Token** and **Signing Secret** (and with Socket Mode an **App-Level Token**
with `connections:write`) into the connection.

Without the manifest, paste the two addresses shown into the Slack app:

- **Event Subscriptions Request URL:** `<APP_URL>/api/chat/slack/<id>/events` (bot events `app_mention` and
  `message.im`).
- **Interactivity Request URL:** `<APP_URL>/api/chat/slack/<id>/actions`.

With Socket Mode the worker connects out to Slack and no public address is needed. app.inferazo.com refuses Socket
Mode.

### Microsoft Teams

| Field                                 | Value                      |
| ------------------------------------- | -------------------------- |
| Microsoft App ID (from the Azure Bot) | A GUID.                    |
| Client secret of that app             | From the app registration. |
| Your Microsoft Entra tenant ID        | A GUID.                    |
| Approvers                             | Entra object ids.          |

Set the Azure Bot's **Messaging endpoint** to `<APP_URL>/api/chat/teams/<id>/messages` and add the Microsoft Teams
channel. Then press **Download the Teams app package** on the connection's card: a zip with the app manifest (the bot
id is the Microsoft App ID; personal, team and group chat scopes) and two icons. Upload it in Teams (**Apps → Manage
your apps → Upload an app**, or the Teams admin center for the whole organization). Teams has no outbound-only mode: Microsoft must reach that address, and the server needs outbound HTTPS to
Microsoft. Requests from other Microsoft tenants are not answered.

### WhatsApp Business (Cloud API)

| Field                               | Value                                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| Phone number ID                     | From WhatsApp › API Setup in your Meta app.                                        |
| Access token                        | A System User token with `whatsapp_business_messaging`.                            |
| App secret                          | From App settings › Basic. Inferazo checks Meta's signature on every call with it. |
| Verify token                        | Any words; type the same in Meta's webhook settings.                               |
| Template for answers after 24 hours | Optional. An approved template with one body variable.                             |
| Approvers                           | Phone numbers with country code, digits only (`254700000001`).                     |

In the Meta app set the webhook **Callback URL** to `<APP_URL>/api/chat/whatsapp/<id>/webhook`, with the same verify
token, and subscribe to `messages`. WhatsApp always needs a public address.

**The 24-hour window.** WhatsApp lets a business reply freely only within 24 hours of the person's last message.
Inside the window, answers and approval buttons go out as normal. After it:

- With a template set, the answer goes out as that template, cut to 1,000 characters. The template language is
  `en_US`; choosing another on the page is not available yet.
- With no template, nothing is sent. The answer stays in Inferazo and **Recent messages** shows "Not delivered".
- Buttons cannot go in a template, so a late approval is decided in Inferazo.

### Telegram

| Field                          | Value                                             |
| ------------------------------ | ------------------------------------------------- |
| Bot token from @BotFather      | Like `123456789:AA…`.                             |
| Approvers                      | Telegram user ids (numbers).                      |
| Long polling (own server only) | No public address; for servers behind a firewall. |

- **Webhook** (the default): Inferazo registers `<APP_URL>/api/chat/telegram/<id>/webhook` with Telegram for you,
  with a secret token. Calls without that token are refused.
- **Long polling:** the worker asks Telegram for new messages. The server needs only outbound HTTPS to
  `api.telegram.org`. app.inferazo.com refuses long polling.

In groups the bot answers only when mentioned, replied to, or sent `/ask`. Map a group by its chat id.

### GitHub

GitHub starts bots from issues and pull requests. It uses your own **GitHub App** (in your organization, or a GitHub
Enterprise Server).

1. **Make the app.** Your organization's **Settings → Developer settings → GitHub Apps → New GitHub App**:
   - **Name**: e.g. `Acme office bot`. Its address name (the "slug", shown in `github.com/apps/<slug>`) is what people
     mention: `@acme-office-bot`.
   - **Homepage URL**: your `APP_URL`.
   - **Webhook**: active. **Webhook URL**: leave a placeholder for now. **Webhook secret**: any long random words
     (at least 16 characters); keep them for step 3.
   - **Repository permissions**: **Issues** read and write, **Pull requests** read and write, **Metadata** read. Nothing
     else.
   - **Subscribe to events**: **Issues**, **Issue comment**, **Pull request**, **Pull request review comment**.
   - **Where can this app be installed**: only on this account.
2. **Create**, then on the app's page note the **App ID**, and under **Private keys → Generate a private key** download
   the `.pem` file.
3. In Inferazo, **Chat apps → Connect → GitHub**: App ID, the slug, the private key (open the `.pem` file in a text
   editor and paste all of it, BEGIN and END lines included) and the webhook secret. On your own server with GitHub
   Enterprise Server, also its API address (`https://github.example/api/v3`). **Connect**.
4. Copy the **Webhook URL** the card shows (`<APP_URL>/api/chat/github/<id>/webhook`) into the GitHub App's webhook
   settings.
5. **Install App** on the repositories the bot may work on.
6. Under **Repositories**, add each one (`owner/name`) with its room, its bot, and its settings:
   - **Events that start the bot**: @mentions in comments (default), new issues, labels added (name the labels).
   - **Replies**: **A person approves each reply first** (default) or **The bot posts replies without asking**.
7. Under **People**, link each GitHub account that may start the bot to its member. Nobody else can.

What the bot can do on GitHub (its `github_app` tools, given to the bot when you add a repository): read the issue or
pull request and its comments, read a pull request's changed files, reply, comment on a line of a pull request, and add
labels. Replies and line comments follow the repository's **Replies** setting; labels follow the bot's own approval
settings. It can't push code, merge, close or delete anything. Nothing is posted on a repository that is not added, or
for a person who is not linked; deliveries from bots (including itself) are ignored. Each delivery is signed by GitHub
with the webhook secret (`X-Hub-Signature-256`); unsigned or wrongly signed ones are refused, and each delivery counts
once.

GitHub needs to reach the webhook URL over the internet. On a server behind a firewall, forward only that one path, or
use a GitHub Enterprise Server on your network.

## Socket Mode and long polling on your own server

Both run in the `worker` service, which passes what arrives to the web app. If the worker cannot reach the web app at
`APP_URL`, set `WEB_INTERNAL_URL` for it.

## What is logged

Connecting, changing, disconnecting, mapping, each message taken or refused, linking and unlinking people, and each
approval (as the linked member, with "(Slack)", "(Teams)", "(WhatsApp)", "(Telegram)" or "(GitHub)" after the name)
are in the activity log.

## Related

- [Bots](bots.md) for rooms and what a bot may do.
- [Phone approvals](phone-approvals.md) for approving in Inferazo's own phone app.
- [Secure forms](forms.md) are not shown in chat apps. Fill them in Inferazo, and don't type a code or password
  into a chat.
