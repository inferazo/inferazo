# Update signing keys (public only)

Each `<key-id>.pub` here is an Ed25519 **public** key (PEM, `-----BEGIN PUBLIC KEY-----`) whose signatures this
server accepts on update bundles (`*.izu.json`). Private keys never live in this repository or on customer servers:
Inferazo signs bundles offline. No production key is published yet; add it here when the first signed bundle ships.

Make a key pair (offline machine) and sign a bundle:

```bash
openssl genpkey -algorithm ed25519 -out inferazo-2027.key           # keep offline
openssl pkey -in inferazo-2027.key -pubout -out infra/update-keys/inferazo-2027.pub
node scripts/sign-update.mjs manifest.json inferazo-2027 inferazo-2027.key > stack-2027.01.izu.json
```
