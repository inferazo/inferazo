# Encryption

For workspace admins. **Settings → Encryption.**

Inferazo stores this workspace's chats, bot conversations, memory, documents, uploaded files, recordings and
screenshots, meeting and Scribe audio and transcripts, bot email and pages encrypted, with a key that belongs to this
workspace. People using the app see everything as before. How it works and what it does not cover:
[Encryption at rest](../security/encryption-at-rest.md).

## What the page shows

- **Status**: on or off, and whether content from before encryption was on is still waiting to be encrypted.
- **Key**: where the key that protects the workspace's data key is kept (this server's key store, Vault, or your
  own Vault), the data key's id and date.
- **Last rotated**: when the key-encryption key and the data key were last rotated.
- **A running job** (encrypting, rotating, decrypting): how far it has got. The app keeps working while it runs, and
  it carries on by itself after a restart.

## Encrypt existing data

Workspaces made before this version start with new content encrypted only after an admin turns it on.

1. Make a backup (Admin → Backups). On your own server, the page asks for a backup made in the last 24 hours, or
   for you to tick "I have a backup of this workspace".
2. Select **Encrypt existing data**. The worker encrypts what is already stored in the background.

On app.inferazo.com this happens by itself.

## Rotate keys

- **Rotate now** (key-encryption key): a new key wraps the data key. Takes a moment; nothing else changes.
- **Rotate data key now**: a new data key, then everything stored is re-encrypted with it in the background. The old
  key is destroyed at the end.

Both are recorded in the activity log.

## Use your own key

On your own server, and on the Team plan of app.inferazo.com, the key that protects the workspace's data key can be a
key in your own [HashiCorp Vault](https://developer.hashicorp.com/vault/docs/secrets/transit) or
[OpenBao](https://openbao.org/docs/secrets/transit/) (Transit secrets engine). Inferazo never stores it and never
sees it: it asks your Vault to unwrap the data key when it needs it, and keeps the result in memory for at most a
minute. Revoke the token and the workspace's content can't be read by the server any more.

In your Vault:

```bash
vault secrets enable transit                    # once
vault write -f transit/keys/inferazo-acme       # the key
vault policy write inferazo-acme - <<'POL'
path "transit/encrypt/inferazo-acme" { capabilities = ["update"] }
path "transit/decrypt/inferazo-acme" { capabilities = ["update"] }
path "transit/rewrap/inferazo-acme"  { capabilities = ["update"] }
POL
vault token create -policy=inferazo-acme -period=768h -orphan
```

Then **Use my own key**: the Vault address (https on app.inferazo.com), the mount (`transit`), the key name and the
token. Inferazo wraps and unwraps a test key first, and only then moves the data keys to your key. Renew the token
before its period ends (`vault token renew`), or the workspace stops working.

To rotate your key, rotate it in Vault (`vault write -f transit/keys/inferazo-acme/rotate`), then select **Rotate
now** so the data keys are re-wrapped under the new version. **Use the server's key instead** moves them back.

## Store unencrypted

Only when the person who runs the server has allowed it (`CONTENT_ENCRYPTION_ALLOW_DECRYPT=1`). Type DECRYPT to
confirm. Make a backup first.

## Deleting the workspace

When a workspace is deleted, its keys are destroyed, so its content in any older backup or copy can't be opened.
With your own key, also delete or disable the key in your Vault.
