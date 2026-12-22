# Contacts

For everyone in the workspace, and admins who approve imports and decide what bots may do with contacts.

**Contacts** (`/contacts`, under Workspace in the sidebar) is the list of the people and companies the office deals
with. It is for looking people up and keeping notes, not for marketing: there are no mailing lists and nothing is
sent from here. Each space has its own contacts.

## A contact

| Field   | Notes                                                                   |
| ------- | ----------------------------------------------------------------------- |
| Kind    | Person or company.                                                      |
| Name    | Up to 200 characters. Left empty, it is made from the email address.    |
| Email   | One contact per address. A second contact with the same one is refused. |
| Phone   | As you type it.                                                         |
| Company | Who they work for.                                                      |
| Tags    | Up to 20 short words, such as `client` or `supplier`.                   |
| Notes   | Plain text. Bots add dated lines here once a person approves.           |

Press **New contact**, or open one by its name to change it. Any member can add and change contacts. The person who
added a contact, owners and admins can delete it. Type in the search box to find someone by any part of the name,
address, company, phone or tags, or pick a tag.

## Timeline

An opened contact shows what the workspace already holds about its email address, newest first:

- task cards about this person (the card's **About** field),
- mail bots sent to them or received from them,
- your own chats that mention the address, and your own meetings they were in.

**Look in connected mailboxes** searches the connected mailboxes you are allowed to read for mail with this address. It is
looked up there and then, as you, and is not stored. You see only what you could already see; other people's chats
and meetings are never shown.

## Importing

1. Press **Import**.
2. Pick a CSV file (a heading line with Name or Email; exports from Google Contacts and Outlook work), or a connected
   mailbox to add the people who wrote to it recently. No-reply senders and your colleagues are left out.
3. You see the rows and any lines that were left out, and why.

Nothing is added yet: an owner or admin opens the import, can untick rows, and approves or turns it down. On approval
new addresses become contacts; for an address already in the list, empty fields are filled in and new tags added,
and nothing anyone typed is overwritten. After the decision the import keeps only how many were added and filled in.

## What bots may do

A bot reaches contacts only when an admin ticks **Contacts** in the bot's "Can reach" list (off for new bots).

- `contacts.find` looks people up at once.
- `contacts.update` adds a contact or changes one (name, phone, company, tags, a note). It **always waits for a
  person** in Approvals, where the card says exactly what would change.

Every change, delete and import is in the activity log with the fields that changed, never the notes.

## Hosted and own server

Contacts work the same on app.inferazo.com and on your own server.
