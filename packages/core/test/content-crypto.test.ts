import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  KeyMissError,
  type Keyring,
  LocalStorage,
  matchesAllWords,
  openField,
  openFileBytes,
  registerKeyringLoader,
  runWithKeyring,
  sealField,
  sealFileBytes,
  searchQuery,
  searchVector,
  snippetFor,
  storedPlain,
} from "../src";

function ring(tenantId: string, ids = ["kaaaa1111"], enabled = true): Keyring {
  const keys = new Map(ids.map((id) => [id, randomBytes(32)]));
  const id = ids[ids.length - 1]!;
  return { tenantId, enabled, active: { id, key: keys.get(id)! }, keys };
}

describe("sealed fields", () => {
  const a = ring("tenant-a");
  it("round-trips text, with a fresh nonce each time", () => {
    const s1 = sealField(a, "messages.content", "Patient: Jane Doe, dose 5 mg");
    const s2 = sealField(a, "messages.content", "Patient: Jane Doe, dose 5 mg");
    expect(s1).toMatch(/^e1:kaaaa1111:/);
    expect(s1).not.toBe(s2);
    expect(s1).not.toContain("Jane");
    expect(openField(a, "messages.content", s1)).toBe("Patient: Jane Doe, dose 5 mg");
  });

  it("leaves the empty string and values stored before encryption as they are", () => {
    expect(sealField(a, "messages.content", "")).toBe("");
    expect(openField(a, "messages.content", "written in 2025")).toBe("written in 2025");
    expect(sealField({ ...a, enabled: false }, "messages.content", "x")).toBe("x");
    expect(sealField(null, "messages.content", "x")).toBe("x");
  });

  it("another workspace can't open it, even with the same key id (associated data)", () => {
    const s = sealField(a, "messages.content", "secret");
    const b = ring("tenant-b", ["kbbbb2222"]);
    expect(() => openField(b, "messages.content", s)).toThrow(KeyMissError);
    // Even holding the very same key bytes under its own tenant id, the additional data does not match.
    const stolen: Keyring = { ...a, tenantId: "tenant-b" };
    expect(() => openField(stolen, "messages.content", s)).toThrow(/another workspace or place/);
  });

  it("a value moved to another column does not open", () => {
    const s = sealField(a, "memories.text", "likes tea");
    expect(() => openField(a, "messages.content", s)).toThrow(/did not decrypt/);
  });

  it("a changed byte is refused", () => {
    const s = sealField(a, "messages.content", "secret");
    const raw = Buffer.from(s.split(":")[2]!, "base64url");
    raw[14] = raw[14]! ^ 1;
    expect(() => openField(a, "messages.content", `e1:kaaaa1111:${raw.toString("base64url")}`)).toThrow();
  });

  it("reads values under an older key while a new one is active", () => {
    const old = ring("tenant-a", ["kold0001"]);
    const s = sealField(old, "messages.content", "before rotation");
    const both: Keyring = { ...old, keys: new Map([...old.keys, ["knew0002", randomBytes(32)]]) };
    both.active = { id: "knew0002", key: both.keys.get("knew0002")! };
    expect(openField(both, "messages.content", s)).toBe("before rotation");
    expect(sealField(both, "messages.content", "after")).toMatch(/^e1:knew0002:/);
  });
});

describe("sealed files", () => {
  const a = ring("tenant-a");
  it("round-trip in memory, bound to the storage key", () => {
    const data = randomBytes(9 * 1024 * 1024 + 17); // three frames
    const sealed = sealFileBytes(a, "tenants/tenant-a/documents/d1/original", data);
    expect(Buffer.from(sealed.subarray(0, 4)).toString()).toBe("IZE1");
    expect(openFileBytes(a, "tenants/tenant-a/documents/d1/original", sealed).equals(data)).toBe(true);
    expect(() => openFileBytes(a, "tenants/tenant-a/documents/d2/original", sealed)).toThrow(/did not decrypt/);
    expect(() =>
      openFileBytes({ ...a, tenantId: "tenant-b" }, "tenants/tenant-a/documents/d1/original", sealed),
    ).toThrow();
  });
});

describe("LocalStorage with a workspace that encrypts", () => {
  let dir: string;
  let st: LocalStorage;
  const a = ring("tenant-a");
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "iz-enc-st-"));
    st = new LocalStorage(dir);
    registerKeyringLoader(async (t) => (t === "tenant-a" ? a : null));
  });
  afterAll(async () => {
    registerKeyringLoader(async () => null);
    await rm(dir, { recursive: true, force: true });
  });

  it("put/get/size/blob/stream decrypt; the disk holds ciphertext", async () => {
    const key = "tenants/tenant-a/scribe/n1/audio";
    const data = Buffer.from("RIFF....a recording of a consultation");
    await st.put("tenant-a", key, data);
    const onDisk = await readFile(path.join(dir, key));
    expect(onDisk.includes(Buffer.from("consultation"))).toBe(false);
    expect((await st.get("tenant-a", key)).equals(data)).toBe(true);
    expect(await st.size("tenant-a", key)).toBe(data.length);
    expect(Buffer.from(await (await st.blob("tenant-a", key, "audio/wav")).arrayBuffer()).equals(data)).toBe(true);
    const parts: Buffer[] = [];
    for await (const c of st.stream("tenant-a", key)) parts.push(c);
    expect(Buffer.concat(parts).equals(data)).toBe(true);
    expect(await st.sealedKeyId("tenant-a", key)).toBe(a.active!.id);
  });

  it("append adds frames to an encrypted file (a chunked upload joined part by part)", async () => {
    const key = "tenants/tenant-a/uploads/u1/joined";
    const parts = [randomBytes(1000), randomBytes(5 * 1024 * 1024), randomBytes(3)];
    for (const p of parts) await st.append("tenant-a", key, p);
    expect((await st.get("tenant-a", key)).equals(Buffer.concat(parts))).toBe(true);
    expect(await st.size("tenant-a", key)).toBe(1000 + 5 * 1024 * 1024 + 3);
  });

  it("files written before encryption still read, and files opened by path stay plain", async () => {
    const plain = new LocalStorage(dir);
    const key = "tenants/tenant-b/documents/d/original";
    await plain.put("tenant-b", key, Buffer.from("old file"));
    expect((await plain.get("tenant-b", key)).toString()).toBe("old file");
    const sqlite = "tenants/tenant-a/data/s1/data.sqlite";
    expect(storedPlain(sqlite)).toBe(true);
    await st.put("tenant-a", sqlite, Buffer.from("SQLite format 3"));
    expect((await readFile(path.join(dir, sqlite))).toString()).toBe("SQLite format 3");
  });

  it("list() names every file with its time", async () => {
    const l = await st.list("tenant-a");
    expect(l.map((x) => x.key)).toContain("tenants/tenant-a/scribe/n1/audio");
  });

  it("uses the transaction's keyring when it is the same workspace", async () => {
    const other = ring("tenant-a", ["kother01"]);
    await runWithKeyring(other, () => st.put("tenant-a", "tenants/tenant-a/x/1/file", Buffer.from("y")));
    expect(await st.sealedKeyId("tenant-a", "tenants/tenant-a/x/1/file")).toBe("kother01");
  });
});

describe("blind search index", () => {
  const a = ring("tenant-a");
  it("matches word prefixes without the words in the index or the query", () => {
    const v = searchVector(a, "Invoices for ACME are overdue");
    expect(v).not.toMatch(/invoi|acme/i);
    const q = searchQuery(a, "invoi acme")!;
    expect(q).not.toMatch(/invoi|acme/i);
    const toks = new Set(v.split(" "));
    const group = q
      .split(" | ")
      .find((g) => g.includes("h"))!
      .replace(/[()]/g, "")
      .split(" & ");
    expect(group.every((t) => toks.has(t))).toBe(true);
  });

  it("is plain words when the workspace doesn't encrypt", () => {
    expect(searchVector(null, "Hello there")).toContain("'hello'");
    expect(searchQuery(null, "hel")).toBe("('hel')");
  });

  it("the app-side check and snippet", () => {
    expect(matchesAllWords("The invoices are late", "invoi late")).toBe(true);
    expect(matchesAllWords("The invoices are late", "invoi early")).toBe(false);
    expect(snippetFor("one two three invoices four", "invoi")).toContain("⟦invoices⟧");
  });
});
