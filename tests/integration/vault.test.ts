import { StubGateway, VaultGateway } from "@inferazo/bots";
import { createDb, type Db } from "@inferazo/db";
import { installKey, PgVault, type Principal } from "@inferazo/gateway";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openLoginItem } from "../../apps/web/lib/server/vault-login-crypto";
import { T } from "./env";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Vault items beyond site logins: API keys, secrets, contacts and 2-step backup notes. Inferazo Cloud refuses the
 * vault; on-prem an admin adds items and picks the bots, nobody reads a value back, the gateway fills a value in only
 * for a listed bot and connector (with an audit entry that never holds it), a backup note is only its owner's, and an
 * import (CSV here; the parsers have unit tests) shows a preview without values and skips payment cards.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const base = onprem.APP_URL as string;
const outbox = onprem.MAIL_OUTBOX_DIR as string;

const KEY = "sk_live_vault_test_7f3a9c2e1b";
const ACCOUNT = "ACC-44001239";
const IMPORTED = "imp_key_5521_abcdef";
const DEMO = "demo.inferazo.test";

describe("Inferazo Cloud", () => {
  it("has no vault", async () => {
    const { c } = await newTenant(
      saas.APP_URL as string,
      saas.MAIL_OUTBOX_DIR as string,
      "val@vault-saas.example",
      "Vault Trial",
    );
    expect((await c.json("GET", "/api/vault")).available).toBe(false);
    expect((await c.req("POST", "/api/vault", { kind: "secret", name: "X", value: "y" })).status).toBe(403);
    expect((await c.req("POST", "/api/vault/backup", { name: "G", notes: "1234" })).status).toBe(403);
  });
});

describe("on-prem vault", () => {
  let A: Client; // admin
  let M: Client; // member
  let tenantId = "";
  let b1 = "";
  let b2 = "";
  let owner: pg.Client;
  let app: { db: Db; pool: { end(): Promise<void> } };
  let vault: PgVault;
  const bot = (id: string): Principal => ({ key: `bot:${id}`, kind: "bot", id, label: "Vault bot" });
  const api = { id: "c-api", handle: "api", name: "Billing API" };

  async function activity(): Promise<string> {
    const r = await owner.query("select action, detail from activity_log where tenant_id = $1", [tenantId]);
    return JSON.stringify(r.rows);
  }

  beforeAll(async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    A =
      a && (await a.req("GET", "/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    tenantId = (await A.json("GET", "/api/me")).tenant.id;
    await A.json("POST", "/api/admin/invitations", { email: "vic@harbor.example", role: "member" }, 201);
    M = await signIn(base, outbox, "vic@harbor.example");
    await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "vic@harbor.example") });
    b1 = (await A.json("POST", "/api/bots", { name: "Vault Billing", instructions: "x" }, 201)).bot.id;
    b2 = (await A.json("POST", "/api/bots", { name: "Vault Other", instructions: "x" }, 201)).bot.id;
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_onprem") });
    await owner.connect();
    app = createDb(onprem.DATABASE_URL as string, 2);
    vault = new PgVault(app.db, () => installKey(onprem as Record<string, string>), "onprem");
  });
  afterAll(async () => {
    await owner?.end();
    await app?.pool.end();
  });

  it("an admin adds items; the list never holds a value; members cannot see or add", async () => {
    await A.json(
      "POST",
      "/api/vault",
      { kind: "api_key", name: "Stripe key", note: "For invoices", value: KEY, botIds: [b1], useIn: ["api"] },
      201,
    );
    await A.json(
      "POST",
      "/api/vault",
      {
        kind: "contact",
        name: "Office",
        contact: { email: "office@harbor.example", phone: "+1 555 0100" },
        botIds: [b1, b2],
        useIn: ["api"],
      },
      201,
    );
    await A.json("POST", "/api/vault", { kind: "secret", name: "Client account", value: ACCOUNT, botIds: [b1] }, 201);
    // Placeholders match names whatever the case, so names are unique whatever the case.
    expect((await A.req("POST", "/api/vault", { kind: "secret", name: "client ACCOUNT", value: "x" })).status).toBe(
      409,
    );
    expect((await A.req("POST", "/api/vault", { kind: "secret", name: "Client account", value: "x" })).status).toBe(
      409,
    );
    expect((await A.req("POST", "/api/vault", { kind: "card", name: "Visa", value: "4111" })).status).toBe(400);

    const list = await A.json("GET", "/api/vault");
    const text = JSON.stringify(list);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(ACCOUNT);
    expect(text).not.toContain("office@harbor.example");
    const office = list.items.find((i: any) => i.name === "Office");
    expect(office.fields).toEqual(["email", "phone"]);
    expect(office.bots.map((b: any) => b.name).sort()).toEqual(["Vault Billing", "Vault Other"]);

    expect((await M.req("GET", "/api/vault")).status).toBe(403);
    expect((await M.req("POST", "/api/vault", { kind: "secret", name: "Mine", value: "x" })).status).toBe(403);
    const stored = await owner.query("select secret_enc from vault_items where tenant_id = $1", [tenantId]);
    expect(JSON.stringify(stored.rows)).not.toContain(KEY);
  });

  it("only a listed bot, with a listed connector, gets a value; each use is audited without it", async () => {
    const r = await vault.inject(tenantId, bot(b1), api, "charge", {
      auth: "Bearer {{vault:Stripe key}}",
      to: "{{vault:Office.email}}",
    });
    expect(r.args).toEqual({ auth: `Bearer ${KEY}`, to: "office@harbor.example" });
    await expect(vault.inject(tenantId, bot(b2), api, "charge", { a: "{{vault:Stripe key}}" })).rejects.toThrow(
      /may not use/,
    );
    await expect(
      vault.inject(tenantId, bot(b1), { id: "c-mail", handle: "mail", name: "Mail" }, "send", {
        a: "{{vault:Stripe key}}",
      }),
    ).rejects.toThrow(/may not be used with Mail/);
    await expect(vault.inject(tenantId, bot(b1), api, "x", { a: "{{vault:Nope}}" })).rejects.toThrow(/no vault item/);
    // A person is not a bot: placeholders are for bots only.
    await expect(
      vault.inject(tenantId, { key: "user:u", kind: "user", id: "u", label: "dana" }, api, "x", {
        a: "{{vault:Stripe key}}",
      }),
    ).rejects.toThrow(/Only bots/);

    const log = await activity();
    expect(log).toContain('"vault.use"');
    expect(log).toContain('"vault_item":"Stripe key"');
    expect(log).not.toContain(KEY);
    expect(log).not.toContain("office@harbor.example");
    const used = (await A.json("GET", "/api/vault")).items.find((i: any) => i.name === "Stripe key");
    expect(used.useCount).toBe(1);
  });

  it("a bot lists only its own items, by name, never values", async () => {
    const gw = new VaultGateway(new StubGateway(), vault);
    const ctx = (botId: string) => ({ tenantId, botId, runId: "r", actor: `bot:${botId}` });
    const one = await gw.callTool(ctx(b1), "vault.list_items", {});
    expect(one.content).toContain("{{vault:Stripe key}}");
    expect(one.content).toContain("{{vault:Office.email}}");
    expect(one.content).not.toContain(KEY);
    const two = await gw.callTool(ctx(b2), "vault.list_items", {});
    expect(two.content).toContain("Office");
    expect(two.content).not.toContain("Stripe key");
  });

  it("a new value replaces the old; changing the bots takes effect at once", async () => {
    const id = (await A.json("GET", "/api/vault")).items.find((i: any) => i.name === "Stripe key").id;
    await A.json("PATCH", `/api/vault/${id}`, { value: `${KEY}_v2`, botIds: [b2] });
    const r = await vault.inject(tenantId, bot(b2), api, "charge", { a: "{{vault:Stripe key}}" });
    expect(r.args.a).toBe(`${KEY}_v2`);
    await expect(vault.inject(tenantId, bot(b1), api, "charge", { a: "{{vault:Stripe key}}" })).rejects.toThrow();
    expect(await activity()).not.toContain(`${KEY}_v2`);
  });

  it("2-step backup notes are their owner's alone", async () => {
    const { id } = await M.json("POST", "/api/vault/backup", { name: "Google", notes: "1111-2222\n3333-4444" }, 201);
    expect((await M.json("GET", "/api/vault/backup")).notes.map((n: any) => n.name)).toEqual(["Google"]);
    expect((await M.json("GET", `/api/vault/backup/${id}`)).notes).toBe("1111-2222\n3333-4444");
    expect((await A.req("GET", `/api/vault/backup/${id}`)).status).toBe(404);
    expect((await A.json("GET", "/api/vault/backup")).notes).toEqual([]);
    expect(JSON.stringify(await A.json("GET", "/api/vault"))).not.toContain("Google");
    expect((await A.req("DELETE", `/api/vault/${id}`)).status).toBe(404);
    // never a bot, even by name
    await expect(vault.inject(tenantId, bot(b1), api, "x", { a: "{{vault:Google}}" })).rejects.toThrow();
    expect(await activity()).toContain('"vault.backup_read"');
    expect(await activity()).not.toContain("1111-2222");
    expect((await M.req("DELETE", `/api/vault/${id}`)).status).toBe(200);
  });

  it("imports a CSV: a preview without values, cards skipped, only the ticked rows saved", async () => {
    const csv =
      "name,kind,value,note,email,card number\n" +
      `Maps key,api_key,${IMPORTED},For maps,,\n` +
      "Front desk,contact,,,desk@harbor.example,\n" +
      "Not this one,secret,leave_me_out_123,,,\n" +
      "Visa,card,,,,4111111111111111\n";
    const send = async (pick?: object) => {
      const fd = new FormData();
      fd.append("file", new Blob([csv], { type: "text/csv" }), "vault.csv");
      if (pick) fd.append("pick", JSON.stringify(pick));
      const r = await A.req("POST", "/api/vault/import", fd);
      expect(r.status).toBe(200);
      return r.json();
    };
    const preview = await send();
    expect(preview.rows.map((r: any) => r.name)).toEqual(["Maps key", "Front desk", "Not this one"]);
    expect(preview.skipped).toEqual([{ name: "Visa", reason: expect.stringContaining("Payment cards") }]);
    expect(JSON.stringify(preview)).not.toContain(IMPORTED);
    expect(JSON.stringify(preview)).not.toContain("desk@harbor.example");

    const done = await send({ indices: [0, 1], botIds: [b1], useIn: ["api"] });
    expect(done).toMatchObject({ saved: 2, failed: [], skipped: 1 });
    const items = (await A.json("GET", "/api/vault")).items;
    expect(items.find((i: any) => i.name === "Maps key")).toMatchObject({ source: "csv", kind: "api_key" });
    expect(items.some((i: any) => i.name === "Not this one")).toBe(false);
    const r = await vault.inject(tenantId, bot(b1), api, "x", { k: "{{vault:Maps key}}" });
    expect(r.args.k).toBe(IMPORTED);
    expect(await activity()).toContain('"vault.import"');
    expect(await activity()).not.toContain(IMPORTED);
    // members cannot import
    const fd = new FormData();
    fd.append("file", new Blob([csv]), "vault.csv");
    expect((await M.req("POST", "/api/vault/import", fd)).status).toBe(403);
  });

  it("Logins: a site, an account and the bots that sign in with it; no password comes back", async () => {
    const LOGIN_PW = "Vault-Login-Pass-6620";
    expect(
      (await A.req("POST", "/api/vault", { kind: "login", site: "elsewhere.example", password: "x", botIds: [b1] }))
        .status,
    ).toBe(400);
    const { id } = await A.json(
      "POST",
      "/api/vault",
      { kind: "login", site: DEMO, username: "front.desk", password: LOGIN_PW, botIds: [b1], autoSubmit: true },
      201,
    );
    const list = await A.json("GET", "/api/vault");
    const item = list.items.find((i: any) => i.id === id);
    expect(item).toMatchObject({ kind: "login", site: DEMO, account: "front.desk", autoSubmit: true });
    expect(item.bots.map((b: any) => b.name)).toEqual(["Vault Billing"]);
    expect(JSON.stringify(list)).not.toContain(LOGIN_PW);
    expect(Array.isArray(list.sessions) && Array.isArray(list.sources)).toBe(true);
    // the computers' list shows it, without the username or the password
    const computers = await A.req("GET", "/api/computers/logins");
    const ctext = await computers.text();
    expect(ctext).toContain(id);
    expect(ctext).not.toContain(LOGIN_PW);
    expect(ctext).not.toContain("front.desk");
    // a login is never filled in as a {{vault:...}} placeholder (only sign_in types it, on its own site)
    await A.json("PATCH", `/api/vault/${id}`, { name: "Front desk login" });
    await expect(vault.inject(tenantId, bot(b1), api, "x", { a: "{{vault:Front desk login}}" })).rejects.toThrow();
    // share it with a second bot and stop signing in without asking: the password stays
    await A.json("PATCH", `/api/vault/${id}`, { botIds: [b1, b2], autoSubmit: false });
    const row = (
      await owner.query(
        "select tenant_id, id, site, linked, legacy_bot_id, secret_enc, bot_ids, auto_submit from vault_items where id = $1",
        [id],
      )
    ).rows[0];
    expect(row.bot_ids).toEqual([b1, b2]);
    expect(row.auto_submit).toBe(false);
    expect(row.secret_enc).not.toContain(LOGIN_PW);
    const opened = openLoginItem(
      {
        id: row.id,
        tenantId: row.tenant_id,
        site: row.site,
        linked: row.linked,
        legacyBotId: row.legacy_bot_id,
        secretEnc: row.secret_enc,
      },
      installKey(onprem as Record<string, string>),
    );
    expect(opened).toEqual({ username: "front.desk", password: LOGIN_PW });
    expect(await activity()).not.toContain(LOGIN_PW);
    expect((await M.req("POST", "/api/vault", { kind: "login", site: DEMO, password: "x" })).status).toBe(403);
    await A.json("DELETE", `/api/vault/${id}`);
    expect((await A.json("GET", "/api/vault")).items.some((i: any) => i.id === id)).toBe(false);
  });

  it("Payments: people see the brand, last 4 and expiry; a bot never gets the card unless a person approved", async () => {
    const CARD = "4242424242424242";
    expect(
      (
        await A.req("POST", "/api/vault", {
          kind: "payment",
          name: "Bad card",
          payment: { number: "4242424242424241", expiry: "12/29" },
        })
      ).status,
    ).toBe(400);
    const { id } = await A.json(
      "POST",
      "/api/vault",
      {
        kind: "payment",
        name: "Company card",
        payment: { name: "Harbor Legal", number: "4242 4242 4242 4242", expiry: "12/29", cvc: "123" },
        botIds: [b1],
        useIn: ["api"],
      },
      201,
    );
    const list = await A.json("GET", "/api/vault");
    const card = list.items.find((i: any) => i.id === id);
    expect(card.display).toEqual({ brand: "Visa", last4: "4242", expiry: "12/29" });
    expect(JSON.stringify(list)).not.toContain(CARD);
    expect(JSON.stringify(list)).not.toContain('"123"');
    await expect(vault.inject(tenantId, bot(b1), api, "pay", { card: "{{vault:Company card}}" })).rejects.toThrow(
      /payment card.*person approves/,
    );
    const ok = await vault.inject(
      tenantId,
      bot(b1),
      api,
      "pay",
      { card: "{{vault:Company card}}", cvc: "{{vault:Company card.cvc}}" },
      { approvedByPerson: true },
    );
    expect(ok.args).toEqual({ card: CARD, cvc: "123" });
    // a bot's list names it as a card that needs a person's OK
    const gw = new VaultGateway(new StubGateway(), vault);
    const listed = await gw.callTool({ tenantId, botId: b1, runId: "r", actor: `bot:${b1}` }, "vault.list_items", {});
    expect(listed.content).toMatch(/Company card.*payment card/);
    expect(listed.content).toContain("never use it without being asked");
    expect(listed.content).not.toContain(CARD);
    expect(await activity()).not.toContain(CARD);
    await A.json("DELETE", `/api/vault/${id}`);
  });
});
