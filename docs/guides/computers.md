# Computers (beta)

For admins who give a bot its own browser computer, and for anyone who watches one work.

A bot can have its own walled-off Linux desktop with a browser and use it from its chat, like the Grok Bot app:
ask it for something that needs a browser and it gets on with it. It looks at the screen, clicks and types, while
you can watch live. Anything that sends, books, buys or deletes waits for a person. It is a beta.

## Switching it on

| Where              | How                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| On your own server | Start the stack with the `computers` profile and route `/desk/` to the screen proxy. See [Optional services](../self-hosting/profiles.md). |
| app.inferazo.com   | Off unless the operator sets `COMPUTERS_IN_SAAS=1`. Otherwise the bot's computer says it runs on your own server.                          |

An admin gives a bot the computer in the bot's settings (Computers on for that bot).

## Asking for a task

1. Open the bot's chat (**Ask → Bots →** the bot) and ask, for example "Find the opening hours on our supplier's
   site" or "Download the October invoice from the portal".
2. The bot answers at once ("On it — … This will take a few minutes in the browser.") and gets to work.
3. While it works one status line with the bot's picture under "On it" says what it is doing ("Opening Wikipedia",
   "Filling in a form on httpbin") and changes as it goes; it disappears when the answer comes. A task that takes
   over two minutes also gets one short note about how far it is (the step-by-step lines are in the panel's
   **Activity** and on the computer view, not in the chat). Press the status line or the computer icon at the top
   right to watch: the live screen takes the whole window ("Connecting…" until it is up), with **Watching | Take
   control** under it and an exit icon at the top right (or Esc) back to the conversation. When you switch to another tab the
   screen pauses ("Screen paused while you're away") and picks up again when you come back.
4. When it wants to send something it asks in the chat ("Before I go on I need your OK: … on example.com.") with
   **Approve** and **Say no**. Nothing is sent before you (if you asked for the task) or an admin approves. Typing just
   "yes" or "no" in the chat answers it too, when it is the only open one.
5. At the end the bot tells you the result. Under its answer: links to the pages it visited, a card for each
   downloaded file (already saved to the Library, so it stays after the computer's copy is gone; the bot's
   **Library** tab lists it), **Watch the recording** and **Bot's computer**. If a page had hidden instructions for
   AI agents, the bot says it did not follow them.

Routines the bot makes or deletes from the chat show a small line in the chat ("Created routine ⏱ Morning summary").
**New Bot** in the bots rail asks only for a name, a character shape and a colour; the rest is in the bot's settings.

Routines can use the computer too; their result is posted in the routine's room or in your chat with the bot.

Each bot keeps its own computer: its files (and, on your own server, its sign-ins) stay between tasks. In the bot's
settings (**Ask → Bots → Manage →** the bot), **Cloud computer** shows whether it is Awake or Asleep, and offers
**Update computer** (installed apps are removed; files and logins stay) and **Reset computer** (goes back to the last
snapshot, taken after a finished task). If its computer is busy, a new task waits in line and starts by itself.

The computer never solves CAPTCHAs (it asks you to take over), keeps to daily sending limits and a steady pace per
site, and respects robots.txt for pages it opens on its own: see
[what the computer will not do](../security/computer-acceptable-use.md).

**Settings → Bot's computer** (admins) lists past tasks with their recordings, steps and files, the skills and
site playbooks, signed-in sites, the sites the computer may open and its other settings. Members can watch and
replay only.

## Take over and "Needs you"

- The pill under the screen switches between **Watching** and **Take control**. Take control pauses the bot and gives
  that admin the mouse and keyboard; **Watching** gives it back. **Stop** ends the session and removes the desktop.
- When the bot meets a sign-in page for a site it has no login for, it says so in the chat with a card **Sign in to
  the site · Vault · Opens a secure form** (for example "Sign in to github.com"). **Open** shows a form (email or username, password, **Securely save to
  Bot's Vault**). Your server types them into the page; the bot never sees them, and they are not in the chat, the
  recording or the activity log. With the box ticked an admin saves the login in the Vault for that bot and site; a member sees the box only when
  an admin lets members keep their own logins (then it is saved as theirs, used only in tasks they start). Otherwise
  it is used once.
  On your own server only (app.inferazo.com keeps no sign-ins).
- For a sign-in it cannot finish (a wrong password, a 2-step code, a captcha), the session waits and shows **The bot
  needs you to finish signing in**. Take control and sign in yourself, or, for a 2-step code, type it into the
  [secure form](forms.md) on the card. The same form is on **Approvals**, so it works
  from a [phone](phone-approvals.md).

## Allowed sites

Admins list them under **Sites the computer may open** (Settings → Bot's computer). The desktop can reach nothing else; the demo portal is
always allowed. `*.example.com` allows every subdomain.

|                                      | On your own server                        | app.inferazo.com |
| ------------------------------------ | ----------------------------------------- | -------------- |
| Public sites                         | Yes                                       | Yes            |
| Internal names and private addresses | Only with **Allow internal sites** ticked | Refused        |

## Browsing from your own internet connection

Sites that block datacenter traffic (Reddit, X, Google) treat the bot better when it browses from your own home
address. Connect your computer in **Settings → Permissions → Network** and keep Inferazo Connect running; your tasks
then go out through your connection. See [Use your own internet connection](own-connection.md), which also covers
letting a bot open a page on your own network (a NAS or printer), always with your OK.

## Staying signed in (own server only)

app.inferazo.com keeps no sign-ins or passwords: its computers clear cookies and are wiped after every task.

On your own server everything a bot signs in with lives in **Settings → Vault → Logins** (one vault, like Grok
Bot's), never showing a password. Only allowed sites can have one.

| Way              | How it works                                                                                                                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Saved sign-in    | Take over, sign in, tick **Keep this bot signed in to** the site, and give back. Kept until the sign-in expires, 30 days at most. Listed under Vault → Logins, "Signed in on a bot's computer".                                                                                                         |
| Saved password   | Vault → Logins → **Add item**: the site, username, password and the bots that sign in with it. The bot types it itself. Signing in waits for approval unless **Sign in without asking** is ticked.                                                                                                      |
| Password manager | Vault → Logins → **Connect a password manager**: Bitwarden or Vaultwarden (server address, API key, master password), or a 1Password Connect server you run (address, token). Then add a login whose password is **fetched from** it. The password is read only when the bot signs in; nothing is kept. |

Payment cards (Vault → Payments) are kept for you to see and to approve their use: a bot never uses one without a
person's OK, whatever the approval mode. app.inferazo.com has no logins or cards.

Saved sign-ins and passwords stay on your office's server, encrypted. The model never sees a password, and it is
kept out of the step log, the activity log and the recording.

### Making an account

When the bot reaches a page that creates an account, it never fills it on its own. It asks in the chat: **Create an
account on (site)? Uses (email)**. Press **Create** and Inferazo makes a strong password, keeps it in the Vault and
fills the form; the bot never sees the password. Press **Not now** and the task stops there. If the bot already has
an account on that site, it offers **Sign in instead**. This always asks, whatever the approval mode. On
app.inferazo.com, a task stops at a sign-up page.

## Downloads and uploads

Admins set these under **Downloads**:

| Setting               | Default                                            | Limit                                         |
| --------------------- | -------------------------------------------------- | --------------------------------------------- |
| Largest file          | 100 MB                                             | 20 GB on your own server, 500 MB when hosted  |
| File types            | PDF, CSV, XLSX, XLS, DOCX, DOC, TXT, PNG, JPG, ZIP | DICOM and NIfTI can be ticked                 |
| Library storage limit | 100 GB on your own server                          | 1 GB when hosted                              |

Refused downloads say why. Downloads of a task started from a chat are saved to the Library when it ends; for other
tasks an admin can **Save to Library** a finished download, and a bot can only ask. After a task
with unsaved downloads the desktop is kept 15 minutes, or until **Discard them now** or the next task.

Putting a workspace document into a page's file field always needs a person's approval (files up to 200 MB).

## Terminal

Under **Terminal**, an admin switches the terminal on per bot (off by default). The bot can then run commands inside
its own desktop, limited to its Downloads folder and a scratch folder, with the same allowed sites. Package installs,
large deletes, anything that sends data out, and the admin's "always ask" list wait for approval. After Take over, an
admin can **Open the terminal**. The server needs a Linux 6.7 or newer kernel.

## Skills and playbooks

See [Playbooks](playbooks.md).

## When a bot has no connector

A bot that may use a computer can offer to do a task in a service's web version when it has no connector for it, or
the connector's sign-in expired. It asks first with an approval card. Then Inferazo checks that the site is on the
allowed list and runs an ordinary session: every send inside still waits for a person. On app.inferazo.com this works
on the demo portal only. Give a bot a computer in the bot's "Can reach" list; see [Bots](bots.md).

## Limits

|                                             | On your own server                     | app.inferazo.com                                                                       |
| ------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------- |
| Tasks                                       | Listed tasks and your own              | Listed demo tasks only                                                                 |
| Session length (`COMPUTER_SESSION_SECONDS`) | 15 minutes                             | 5 minutes                                                                              |
| Model                                       | The office's own, or the chosen source | An open model through OpenRouter's zero-data-retention providers, within the spend cap |

A session has at most 30 steps (`COMPUTER_SESSION_MAX_STEPS`). Each bot's computer does one task at a time, and
several bots' computers can work at once:

- **app.inferazo.com:** as many desktops at once as your plan includes (Personal 1, Pro 2, Team 4).
- **Your own server:** up to `COMPUTERS_MAX_RUNNING` (default 4) for the whole server.

When they are all busy, a task from a chat waits in line and starts by itself when one frees up; the bot says so
("All 2 of your plan's desktops are busy right now…"). A task started by hand is refused with the same reason. An idle
desktop (awake for a few minutes after its task) gives way to a waiting task. Admins see how many are working, idle
and waiting on **Settings → Bot's computer**, and on **Plan & billing** on app.inferazo.com.

Every step, approval, take over, sign-in (site and outcome only), download and command is logged.
