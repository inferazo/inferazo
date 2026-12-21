# Approving from a phone

For anyone who approves what bots do, and admins who want that to work away from a desk.

A bot stops before anything it must not do alone. You can decide from a phone in three ways: the **Approvals** page,
a notification that takes you there, or buttons in a chat app.

## The Approvals page

**Approvals** (`/approvals`) is built for a phone. It lists everything waiting on you: what the bot would do, who
asked, and two big buttons, **Approve** and **Say no**. Drafts (an email, a message, a calendar event) show their
fields with Send, Edit and Discard. [Secure forms](forms.md) show here too, so you can type a 2-step code from your
phone.

| You are           | You see                                                     |
| ----------------- | ----------------------------------------------------------- |
| An admin or owner | Every bot's waiting approvals, and waiting connector calls. |
| A member          | Approvals for the runs you started.                         |

Waiting approvals lapse after 24 hours. See [Approvals and rules](../admin/approvals.md).

## Install Inferazo on the phone

Inferazo is an installable web app. Installing puts an icon on the home screen and opens it full-screen.

- **iPhone or iPad:** open Inferazo in Safari, then Share → **Add to Home Screen**. Open it from that icon. On an
  iPhone, notifications only work from the installed app.
- **Android:** open Inferazo in Chrome and choose **Install app** or **Add to Home screen** from the browser menu.

The installed app has an **Approvals** shortcut (long-press the icon where the phone supports it). The app keeps only
its own shell on the phone (an offline page and icons). Workspace data is never stored there: pages and answers
always come from the server, so without a connection you see the offline page.

## Notifications

On the Approvals page, under **Phone notifications**, press **Turn on for this device** and allow notifications when
the phone asks. Each person turns this on per device. **On for this device · Turn off** stops it.

| A notification says                           | It opens      |
| --------------------------------------------- | ------------- |
| "1 approval waiting" or "3 approvals waiting" | Approvals     |
| "You were mentioned" or "2 new mentions"      | The chat room |

A notification never says what the action is, which bot it is, or who asked. It carries a count and nothing else. You
read the details after you open Inferazo and are signed in.

Good to know:

- The server looks for new approvals and @mentions about every 15 seconds.
- A waiting secure form alone does not send a notification yet.
- If the page says "Notifications are blocked for this site in the browser's settings", allow them there first.
- If it says "This browser can't get notifications", install the app first (iPhone), or check that the address is
  HTTPS.

### For the person who runs the server

| Topic              | Detail                                                                                                                                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keys               | There are no VAPID variables to set. The server makes its push key pair the first time it is needed and keeps it encrypted with `APP_SECRET`.                                                                                                                                                     |
| HTTPS              | Required. Browsers only allow the app and notifications on a secure address.                                                                                                                                                                                                                      |
| Outbound           | A notification is sent through the phone browser's own push service (Google, Apple, Mozilla or Microsoft), so the `web` service needs outbound HTTPS to it. Only the count goes there, encrypted for the device. A server with no way out sends no notifications; the Approvals page still works. |
| `PUSH_LOOP`        | `0` switches notifications off.                                                                                                                                                                                                                                                                   |
| `PUSH_INTERVAL_MS` | How often the server looks. Default `15000`.                                                                                                                                                                                                                                                      |
| Inferazo Cloud     | Sends only to the known browser push services.                                                                                                                                                                                                                                                    |

A device whose subscription has gone, or whose owner left the workspace, is removed.

## Passkey confirmation

Not available yet. An approval is decided with a tap by a signed-in person; there is no extra passkey prompt per
approval. What exists: you can sign in with a passkey, and admins can be required to use a passkey or SSO to sign in
at all. See [Passkeys](../admin/passkeys.md).

## Approving from a chat app

Approvals can also arrive as **Approve** and **Reject** buttons in Slack, Microsoft Teams, WhatsApp or Telegram. Only
the people an admin listed as approvers for that connection can press them. See [Chat apps](chat-apps.md).

## Related

- [Bots](bots.md): what a bot may do alone and what needs approval.
- [Computers](computers.md): "The bot needs you to finish signing in".
