# Automatic user setup (SCIM 2.0)

Your identity provider can add people to an Inferazo workspace, keep their names and roles up to date, and remove
them, using SCIM 2.0 (RFC 7643 and RFC 7644). Each workspace has its own endpoint and token. It works in on-prem
installs and in the hosted trial (where SCIM can only provision addresses at the domains your single sign-on
provider claims, so set up [single sign-on](sso.md) first).

## Turn it on

1. In Inferazo, open **Settings → Automatic user setup** (owners and admins only).
2. Select **Make a token**. Copy the **Tenant URL** (`https://<your Inferazo address>/scim/v2`) and the **Secret
   token** (it begins `izscim.`). The token is shown only once. Inferazo keeps only a hash of it.
3. Enter both in your identity provider (steps below).

Selecting **Make a new token** stops the old token at once. **Turn off** stops the token. People who were already set
up stay in the workspace.

## Roles from groups

Roles come from the same group → role mappings as single sign-on (**Settings → Single sign-on → Roles**). A pushed
group matches a mapping by its display name or its external id. If someone is in several mapped groups, they get the
highest role. If they are in none, they get the default role. If there are no mappings, roles are left as they are
(new people get the default role). SCIM never changes or removes an owner.

## What each action does

| Identity provider action                 | In Inferazo                                                                                                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Assign a person                          | The person joins the workspace. If no Inferazo account exists for the address, one is made.                                                                                          |
| Update attributes                        | The name, display name, emails and external id are updated.                                                                                                                          |
| Deactivate (`active: false`) or unassign | The membership is removed and the role is saved for reactivation. Their sessions are ended. If they belong to no other workspace, they cannot sign in by email link, SSO or passkey. |
| Reactivate                               | The membership comes back with the saved role, or with the role their groups give.                                                                                                   |
| Delete                                   | The person leaves the workspace and the SCIM record is removed. Their Inferazo account stays.                                                                                        |
| Push a group / change members            | Everyone affected gets their role worked out again.                                                                                                                                  |

People who were in the workspace before you turned SCIM on are matched by email address the first time the provider
looks them up (`filter=userName eq "..."`), so no duplicates are made. The workspace's only owner cannot be
deactivated through SCIM.

Every change appears in the activity log ("The identity provider deactivated a person", and similar entries).

## Microsoft Entra ID

1. In the Entra admin centre, open **Enterprise applications**. Open the app you made for single sign-on, or select
   **New application → Create your own application → Integrate any other application you don't find in the
   gallery (Non-gallery)**.
2. Open **Provisioning → Get started**, then set **Provisioning Mode** to **Automatic**.
3. Under **Admin Credentials**, set **Tenant URL** to the Tenant URL and **Secret Token** to the token. Select **Test
   Connection**, then **Save**.
4. Under **Mappings → Provision Microsoft Entra ID Users**, keep `userPrincipalName → userName` (or use `mail` if your
   UPNs are not email addresses), `Switch([IsSoftDeleted]...) → active`, `displayName`, `givenName → name.givenName`,
   `surname → name.familyName`, `mail → emails[type eq "work"].value` and `objectId → externalId`. You can remove
   attributes that Inferazo does not use (phone numbers, address, manager). Inferazo accepts them and ignores them.
5. Keep **Provision Microsoft Entra ID Groups** turned on if you want roles from groups.
6. Under **Users and groups**, assign the people and groups. Then set **Provisioning Status** to **On**.

Entra syncs about every 40 minutes. To push one person straight away, use **Provision on demand**.

## Okta

1. In the Okta Admin Console, open **Applications → Applications**. Open the app you made for single sign-on. A SCIM
   tab is offered on SAML or OIDC app-integration-wizard apps. On an OIDC app, go to **General → App Settings → Edit**
   and select **Enable SCIM provisioning**.
2. Open **Provisioning → Integration → Edit** and enter these settings:
   - **SCIM connector base URL**: the Tenant URL
   - **Unique identifier field for users**: `userName`
   - **Supported provisioning actions**: Push New Users, Push Profile Updates, Push Groups
   - **Authentication Mode**: HTTP Header, then paste the token as the **Bearer** value
     Select **Test Connector Configuration**, then **Save**.
3. Open **Provisioning → To App → Edit**. Turn on **Create Users**, **Update User Attributes** and **Deactivate
   Users**, then select **Save**.
4. Assign people and groups under **Assignments**. To push groups for roles, use the **Push Groups** tab.

## Other identity providers

Use the Tenant URL as the SCIM base URL and the token as an OAuth bearer token.

Supported:

- `/Users` and `/Groups`: GET (by id, `filter=<attribute> eq "<value>"` on `userName`, `externalId`, `id`,
  `emails.value`, `displayName`; `startIndex`, `count`), POST, PUT, PATCH (`add`, `replace` and `remove`, with or
  without a `path`), DELETE
- `excludedAttributes=members` and `attributes=` on groups
- `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`

Not supported: bulk, sorting, ETags, other filter operators.

## Security notes

- Each token belongs to one workspace. The tenant is encoded in the token, so a lookup never searches other
  workspaces, and the token cannot read another workspace's people.
- Only a sha256 hash of the token is stored. The comparison runs in constant time.
- Every SCIM table is under row-level security, like the rest of the workspace's data.

## Tests

`tests/integration/scim.test.ts` sends the requests that Microsoft's SCIM validator and Okta's SCIM tests send. It
covers token checks, discovery, user create/read/filter/PATCH/PUT/DELETE, deactivation signing the person out and
blocking sign-in, reactivation, matching existing members, paging, group → role changes, renaming and deleting groups,
replacing the token, and the trial's domain rule. `apps/web/test/scim-filter.test.ts` covers the filter parser.
