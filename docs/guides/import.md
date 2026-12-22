# Importing from ChatGPT, Claude and Grok

For admins who want to bring a custom GPT, a Claude project, saved memories or old conversations into Inferazo.

**Import** reads the data export of another assistant and turns it into a bot, the bot's memory, read-only chat
history and documents. You pick what comes over before anything is saved. The export is read on your Inferazo server
only: nothing in it is sent to any outside service or to a model.

## Where it is

- **New Bot** → **Import from ChatGPT, Claude or Grok** (under the name field).
- **Settings → Bot** → **Import from another AI assistant** → **Import**.

Only admins see it, even where members may make their own bots, because an import also brings in memories, chats
and documents for the workspace. Admins can turn it off for the workspace: **Settings → Import
from other assistants**.

## What each assistant gives you

| From     | What to upload or paste                                                                                                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT  | The export zip (Settings → Data controls → Export data) or just its `conversations.json`. Paste your custom instructions or a custom GPT's instructions, and saved memories, in the text boxes. |
| Claude   | The export zip (Settings → Privacy → Export data). It has conversations, projects (with their instructions and files) and memory.                                                               |
| Grok     | The export from accounts.x.ai (Download your data), or the conversations JSON from it. Paste custom instructions and memories.                                                                  |
| Grok Bot | Grok Bot has no export. Paste its instructions and what it remembers about you.                                                                                                                 |

ChatGPT's export has no custom instructions, custom GPTs or memories in it, so those are always pasted. xAI does not
publish its export format; Inferazo reads the conversation files it finds and says when it found none.

## How it maps

| In the other assistant                                 | In Inferazo                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Custom instructions, a custom GPT, or a Claude project | A new bot: its name and its instructions.                                                        |
| Saved memories (and a Claude project's memory)         | The new bot's memory. Memory needs a bot, and the workspace must allow memory.                   |
| Conversations you tick                                 | Your chats, read-only, marked "Imported from ChatGPT on" and the import date. Only you see them. |
| A Claude project's files                               | Documents in the space you pick, read and indexed like any upload.                               |

## Steps

1. Pick where it comes from, choose the file (or paste), and press **Read it**. Nothing is saved yet.
2. Check the preview:
   - Pick which bot to make (or **Don't make a bot**). Change its name and instructions if you like.
   - Read the instructions, then tick **I have read these instructions and they are what this bot should do**. Import stays off
     until you do.
   - Tick the memories, conversations and files to bring over (**All** / **None** for conversations).
   - Pick the space it goes into: one of your own spaces.
3. Press **Import**. When it is done, **Open** goes to the new bot.

If a bot with the same name exists, the new one gets the same name followed by "imported".

## Safety

Everything in an export is treated as untrusted text:

- Lines that look like attempts to steer a model ("ignore previous instructions", "you are now…") are pointed out in
  the preview, next to the instructions or file they are in.
- Memories that look like passwords or keys are left out, and the preview says how many.
- Imported chats are history only. You can read and copy them, but you can't continue them; start a new chat to ask.
  The bot's usual protections against instructions hidden in documents still apply to imported files.

## Limits

| What                      | Limit                                                  |
| ------------------------- | ------------------------------------------------------ |
| Upload                    | 100 MB (app.inferazo.com accepts up to 50 MB: see below) |
| Conversations read        | 2,000 per export; up to 500 imported at a time         |
| Messages per conversation | 1,000 (longer ones are cut, and the preview says so)   |
| Characters per message    | 20,000                                                 |
| Memories                  | 200                                                    |
| Files                     | 100, up to 1 MB of text each                           |
| Pasted text               | 60,000 characters; instructions up to 20,000           |

If the export zip is too large, unzip it and upload only `conversations.json` (and, for Claude, `projects.json` and
`memories.json` zipped together).

Each import is in the activity log ("Imported from another assistant").
