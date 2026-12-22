# Site playbooks and "Teach a task"

For admins who want a bot to do a task on a website the same way every time.

Both need [Computers](computers.md). A **taught task** is a skill written from watching you do the task once. A **site
playbook** is a skill tied to one or more sites, with a check that proves it still works. Both are stored as
`SKILL.md` text and listed under **Skills and site playbooks** in **Settings → Bot's computer**. Only admins teach, write, save,
check and run them.

Bots load them as skills: a taught task or playbook saved for a bot is used by that bot, and one saved without a bot
by every bot. They are on by default; switch one off for a bot on its **Knowledge**. They are also listed on the
Skills page (**Ask → Bots → Skills**, under **Taught and site playbooks**). A playbook whose check is failing is
left out until it is fixed.

## Teach a task

1. Open a bot's page and press **Teach a task** (in the + menu of the bot's chat).
2. Fill in **What is the task called?** and **Start at**: an address on one of the sites the computer may open. Press
   **Start teaching**.
3. The bot's computer opens with you in control. Do the task. Each click, choice and form send shows under
   **Recorded steps**.
4. Under **Explain it**, type why you do things, what to check and what not to do, or press **Explain it aloud** to
   say it (written down by the server's speech-to-text).
5. Press **Finish and write the skill**. The computer closes and the model writes a draft from your steps and words.
6. Check the draft, change anything, and save it for that bot.

What you type into password, PIN, one-time code, card and secret fields is not recorded, and those fields are covered
in the step pictures. The screen recording is kept like any session's.

If the computer is busy with another task, stop that first. On app.inferazo.com you can teach on the demo portal
only.

## What a playbook stores

| Part                                                | Meaning                                                                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Title, description                                  | What it is for.                                                                                                              |
| Sites                                               | The domains it covers. A domain covers its subdomains; `*.example.com` covers only the subdomains.                           |
| Start address                                       | Where the bot begins.                                                                                                        |
| Inputs                                              | What the bot must be given (an invoice number, a name).                                                                      |
| Steps, quirks                                       | How to do it and what is odd about the site.                                                                                 |
| What to check, what not to do, when to stop and ask | Guard rails in plain words.                                                                                                  |
| Allowed actions                                     | `read_only` (the default: it never sends) or `approve_sends` (sends still wait for a person).                                |
| Status                                              | Draft, Verified with a date, or Broken.                                                                                      |
| Check                                               | A short script of read-only steps: open a page, expect some text or an element, type into a search box, select, click, wait. |

No passwords are stored in a playbook. Sign-ins come from the bot's [saved sign-ins](computers.md).

## How a bot uses one

- **By site.** On every step the bot's computer looks up the playbook for the site it is on and follows it.
- **Run.** In the skills list, **Run** asks for the inputs and starts a computer session at the start address.
  Approvals work as always.
- **When the screen does not match,** the bot stops and asks. On your own server the session waits for a person; on
  app.inferazo.com it stops and says why.
- A read-only playbook never sends: a send is refused, and a second try ends the run.
- On app.inferazo.com, skills run on the demo portal only.

## The check

Each playbook shows a badge: "Draft — not yet verified", "Verified" with the date, or "Broken: the site changed".

| When                   | What happens                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Check now** (admins) | Runs the check at once in a throwaway desktop.                                                                |
| Every week             | The server runs each playbook's check by itself. `PLAYBOOK_CHECK_LOOP=0` on the `web` service turns this off. |

The check desktop may open only the playbook's own sites. It has no saved sign-ins and uses no model. It cannot sign
in, submit or delete.

- **Pass:** Verified, with today's date.
- **Fail, and it was Verified:** it becomes Broken. Owners and admins get an email, and the activity log records it.
  Bots stop following it and ask a person instead of guessing.
- **Fail, and it was a draft:** it stays a draft and shows the reason.
- If the site is not on the allowed list, the check says so and the playbook is not marked Broken.
- If the computer is busy, the check is tried again an hour later.

## Writing your own

**Write a playbook** opens a template. Fill it in, save it, and press **Check now**. For an internal system, add its
site under **Sites the computer may open** first (and tick **Allow internal sites**). You cannot mark a playbook
Verified yourself; only a passing check does.

## Installing playbooks

Playbooks come with packs, installed by an admin on **Packs** (`/packs`). They are added for every bot and removed
when the pack is uninstalled. **Library → Site playbooks** (`/library`) lists what the workspace has, with its
status. See [Packs and the Library](../admin/packs-and-library.md).

| Pack                                  | Playbooks                                                                                                                                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Demo portal playbooks**             | Three for our made-up Northgate office portal: find an invoice, find a supplier's phone number, book a meeting room. Installs without a model test, because each playbook has its own check.              |
| Clinic, Law firm, Accounting practice | Read-only drafts for public pages (for example a company register search). They stay "Draft — not yet verified" until your own check passes, so add the site to the allowed list and press **Check now**. |

## Not available yet

- Installing a single playbook from the Library without its pack. The Library tab only lists them.
