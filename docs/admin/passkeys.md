# Passkeys

For everyone who signs in to Inferazo, and for admins who want admins to use passkeys.

A passkey signs you in with a fingerprint, face, device PIN or security key instead of an email link. The server
keeps only the public key; the private key stays on your device or in your password manager.

## For everyone

- **Add:** **Profile → Passkeys**, give it a name (for example "Work laptop"), **Add a passkey**, confirm on your
  device.
- **Sign in:** on the sign-in page, **Sign in with a passkey**. No email needed.
- **Remove:** **Profile → Passkeys → Remove**.

Adding and removing passkeys is in the activity log, and each sign-in records how it was done.

## For admins: passkey or SSO for admins

**Settings → Single sign-on → 5. Passkey or SSO for admins.** When on, owners and admins must sign in with a passkey
or SSO; email links stop working for them. The break-glass owner can still use an email link. The page lists admins
without a passkey; ask them to add one first. An admin without a passkey cannot turn this on unless SSO is set up.
When **Require SSO** is on, passkeys are refused too, except for the break-glass owner.

## Requirements

- Passkeys belong to the host name in `APP_URL` (for example `ai.yourfirm.example`).
- The address must be HTTPS (browsers allow passkeys without it only on `localhost`) and a name, not an IP address.
- Changing the host name makes existing passkeys stop working; people add new ones.
- Nothing is registered with an outside service.
