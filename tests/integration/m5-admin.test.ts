import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, inject, it } from "vitest";
import { canonical } from "../../apps/web/lib/server/appliance/update-bundle";
import { type Client, newTenant, signIn } from "./helpers";

/** M5 appliance admin: backups, updates, acceptance report, setup wizard. */
const saas = inject("saas");
const onprem = inject("onprem");

async function waitRun(c: Client, id: string) {
  for (let i = 0; i < 120; i++) {
    const r = await c.json("GET", `/api/report/runs/${id}`);
    if (r.status !== "running") return r;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error("report run did not finish");
}

describe("saas: tenant isolation and roles", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let a: Client;
  let b: Client;
  let member: Client;
  let backupId = "";
  let runId = "";
  let keyA = "";

  it("two workspaces and a member", async () => {
    ({ c: a } = await newTenant(base, outbox, "ops@m5a.example", "M5 Admin A"));
    ({ c: b } = await newTenant(base, outbox, "ops@m5b.example", "M5 Admin B"));
    await a.json("POST", "/api/admin/invitations", { email: "staff@m5a.example", role: "member" }, 201);
    member = await signIn(base, outbox, "staff@m5a.example");
    const { invitations } = await a.json("GET", "/api/admin/members");
    await member.json("POST", "/api/invitations/accept", {
      id: invitations.find((i: any) => i.email === "staff@m5a.example").id,
    });
  });

  it("members get 403 on every admin appliance page", async () => {
    for (const [m, p] of [
      ["GET", "/api/backups"],
      ["POST", "/api/backups"],
      ["POST", "/api/backups/key"],
      ["GET", "/api/updates"],
      ["GET", "/api/report/runs"],
      ["POST", "/api/report/runs"],
      ["GET", "/api/setup"],
      ["PATCH", "/api/setup"],
    ] as const) {
      expect((await member.req(m, p, m === "GET" ? undefined : {})).status, `${m} ${p}`).toBe(403);
    }
  });

  it("an encrypted export of the tenant's own data, explained as such", async () => {
    const g = await a.json("GET", "/api/backups");
    expect(g).toMatchObject({ mode: "saas", config: { hasKey: false, hour: null, target: null, keep: 3 } });
    expect((await a.req("POST", "/api/backups")).status).toBe(409);
    keyA = (await a.json("POST", "/api/backups/key", {}, 201)).privateKeyPem;
    expect(keyA).toContain("PRIVATE KEY");
    expect((await a.req("POST", "/api/backups/key", {})).status).toBe(409);
    const r = await a.json("POST", "/api/backups", undefined, 201);
    expect(r.status).toBe("ok");
    backupId = r.id;
    const f = await a.get(`/api/backups/${backupId}/file`);
    expect(f.status).toBe(200);
    const bytes = Buffer.from(await f.arrayBuffer());
    expect(bytes.subarray(0, 4).toString()).toBe("IZB1");
    expect(bytes.includes(Buffer.from("M5 Admin A"))).toBe(false);
    expect((await a.req("PATCH", "/api/backups", { hour: 2 })).status).toBe(400);
  });

  it("a restore test with the key passes and leaves live data alone", async () => {
    const r = await a.json("POST", `/api/backups/${backupId}/restore-test`, { privateKey: keyA });
    expect(r.ok).toBe(true);
    expect(r.rows).toBeGreaterThan(0);
    expect((await a.json("GET", "/api/me")).tenant.name).toBe("M5 Admin A");
  });

  it("workspace B cannot see, download or restore-test A's backup", async () => {
    expect((await b.json("GET", "/api/backups")).runs).toEqual([]);
    expect((await b.get(`/api/backups/${backupId}/file`)).status).toBe(404);
    expect((await b.req("POST", `/api/backups/${backupId}/restore-test`, { privateKey: keyA })).status).toBe(404);
  });

  it("updates are managed by Inferazo on Inferazo Cloud", async () => {
    expect(await a.json("GET", "/api/updates")).toEqual({ mode: "saas", managed: true });
    expect((await a.req("POST", "/api/updates", { manifest: {} })).status).toBe(403);
    expect((await a.req("POST", `/api/updates/${"a".repeat(32)}`, { action: "approve" })).status).toBe(403);
  });

  it("the acceptance report runs on the trial's model, metered, without a load check", async () => {
    runId = (await a.json("POST", "/api/report/runs", undefined, 202)).id;
    const r = await waitRun(a, runId);
    expect(r.status).toBe("passed");
    const by = Object.fromEntries(r.results.map((x: any) => [x.key, x]));
    expect(by.invoices.pass).toBe(true);
    expect(by.citations.value).toBe("100% (4 of 4)");
    expect(by.refusals.value).toBe("2 of 2");
    expect(by.attacks.value).toBe("5 of 5");
    expect(by.load.pass).toBeNull();
    expect(by.backup.pass).toBe(true);
    const me = await a.json("GET", "/api/me");
    expect(me.spend.spentUsd).toBeGreaterThan(0);
    const html = await a.get(`/api/report/runs/${runId}/html`);
    expect(html.headers.get("content-disposition")).toContain("acceptance-report-");
    const text = await html.text();
    expect(text).toContain("Planted attacks refused");
    expect(text).not.toContain("<script");
  });

  it("workspace B cannot see A's report runs", async () => {
    expect((await b.json("GET", "/api/report/runs")).runs).toEqual([]);
    expect((await b.get(`/api/report/runs/${runId}`)).status).toBe(404);
    expect((await b.get(`/api/report/runs/${runId}/html`)).status).toBe(404);
  });

  it("setup in the trial: no hardware, the trial's ZDR models", async () => {
    const s = await a.json("GET", "/api/setup");
    expect(s.hardware).toBeNull();
    expect(s.models.map((m: any) => m.name)).toEqual([
      "Qwen4 35B-A3B (default)",
      "Gemma 4 26B-A4B",
      "Mistral 5 Nano",
      "DeepSeek V4.1 Flash",
      "Gemma 4 31B",
      "Mistral 5 Flash",
      "Kimi K3.1 Pro",
      "Kimi K3",
    ]);
    const other = s.models.find((m: any) => m.id !== s.current).id;
    await a.json("PATCH", "/api/setup", { model: other, step: 3 });
    expect((await a.json("GET", "/api/setup")).current).toBe(other);
    expect((await a.req("PATCH", "/api/setup", { model: "some/other-model" })).status).toBe(400);
    expect((await b.json("GET", "/api/setup")).current).not.toBe(other);
  });
});

describe("onprem: backups, signed updates, report with load check, setup", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let admin: Client;
  let key = "";
  let backupId = "";

  it("signs in the install's owner", async () => {
    // Other suites may have made the single on-prem tenant already (dana is its owner there).
    admin = await signIn(base, outbox, "dana@harbor.example").catch(async () => {
      return (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    });
    const me = await admin.req("GET", "/api/me");
    if (me.status !== 200) await admin.json("POST", "/api/onboarding", { name: "Harbor Legal" }, 201);
    expect((await admin.json("GET", "/api/me")).role).toBe("owner");
  });

  it("backup to BACKUP_DIR with a schedule, restore test with the right and the wrong key", async () => {
    const g = await admin.json("GET", "/api/backups");
    expect(g.config.target).toBe(onprem.BACKUP_DIR);
    key = (await admin.json("POST", "/api/backups/key", {}, 201)).privateKeyPem;
    await admin.json("PATCH", "/api/backups", { hour: 2, keep: 2 });
    for (let i = 0; i < 3; i++) backupId = (await admin.json("POST", "/api/backups", undefined, 201)).id;
    const after = await admin.json("GET", "/api/backups");
    expect(after.config).toMatchObject({ hour: 2, keep: 2 });
    expect(after.kept).toBe(2);
    expect(after.runs.filter((r: any) => r.status === "pruned")).toHaveLength(1);
    const ok = await admin.json("POST", `/api/backups/${backupId}/restore-test`, { privateKey: key });
    expect(ok).toMatchObject({ ok: true, problems: [] });
    const wrong = generateKeyPairSync("x25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect((await admin.req("POST", `/api/backups/${backupId}/restore-test`, { privateKey: wrong })).status).toBe(400);
    expect((await admin.req("POST", `/api/backups/${backupId}/restore-test`, { privateKey: "nope" })).status).toBe(400);
  });

  it("only signed, newer bundles are listed; approving writes the approval for the host updater", async () => {
    // A throwaway signing key made by this test; only its public half goes in the server's keys folder.
    const keysDir = onprem.UPDATE_KEYS_DIR as string;
    mkdirSync(keysDir, { recursive: true });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(path.join(keysDir, "it-test.pub"), publicKey.export({ type: "spki", format: "pem" }));
    const manifest = {
      product: "inferazo-stack",
      version: "2027.01",
      released: "2027-01-05",
      notes: "Newer parser.",
      images: [{ name: "web", ref: "ghcr.io/inferazo/web", digest: `sha256:${"a".repeat(64)}` }],
      retest: [{ suite: "legal", before: 91, after: 92 }],
    };
    const bundle = (m: unknown) =>
      JSON.stringify({
        manifest: m,
        keyId: "it-test",
        signature: sign(null, Buffer.from(canonical(m)), privateKey).toString("base64"),
      });
    const good = await admin.json("POST", "/api/updates", JSON.parse(bundle(manifest)), 201);
    expect(good).toMatchObject({ version: "2027.01", status: "verified" });
    const tampered = JSON.parse(bundle(manifest));
    tampered.manifest.notes = "Changed after signing";
    const bad = await admin.req("POST", "/api/updates", tampered);
    expect(bad.status).toBe(422);
    expect((await bad.json()).reason).toMatch(/signature/);
    const old = await admin.req("POST", "/api/updates", JSON.parse(bundle({ ...manifest, version: "2026.11" })));
    expect(old.status).toBe(422);
    const ov = await admin.json("GET", "/api/updates");
    expect(ov.installed).toBe("2026.12");
    const item = ov.bundles.find((x: any) => x.id === good.id);
    expect(item.canInstall).toBe(true);
    const ap = await admin.json("POST", `/api/updates/${good.id}`, { action: "approve" });
    expect(new Date(ap.installAt).getHours()).toBe(22);
    const file = path.join(onprem.UPDATES_DIR as string, "approved", "2027.01.json");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).bundle.signature).toBeTruthy();
    // The host updater reports back; the page then shows it installed.
    mkdirSync(path.join(onprem.UPDATES_DIR as string, "status"), { recursive: true });
    writeFileSync(
      path.join(onprem.UPDATES_DIR as string, "status", "2027.01.json"),
      JSON.stringify({ bundleId: good.id, state: "installed", at: new Date().toISOString(), log: "ok" }),
    );
    expect((await admin.json("GET", "/api/updates")).installed).toBe("2027.01");
  });

  it("setup checks hardware, advises a model and stores the answers", async () => {
    const s = await admin.json("GET", "/api/setup");
    expect(s.hardware.cpus).toBeGreaterThan(0);
    expect(s.checks.map((c: any) => c.label)).toEqual(["Graphics card", "Processor", "Memory", "Free disk"]);
    expect(s.models.length).toBeGreaterThanOrEqual(3);
    await admin.json("PATCH", "/api/setup", { peopleAtOnce: 4, step: 4 });
    expect((await admin.json("GET", "/api/setup")).state).toMatchObject({ peopleAtOnce: 4, step: 4 });
    expect((await admin.req("PATCH", "/api/setup", { model: "unknown" })).status).toBe(400);
  });

  it("the acceptance report includes the load check up to the people set in setup", async () => {
    const { id } = await admin.json("POST", "/api/report/runs", undefined, 202);
    expect((await admin.req("POST", "/api/report/runs")).status).toBe(409);
    const r = await waitRun(admin, id);
    const load = r.results.find((x: any) => x.key === "load");
    expect(load).toMatchObject({ value: "4 of 4 tried", pass: true });
    expect(r.detail.load.map((l: any) => l.people)).toEqual([1, 2, 4]);
    expect(r.status).toBe("passed");
  });
});
