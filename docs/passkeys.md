# Passkeys

People can sign in with a passkey (WebAuthn) instead of an email link. A passkey can be a fingerprint, a face scan, a
device PIN or a security key. Only the public key is stored on the server. The private key stays on the device or
in the person's password manager.

## For everyone

- **Add a passkey:** open **Profile → Passkeys**, give it a name (for example, "Work laptop"), then select **Add a
  passkey**. Your device asks you to confirm.
- **Sign in:** on the sign-in page, select **Sign in with a passkey**. You do not need to type an email address.
- **Remove a passkey:** open **Profile → Passkeys** and select **Remove** next to it. You can no longer sign in with
  that passkey.

Adding and removing passkeys appear in the workspace's activity log. Each sign-in is logged with how it was done
(email link, passkey or single sign-on).

## For admins: passkey or SSO for admins

Turn this on at **Settings → Single sign-on → 5. Passkey or SSO for admins**. When it is on, owners and admins must
sign in with a passkey or single sign-on. Email links stop working for them. The break-glass owner (step 4 on the same
page) can still use an email link, so you cannot be locked out.

The page lists the admins who do not have a passkey yet. Ask them to add one before you turn the setting on. An admin
who does not have a passkey cannot turn the setting on, unless single sign-on is set up.

When **Require SSO** is on, passkeys are refused too, the same as email links. Only the break-glass owner can still
use them.

## Requirements

- Passkeys are tied to the host name in `APP_URL`, for example `app.inferazo.com` or `ai.yourfirm.example`.
- The address must use HTTPS. Browsers only allow passkeys on `localhost` without it.
- An address that is an IP (`http://10.0.0.5`) cannot hold passkeys. Give the server a host name.
- If you change the host name, passkeys made for the old one stop working. People have to add new ones.
- Nothing needs to be registered with an outside service. The trial and on-prem installs use the same code.

## Tests

`tests/integration/passkeys.test.ts` runs a real Chrome (via `playwright-core`) with a virtual WebAuthn
authenticator. It covers adding a passkey in the profile, signing in with it, the admin policy (no email links for
admins, the break-glass owner exempt, an admin without a passkey unable to lock themselves out), and removing the
passkey. Test servers listen on 127.0.0.1, so the browser uses `localhost` on the same port. CI uses the Google Chrome
that comes with the runner. Locally, Chrome must be installed.
