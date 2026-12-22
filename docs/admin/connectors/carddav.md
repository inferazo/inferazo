# Contacts (CardDAV)

For workspace owners and admins who let bots and people look up and keep contacts in an address book on Nextcloud,
Fastmail, iCloud, Radicale, Baïkal or any other server that speaks CardDAV.

The CardDAV connector is Inferazo's own code (Apache-2.0). Your server talks to the contacts server directly with a
user name and an app password; nothing goes through a third party.

## What it can do

| Tool              | Kind   | What it does                                                              |
| ----------------- | ------ | ------------------------------------------------------------------------- |
| `search_contacts` | read   | Contacts whose name, email, organisation or phone contains the words.     |
| `get_contact`     | read   | One contact with all emails, phones, postal addresses and the note.       |
| `create_contact`  | change | A new contact: name, emails, phones, organisation, job title, note.       |
| `update_contact`  | change | Change the fields given; a list (emails, phones) replaces the whole list. |
| `delete_contact`  | change | Delete a contact.                                                         |

New contacts are saved as vCard 3.0, which every server reads. A change keeps the contact's own vCard version and every
field Inferazo doesn't edit (photos, birthdays, custom fields). Changes carry the contact's version (ETag), so a change
someone else made in the meantime is never overwritten.

## Make an app password

Use an app password, never the account's main password.

- **Nextcloud:** **Settings → Security → Devices & sessions → Create new app password**, name `Inferazo`.
- **Fastmail:** **Settings → Privacy & Security → Integrations → App passwords → New app password**, access **Contacts
  (CardDAV)**.
- **iCloud:** [appleid.apple.com](https://appleid.apple.com) → **Sign-In and Security → App-Specific Passwords**. The
  user name is the Apple ID email.
- **Radicale, Baïkal:** the user's own password.

## Find the address book address

Give the address book's own address. If you give the server's DAV address instead, Inferazo finds the account's
address books and uses the first one.

| Server    | Address book address                                                           |
| --------- | ------------------------------------------------------------------------------ |
| Nextcloud | `https://cloud.example.com/remote.php/dav/addressbooks/users/<user>/contacts/` |
| Fastmail  | `https://carddav.fastmail.com/dav/addressbooks/user/<email>/Default/`          |
| iCloud    | `https://contacts.icloud.com/` (the first address book is used)                |
| Radicale  | `https://radicale.example.com/<user>/<address book>/`                          |
| Baïkal    | `https://baikal.example.com/dav.php/addressbooks/<user>/default/`              |

In Nextcloud: **Contacts → Settings (bottom left) → … next to the address book → Copy link**.

## Connect it

**Apps → Connect an app → Business apps → Contacts (CardDAV)**:

| Field                | What to type                                                 |
| -------------------- | ------------------------------------------------------------ |
| Address book address | The address from above.                                      |
| User name            | The account's login name (the email on Fastmail and iCloud). |
| App password         | The app password. Stored encrypted, never shown again.       |

**Save and test** looks up one contact.

## Changes and approvals

New contacts connectors only read. To let bots and people add, change or delete contacts, switch on **Allow changes**
on the connector's page; then give each bot **read and act** under **Bots that may use it**. A bot's changes follow its
approval settings (see [Approvals](../approvals.md)): by default a person approves each one.

Under **Spaces that may use it** you can limit the address book to some spaces.

## On app.inferazo.com

Works on app.inferazo.com with an address book on a public `https` address; private and local addresses are refused.

## Troubleshooting

| Message                                | What to do                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `HTTP 401 … app password was refused`  | Check the user name and make a new app password.                                                         |
| `No addressbook found at this address` | Give the address book's own address (see the table above).                                               |
| `HTTP 412 … changed meanwhile`         | Someone changed the contact first: read it again, then change it.                                        |
| Search finds nothing on an old server  | Some servers ignore search filters; Inferazo then checks the words itself, among the first results only. |
