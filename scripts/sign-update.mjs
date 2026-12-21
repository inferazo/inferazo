#!/usr/bin/env node
// Sign an update manifest offline: node scripts/sign-update.mjs <manifest.json> <key-id> <ed25519 private key PEM>
// Prints the signed bundle (*.izu.json). Canonical JSON = keys sorted at every level, no spaces (as the server checks).
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const canonical = (v) =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .filter((k) => v[k] !== undefined)
          .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
          .join(",")}}`
      : JSON.stringify(v);

const [manifestFile, keyId, keyFile] = process.argv.slice(2);
if (!manifestFile || !keyId || !keyFile) {
  console.error("usage: sign-update.mjs <manifest.json> <key-id> <private-key.pem>");
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
const signature = sign(null, Buffer.from(canonical(manifest)), createPrivateKey(readFileSync(keyFile))).toString(
  "base64",
);
process.stdout.write(`${JSON.stringify({ manifest, keyId, signature }, null, 2)}\n`);
