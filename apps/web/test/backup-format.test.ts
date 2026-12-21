import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type Entry,
  keyIdOf,
  newAdminKeyPair,
  publicFromPrivate,
  readBackup,
  readHeader,
  writeBackup,
} from "../lib/server/appliance/backup-format";

const dir = mkdtempSync(path.join(os.tmpdir(), "izb-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function* gen(entries: Entry[]) {
  for (const e of entries) yield e;
}

const ENTRIES: Entry[] = [
  { name: "tables/documents.json", data: Buffer.from(JSON.stringify([{ id: "d1", filename: "lease.pdf" }])) },
  { name: "files/documents/d1/original", data: Buffer.alloc(300_000, 7) },
  { name: "manifest.json", data: Buffer.from("{}") },
];

describe("encrypted backup format", () => {
  const k = newAdminKeyPair();
  const file = path.join(dir, "a.izb");

  it("round-trips every entry with the admins' private key", async () => {
    const w = await writeBackup(file, { tenantId: "t1", adminPublicKeyPem: k.publicKeyPem }, gen(ENTRIES));
    expect(w.bytes).toBeGreaterThan(300_000);
    const got: Entry[] = [];
    const h = await readBackup(file, k.privateKeyPem, (e) => {
      got.push(e);
    });
    expect(h.tenantId).toBe("t1");
    expect(h.keyId).toBe(k.keyId);
    expect(got.map((e) => e.name)).toEqual(ENTRIES.map((e) => e.name));
    expect(got[1]?.data.equals(ENTRIES[1]?.data as Buffer)).toBe(true);
  });

  it("the file holds no plaintext and the header names only the key id", async () => {
    const raw = readFileSync(file);
    expect(raw.includes(Buffer.from("lease.pdf"))).toBe(false);
    const { header } = await readHeader(file);
    expect(JSON.stringify(header)).not.toContain("PRIVATE");
  });

  it("another key cannot open it", async () => {
    const other = newAdminKeyPair();
    await expect(readBackup(file, other.privateKeyPem, () => {})).rejects.toThrow(/does not open|changed/);
  });

  it("a changed byte in the body or the header is detected", async () => {
    const raw = readFileSync(file);
    const body = Buffer.from(raw);
    const at = body.length - 100;
    body.writeUInt8(body.readUInt8(at) ^ 1, at);
    writeFileSync(path.join(dir, "b.izb"), body);
    await expect(readBackup(path.join(dir, "b.izb"), k.privateKeyPem, () => {})).rejects.toThrow();
    const head = Buffer.from(raw);
    // flip a character inside the header's createdAt (bound as additional data)
    const i = head.indexOf(Buffer.from('"createdAt":"')) + 14;
    head.writeUInt8(head.readUInt8(i) === 0x31 ? 0x32 : 0x31, i);
    writeFileSync(path.join(dir, "c.izb"), head);
    await expect(readBackup(path.join(dir, "c.izb"), k.privateKeyPem, () => {})).rejects.toThrow();
  });

  it("matches a private key to its public key id", () => {
    expect(keyIdOf(publicFromPrivate(k.privateKeyPem))).toBe(k.keyId);
  });
});
