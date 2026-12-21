# Spaces

For workspace owners and admins who want to keep teams' work apart, and for anyone who wants a private area of their own.

A space is a separate area inside your workspace, such as "General", "Finance team" or "Private". Bots, rooms and
direct conversations with bots, Ask chats, documents, memory, routines, pages, docs and computers each belong to one
space. People see a space's things only while they work in it, and only if they are its members. Nothing crosses
from one space to another unless someone shares it.

Also in a space: task cards and contacts (and contact imports), Vault items (logins, payment cards, API keys, secrets,
contacts and backup notes for bots), Data tab connections and uploaded files with their saved questions (a scheduled question's page lands
in the same space), and the hand-offs between bots of a team. Workspace-wide, the same in every space: members and
roles, apps and connectors, model sources, spending limits, approval rules, skills and the Library, Scribe notes,
Create, media, invoices, coding projects, remote access, the activity log and each person's own settings.

## The spaces you start with

Every workspace has a **General** space. Everyone in the workspace is in it, it cannot be renamed or archived, and
everything made before spaces existed is in it. A workspace that never makes another space works as it always did.

## Switching space

The switcher is at the top of the sidebar. It lists the spaces you belong to; pick one and every page (Ask,
Documents, Bots, Rooms, Pages, Routines, Computers, Memory) shows that space's things only. The choice is remembered
in your browser. What you make goes into the space you are in.

## Making a space (Admin → Spaces)

- **Team space.** Owners and admins make these. Give it a name, pick its first members. Team space names are unique in
  a workspace.
- **Private space.** Anyone can make one for themselves. Workspace admins cannot open, rename or archive someone
  else's private space.

## Members and roles

Each space has its own members, each with a role:

| Role        | Can                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| **Manager** | Everything a member can, plus rename the space, archive it, add and remove members and change their role.    |
| **Member**  | See and use everything in the space, make new things in it, share an item into another space they belong to. |

Workspace owners and admins can manage every team space. A space always keeps at least one manager. People can leave
a team space themselves; nobody leaves General. Someone removed from the workspace is removed from all its spaces.

## Sharing one item into another space

On the Spaces page, **Share an item** takes a bot, document, doc, page, routine or computer from the space you are in
and shows it in another space you belong to. People there can see and use it but cannot change or delete it. Its own
space's members, a member of the receiving space or a workspace admin can stop sharing it at any time. Rooms, chats
and memory are never shared.

## Archiving

Archiving a space hides it from the switcher and stops its API keys. Nothing is deleted; an admin or one of its
managers can bring it back from the Spaces page.

## What else follows the space

- **Search and Ask.** Answers use only the documents and docs of the space you are in, plus items shared into it.
- **Bots.** A bot works in its own space: its runs, the memory it saves, the pages and docs it makes and the routines
  it sets up all stay there, and its tools cannot read another space's documents.
- **API keys.** A key works in the space it was made in. Keys made before spaces work in General.
- **Backups.** A workspace backup holds every space.
- **The activity log.** Making, changing and archiving spaces, member changes and shares are all logged.

## How it is enforced

In the database, not only on the screen: every row of the kinds listed above carries its space, and Postgres row-level
security refuses to read or change a row from another space, on top of the rule that keeps workspaces apart. The
technical notes are in the [operator's admin notes](../admin.md).
