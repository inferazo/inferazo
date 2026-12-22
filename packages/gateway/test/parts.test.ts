import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertAllowedHost,
  BUILTIN_KINDS,
  type BuiltinDeps,
  binding,
  catalogEntry,
  dockerArgs,
  ExternalPool,
  endpoints,
  installKey,
  isPrivateAddress,
  isReadOnly,
  kindAllowed,
  licenceOk,
  loadCatalog,
  OSI_LICENCES,
  seal,
  unseal,
} from "../src";
import { localFilesConnector } from "../src/connectors/local-files";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("vault: connector secrets at rest", () => {
  const key = installKey({ APP_SECRET: "test-secret-test-secret-test-secret" });
  it("round-trips under the same tenant and record", () => {
    // A long secret: a 2-letter one turned up by chance inside the random base64 blob and failed CI.
    const password = "correct-horse-battery-staple";
    const blob = seal({ password }, key, binding("A", "c1"));
    expect(blob.startsWith("c1:")).toBe(true);
    expect(blob).not.toContain(password);
    expect(unseal(blob, key, binding("A", "c1"))).toEqual({ password });
  });
  it("a blob copied to another tenant or connector does not decrypt", () => {
    const blob = seal({ password: "pw" }, key, binding("A", "c1"));
    expect(() => unseal(blob, key, binding("B", "c1"))).toThrow();
    expect(() => unseal(blob, key, binding("A", "c2"))).toThrow();
  });
  it("another install key does not decrypt", () => {
    const other = installKey({ APP_SECRET: "another-secret-another-secret-xx" });
    expect(() => unseal(seal({ a: 1 }, key, "A:c"), other, "A:c")).toThrow();
  });
  it("CONNECTOR_SECRET_KEY must be 32 bytes", () => {
    expect(() => installKey({ CONNECTOR_SECRET_KEY: Buffer.alloc(16).toString("base64") })).toThrow(/32 bytes/);
    expect(installKey({ CONNECTOR_SECRET_KEY: Buffer.alloc(32, 7).toString("base64") })).toHaveLength(32);
  });
  it("is not the same key as the model-source secrets", () => {
    expect(key.toString("hex")).not.toBe(
      // packages/core/src/secrets.ts key for the same APP_SECRET
      createHash("sha256").update("inferazo-secrets:test-secret-test-secret-test-secret").digest("hex"),
    );
  });
});

describe("modes", () => {
  it("saas allows mail, calendar and cloud-file connectors only; external servers need the flag", () => {
    for (const k of [
      "imap",
      "gmail",
      "outlook_mail",
      "google_calendar",
      "outlook_calendar",
      "google_drive",
      "onedrive",
    ]) {
      expect(kindAllowed(k, "saas", {})).toEqual({ ok: true });
    }
    expect(kindAllowed("local_files", "saas", {}).ok).toBe(false);
    expect(kindAllowed("external", "saas", {})).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/own server/),
    });
    expect(kindAllowed("external", "saas", { GATEWAY_EXTERNAL_IN_SAAS: "1" })).toEqual({ ok: true });
    expect(kindAllowed("external", "onprem", {})).toEqual({ ok: true });
    expect(kindAllowed("local_files", "onprem", {})).toEqual({ ok: true });
    expect(kindAllowed("nope", "onprem", {}).ok).toBe(false);
  });

  it("Microsoft scopes ask for send only when the admin switched sending on", () => {
    expect(BUILTIN_KINDS.outlook_mail?.scopes?.({})).toEqual(["offline_access", "User.Read", "Mail.ReadWrite"]);
    expect(BUILTIN_KINDS.outlook_mail?.scopes?.({ mailbox: "support@x.example", allowSend: true })).toEqual([
      "offline_access",
      "User.Read",
      "Mail.ReadWrite.Shared",
      "Mail.Send.Shared",
    ]);
    expect(BUILTIN_KINDS.google_drive?.scopes?.({})).toEqual(["https://www.googleapis.com/auth/drive.readonly"]);
  });
});

describe("netguard (Inferazo Cloud SSRF rule)", () => {
  it("knows private ranges", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fd00::1",
      "::ffff:10.0.0.1",
      "0.0.0.0",
    ]) {
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
  });
  it("refuses private hosts in saas, allows them on-prem", async () => {
    await expect(assertAllowedHost("127.0.0.1", "saas", {})).rejects.toThrow(/private/);
    await expect(assertAllowedHost("localhost", "saas", {})).rejects.toThrow(/private/);
    await expect(assertAllowedHost("127.0.0.1", "onprem", {})).resolves.toBeUndefined();
    await expect(assertAllowedHost("127.0.0.1", "saas", { GATEWAY_ALLOW_PRIVATE_HOSTS: "1" })).resolves.toBeUndefined();
  });
});

describe("catalog.json", () => {
  const policy = JSON.parse(readFileSync(path.join(here, "../../../licenses/policy.json"), "utf8")) as {
    allowed: string[];
  };
  it("every entry has an OSI licence that the repo's licence policy also allows", () => {
    const entries = loadCatalog();
    expect(entries.length).toBeGreaterThanOrEqual(6);
    for (const e of entries) {
      expect([e.id, licenceOk(e.licence)]).toEqual([e.id, true]);
      for (const l of e.licence.split(/\s+OR\s+/)) expect(policy.allowed).toContain(l);
      expect(e.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
      expect(e.lastPush).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    for (const l of OSI_LICENCES) if (l !== "MPL-2.0") expect(policy.allowed).toContain(l);
  });
  it("starts with twenty-crm, pinned to a commit", () => {
    const t = catalogEntry("twenty-crm");
    expect(t.licence).toBe("MIT");
    expect(t.launch.docker?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(isReadOnly(t, { name: "list_people" })).toBe(true);
    expect(isReadOnly(t, { name: "delete_person" })).toBe(false);
    expect(isReadOnly(t, { name: "anything", annotations: { readOnlyHint: true } })).toBe(true);
  });
  it("rejects licences outside OSI", () => {
    expect(licenceOk("AGPL-3.0")).toBe(false);
    expect(licenceOk("Elastic-2.0")).toBe(false);
    expect(licenceOk("MIT OR Apache-2.0")).toBe(true);
  });
});

describe("external runner", () => {
  const entry = {
    ...catalogEntry("twenty-crm"),
    env: [{ name: "ECHO_TENANT", label: "", secret: true, required: true }],
  };
  const pool = new ExternalPool(60_000);
  afterAll(() => pool.closeAll());
  const launch = (tenantId: string) => ({
    tenantId,
    connectorId: "c1",
    entry,
    env: { ECHO_TENANT: tenantId },
    runner: "process" as const,
    command: process.execPath,
    args: [path.join(here, "fixtures/echo-mcp-server.mjs")],
    cwd: os.tmpdir(),
  });

  it("docker sandbox flags: read-only, no capabilities, limits, labels, secrets by name only", () => {
    const a = dockerArgs({ ...launch("A"), runner: "docker", image: "img:1", env: { TWENTY_API_KEY: "sekrit" } });
    const s = a.join(" ");
    for (const f of [
      "--read-only",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--memory 256m",
      "--pids-limit 128",
      "--label inferazo.tenant=A",
      "-e TWENTY_API_KEY",
    ]) {
      expect(s).toContain(f);
    }
    expect(s).not.toContain("sekrit");
    expect(
      dockerArgs({ ...launch("A"), runner: "docker", image: "i", entry: { ...entry, network: "none" } }).join(" "),
    ).toContain("--network none");
  });

  it("runs one process per tenant, with only the declared variables", async () => {
    process.env.IZ_PARENT_SECRET = "must-not-leak";
    const a = pool.instance(launch("A"));
    const b = pool.instance(launch("B"));
    const tools = await a.listTools();
    expect(tools.map((t) => [t.name, t.access])).toEqual([
      ["get_env", "read"],
      ["list_echo", "read"],
      ["write_note", "write"],
    ]);
    const ea = JSON.parse((await a.callTool("get_env", {})).content[0]!.text);
    const eb = JSON.parse((await b.callTool("get_env", {})).content[0]!.text);
    expect(ea.tenant).toBe("A");
    expect(eb.tenant).toBe("B");
    expect(ea.pid).not.toBe(eb.pid);
    // Only the declared variable plus the SDK's harmless defaults (PATH, HOME, USER, SHELL, TERM, LOGNAME);
    // nothing from the app's own environment such as APP_SECRET or DATABASE_URL.
    const safe = ["PATH", "HOME", "USER", "SHELL", "TERM", "LOGNAME", "ECHO_TENANT", "__CF_USER_TEXT_ENCODING"];
    expect(ea.keys.filter((k: string) => !safe.includes(k))).toEqual([]);
    expect(ea.keys).not.toContain("IZ_PARENT_SECRET");
    expect(pool.keys().sort()).toEqual(["A:c1", "B:c1"]);
    expect((await a.callTool("list_echo", { text: "hi" })).content[0]?.text).toBe("echo:hi");
  });

  it("refuses variables the catalog entry does not declare", async () => {
    const bad = pool.instance({ ...launch("C"), env: { ECHO_TENANT: "C", LD_PRELOAD: "/x.so" } });
    await expect(bad.listTools()).rejects.toThrow(/not a variable/);
  });
});

describe("server folder connector", () => {
  const top = mkdtempSync(path.join(os.tmpdir(), "iz-files-"));
  const root = path.join(top, "office");
  mkdirSync(path.join(root, "Leases"), { recursive: true });
  writeFileSync(path.join(root, "Leases", "brightwater.txt"), "Notice period: 90 days.");
  writeFileSync(path.join(root, "scan.pdf"), "%PDF-1.4");
  writeFileSync(path.join(top, "outside.txt"), "secret");
  symlinkSync(path.join(top, "outside.txt"), path.join(root, "link-out.txt"));
  const deps = (over: Partial<BuiltinDeps> = {}): BuiltinDeps =>
    ({
      record: {} as never,
      config: { root },
      secrets: {},
      endpoints: endpoints({}),
      fetchFn: fetch,
      mode: "onprem",
      env: { FILES_ALLOWED_ROOTS: top },
      ...over,
    }) as BuiltinDeps;
  const call = async (name: string, args: Record<string, unknown>, d = deps()) =>
    JSON.parse((await localFilesConnector(d).callTool(name, args)).content[0]!.text);

  it("lists, searches by name and text, and reads text files", async () => {
    expect((await call("list_files", {})).map((f: { id: string }) => f.id).sort()).toEqual([
      "Leases",
      "link-out.txt",
      "scan.pdf",
    ]);
    expect(await call("search_files", { query: "90 days" })).toEqual([
      { id: "Leases/brightwater.txt", name: "brightwater.txt", match: "text" },
    ]);
    expect((await call("read_file", { file: "Leases/brightwater.txt" })).text).toBe("Notice period: 90 days.");
    expect((await call("read_file", { file: "scan.pdf" })).text).toBeNull();
  });

  it("download_file returns the bytes as base64 with a type, and refuses links that leave the folder", async () => {
    const f = await call("download_file", { file: "scan.pdf" });
    expect(f).toMatchObject({ name: "scan.pdf", mimeType: "application/pdf", size: 8 });
    expect(Buffer.from(f.data, "base64").toString()).toBe("%PDF-1.4");
    await expect(call("download_file", { file: "link-out.txt" })).rejects.toThrow(/outside/);
    await expect(call("download_file", { file: "Leases" })).rejects.toThrow(/folder/);
  });

  it("refuses paths and links that leave the shared folder", async () => {
    await expect(call("read_file", { file: "../outside.txt" })).rejects.toThrow(/outside|No such/);
    await expect(call("read_file", { file: "link-out.txt" })).rejects.toThrow(/outside/);
    await expect(call("list_files", { folder: "/etc" })).rejects.toThrow();
  });

  it("refuses a root outside FILES_ALLOWED_ROOTS, and runs nowhere in saas", async () => {
    await expect(call("list_files", {}, deps({ env: { FILES_ALLOWED_ROOTS: "/nonexistent-root" } }))).rejects.toThrow(
      /inside/,
    );
    await expect(call("list_files", {}, deps({ mode: "saas" }))).rejects.toThrow(/app\.inferazo\.com/);
  });
});
