# Chat: ask your documents, the web and the model

For everyone in the workspace who asks questions in Inferazo.

**Ask** (`/ask`) is where you chat. It looks like Grok Bot: a dark sidebar on the left with **Chat** and one avatar
per bot, then (at the bottom) the sidebar toggle, **New Bot**, **Apps and tools** and your account menu. Compact, the
sidebar shows only the tiles; expanded (the toggle), it shows names, a search box and your chats grouped **Today /
Yesterday / Earlier**. **Apps and tools** (the grid icon) opens Scribe, Voice, Images, Create, Library, Data, Code,
Computers, the bots' rooms, routines, skills, bot email, chat apps and approvals, and the rest of the workspace (the
Bots pages have no tab bar of their own any more). Below 560px wide the sidebar stays compact.

**⌘K** (Ctrl+K) opens a search box over everything: your bots, your chats (when you type), actions (New Bot, New
chat, Chat room, Keyboard shortcuts, Connect apps, compact or expand the sidebar, Search everything) and settings
(each Settings section, and Appearance › Theme). Arrow keys move, Enter opens, Esc closes. Other keys: ⌘⌥N New
Bot, ⌘1–9 a bot, ⌥↑/⌥↓ the previous or next bot, ⌘B compact or expand the sidebar, ⌘⇧I the bot's panel (⌘K →
**Keyboard shortcuts** lists them).

**Settings** (your account menu at the bottom of the sidebar, or ⌘K → Settings) is a window with a list on the left: General
(theme, accent, density, **Send message with ⌘↵**, the bot the Bots tab opens on), Account, Usage, Bot (the chosen
bot's settings), Permissions, Vault, Bot's computer and, for admins, Workspace (links to the workspace's own pages).
**Accent** is the colour of your bubbles and the voice button in a bot's chat: **Bot colour** (the default: the bot's
avatar colour, a little darker; a white bot gives grey bubbles and a white button), Blue, Amber or Grey.

Under a long answer, the **⋯** menu has **Make a carousel from this** and **Make a short video from this**, which open
[Create](create.md) with the answer as the material (only where Create is available).

Every answer is told today's date and time in your browser's time zone, so "today" and "this week" mean what you
expect.

## Documents first: add files

**Documents** (`/documents`) is what Ask can search. Press **Upload files** and pick one or more:

- PDF, Word (`.docx`), plain text, Markdown, CSV;
- scans and photos (PNG, JPEG, TIFF, BMP, WebP): the text is recognised on the server.

Up to 25 MB each. Large scans take a few seconds a page. A file shows **Reading**, then **Searchable** (or **Could
not read**), with its pages and how it was read ("Text in the PDF", "Text recognition (scan)", "Word document",
"Plain text").

A document belongs to the [space](../admin/spaces.md) you upload it in. Everyone in that space can see it, search
it and get answers from it; people outside the space can't list it, find it, open it or get it cited, and neither can
bots of other spaces. Workspace admins follow the same rule as for everything else in a space: they see a team space's documents
only while working in it as a member (they can add themselves on the Spaces page, which is logged), and never those of
someone's private space.
To keep a file to a few people, upload it in a team or private space. Documents in **General** are for everyone in the
workspace. Someone in the space can also share one document into another space (read-only) from the Spaces page.
Folders and per-document permissions inside a space are not available yet. The uploader or an admin can delete a
document, which also removes it from the search index.

A file a bot receives by email goes into that bot's space, not General.

## Asking

Type a question (up to 4,000 characters) in the box at the bottom and press Enter or the arrow (Shift+Enter adds a
line). Pick how Ask answers from the **+** in the box (the choice shows only when an admin has turned on **Allow
general chat** in Settings); **Web search** and **Deep research** are there too when web search is set up. What you
picked shows as small chips in the box:

| Mode                    | What it does                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Documents** (default) | Answers only from the workspace's documents, with sources.                                                                            |
| **Documents first**     | From the documents when they cover it; otherwise a general answer, labelled "Nothing in your documents covers this. General answer:". |
| **General**             | Chats with the model; documents are not used. Answers are labelled "General answer, not from your documents".                         |

A change of mode applies from your next question. Answers stream in as they are written.

### Sources

Numbered chips such as **[1]** in the answer open the source: the file name, where in it, and the passage quoted. If
the documents don't cover the question, Ask says so ("That isn't in your workspace's documents…") instead of guessing;
when nothing matches at all, no model is called.

Ask reads the four best-matching passages for each question. For questions that need a whole long document, ask about
a part at a time.

### Your chats

Your chats are in the expanded sidebar; **Chat** at the top starts a new one. They are yours only. Rename or delete a
chat from its **⋯** menu; deleting removes its questions and answers for good. If an admin turns general chat off,
older General chats become read-only.

## Choosing the model, and undoing a turn

- **Model:** when more than one model is allowed for Ask, a short model chip (for example "Default" or "Qwen4") sits
  in the box beside the arrow. It opens a menu of the models your admin allows for Ask, and says where the answer is
  written. Under each answer, in small text, you see **Answered by** and the model's name.
- The small icons under an answer (shown when you point at it) are **Copy**, **Retry** and **⋯**.
- **Undo:** in the **Retry** menu of the last answer. It removes that question and answer (and any memories saved
  from that question) and puts the question back in the box so you can change it.
- **Retry with…:** in the same menu when there is more than one model. It undoes the turn and asks the same
  question again with the model you pick.
- **Backup model:** if the main model fails and your admin set a backup, the answer says "Answered by the backup
  model …".
- **Second opinion:** if your admin chose a checker model, a second model reviews each answer against your question
  and its sources. Under the answer you see "Second opinion (model): no issues found." or a list of possible
  issues. The answer itself is never changed.

Admins set backup models and the second opinion in [Model sources](../admin/model-sources.md).

## Web and Deep research

When an admin allows web search and a search service is set up, two switches appear:

- **Web:** the model writes 1 to 3 short search queries from your question, results that don't match them are left
  out, and the best 3 pages are read and answered from, with links. Labelled as an answer from web pages, not your
  documents. If nothing found matches, the answer says so instead of guessing.
- **Deep research:** plans up to 4 sub-questions, reads up to 8 pages and writes a report with sources. Takes up to
  about two and a half minutes; you see the steps and pages read.

While either is working, **Stop** ends it; nothing is saved.

On your own server, searches go through the office's own search service (SearXNG) to public search engines, without
your name or account. On Inferazo Cloud they go through Inferazo's own SearXNG the same way. Check the sources: web
pages can be wrong. Setup: [Web search](../admin/web-search.md).

An admin can also connect a hosted search service (for example Exa, Brave Search API or Tavily). Then your search
query goes to that company first: the short queries the model writes from your question (never your memories). Your documents are never sent. Ask looks the same either way; an admin can tell you which
search services are connected.

## Memory

Ask can remember short things about you between chats. It is off until you turn it on.

1. **Profile → Memory → Open** (`/profile/memory`).
2. Turn on **Remember things from my chats**.

After an answer, Ask may save up to three short facts from your message. Later answers can use up to five relevant
memories (a question that asks several things is matched part by part; "what do you know about me?" uses them all); the answer then shows **Used N memories**, which opens the list. On the Memory page you can edit, delete,
**Delete all**, add your own (up to 300 characters) or **Pause memory** (nothing is saved or used; nothing deleted).
Memories you already have are used even when the switch is off; pause or delete them to stop that. At most 300
memories are kept; after that the oldest are dropped.

Only you see your memories: not your admin, not other people. Passwords, codes, keys and card numbers are never kept.
An admin can switch memory off for the whole workspace ("Allow memory"); what is saved then stays until you delete it.

## From an answer to a page

In an answer's **⋯** menu: **Publish as a page** saves it as a report page; **Build a page from this** asks what kind
of page and builds one. See [Pages](pages.md).

## Where answers are written

On your own server, by the office's model on the server, unless your admin chose OpenRouter for Ask in Model
sources (the line above the chat says so). On Inferazo Cloud, your documents are searched on Inferazo's server and
answers are written by an open model through OpenRouter's zero-data-retention providers (they agree not to store or
train on it). Don't use real client data in the trial. See
[What leaves the server](../security/what-leaves-the-server.md).
