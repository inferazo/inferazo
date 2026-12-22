# Automatic user setup (SCIM)

For workspace owners and admins who want the identity provider to add and remove people.

Your identity provider can add people to the workspace, keep their names and roles up to date, and remove them, with
SCIM 2.0. Each workspace has its own endpoint and token. On app.inferazo.com SCIM can only add addresses at the
domains your [single sign-on](sso.md) provider claims, so set up SSO first.

## Turn it on

1. **Admin → Settings → Automatic user setup.**
2. **Make a token.** Copy the **Tenant URL** (`<APP_URL>/scim/v2`) and the **Secret token** (it starts `izscim.`).
   It is shown once; Inferazo keeps only a hash.
3. Enter both in your identity provider.

**Make a new token** stops the old one at once. **Turn off** stops the token; people already set up stay.

## Roles

Roles come from the group mappings on the Single sign-on page. A pushed group matches by display name or external
id. Someone in several mapped groups gets the highest role; in none, the default role. SCIM never changes or removes
an owner, and the only owner cannot be deactivated.

## What each action does

| In the identity provider       | In Inferazo                                                                                                                             |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Assign a person                | They join. An account is made if there is none.                                                                                         |
| Update attributes              | Name, display name, emails and external id are updated.                                                                                 |
| Deactivate or unassign         | They leave; their role is saved for later. Their sessions end, and if they are in no other workspace they can no longer sign in at all. |
| Reactivate                     | They come back with the saved role, or the role their groups give.                                                                      |
| Delete                         | They leave and the SCIM record is removed. Their account stays.                                                                         |
| Push a group or change members | Everyone affected gets their role worked out again.                                                                                     |

People who were in the workspace before SCIM are matched by email, so no duplicates are made.

## Microsoft Entra ID

1. **Enterprise applications** → your Inferazo app (or a new non-gallery app) → **Provisioning → Get started**,
   mode **Automatic**.
2. **Admin Credentials:** Tenant URL and Secret Token, **Test Connection**, **Save**.
3. **Mappings → Users:** keep `userPrincipalName → userName` (or `mail` if UPNs are not emails), the `active` switch,
   `displayName`, given and family name, `mail → emails[type eq "work"].value`, `objectId → externalId`.
4. Keep group provisioning on for roles from groups. Assign people and groups, then set **Provisioning Status** to
   **On**. Entra syncs about every 40 minutes; **Provision on demand** pushes one person now.

## Okta

1. Open your Inferazo app. On an OIDC app, **General → App Settings → Edit → Enable SCIM provisioning**.
2. **Provisioning → Integration:** base URL = Tenant URL, unique identifier `userName`, actions Push New Users, Push
   Profile Updates, Push Groups, authentication **HTTP Header** with the token as Bearer. Test, Save.
3. **Provisioning → To App:** turn on Create Users, Update User Attributes, Deactivate Users.
4. Assign people and groups; use **Push Groups** for roles.

## Other providers

Use the Tenant URL as the SCIM base URL and the token as a bearer token. Supported: `/Users` and `/Groups` (GET with
`eq` filters on `userName`, `externalId`, `id`, `emails.value`, `displayName`, paging; POST, PUT, PATCH, DELETE),
`/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`. Not supported: bulk, sorting, ETags, other filter operators.

Every SCIM change appears in the activity log.
