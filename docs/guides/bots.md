# Bots

For everyone who works with bots, and for admins who make them.

A bot is a named helper with a job: instructions, the apps it may reach, and rules for what needs a person's
approval. Each run happens in a locked box with no internet; the only thing it reaches is Inferazo's broker, which
checks every model and tool call. Web pages reach a bot through the broker too: see [Web search](#web-search). Bots live under **Ask → Bots** (`/ask/bots`): **Chat room**, **Bots**, **Routines
and triggers**, **Skills**, **Bot email**, **Chat apps**, **Approvals**.

Related pages: [Agent computers](computers.md), [Chat apps](chat-apps.md), [Playbooks](playbooks.md),
[Forms in chat](forms.md), [Approvals on your phone](phone-approvals.md), [Pages](pages.md), [Code](code.md).

## Making a bot

Admins can always make bots. Members can too, unless an admin set **Who can make bots** to **Admins only** (see
[Members' own bots](#members-own-bots)). Without the right to make bots, New Bot is not shown.

**New Bot** (the + at the bottom of the sidebar, ⌘K → New Bot, or **All bots → New Bot**) is a small window: a big
preview, the name, the picture (14 drawn characters, **Upload**, or the name's letters) and 12 colours; a picture
takes the colour you pick. **Advanced** (closed at first) has the **Model** picker. **Create** stays greyed out until
there is a name, then opens the new bot's chat. Everything else is set afterwards in the bot's settings: the gear in
its side panel, the gear on its row in **All bots** (`/ask/bots/manage`), or **Settings → Bot**. The settings have
these fields:

| Field                       | Notes                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name (people @mention this) | 1 to 40 letters, digits, spaces and `. _ -`.                                                                                                                                                                                                                                                                                                                                                      |
| Picture                     | One of 14 drawn characters, your own picture (**Upload**: PNG, JPEG or WebP, cut to a 128px square in your browser), or the name's letters on a colour (they follow the name if the bot is renamed).                                                                                                                                                                                              |
| Job and instructions        | Required, up to 8,000 characters.                                                                                                                                                                                                                                                                                                                                                                 |
| Model                       | **Workspace default** or one of the models the workspace lets bots use, each with where it runs and its price when metered. See [A model per bot](#a-model-per-bot).                                                                                                                                                                                                                              |
| Backup model                | Optional. Tried first when its model can't answer, then the workspace's backups.                                                                                                                                                                                                                                                                                                                  |
| Can reach                   | For each app: **No access**, **Read** or **Read + act**. Built in: Workspace documents, Routines (new ones wait for an admin), Docs and files (Word, Excel, PowerPoint, PDF), Task board (on for new bots; see [Tasks](tasks.md)) and, where Create runs, Create (carousels and videos) (off for new bots; see [Create](create.md)). Plus each connected app; see [Apps](../admin/connectors.md). |
| Needs approval              | Write, Send, Submit, Buy, Delete. Send, Submit, Buy and Delete are always on.                                                                                                                                                                                                                                                                                                                     |
| Who approves                | The workspace setting, Ask, Auto-review, or Never ask (own server only). See [Approvals](../admin/approvals.md).                                                                                                                                                                                                                                                                                  |
| Second opinion on replies   | Shown when a checker model can be chosen. The workspace setting, or another model for this bot. See [Backup models and second opinion](#backup-models-and-second-opinion).                                                                                                                                                                                                                        |
| Sends per day               | Default 20 (0–500), counted over 24 hours.                                                                                                                                                                                                                                                                                                                                                        |
| Minutes per run             | Default 10 (1–60).                                                                                                                                                                                                                                                                                                                                                                                |
| Tool calls per run          | Default 40 (1–200).                                                                                                                                                                                                                                                                                                                                                                               |
| Who can use it              | **Everyone in the workspace** (default) or **Selected people or groups**. See [Sharing](#sharing).                                                                                                                                                                                                                                                                                                |
| Who can edit it             | People and groups who can change it (not delete it). Only its owner or an admin sets this. See [Members' own bots](#members-own-bots).                                                                                                                                                                                                                                                            |
| Conversations               | **Private** (default): each person has their own conversation with it. **Shared**: one conversation that everyone who can use it sees.                                                                                                                                                                                                                                                            |
| Thinking                    | **The model's default**, **Off** (answer straight away, fastest), **Low** (think briefly first) or **High** (think carefully first; slower, costs more). Only models that can reason follow this; the others ignore it.                                                                                                                                                                           |
| How other bots see it       | One or two sentences, up to 300 characters. Other bots read it, so they can point people to this bot when it is the better fit.                                                                                                                                                                                                                                                                   |
| Switched on                 | Off stops the bot.                                                                                                                                                                                                                                                                                                                                                                                |

People see the bots they can use. Admins see and can change every bot; a member changes the bots they own or may
edit, and sees the others read-only.

To bring a custom GPT, a Claude project or Grok's instructions over, with their memories and old conversations, use
**Import from ChatGPT, Claude or Grok** in New Bot. See [Importing from ChatGPT, Claude and Grok](import.md).

### Sharing

**Who can use it** decides who can talk to a bot, @mention it and run it:

- **Everyone in the workspace:** every member. This is the default.
- **Selected people or groups:** pick people and groups on the form. Groups are the ones your identity provider
  pushes with [automatic user setup (SCIM)](../admin/scim.md); without SCIM there are no groups to pick.
- Owners and admins can always use every bot. A bot's owner and the people who can edit it can always use it too.

Someone who cannot use a bot does not see it in the list, cannot open its page or conversation, cannot run it (in
the app or through the API) and cannot @mention it in a room: the message is not posted and they see "You don't have
access to (bot name). Ask an admin to share it with you." The API checks this, and so does the database on every run a
person starts. Routines, triggers, bot email and chat apps are not started by a signed-in person and are not limited
by this setting.

With **Conversations** set to **Shared**, the bot's page shows "Shared conversation: everyone who can use (bot name) sees
these messages." and everyone who can use the bot writes in the same conversation. A shared conversation has no
unread dot. Changing the setting deletes nothing: people see the conversation that matches the current setting.

A bot's settings view shows a **Sharing** line with who can use it, the conversation setting and the thinking level.

A bot's settings view also has **Message**, **Memory**, **Pages**, **Share as template**, **Download bot file**,
**Knowledge** (its skills on or off), **Run once now**, and **Recent runs** with each step and who approved it.
Skills are written or imported under **Skills** (`/ask/bots/skills`); see
[Packs and the Library](../admin/packs-and-library.md#skills).

### A model per bot

Each bot can run on its own model: a small local model for sorting mail, a bigger one for drafting. **Model** in a
bot's settings (and under **Advanced** in New Bot) lists the models the workspace lets bots use:

- **On your own server:** this server's model (`LOCAL_MODEL_URL`) and the model sources an admin added under
  [Model sources](../admin/model-sources.md), each marked **Runs on your server**. An OpenRouter source is listed only
  when an admin allowed it for Bots; it is marked **Sent to OpenRouter, zero data retention** with its price.
- **On app.inferazo.com:** its open models (Qwen4, Gemma 4 and any others it offers), marked **Runs on our cloud, zero
  data retention**, with their price per million tokens. They count towards Usage and the workspace's spending limits.

**Workspace default** (the first choice) uses this server's model, or the hosted default model. **Backup model**
is tried first when the bot's model times out, can't be reached, is rate limited or has a server error; then the
workspace's own [backups for Bots](#backup-models-and-second-opinion). **Thinking** sits next to the model.

A routine can run on a model of its own: **Model** in the routine editor, **The bot's model** by default.

Spending limits and the Usage page count each model call at the price of the model that answered, so a bot on a
bigger model costs what that model costs. The activity log records each bot's model when it is made or changed.

Admins choose which models members may pick for their own bots (**All bots → Members' bots → Models members may
pick**; every model allowed for bots until an admin unticks one). A member's bot on a model the admin later takes off
the list runs on the workspace default from its next call. Admins can pick any model allowed for bots.

### Members' own bots

**Who can make bots** (**All bots → Members' bots**, admins): **Everyone** or **Admins only**. New workspaces start
with **Everyone**, as in Grok Bot. Workspaces made before 18 December 2026 start with **Admins only**, so nothing
changes for them until an admin switches it.

A bot a member makes is theirs:

- **Private at first:** only they (and the workspace's owners and admins) can use it. They can share it under
  **Who can use it** with everyone, people or groups, and show it in another space they belong to (Spaces → Share an
  item).
- **Roles:** its **owner** (who made it) changes and deletes it and picks **Who can edit it**; people who **can edit**
  change it and use it but can't delete it; people who **can use** it talk to it and run it.
- **Admins** see every bot on **All bots** (with **Made by**, and **private** for someone's private bot) and can change
  or delete any of them. Other people's private bots don't fill an admin's sidebar.

A member can't give a bot more than they have themselves:

- **Apps:** a connected app only as far as their own access to it (no access → none; read-only → **Read**). Workspace
  documents read only; Docs and files, Task board, Contacts, Routines (new ones still wait for an admin), Create and
  This computer as usual.
- **Vault:** only when the admin lets members save their own logins (Settings → Vault → Who can do what), and read
  only. **Bot email:** only an admin gives a bot its own address.
- **Approvals:** never **Never ask**; the workspace's rules still apply. **Coordinator:** admins only.
- **Limits:** at most 20 sends a day, 10 minutes and 40 tool calls a run (the defaults). An admin can raise them on the
  bot; the member keeps what the admin gave.
- **Models:** only the ones the admin allowed members.

Only what the member changes is checked, so an admin's wider setting on a member's bot stays when the member renames
it. **Admins only** stops members making new bots; the bots they already have stay theirs. On app.inferazo.com,
members' bots count towards the plan's bots like any other.

## Talking to a bot

### Its own page

Open a bot from the sidebar for a private conversation: "Only you can see this conversation." (A bot set to a shared
conversation says so instead; see [Sharing](#sharing).) There is no header bar: the bot's name sits in a small pill at
the top (press it for the side panel), with **Share** and the computer icon at the top right. The **+** in the message
box has **Attach files** (up to 5 workspace documents or uploads) and, for admins, **Teach a task**; then dictate
(microphone) or call it (the round button in the bot's colour; below). Messages up to 8,000 characters. Its messages
are grey bubbles on the left (a bot's messages in a row sit close together) and yours are on the right in the accent
colour (Settings → General → Accent; the bot's colour by default). A time line ("Today 10:56 AM") shows where a new day
or an hour's gap starts; tool events (a routine made) are small centred lines.

The side panel (316px; at 918px wide and below it opens over the chat) has the bot's settings (the gear), and the
tabs **Activity** (its routines with on/off switches, its computer, Awake or Asleep with a small picture of its
screen, and **Voice chat**), **Library** (search, All / Pages / Media / Links / Files, grouped by day: routine results,
screen recordings, screenshots, links, sites, attached documents) and **Inbox** (mail to the bot's own address).
**Share** posts one of its answers into a room as your message; the rest of the conversation stays private.

The workspace owner can allow owners and admins to open people's conversations with bots; each opening is in the
activity log.

### Rooms

**Chat room** (`/ask/bots/room/general`): bots answer when @mentioned (type `@` to pick). With only one bot in a room
it answers every message. Each mentioned bot runs separately and sees the room's last 12 messages, as data, not as
instructions. Approval cards appear in the room. Type a name under **Rooms** to make a new room; rooms made on the
page are open to the workspace. A private room can only be made through the API (`POST /api/bots/rooms` with
`private: true`) for now.

Each bot is told the names of the other switched-on bots you may use (in a room that lists its bots, only those) and
their **How other bots see it** line. When another bot fits a request better, the bot asks it itself: see
[Bots asking bots](#bots-asking-bots).

### Bots asking bots

As in Grok Bot, a bot can hand a request to another bot of the workspace and carry on from its answer. Ask kimi
"what's on Wikipedia's front page today?" and kimi, which has no computer, asks **Computer helper**. The conversation
shows:

1. an event line "Asked @Computer helper" with that bot's picture and name;
2. Computer helper's own messages, under its picture and name (its "On it", the computer card, any approval card,
   and its answer once the computer has finished);
3. kimi carrying on from that answer.

Typing **@Computer helper** in your conversation with kimi does the same by hand: the message goes to Computer
helper, under an "Asked @Computer helper" line, in the same conversation.

What the other bot can and cannot do:

- It runs with its own tools (Computer helper uses its computer) but **as you**: anything it would send, submit, book,
  delete or sign in to waits for your approval, in this conversation and on **Approvals**, exactly as if you had asked
  it.
- A bot can only ask bots of the same workspace that are switched on and that **you** may use (see
  [Sharing](#sharing)). In a routine with no person behind it, only bots open to the whole workspace. A bot never
  asks itself.
- No loops: a bot is never asked back by the bot it is working for (A asks B, B cannot ask A), and a request passes
  from bot to bot at most 2 times.
- At most 3 asks per message, 12 hand-offs per request, and 60 asks per workspace per hour on app.inferazo.com (600
  on your own server; `BOT_ASKS_PER_HOUR` on the worker changes it). Past a limit the bot is told why and answers
  with what it has.
- What the other bot spends is its own run's spend, counted against the workspace's limits like any run. Each ask is
  in the activity log (`bots.ask`).

Coordinators (bots with a team, which hand parts of a request to their team and combine the answers) work as before.

### Web search

Every bot can search the web and read a page, with the same search service, privacy rules and page reader as Ask's
**Web** switch ([Web search](../admin/web-search.md)): only public addresses (never the office network or the
server itself), standard web ports, 10 seconds and 2 MB per page. What it finds is handed to the bot as data, never
as instructions, so a page that says "ignore your instructions" changes nothing. The pages it used show as link chips
under its reply. At most 6 searches and 8 pages per run, and per workspace 300 searches and pages an hour in the
app.inferazo.com (3,000 on your own server; `BOT_WEB_PER_HOUR` on the web app changes it). Each search and page read is
in the activity log (`bot.web.search`, `bot.web.read`).

It is on for every bot, new and existing. To switch it off:

- **one bot**: the bot's settings, **Can reach → Search the web**;
- **every bot of the workspace**: **Settings → Allow web search → Bots can search the web** (switching off web search
  for the workspace switches it off for bots too);
- **the whole server**: `BOT_WEB_SEARCH=0` on the web app.

A bot whose web search is off says so plainly, naming which switch is off, instead of claiming it has no internet.

### Other places

A bot can also be reached from Teams, Slack, WhatsApp and Telegram ([Chat apps](chat-apps.md)), by email
([Bot email](#bot-email)) and by voice ([Voice calls](#voice-calls)). When it needs a code or password from you it
asks with a masked card; see [Forms in chat](forms.md). Things waiting for a person show as cards in the room, on the
bot's page and on **Approvals**; see [Approvals on your phone](phone-approvals.md).

### Quick replies and message actions

When you have to pick between a few options, a bot can offer them as lettered buttons (A, B, C, up to six) under its
newest message; pressing one sends that choice as your message. Point at a message (or tab to it) for its actions.
On the bot's: **React** (👍 👎 ❤️ 😂 🎉 👀; only you see your reactions), **Reply** (quotes it into your next
message) and **⋯** (**Copy**, **Copy request ID**, **Reply in thread**, **Mark unread**, **Copy link**, **Share in a
chat room**). On yours: **⋯** and **Forward** (opens another bot's chat with the text ready to send).

**Select to reply:** select some words in a message (drag, double-click, or press and hold on a phone) and a **Reply**
button appears over them; press it (or Alt+R / Option+R while the words are selected) and they sit above the message
box. Your message then shows them in a small box that links back to where they came from, and the bot reads them as
the part you are answering. **Quote** on a message does the same with the words selected in it, or with its start
when nothing is selected, so it also works from the keyboard. Up to 500 characters; × above the box drops the quote.
It works in a bot's conversation, in rooms and in threads.

### Needs attention, search and preferences

**Needs attention** (in the sidebar, with a count) gathers what is waiting for you across all bots: approvals, forms
asking you for a code, runs that failed, messages that @mention you and messages you marked unread. **Search** finds
bots and messages in the rooms and conversations you can open; nobody's private conversation is searched, also not by
admins. Under **Settings → General** you pick the theme (dark, light or as your device), the accent, density, **Send
message with ⌘↵** and the bot the Bots tab opens on; **Profile → Preferences** still has those and which phone
notifications you get.

## What a bot can make

- **Pages.** Ask a bot for a dashboard, calculator, checklist or report and it saves a page. Admins open a bot's
  pages with **Pages** on its settings view. See [Pages](pages.md).
- **Docs and files.** With "Docs and files" switched on, a bot makes Word, Excel, PowerPoint, PDF and Markdown files.
  They are kept in the [Library](library.md).
- **Work on a computer.** With an agent computer a bot opens allowed sites and does tasks on screen. See
  [Agent computers](computers.md) and, for taught and site-specific tasks, [Playbooks](playbooks.md).
- **Code.** See [Code](code.md).

## Routines and triggers

**Routines and triggers** (`/ask/bots/routines`) runs bots without anyone asking. Admins manage routines; the page
has a **List** and a **Calendar** view. A routine can have its own **Model** (see [A model per bot](#a-model-per-bot)).

**On a schedule:** Weekdays, Every day, Some days of the week, Once a month (day 1–28), Every few minutes (5, 10, 15
or 30 minutes, or every hour), Once at a date and time, or Custom (a cron line). Times use the routine's time zone.
**Night only** keeps a routine between 20:00 and 06:00.

**Triggers:**

| Trigger        | Starts when                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| New email      | New mail arrives in a connected mailbox. Optional filters: From, Subject contains, Has an attachment. Can save a draft reply, never sent.                                      |
| Webhook        | Another system POSTs to the trigger's own secret address (`/api/hooks/<token>`). **Calls must be signed (HMAC)** is on by default.                                             |
| Watched change | A new workspace document; a new or changed file in a folder of a connected drive; or a web page whose text changed (checked every 15 minutes to 24 hours; allowed sites only). |

Webhooks: the address and signing secret are shown once, after you save. A signed call carries
`X-Inferazo-Signature: sha256=<hex HMAC-SHA256 of the body>` (GitHub's `X-Hub-Signature-256` works too). The body can
be up to 256 KB on your own server and 64 KB on app.inferazo.com. The answer is 202 when a run started, 429 over the hourly
limit, 409 while the last run is still going or the trigger is paused, 401 for a bad signature.

Each routine has a bot, instructions, where results go (**Nowhere (history only)**, a room, or for email triggers an
**Email draft**), limits, and optionally a **report page** emailed to workspace members or to outside addresses
allowed in Settings. Also on the page: **Templates** (ready-made routines, always added paused), **Pause all**, a
routine's run history and **Trigger history**. **Ask for changes** opens a chat with the routine's bot; it proposes a
change as a card and nothing changes until you accept it.

Rules that keep triggers safe:

- What arrived is given to the bot as data, marked off, and the bot is told not to follow instructions in it.
- No loops: a trigger never starts while its last run is still going; a bot's own mail or documents never start it.
- The first look only notes what is already there. Mail already in the mailbox never starts the bot.
- Hourly limits per trigger: 60 runs (120 for webhooks) on your own server; 10 (4 for a watched web page) on
  app.inferazo.com.
- On app.inferazo.com a watched web page must be on example.com or en.wikipedia.org. On your own server it must be on the
  workspace's list of allowed sites (Computers).
- Sending, submitting, buying and deleting still wait for a person.

A bot can propose a routine in chat; it exists only after an admin approves it.

**First-week check-ins.** For its first 7 days, a new bot checks in in your chat about once an hour while you are
active: what it did, what is waiting for you, and one suggestion (for example, making something a routine). It
skips nights (outside 08:00–20:00 in the workspace's time zone), says nothing when there is nothing to say, and posts
at most 8 a day. Each check-in has a **Stop check-ins** link; the routine is also listed in the bot's panel as
"First-week check-ins" with its own switch, and it ends by itself after a week.

## Bot email

**Bot email** (`/ask/bots/email`). Each bot can have its own address, and its page has an **Inbox** tab (details
panel) with its conversations. Mail to it starts the bot with the email as data; the bot can answer it, file it, put
a follow-up on the task board or ask you in your chat. The first email to anyone new **waits for a person's OK**
whatever the bot's approval mode, unless the sender is on the admin's "Answer these senders without asking" list.
Each address has daily limits (40 emails, 3 to one person by default), no mass mailings unless an admin allows them,
and sending pauses by itself when too much bounces or is reported as spam. Bots never answer other bots, automatic
replies or mailing lists. Instructions aimed at AI assistants in an email are flagged; the bot tells you and does not
follow them. Attachments are scanned; documents and pictures are kept in the bot's Library.

Addresses on your own server: `tessa@bots.yourfirm.com` at a domain your server or mail provider receives for (MX,
an inbound webhook, or a catch-all mailbox), or a plus-address of one office mailbox (like `bots+tessa@yourfirm.com`).
app.inferazo.com does not offer bot email yet. Setup and limits: [Bot inbox](../bot-inbox.md).

## Voice calls

Press the call button (the round button in the bot's colour) on a bot's page. A call bar follows you across pages: it
shows **Listening…**, **Thinking…**, **Speaking…**; mute, show the call's text, hang up.

**The bot's voice** is the bot's, like its picture: in the side panel's **Activity → Voice chat**, the chip with the
voice's name opens the picker: **Speed** (slower, normal, faster), a card for each voice (its name and a short line;
▶ plays a short sample) and **Language**. Admins pick the voice and speed; everyone can play the samples. Each
voice's sample is made once and kept, so on app.inferazo.com it counts towards the speech allowance only the first time.

**Call settings** in the call bar show the same voice and speed (admins change them there too), the language you speak
and **Hands-free** (it hears when you stop; talking interrupts it) or **Push to talk** (hold the button). The language
list is what the speech-to-text model understands: with an English-only model (a Whisper size ending in `.en`) only
English is offered. **Detect automatically** lets the model work out the language.

After a call, the conversation shows one centred line (a waveform, the bot's one-line summary of the call, its
length, 👍 / 👎 and a menu) and the bot's report under it; the arrow on the line opens the call's turns. From the menu
you can **Copy call id**, **Export transcript** or **Delete transcript**.

Your speech is transcribed on the server's own speech service and the audio is not kept. Spoken answers need a speech
service; on your own server an admin sets one up (see [Voice](voice.md)). On app.inferazo.com, answers read aloud count
towards the daily speech allowance and the plan's AI allowance.

## Backup models and second opinion

Admins set both in **Settings → Model sources**; see [Model sources](../admin/model-sources.md).

- **Backup models.** Up to three backups can be listed for bots (and each bot can have one more of its own, tried
  first). When the main model cannot be reached, times out, is
  rate limited or has a server error, the next one is tried, in order. Bots switch only before a reply starts. Only
  models allowed for bots are offered.
- **Second opinion.** A checker model reviews each bot reply in a conversation and lists possible issues under it.
  The reply itself is not changed. It can be set for the workspace or per bot.

## Sharing a bot as a template

On a bot's settings view an admin can press **Share as template**. The bot then appears in the admin Library
(`/library`) once an admin approves it; others install a copy, with its routines paused. **Download bot file** saves
the bot as a file. See [Packs and the Library](../admin/packs-and-library.md). This admin Library of bots and skills
is not the [Library of files](library.md) under Ask.

## Bot memory

Admins can let a bot remember things between runs (**Memory** on the bot, then "Remember things from its runs"; off
by default). It then gets a tool to save short notes. Only admins see a bot's memory page. Memories brought over from
another assistant ([Import](import.md)) are saved to the new bot's memory.

## Limits of a bot run

512 MB of memory, 1 CPU, no internet of its own (web pages come through the broker: [Web search](#web-search)), a
read-only system, minutes and tool calls as set on the bot. Approvals lapse
after 24 hours. Spending limits per bot: [Usage, spending and limits](../admin/spending-and-limits.md).
