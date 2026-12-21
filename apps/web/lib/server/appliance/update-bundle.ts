import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Signed update bundles (S.updates). A bundle file (*.izu.json) is
 *   { "manifest": {...}, "keyId": "<name of a key in the update-keys folder>", "signature": "<base64 Ed25519>" }
 * The signature covers canonical JSON of the manifest (keys sorted at every level, no spaces), so anyone can
 * re-check it with the public key and openssl (scripts/apply-update.sh does, before it installs anything).
 * Inferazo signs bundles offline; this server only ever holds public keys (infra/update-keys/*.pub).
 */
export interface BundleManifest {
  product: "inferazo-stack";
  version: string;
  released: string;
  notes: string;
  changes?: string[];
  /** Container images pinned by digest, e.g. { name: "web", ref: "ghcr.io/inferazo/web", digest: "sha256:..." } */
  images: { name: string; ref: string; digest: string }[];
  /** Re-test results on reference hardware, e.g. { suite: "legal", before: 91, after: 92 } */
  retest?: { suite: string; before?: number | null; after: number | null; note?: string }[];
  /** Lowest installed version this bundle upgrades from. */
  from?: string;
}

export interface SignedBundle {
  manifest: BundleManifest;
  keyId: string;
  signature: string;
}

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Compare dotted versions numerically (2026.12 < 2027.01 < 2027.01.1). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

const KEY_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function keysDir(): string {
  if (process.env.UPDATE_KEYS_DIR) return process.env.UPDATE_KEYS_DIR;
  for (const c of [path.resolve("infra/update-keys"), path.resolve("../../infra/update-keys")])
    if (existsSync(c)) return c;
  return path.resolve("infra/update-keys");
}

/** Ed25519 public keys trusted for updates: <keyId>.pub (PEM) in the keys folder. */
export function trustedKeys(dir = keysDir()): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith(".pub")) continue;
    const id = n.slice(0, -4);
    if (!KEY_NAME.test(id)) continue;
    const pem = readFileSync(path.join(dir, n), "utf8");
    try {
      if (createPublicKey(pem).asymmetricKeyType === "ed25519") out.set(id, pem);
    } catch {}
  }
  return out;
}

export type Verdict =
  | { ok: true; bundle: SignedBundle; digest: string }
  | { ok: false; reason: string; bundle?: SignedBundle; digest?: string };

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const VERSION = /^\d{4}\.\d{2}(\.\d+)?$/;

function shape(m: BundleManifest): string | null {
  if (m?.product !== "inferazo-stack") return "not an Inferazo Stack bundle";
  if (typeof m.version !== "string" || !VERSION.test(m.version)) return "bad version";
  if (typeof m.notes !== "string") return "no release notes";
  if (!Array.isArray(m.images) || m.images.length === 0) return "no images";
  for (const i of m.images) {
    if (!/^[a-z0-9-]{1,40}$/.test(i?.name ?? "")) return "bad image name";
    if (!/^[a-z0-9./:-]{1,200}$/.test(i?.ref ?? "") || i.ref.includes("@")) return "bad image reference";
    if (!DIGEST.test(i?.digest ?? "")) return `image ${i.name} is not pinned by sha256 digest`;
  }
  return null;
}

/** Check a bundle: format, a trusted key, the signature, and that it is newer than what is installed. */
export function verifyBundle(raw: string, installed: string | null, keys = trustedKeys()): Verdict {
  const digest = createHash("sha256").update(raw).digest("hex");
  let b: SignedBundle;
  try {
    b = JSON.parse(raw) as SignedBundle;
  } catch {
    return { ok: false, reason: "not JSON", digest };
  }
  if (!b || typeof b !== "object" || typeof b.signature !== "string" || typeof b.keyId !== "string") {
    return { ok: false, reason: "not signed", digest };
  }
  const bad = shape(b.manifest);
  if (bad) return { ok: false, reason: bad, digest };
  const pem = keys.get(b.keyId);
  if (!pem) return { ok: false, reason: `signed with an unknown key (${b.keyId.slice(0, 64)})`, bundle: b, digest };
  let good = false;
  try {
    good = verify(null, Buffer.from(canonical(b.manifest)), pem, Buffer.from(b.signature, "base64"));
  } catch {
    good = false;
  }
  if (!good)
    return {
      ok: false,
      reason: "signature does not match: the bundle was changed or not signed by Inferazo",
      bundle: b,
      digest,
    };
  if (installed && compareVersions(b.manifest.version, installed) <= 0) {
    return { ok: false, reason: `not newer than the installed ${installed}`, bundle: b, digest };
  }
  if (installed && b.manifest.from && compareVersions(installed, b.manifest.from) < 0) {
    return { ok: false, reason: `needs ${b.manifest.from} or later installed first`, bundle: b, digest };
  }
  return { ok: true, bundle: b, digest };
}
