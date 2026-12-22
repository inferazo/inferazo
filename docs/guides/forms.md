# Secure forms in a conversation

For anyone a bot asks for a code, a password or a number, and admins who want to know where that value goes.

Sometimes a bot needs something it must not see or keep: a 2-step code, a one-off password, a PIN, an account,
policy or ID number. Instead of asking you to type it in the chat, it shows a **secure form**. Never type such a
value into the chat itself: chat messages are read by the model and kept.

Every bot can ask with a form (the tool is `form.request`). Nothing needs switching on. It works the same on your own
server and on app.inferazo.com.

## What you see

A card headed **Secure form ·** and the bot's one-line title, for example "Sign in to the tax portal". It has up to
six fields. Each has a label and may say why the bot needs it.

| Field kind | How it behaves                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------- |
| Text       | Plain text.                                                                                        |
| Secret     | Hidden as you type. **Show** reveals it to you.                                                    |
| Code       | Hidden as you type; 3 to 20 letters and digits. Your phone may offer the code from a text message. |
| Number     | Digits only.                                                                                       |
| Choice     | Pick one of the bot's options.                                                                     |

Each value may be up to 500 characters. Press **Send securely**, or **Not now** to tell the bot no.

## Where the card appears

| Place                                                                     | Notes                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| In the conversation                                                       | Under the bot's message, in a room or on the bot's own page.             |
| **Approvals** (`/approvals`)                                              | Listed as "Secure form", so it works from a [phone](phone-approvals.md). |
| The bot's chat, "I need you for a moment" (and Settings → Bot's computer) | When a bot's [computer](computers.md) reaches a 2-step code page.        |

Secure forms are not shown in [chat apps](chat-apps.md).

## Who may fill it

| Form from                | Who                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| A bot's run              | The person who asked the bot, or an admin. For a routine nobody started by hand, an admin. |
| A computer's 2-step code | An admin.                                                                                  |

Others see the card but not the fields: "Only the person who asked the bot, or an admin, can fill this."

## Where the value goes

**A bot's form.** The card says: "What you type goes straight to the bot's next step and is wiped within 10 minutes.
No model sees it, and it is not kept in the conversation or any log." In detail:

- The value is sent to the server once and stored encrypted, tied to your workspace and that one form. Nothing in
  Inferazo can show it again, to you or anyone else.
- The bot is told only that the form was filled, and a placeholder for each field, such as `{{form:code}}`. The model
  never receives the value.
- When the bot uses a placeholder in its next action, the server puts the real value in at the last moment, just
  before the action goes to the app or site it is for. That app or site does receive it; that is the point.
- The step log, the approval card and the saved conversation keep the placeholder. The value is kept out of the
  connector call log. If the app's answer repeats the value, it is replaced with "[form value]" before the bot sees
  it.
- An action that carries a form value is never held for approval, because a held action would have to keep the
  value. It is refused instead.
- The activity log records only that a form was filled and how many fields it had.

**A computer's 2-step code.** The card says: "The code is typed into the sign-in page for the bot, with the screen
recording paused. It is not kept or shown to anyone, and no model sees it." The form's record only says it was used.
You can still **Take over** and type the code on the screen yourself.

## Expiry

| Rule                | Time                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------- |
| A form nobody fills | Lapses after 1 hour. The card shows "Lapsed: nobody filled it in time" and the bot is told. |
| A filled value      | Works once. Anything unused is wiped 10 minutes after you filled the form.                  |

If the bot was too slow and the value is gone, it has to ask again with a new form.

## Limits and what is not available yet

- Up to 6 fields a form, 10 options in a choice.
- A waiting form does not send a phone notification of its own yet. Open **Approvals** to see it.
- Filling a form from Slack, Teams, WhatsApp or Telegram is not available yet.
- A form cannot collect a file.

## Related

- [Bots](bots.md) and [Approvals and rules](../admin/approvals.md).
- [Pages](pages.md): a form on a built page is a layout only and sends nothing.
