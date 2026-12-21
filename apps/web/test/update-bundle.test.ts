import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type BundleManifest,
  canonical,
  compareVersions,
  trustedKeys,
  verifyBundle,
} from "../lib/server/appliance/update-bundle";

const root = path.resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(path.join(os.tmpdir(), "izu-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A throwaway signing pair made for this test; only its public half is written to the keys folder.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keysDir = path.join(dir, "keys");
mkdirSync(keysDir);
writeFileSync(path.join(keysDir, "test-2027.pub"), publicKey.export({ type: "spki", format: "pem" }));
writeFileSync(path.join(dir, "signing.key"), privateKey.export({ type: "pkcs8", format: "pem" }));

const D = (c: string) => `sha256:${c.repeat(64)}`;
const manifest: BundleManifest = {
  product: "inferazo-stack",
  version: "2027.01",
  released: "2027-01-05",
  notes: "Newer chat app and parser; Café menus parse better.",
  changes: ["parser 1.4", "web 0.6"],
  images: [
    { name: "web", ref: "ghcr.io/inferazo/web", digest: D("a") },
    { name: "parser", ref: "ghcr.io/inferazo/parser", digest: D("b") },
  ],
  retest: [
    { suite: "legal", before: 91, after: 92 },
    { suite: "attacks refused", after: 5, note: "of 5" },
  ],
};
const signed = (m: unknown, keyId = "test-2027") =>
  JSON.stringify({
    manifest: m,
    keyId,
    signature: sign(null, Buffer.from(canonical(m)), privateKey).toString("base64"),
  });

describe("signed update bundles", () => {
  const keys = trustedKeys(keysDir);

  it("loads only Ed25519 public keys from the keys folder", () => {
    expect([...keys.keys()]).toEqual(["test-2027"]);
  });

  it("accepts a bundle signed by a trusted key and newer than the installed recipe", () => {
    const v = verifyBundle(signed(manifest), "2026.12", keys);
    expect(v.ok).toBe(true);
  });

  it("refuses a changed manifest, an unknown key, unsigned files and older versions", () => {
    const tampered = JSON.parse(signed(manifest));
    tampered.manifest.images[0].digest = D("c");
    expect(verifyBundle(JSON.stringify(tampered), "2026.12", keys)).toMatchObject({ ok: false, reason: /signature/ });
    expect(verifyBundle(signed(manifest, "someone-else"), "2026.12", keys)).toMatchObject({
      ok: false,
      reason: /unknown key/,
    });
    expect(verifyBundle(JSON.stringify({ manifest }), "2026.12", keys)).toMatchObject({
      ok: false,
      reason: /not signed/,
    });
    expect(verifyBundle(signed(manifest), "2027.01", keys)).toMatchObject({ ok: false, reason: /not newer/ });
    expect(verifyBundle("not json", null, keys)).toMatchObject({ ok: false });
  });

  it("refuses images that are not pinned by digest", () => {
    const m = { ...manifest, images: [{ name: "web", ref: "ghcr.io/inferazo/web:latest", digest: "latest" }] };
    expect(verifyBundle(signed(m), "2026.12", keys)).toMatchObject({ ok: false, reason: /pinned/ });
  });

  it("orders versions numerically", () => {
    expect(compareVersions("2026.12", "2027.01")).toBe(-1);
    expect(compareVersions("2027.01.1", "2027.01")).toBe(1);
    expect(compareVersions("2027.10", "2027.9")).toBe(1);
  });

  it("scripts/sign-update.mjs produces bundles the server accepts", () => {
    writeFileSync(path.join(dir, "m.json"), JSON.stringify(manifest));
    const out = execFileSync(
      process.execPath,
      [
        path.join(root, "scripts/sign-update.mjs"),
        path.join(dir, "m.json"),
        "test-2027",
        path.join(dir, "signing.key"),
      ],
      { encoding: "utf8" },
    );
    expect(verifyBundle(out, "2026.12", keys).ok).toBe(true);
  });

  // The host updater re-checks the signature with openssl (needs OpenSSL 3+, not macOS's LibreSSL).
  const openssl = ["/opt/homebrew/bin/openssl", "/usr/bin/openssl"].find((p) => {
    try {
      return existsSync(p) && /^OpenSSL [3-9]/.test(execFileSync(p, ["version"], { encoding: "utf8" }));
    } catch {
      return false;
    }
  });
  it.skipIf(!openssl)("scripts/apply-update.sh verifies, pins images by digest and reports back", () => {
    const inst = path.join(dir, "install");
    mkdirSync(path.join(inst, "infra/update-keys"), { recursive: true });
    mkdirSync(path.join(inst, "updates/approved"), { recursive: true });
    writeFileSync(
      path.join(inst, "infra/update-keys/test-2027.pub"),
      readFileSync(path.join(keysDir, "test-2027.pub")),
    );
    writeFileSync(path.join(inst, "infra/.env.onprem"), "");
    const fakeDocker = path.join(dir, "docker");
    writeFileSync(fakeDocker, `#!/bin/sh\necho "$@" >> "${path.join(dir, "docker.log")}"\n`);
    chmodSync(fakeDocker, 0o755);
    const approval = (m: unknown, sig?: string) => {
      const b = JSON.parse(signed(m));
      if (sig) b.signature = sig;
      return JSON.stringify({
        bundleId: "b".repeat(32),
        version: "2027.01",
        installAt: "2020-01-01T00:00:00Z",
        bundle: b,
      });
    };
    const env = {
      ...process.env,
      INFERAZO_DIR: inst,
      UPDATES_HOST_DIR: path.join(inst, "updates"),
      OPENSSL: openssl as string,
      DOCKER: fakeDocker,
    };
    // 1. A bad signature: refused on the host, nothing pulled.
    writeFileSync(
      path.join(inst, "updates/approved/2027.01.json"),
      approval(manifest, Buffer.alloc(64, 1).toString("base64")),
    );
    execFileSync("bash", [path.join(root, "scripts/apply-update.sh")], { env });
    let st = JSON.parse(readFileSync(path.join(inst, "updates/status/2027.01.json"), "utf8"));
    expect(st.state).toBe("failed");
    expect(existsSync(path.join(dir, "docker.log"))).toBe(false);
    // 2. A good one: images pinned by digest, compose pull + up, status installed.
    writeFileSync(path.join(inst, "updates/approved/2027.01.json"), approval(manifest));
    execFileSync("bash", [path.join(root, "scripts/apply-update.sh")], { env });
    st = JSON.parse(readFileSync(path.join(inst, "updates/status/2027.01.json"), "utf8"));
    expect(st.state).toBe("installed");
    expect(st.bundleId).toBe("b".repeat(32));
    const pins = readFileSync(path.join(inst, "infra/.env.images"), "utf8");
    expect(pins).toContain(`INFERAZO_IMAGE_WEB=ghcr.io/inferazo/web@${D("a")}`);
    expect(readFileSync(path.join(dir, "docker.log"), "utf8")).toMatch(/compose .*pull[\s\S]*compose .*up -d/);
  });
});
