# Single sign-on (Microsoft Entra ID, Okta, any OIDC provider)

Settings → Single sign-on (`/settings/sso`), workspace owners and admins. Works the same on your own server and in
the hosted trial (the trial only refuses providers at private or local addresses, plain `http://`, and free-mail
domains such as gmail.com).

How it works: people whose email is at one of the workspace's domains choose **Sign in with SSO** on the sign-in
page, type their email, and are sent to your identity provider (OpenID Connect, authorization code flow with PKCE).
The ID token's signature, issuer and audience are checked; the email and groups come from it. Someone signing in
for the first time joins the workspace just in time, with the default role or the role their groups give. At every
later sign-in the role follows the groups again (owners are never changed by SSO). Every SSO sign-in, join and
group-driven role change is in the Activity log.

Built on `@better-auth/sso` (MIT). Its own provider-registration endpoints are switched off; only workspace admins
can set a provider, one per workspace, and each email domain can belong to one workspace only.

## The one redirect URI

Every workspace registers the same address at its identity provider:

```
<APP_URL>/api/auth/sso/callback
```

e.g. `https://app.inferazo.com/api/auth/sso/callback` for the hosted trial, or `https://ai.yourfirm.com/api/auth/sso/callback`
on your own server. The settings page shows it.

## Microsoft Entra ID

In the Microsoft Entra admin center (entra.microsoft.com):

1. **Identity → Applications → App registrations → New registration.**
   - Name: `Inferazo`.
   - Supported account types: _Accounts in this organizational directory only (Single tenant)_.
   - Redirect URI: platform **Web**, value `<APP_URL>/api/auth/sso/callback`.
   - Register.
2. On the app's **Overview**, copy the **Application (client) ID** and the **Directory (tenant) ID**. Your issuer
   URL is `https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0`.
3. **Certificates & secrets → Client secrets → New client secret.** Copy the secret's **Value** (not its Secret ID)
   at once; Entra shows it only now. Note the expiry date: sign-in stops when it expires, so put a reminder in the
   calendar to make a new one and paste it into Inferazo before then.
4. **Token configuration → Add optional claim → ID → email** (tick _Turn on the Microsoft Graph email permission_
   when asked). Without it, set _Email claim_ in Inferazo to `preferred_username` (the user's sign-in name, usually
   their email).
5. For roles from groups: **Token configuration → Add groups claim** → _Groups assigned to the application_ (or
   _Security groups_) → ID token: **Group ID**. Entra sends the groups' **object IDs**, so in Inferazo map each
   group's Object ID (from Entra → Groups) to Member or Admin. Keep it to groups assigned to the app: a person in
   more than 200 groups gets no groups claim at all (Entra's "overage" rule) and then gets the default role.
6. Optional, to limit who may sign in: **Enterprise applications → Inferazo → Properties → Assignment required? =
   Yes**, then add the people or groups under _Users and groups_.
7. In Inferazo, Settings → Single sign-on: paste the issuer URL, the client ID and the secret, add your email
   domains (e.g. `yourfirm.com`), **Save provider**, then **Test sign-in**. Then try the real thing in a private
   window: Sign in with SSO with an account at your domain.

API permissions: the default `User.Read` (Microsoft Graph, delegated) is enough; Inferazo asks for `openid email
profile`. No admin consent is needed unless your tenant requires it for all apps.

## Okta

In the Okta Admin Console:

1. **Applications → Applications → Create App Integration** → **OIDC - OpenID Connect** → **Web Application** → Next.
   - App integration name: `Inferazo`.
   - Grant type: **Authorization Code** (the default).
   - Sign-in redirect URIs: `<APP_URL>/api/auth/sso/callback`. Remove the example sign-out URI or leave it.
   - Assignments: _Limit access to selected groups_ (recommended) and pick the groups, or allow everyone.
   - Save.
2. On the app's **General** tab, copy the **Client ID** and the **Client secret** (Client authentication: _Client
   secret_; Inferazo always sends PKCE, so _Require PKCE_ may be on).
3. Issuer URL: your Okta org, `https://<your-org>.okta.com` (or `https://<your-org>.okta.com/oauth2/default` if you
   use the custom "default" authorization server).
4. For roles from groups:
   - Org authorization server (`https://<your-org>.okta.com`): the app's **Sign On** tab → _OpenID Connect ID
     Token_ → Edit → **Groups claim type: Filter**, **Groups claim filter: `groups` Matches regex `.*`** (or a
     narrower filter) → Save.
   - Custom authorization server (`.../oauth2/default`): **Security → API → Authorization Servers → default →
     Claims → Add Claim**: name `groups`, include in **ID Token**, Always, value type **Groups**, filter Matches
     regex `.*`.
   - In Inferazo, put `groups` in _Extra scopes_ and map group **names** (as Okta shows them) to Member or Admin.
5. In Inferazo, Settings → Single sign-on: issuer, client ID, secret, your email domains, extra scope `groups`,
   **Save provider**, **Test sign-in**, then a real sign-in in a private window.

## Any other OIDC provider

Keycloak, Authentik, Zitadel, Google Workspace, JumpCloud, Dex and others work the same way: create a confidential
web client with the redirect URI above and the authorization code flow, and paste its issuer (the URL whose
`/.well-known/openid-configuration` describes it), client ID and secret. Inferazo reads the configuration, checks
that it names the same issuer, and stores the endpoints. The groups claim name is set under _Roles_ (default
`groups`); add any scope the provider needs to send it under _Extra scopes_.

## Test sign-in

**Test sign-in** checks the saved provider without signing anyone in: the configuration can be read and names the
same issuer, the signing keys are published, and the client ID and secret are accepted (Inferazo sends the token
endpoint a made-up code: `invalid_grant` means the credentials were accepted, `invalid_client` means they were not).
The result is logged. The full round trip is one click on Sign in with SSO in a private window.

## Require SSO, and the break-glass owner

With **Require SSO** on, email sign-in links are refused for everyone in the workspace except one **break-glass
owner** (an owner you choose; by default the admin who turned it on), so someone can still get in if the identity
provider is down or misconfigured. The refusal applies when a link is asked for and again when one is used. Keep the
break-glass owner's mailbox outside the SSO provider if you can.

## Security notes

- The client secret is stored encrypted (AES-256-GCM with the install's `APP_SECRET`), never shown again, and replaced
  by typing a new one. Tokens returned by the provider are stored encrypted too.
- Each email domain signs in to one workspace. An SSO identity is linked to an existing Inferazo account with the same
  email only if that person belongs to no other workspace, so one workspace's provider can never take over someone
  in another.
- In the hosted trial the provider must be a public `https://` address (the same rule as other outbound connections).
- Removing the provider, or the person at the provider, stops new SSO sign-ins at once. Sessions already open last
  until they expire (up to 7 days) unless the person is removed under Users or deactivated through automatic user
  setup (SCIM), which ends them at once.

## Development and tests

`tests/integration/sso.test.ts` runs the real round trip against Dex (Apache-2.0) in the test stack
(`infra/docker-compose.test.yml`, config `infra/dex/config-test.yaml.tpl`): its mock connector signs in as
kilgore@kilgore.trout with groups `["authors"]`. Unit tests: `packages/auth/test/sso.test.ts` (groups → role),
`apps/web/test/sso-settings.test.ts` (domain and settings checks).
