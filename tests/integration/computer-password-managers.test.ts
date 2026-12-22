import { execFileSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, newTenant, signIn } from "./helpers";
import { type SeededVault, seedVaultwarden } from "./vaultwarden";

/**
 * Bitwarden / 1Password as password sources for agent computers (on-prem only), against a local Vaultwarden
 * container (vaultwarden/server, made-up account, volatile storage) and a mocked 1Password Connect server. The trial
 * refuses it; an admin connects a source and links a bot's site to an item (checked once, nothing kept); at each
 * sign_in the server reads the item just in time (one read per sign-in: no cache) and the fake desktop is given the
 * vault's username (peter.otieno gets the 2-step page, which shows the value came from the vault); the password is
 * never in the list, the session, the activity log or the model's requests.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("fakeLlm") as string;
const DEMO = "demo.inferazo.test";
const VW_PORT = Number(process.env.IT_VW_PORT ?? 58381);
const VW_NAME = `${process.env.TEST_PROJECT ?? "iz-it"}-vaultwarden`;
const VW_IMAGE = "vaultwarden/server:1.37.5";
const BW_PASSWORD = "Bw-Fetched-Pass-5521";
const OP_PASSWORD = "Op-Fetched-Pass-7713";
const OP_TOKEN = "op-connect-test-token-not-real";
const OP_VAULT = "a".repeat(26);
const OP_ITEM = "b".repeat(26);

async function until(c: Client, id: string, ok: (s: any) => boolean, tries = 160) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`session never got there: ${JSON.stringify({ status: s?.status, steps: s?.steps?.length })}`);
}

describe("saas: no password managers on Inferazo Cloud", () => {
  it("refuses connecting one", async () => {
    const { c } = await newTenant(saas.APP_URL as string, saas.MAIL_OUTBOX_DIR as string, "pm@pm-saas.example", "PM");
    const r = await c.req("POST", "/api/computers/password-sources", {
      kind: "1password",
      connectUrl: "http://x",
      token: "t",
    });
    expect(r.status).toBe(403);
    expect((await r.json()).error).toMatch(/Pro and Team plans and with your own server/);
  });
});

describe("onprem: Bitwarden (Vaultwarden) and 1Password Connect as password sources", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let vault: SeededVault;
  let connect: http.Server;
  let connectUrl = "";
  const opReads: string[] = [];
  let bwReadsBefore = 0;

  const bwReads = () =>
    execFileSync("docker", ["logs", VW_NAME], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
      .split("\n")
      .filter((l) => /\[request\].*GET \/api\/ciphers\//.test(l)).length;

  beforeAll(async () => {
    execFileSync("docker", ["rm", "-f", VW_NAME], { stdio: "ignore" });
    execFileSync("docker", [
      "run",
      "-d",
      "--name",
      VW_NAME,
      "-e",
      "SIGNUPS_ALLOWED=true",
      "-e",
      "I_REALLY_WANT_VOLATILE_STORAGE=true",
      "-p",
      `127.0.0.1:${VW_PORT}:80`,
      VW_IMAGE,
    ]);
    const vw = `http://127.0.0.1:${VW_PORT}`;
    for (let i = 0; i < 120; i++) {
      if ((await fetch(`${vw}/alive`).catch(() => null))?.ok) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    vault = await seedVaultwarden(vw, [
      { name: "Northgate staff (Mary)", username: "mary.wanjiru", password: BW_PASSWORD, uri: `http://${DEMO}/staff/` },
    ]);
    // a mocked 1Password Connect: one item, bearer token checked, every read counted
    connect = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${OP_TOKEN}`) return res.writeHead(401).end("{}");
      if (req.url === `/v1/vaults/${OP_VAULT}/items/${OP_ITEM}`) {
        opReads.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(
          JSON.stringify({
            id: OP_ITEM,
            title: "Northgate staff (Peter)",
            category: "LOGIN",
            vault: { id: OP_VAULT },
            fields: [
              { id: "username", type: "STRING", purpose: "USERNAME", label: "username", value: "peter.otieno" },
              { id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: OP_PASSWORD },
            ],
          }),
        );
      }
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => connect.listen(0, "127.0.0.1", r));
    connectUrl = `http://127.0.0.1:${(connect.address() as AddressInfo).port}`;
    // the install's one workspace, shared with the other on-prem computer tests (files run one at a time)
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    await clearLogins();
  }, 180_000);

  async function clearLogins() {
    const l = await A.json("GET", "/api/computers/logins");
    for (const r of [...l.logins, ...(l.sources ?? [])]) await A.json("DELETE", `/api/computers/logins/${r.id}`);
  }

  afterAll(async () => {
    if (A) await clearLogins();
    connect?.close();
    execFileSync("docker", ["rm", "-f", VW_NAME], { stdio: "ignore" });
  });

  it("connecting checks the details; the list shows the server, never a secret", async () => {
    const bad = await A.req("POST", "/api/computers/password-sources", {
      kind: "bitwarden",
      serverUrl: vault.serverUrl,
      clientId: "not-a-client-id",
      clientSecret: "x",
      masterPassword: "y",
    });
    expect(bad.status).toBe(400);
    await A.json("POST", "/api/computers/password-sources", {
      kind: "bitwarden",
      serverUrl: vault.serverUrl,
      clientId: vault.clientId,
      clientSecret: vault.clientSecret,
      masterPassword: vault.masterPassword,
    });
    await A.json("POST", "/api/computers/password-sources", { kind: "1password", connectUrl, token: OP_TOKEN });
    const res = await A.req("GET", "/api/computers/logins");
    const text = await res.text();
    const list = JSON.parse(text);
    expect(list.sources.map((s: any) => s.kind).sort()).toEqual(["1password", "bitwarden"]);
    expect(list.sources.every((s: any) => s.ok)).toBe(true);
    for (const secret of [vault.clientSecret, vault.masterPassword, OP_TOKEN]) expect(text).not.toContain(secret);
    expect(list.logins.some((r: any) => r.kind === "vault_source")).toBe(false);
  });

  it("an item is linked only if it reads (once), only for an allowed site", async () => {
    // the helper bot comes with the first session
    const first = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    const s0 = await until(A, first.id, (x) => x.status === "waiting_person" || !x.active);
    if (s0.active) await A.json("POST", `/api/computer-sessions/${first.id}/stop`);
    await until(A, first.id, (x) => !x.active);
    const botId = s0.botId as string;
    const link = (b: Record<string, unknown>) => A.req("POST", "/api/computers/logins", { botId, site: DEMO, ...b });
    expect((await link({ source: "bitwarden", item: "not-a-uuid" })).status).toBe(400);
    expect((await link({ source: "bitwarden", item: "00000000-0000-4000-8000-000000000000" })).status).toBe(400);
    expect(
      (await link({ source: "bitwarden", item: vault.items["Northgate staff (Mary)"], site: "elsewhere.example" }))
        .status,
    ).toBe(400);
    bwReadsBefore = bwReads();
    expect(
      (await link({ source: "bitwarden", item: vault.items["Northgate staff (Mary)"], autoSubmit: true })).status,
    ).toBe(200);
    expect(bwReads()).toBe(bwReadsBefore + 1);
    const rows = (await A.json("GET", "/api/computers/logins")).logins;
    const row = rows.find((r: any) => r.site === DEMO && r.kind === "vault_item");
    expect(row.source).toBe("Bitwarden / Vaultwarden");
    const acts = (await A.json("GET", "/api/activity?limit=300")).activity.map((r: any) => r.action);
    expect(acts).toEqual(expect.arrayContaining(["computer.password_source_saved", "computer.password_source_mapped"]));
  });

  it("sign_in reads the Bitwarden item just in time, every time; the password shows nowhere", async () => {
    for (let round = 1; round <= 2; round++) {
      const before = bwReads();
      const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
      const s = await until(A, id, (x) => !x.active);
      expect(s.status, JSON.stringify(s.steps.map((x: any) => x.summary))).toBe("done");
      expect(s.answer).toMatch(/17 days/); // mary.wanjiru from the vault
      expect(bwReads(), `round ${round}: one read per sign-in, no cache`).toBe(before + 1);
    }
    const everywhere = [
      await (await A.req("GET", "/api/computer-sessions")).text(),
      await (await A.req("GET", "/api/activity?limit=500")).text(),
      await (await A.req("GET", "/api/computers/logins")).text(),
      JSON.stringify(await fakeRequests(fake)),
    ].join("\n");
    for (const secret of [BW_PASSWORD, vault.masterPassword, vault.clientSecret])
      expect(everywhere).not.toContain(secret);
  });

  it("1Password Connect: the item's username reaches the desktop (peter.otieno gets the 2-step page)", async () => {
    const rows = (await A.json("GET", "/api/computers/logins")).logins;
    const botId = rows.find((r: any) => r.site === DEMO).botId;
    for (const r of rows.filter((x: any) => x.site === DEMO)) await A.json("DELETE", `/api/computers/logins/${r.id}`);
    expect(
      (await A.req("POST", "/api/computers/logins", { botId, site: DEMO, source: "1password", item: "nope" })).status,
    ).toBe(400);
    await A.json("POST", "/api/computers/logins", {
      botId,
      site: DEMO,
      source: "1password",
      item: `${OP_VAULT}/${OP_ITEM}`,
      autoSubmit: true,
    });
    const reads = opReads.length;
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    const s = await until(A, id, (x) => x.status === "waiting_person" || !x.active);
    expect(s.needs ?? s.error ?? "", JSON.stringify(s.steps.map((x: any) => x.summary))).toMatch(/2-step/);
    expect(opReads.length).toBe(reads + 1);
    await A.json("POST", `/api/computer-sessions/${id}/stop`);
    await until(A, id, (x) => !x.active);
    const everywhere = [
      JSON.stringify(s),
      await (await A.req("GET", "/api/activity?limit=500")).text(),
      JSON.stringify(await fakeRequests(fake)),
    ].join("\n");
    expect(everywhere).not.toContain(OP_PASSWORD);
    expect(everywhere).not.toContain(OP_TOKEN);
  });

  it("a disconnected source fails the sign-in plainly and asks a person", async () => {
    const list = await A.json("GET", "/api/computers/logins");
    const op = list.sources.find((s: any) => s.kind === "1password");
    await A.json("DELETE", `/api/computers/logins/${op.id}`);
    const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: "staff_leave" }, 201);
    const s = await until(A, id, (x) => x.status === "waiting_person" || !x.active);
    expect(JSON.stringify(s.steps.map((x: any) => x.result ?? x.summary))).toMatch(
      /1Password connection was removed|needs signing in/,
    );
    if (s.active) await A.json("POST", `/api/computer-sessions/${id}/stop`);
    await until(A, id, (x) => !x.active);
    const acts = (await A.json("GET", "/api/activity?limit=1000")).activity.map((r: any) => r.action);
    expect(acts).toContain("computer.password_source_removed");
  });
});
