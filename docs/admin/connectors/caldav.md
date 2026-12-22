# Calendar (CalDAV)

For workspace owners and admins who let bots and people read and work on a calendar kept on Nextcloud, Fastmail,
iCloud, Radicale, Baïkal, SOGo or any other server that speaks CalDAV.

The CalDAV connector is Inferazo's own code (Apache-2.0). Your server talks to the calendar server directly with a user
name and an app password; nothing goes through a third party. Google and Microsoft 365 calendars have their own
connectors ([Apps](../connectors.md)).

## What it can do

| Tool           | Kind   | What it does                                                                         |
| -------------- | ------ | ------------------------------------------------------------------------------------ |
| `list_events`  | read   | Events between two times (default: the next 7 days), with title, times and place.    |
| `free_busy`    | read   | Busy periods in this calendar between two times. Events marked free are left out.    |
| `create_event` | change | A new event. Attendees listed may get an invitation from the calendar server.        |
| `update_event` | change | Change an event's title, times, place or description. Other fields stay as they are. |
| `delete_event` | change | Delete an event.                                                                     |

Times are read and written in UTC; an event stored with a time zone (`TZID`) is turned into UTC when read. All-day
events come back as dates (`2026-12-19`). A repeating event is listed once, as stored, and marked `recurring`; its
single dates are not worked out. `free_busy` reads only this calendar, not other people's.

Changes are safe against someone else's edit in the meantime: Inferazo sends the event's version (ETag) with every
change, and the server refuses it if the event changed since it was read.

## Make an app password

Use an app password, never the account's main password. A separate account that only has the shared calendar is best.

- **Nextcloud:** **Settings → Security → Devices & sessions → Create new app password**, name `Inferazo`. Copy it once.
- **Fastmail:** **Settings → Privacy & Security → Integrations → App passwords → New app password**, access **Calendars
  (CalDAV)**.
- **iCloud:** [appleid.apple.com](https://appleid.apple.com) → **Sign-In and Security → App-Specific Passwords**. The
  user name is the Apple ID email.
- **Radicale, Baïkal, SOGo:** the user's own password or the app password the server offers.

## Find the calendar address

Give the calendar's own address. If you give the server's DAV address instead, Inferazo finds the account's calendars
and uses the first one that holds events.

| Server    | Calendar address                                                        |
| --------- | ----------------------------------------------------------------------- |
| Nextcloud | `https://cloud.example.com/remote.php/dav/calendars/<user>/<calendar>/` |
| Fastmail  | `https://caldav.fastmail.com/dav/calendars/user/<email>/<calendar id>/` |
| iCloud    | `https://caldav.icloud.com/` (the first calendar is used)               |
| Radicale  | `https://radicale.example.com/<user>/<calendar>/`                       |
| Baïkal    | `https://baikal.example.com/dav.php/calendars/<user>/<calendar>/`       |

In Nextcloud: **Calendar → … next to the calendar → Copy private link**. The `<calendar>` part is the calendar's
short name (`personal` for the default one).

## Connect it

**Apps → Connect an app → Business apps → Calendar (CalDAV)**:

| Field            | What to type                                                          |
| ---------------- | --------------------------------------------------------------------- |
| Calendar address | The address from above. `https://` (or `http://` on your own server). |
| User name        | The account's login name (the email on Fastmail and iCloud).          |
| App password     | The app password. Stored encrypted, never shown again.                |

**Save and test** lists one event. Redirects are not followed: give the final address.

## Changes and approvals

New calendar connectors only read. To let bots and people create, change or delete events, switch on **Allow changes**
on the connector's page; then give each bot **read and act** under **Bots that may use it**. A bot's changes follow its
approval settings (see [Approvals](../approvals.md)): by default a person approves each one. Creating events also counts
against the daily limit of 50 events.

## Spaces

Under **Spaces that may use it** you can limit the calendar to some spaces. People in other spaces, and bots working in
them, don't see it.

## On app.inferazo.com

The connector works on app.inferazo.com with a calendar on a public `https` address. `http://` addresses and private or
local network addresses are refused, when you connect and again on every call.

## Troubleshooting

| Message                               | What to do                                                             |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `HTTP 401 … app password was refused` | Check the user name and make a new app password.                       |
| `No calendar found at this address`   | Give the calendar's own address (see the table above).                 |
| `HTTP 412 … changed meanwhile`        | Someone changed the event first: the bot reads it again and retries.   |
| `… it redirects elsewhere`            | Type the final address, with `https://` and the full path.             |
| `… private or local address`          | app.inferazo.com only: the calendar must be on a public `https` address. |
