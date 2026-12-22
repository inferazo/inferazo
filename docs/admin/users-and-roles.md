# Users and roles

For workspace owners and admins who decide who can use Inferazo and what they can change.

## Roles

| Role       | Can                                                                                                                                                                                                                                                                                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner**  | Everything an admin can, plus make someone an owner and change or remove other owners. The last owner cannot be demoted or removed.                                                                                                                                                                                                                                        |
| **Admin**  | Invite and remove people, change roles (not owners), every Settings page, model sources, connectors, bots and routines, approvals rules, the Library, usage and spending limits, the activity log and its export, backups, updates, the setup wizard and the acceptance report, API keys, SSO and SCIM.                                                                    |
| **Member** | Ask, Documents, Pages, Library, Scribe, Voice, Images, Code, talk to bots and approve what they asked bots to do, make their own bots (unless an admin set **Who can make bots** to **Admins only**; see [Bots](../guides/bots.md#members-own-bots)), their own profile, passkeys and memory. Members see the Status page without host details and their own use on Usage. |

Admin pages are listed under **Admin** in the sidebar and are hidden from members; their APIs answer members with
403 "Only workspace admins can do this".

## Inviting people (Admin → Users → Add a person)

1. Type the email address and pick **Member** or **Admin**. (Owners are made later, by an owner.)
2. **Send invitation.** The person gets an email "You're invited to (workspace name) on Inferazo" with a link to accept.
3. They sign in with the invited address and join.

An invitation expires after 48 hours; until then it is listed under **Waiting to join**, where you can cancel it. On your own server only invited addresses can join after the first owner;
anyone else sees "This server is invite-only. Ask your administrator." People who arrive through your
[single sign-on](sso.md) or [automatic user setup](scim.md) join without an invitation.

## Changing a role

Admin → Users, then change the role on the person's row. Owners are changed only by another owner. When SSO maps
groups to roles, a person's role follows their groups at each sign-in (owners are never changed by SSO).

## Groups

Inferazo has no groups of its own; they come from your identity provider. They are used for two things:

- **Roles.** The group mappings on the [Single sign-on](sso.md) page give a role from the groups in the sign-in
  token or the groups pushed by [automatic user setup (SCIM)](scim.md).
- **Sharing a bot.** A bot can be limited to selected people and groups; see [Bots](../guides/bots.md#sharing). Only
  groups pushed by SCIM can be picked there. Owners and admins can always use every bot.

## Removing someone (Admin → Users → Remove a person)

- Choose whether their chats are kept or deleted (kept by default).
- Their memories are always deleted.
- Documents they uploaded and their activity history stay.
- You cannot remove yourself, and the last owner cannot be removed.

Removing a person, or deactivating them through SCIM, ends their sessions at once.

## How people sign in

| Method         | Notes                                                                        |
| -------------- | ---------------------------------------------------------------------------- |
| Email link     | Works once, expires after 10 minutes.                                        |
| Passkey        | Fingerprint, face, device PIN or security key. See [Passkeys](passkeys.md).  |
| Single sign-on | Microsoft Entra ID, Okta or any OIDC provider. See [Single sign-on](sso.md). |

There are no passwords. A session lasts 7 days and is refreshed once a day while in use.

## Workspaces

On your own server there is one workspace, made by the first person to sign in. On app.inferazo.com anyone can make
a workspace (up to 3 per person).
