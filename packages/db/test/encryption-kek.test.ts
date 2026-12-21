import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalKek, masterKey, VaultTransitKek } from "../src/encryption/kek";

describe("local key-encryption key (master key + workspace key file)", () => {
  let dir: string;
  const master = randomBytes(32);
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "iz-kek-"));
  });
  afterAll(async () => rm(dir, { recursive: true, force: true }));

  it("wraps and unwraps a data key; the key file holds no data key", async () => {
    const k = new LocalKek(master, dir);
    const dek = randomBytes(32);
    const w = await k.wrap("t1", "kabc123", dek);
    expect(w.ref).toBe("local:v1");
    expect((await k.unwrap("t1", "kabc123", w.wrapped, w.ref)).equals(dek)).toBe(true);
    const file = await readFile(path.join(dir, "t1.json"), "utf8");
    expect(file).not.toContain(dek.toString("base64"));
  });

  it("is bound to the workspace and the key id", async () => {
    const k = new LocalKek(master, dir);
    const w = await k.wrap("t1", "kabc123", randomBytes(32));
    await expect(k.unwrap("t1", "kother", w.wrapped, w.ref)).rejects.toThrow(/did not unwrap/);
    await k.wrap("t2", "kabc123", randomBytes(32));
    await expect(k.unwrap("t2", "kabc123", w.wrapped, w.ref)).rejects.toThrow(/did not unwrap/);
  });

  it("needs the same master key", async () => {
    const w = await new LocalKek(master, dir).wrap("t1", "kx", randomBytes(32));
    await expect(new LocalKek(randomBytes(32), dir).unwrap("t1", "kx", w.wrapped, w.ref)).rejects.toThrow(
      /master key or the key file/,
    );
  });

  it("rotation: a new version, rewrap, then the old version is pruned", async () => {
    const k = new LocalKek(master, dir);
    const dek = randomBytes(32);
    const w1 = await k.wrap("t3", "kr1", dek);
    await k.rotate("t3");
    const w2 = await k.rewrap("t3", "kr1", w1.wrapped, w1.ref);
    expect(w2.ref).toBe("local:v2");
    await k.prune("t3", [w2.ref]);
    expect((await k.unwrap("t3", "kr1", w2.wrapped, w2.ref)).equals(dek)).toBe(true);
    await expect(k.unwrap("t3", "kr1", w1.wrapped, w1.ref)).rejects.toThrow(/version 1/);
  });

  it("destroy (crypto-shredding) makes every wrapped key of the workspace unopenable", async () => {
    const k = new LocalKek(master, dir);
    const w = await k.wrap("t4", "kd1", randomBytes(32));
    await k.destroy("t4");
    expect((await readdir(dir)).includes("t4.json")).toBe(false);
    await expect(k.unwrap("t4", "kd1", w.wrapped, w.ref)).rejects.toThrow(/missing from the key store/);
  });

  it("the master key: explicit, from a file, or derived from APP_SECRET", async () => {
    const m = randomBytes(32).toString("base64");
    expect((await masterKey({ CONTENT_MASTER_KEY: m }))!.toString("base64")).toBe(m);
    expect(await masterKey({})).toBeNull();
    const a = await masterKey({ APP_SECRET: "s" });
    expect(a!.length).toBe(32);
    expect(a!.equals((await masterKey({ APP_SECRET: "s" }))!)).toBe(true);
    await expect(masterKey({ CONTENT_MASTER_KEY: "c2hvcnQ=" })).rejects.toThrow(/32 bytes/);
  });
});

describe("Vault / OpenBao Transit (fake server)", () => {
  // A tiny stand-in for Transit: "encrypts" by tagging, enough to check the calls this client makes.
  function fakeVault() {
    const calls: { method: string; path: string; body: Record<string, unknown> | null; token: string | null }[] = [];
    let version = 1;
    const keys = new Set<string>();
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      const token = new Headers(init?.headers).get("X-Vault-Token");
      calls.push({ method: init?.method ?? "GET", path: u.pathname, body, token });
      if (token !== "s.good") return new Response('{"errors":["permission denied"]}', { status: 403 });
      const [, , , op, name, sub] = u.pathname.split("/");
      if (op === "keys" && init?.method === "POST" && !sub) keys.add(name!);
      if (op === "keys" && sub === "rotate") version++;
      if (op === "encrypt")
        return Response.json({ data: { ciphertext: `vault:v${version}:${body!.plaintext as string}` } });
      if (op === "decrypt")
        return Response.json({ data: { plaintext: String(body!.ciphertext).replace(/^vault:v\d+:/, "") } });
      if (op === "rewrap")
        return Response.json({
          data: { ciphertext: String(body!.ciphertext).replace(/^vault:v\d+:/, `vault:v${version}:`) },
        });
      if (init?.method === "DELETE") keys.delete(name!);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    return { calls, keys, fetchImpl };
  }

  it("install-wide: one Transit key per workspace, rotate and rewrap, destroy deletes it", async () => {
    const f = fakeVault();
    const k = new VaultTransitKek({ addr: "http://vault:8200", token: "s.good", fetchImpl: f.fetchImpl });
    const dek = randomBytes(32);
    const w = await k.wrap("t1", "k1", dek);
    expect(f.keys.has("inferazo-t1")).toBe(true);
    expect(w.ref).toBe("vault:inferazo-t1:1");
    expect((await k.unwrap("t1", "k1", w.wrapped, w.ref)).equals(dek)).toBe(true);
    await k.rotate("t1");
    const w2 = await k.rewrap("t1", "k1", w.wrapped, w.ref);
    expect(w2.ref).toBe("vault:inferazo-t1:2");
    await k.destroy("t1");
    expect(f.keys.has("inferazo-t1")).toBe(false);
    expect(f.calls.some((c) => c.path.endsWith("/keys/inferazo-t1/config") && c.body?.deletion_allowed === true)).toBe(
      true,
    );
  });

  it("the workspace's own key: never created, rotated or deleted by us; a revoked token stops unwraps", async () => {
    const f = fakeVault();
    const own = new VaultTransitKek({
      addr: "https://kms.customer.example",
      token: "s.good",
      keyName: "their-key",
      customerOwned: true,
      fetchImpl: f.fetchImpl,
    });
    const w = await own.wrap("t1", "k1", randomBytes(32));
    await own.rotate("t1");
    await own.destroy("t1");
    expect(f.calls.map((c) => c.path)).toEqual(["/v1/transit/encrypt/their-key"]);
    const revoked = new VaultTransitKek({
      addr: "https://kms.customer.example",
      token: "s.revoked",
      keyName: "their-key",
      customerOwned: true,
      fetchImpl: f.fetchImpl,
    });
    await expect(revoked.unwrap("t1", "k1", w.wrapped, w.ref)).rejects.toThrow(/403/);
  });
});
