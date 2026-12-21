import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loginBinding, sealLogin, workspaceLoginKey } from "../../apps/web/lib/server/computer-logins-crypto";
import { openLoginItem } from "../../apps/web/lib/server/vault-login-crypto";
import { installKey } from "../../packages/gateway/src";
import { T } from "./env";

/**
 * Migration 0051 (one vault): saved passwords and password-manager links of agent computers move from computer_logins
 * into the vault as Logins shared with their bot; their sealed blobs still open (legacy_bot_id); saved sessions and
 * password-manager connections stay; a site saved for two bots of one space becomes two named items; a row whose
 * name is already taken stays where it was. Run on a database with every migration applied: the data step is
 * written to be safe to run again, so this test runs it once more on rows written the old way.
 */
const TEN = "tenant-one-vault-mig";
const env = { APP_SECRET: "one-vault-migration-test-secret" };
const k = installKey(env);
let db: pg.Client;
let general = "";

const dataSteps = () =>
  readFileSync(new URL("../../packages/db/migrations/0051_one_vault.sql", import.meta.url), "utf8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => !/^ALTER TABLE/i.test(s) && s.length > 0);

async function login(id: string, bot: string, site: string, kind: string, value: object, extra = "") {
  const blob = sealLogin(value, workspaceLoginKey(TEN, k), loginBinding(TEN, bot, site, kind as "password"));
  await db.query(
    `insert into computer_logins (id, tenant_id, bot_id, site, kind, secret_enc, auto_submit, saved_by${extra ? ", login_url" : ""})
     values ($1, $2, $3, $4, $5, $6, $7, 'ann@firm.example'${extra ? ", $8" : ""})`,
    [id, TEN, bot, site, kind, blob, kind === "password", ...(extra ? [extra] : [])],
  );
}

beforeAll(async () => {
  db = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await db.connect();
  await db.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [TEN],
  );
  // a new workspace may already have its General space
  const g = await db.query("select id from spaces where tenant_id = $1 and kind = 'general'", [TEN]);
  general = g.rows[0]?.id ?? "sp-general-ov";
  if (!g.rows[0])
    await db.query("insert into spaces (id, tenant_id, name, kind) values ($1, $2, 'General', 'general')", [
      general,
      TEN,
    ]);
  await db.query("insert into spaces (id, tenant_id, name, kind) values ('sp-team-ov', $1, 'Team', 'team')", [TEN]);
  for (const [id, name, space] of [
    ["bot-ov-1", "Support", general],
    ["bot-ov-2", "Billing", general],
    ["bot-ov-3", "Legal", "sp-team-ov"],
  ])
    await db.query(
      "insert into bots (id, tenant_id, space_id, name, instructions, created_by) values ($1, $2, $3, $4, '', 'u')",
      [id, TEN, space, name],
    );
  // x.com for two bots of one space; intranet for one bot (password + a password-manager link); a session; a source
  await login(
    "cl-1",
    "bot-ov-1",
    "x.com",
    "password",
    { username: "s@firm.example", password: "pw-x-1" },
    "https://x.com/i/flow/login",
  );
  await login("cl-2", "bot-ov-2", "x.com", "password", { username: "b@firm.example", password: "pw-x-2" });
  await login("cl-3", "bot-ov-3", "x.com", "password", { username: "l@firm.example", password: "pw-x-3" });
  await login("cl-4", "bot-ov-1", "intranet.firm.example", "password", { username: "s", password: "pw-in" });
  await login("cl-5", "bot-ov-1", "intranet.firm.example", "vault_item", { source: "bitwarden", item: "abc" });
  await login("cl-6", "bot-ov-1", "x.com", "session", { cookies: [], local: {} });
  await login("cl-7", "", "bitwarden", "vault_source", { serverUrl: "https://vw.firm.example" });
  // a vault item already called "mail.firm.example" in the General space: that login stays where it was
  await db.query(
    `insert into vault_items (id, tenant_id, space_id, kind, name, secret_enc, created_by)
     values ('vi-taken', $1, $2, 'secret', 'mail.firm.example', 'x', 'u')`,
    [TEN, general],
  );
  await login("cl-8", "bot-ov-2", "mail.firm.example", "password", { username: "m", password: "pw-mail" });
  for (const step of dataSteps()) await db.query(step);
});

afterAll(async () => {
  await db.query("delete from organization where id = $1", [TEN]);
  await db.end();
});

describe("migration 0051: computer logins become vault Logins", () => {
  it("moves passwords and password-manager links; sessions and sources stay", async () => {
    const left = (await db.query("select id, kind from computer_logins where tenant_id = $1 order by id", [TEN])).rows;
    expect(left).toEqual([
      { id: "cl-6", kind: "session" },
      { id: "cl-7", kind: "vault_source" },
      { id: "cl-8", kind: "password" }, // its name was taken: sign-in still finds it here
    ]);
    const moved = (
      await db.query(
        `select id, space_id, name, kind, site, bot_ids, sites, login_url, auto_submit, linked, legacy_bot_id, source,
                created_by_email
         from vault_items where tenant_id = $1 and kind = 'login' order by id`,
        [TEN],
      )
    ).rows;
    expect(moved.map((r) => [r.id, r.space_id, r.name])).toEqual([
      ["cl-1", general, "x.com (Support)"],
      ["cl-2", general, "x.com (Billing)"],
      ["cl-3", "sp-team-ov", "x.com"],
      ["cl-4", general, "intranet.firm.example (Support)"],
      ["cl-5", general, "intranet.firm.example (Support, password manager)"],
    ]);
    const one = moved[0]!;
    expect(one).toMatchObject({
      site: "x.com",
      bot_ids: ["bot-ov-1"],
      sites: ["x.com"],
      login_url: "https://x.com/i/flow/login",
      auto_submit: true,
      linked: null,
      legacy_bot_id: "bot-ov-1",
      source: "computer_login",
      created_by_email: "ann@firm.example",
    });
    expect(moved[4]).toMatchObject({ linked: "password_manager", source: "password_manager", auto_submit: false });
  });

  it("every moved login still opens, and only as its own row", async () => {
    const rows = (
      await db.query(
        "select id, tenant_id, site, linked, legacy_bot_id, secret_enc from vault_items where tenant_id = $1 and kind = 'login' order by id",
        [TEN],
      )
    ).rows;
    const r = (x: any) => ({
      id: x.id,
      tenantId: x.tenant_id,
      site: x.site,
      linked: x.linked,
      legacyBotId: x.legacy_bot_id,
      secretEnc: x.secret_enc,
    });
    expect(rows.map((x) => openLoginItem(r(x), k).password ?? openLoginItem(r(x), k).item)).toEqual([
      "pw-x-1",
      "pw-x-2",
      "pw-x-3",
      "pw-in",
      "abc",
    ]);
    // swapped blobs do not open
    expect(() => openLoginItem({ ...r(rows[0]), secretEnc: rows[1].secret_enc }, k)).toThrow();
  });

  it("running it again changes nothing", async () => {
    const before = (await db.query("select count(*)::int n from vault_items where tenant_id = $1", [TEN])).rows[0].n;
    for (const step of dataSteps()) await db.query(step);
    const after = (await db.query("select count(*)::int n from vault_items where tenant_id = $1", [TEN])).rows[0].n;
    expect(after).toBe(before);
    expect((await db.query("select count(*)::int n from computer_logins where tenant_id = $1", [TEN])).rows[0].n).toBe(
      3,
    );
  });
});
