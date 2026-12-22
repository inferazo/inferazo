# Single sign-on

For workspace owners and admins who want people to sign in with the office's identity provider.

**Admin → Settings → Single sign-on** (`/settings/sso`). Works with Microsoft Entra ID, Okta and any OpenID Connect
provider (Keycloak, Authentik, Zitadel, Google Workspace, JumpCloud, Dex and others). It works the same on your own
server and on app.inferazo.com; app.inferazo.com refuses providers at private addresses, plain `http://`, and free-mail
domains such as gmail.com.

## How it works

People whose email is at one of the workspace's domains press **Sign in with SSO**, type their email and are sent to
your provider. Inferazo checks the ID token's signature, issuer and audience and reads the email and groups from it.

- First sign-in: the person joins the workspace with the default role, or the role their groups give.
- Later sign-ins: the role follows the groups again. Owners are never changed by SSO.
- One provider per workspace; each email domain belongs to one workspace only.
- Every SSO sign-in, join and role change is in the activity log.

## Redirect URI

Register this at your provider:

```
<APP_URL>/api/auth/sso/callback
```

The settings page shows it.

## Microsoft Entra ID

1. **Identity → Applications → App registrations → New registration.** Name `Inferazo`, single tenant, redirect URI
   type **Web** with the address above.
2. From **Overview**, copy the Application (client) ID and the Directory (tenant) ID. Your issuer is
   `https://login.microsoftonline.com/<tenant ID>/v2.0`.
3. **Certificates & secrets → New client secret.** Copy the secret's **Value** at once. Note its expiry: sign-in
   stops when it expires, so paste a new one before then.
4. **Token configuration → Add optional claim → ID → email.** Without it, set _Email claim_ to `preferred_username`
   in Inferazo.
5. For roles from groups: **Token configuration → Add groups claim**, ID token, Group ID. Entra sends group object
   IDs, so map each group's Object ID in Inferazo. Keep to groups assigned to the app: someone in more than 200 groups
   gets no groups claim and the default role.
6. Optional: **Enterprise applications → Inferazo → Properties → Assignment required = Yes**, then assign people.

## Okta

1. **Applications → Create App Integration → OIDC → Web Application.** Grant type Authorization Code, sign-in
   redirect URI as above, assign the groups who may sign in.
2. Copy the Client ID and Client secret. Inferazo always sends PKCE, so _Require PKCE_ may be on.
3. Issuer: `https://<your-org>.okta.com` (or `…/oauth2/default` for the default custom authorization server).
4. For roles from groups: add a `groups` claim to the ID token (on the app's Sign On tab for the org server, or under
   Security → API → Authorization Servers for a custom one), put `groups` in _Extra scopes_ in Inferazo, and map group
   names.

## Any other OIDC provider

Create a confidential web client with the redirect URI and the authorization code flow, then paste the issuer (the
URL whose `/.well-known/openid-configuration` describes it), client ID and secret. The groups claim name is set under
_Roles_ (default `groups`).

## Save and test

1. Paste issuer, client ID and secret, add your email domains, map groups to **Member** or **Admin**, **Save
   provider**.
2. **Test sign-in** checks the provider without signing anyone in: its configuration names the same issuer, its keys
   are published, and the client ID and secret are accepted.
3. Then sign in for real in a private window.

## Require SSO and the break-glass owner

With **Require SSO** on, email links (and passkeys) are refused for everyone except one **break-glass owner** (by
default the admin who turned it on), so someone can still get in if the provider is down. Keep that person's mailbox
outside the SSO provider if you can.

**Passkey or SSO for admins** (step 5 on the page) makes owners and admins use a passkey or SSO instead of email
links; the break-glass owner is exempt. See [Passkeys](passkeys.md).

## Good to know

- The client secret is stored encrypted with the install's `APP_SECRET` and never shown again.
- An SSO identity is linked to an existing account with the same email only if that person is in no other workspace.
- Removing the provider stops new SSO sign-ins at once. Open sessions last until they expire (up to 7 days) unless
  you remove the person under Users or deactivate them through SCIM.
