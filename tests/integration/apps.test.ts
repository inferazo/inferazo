import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * The Apps catalog over HTTP (saas, two tenants): app cards by category with licences and the trial's data label,
 * several accounts of one app, which bots may use each account (kept on the bot's scopes), each app's own approval
 * setting (Never ask refused on Inferazo Cloud), admins only, and another workspace sees none of it. The broker
 * side of the approval setting is in approval-rules.test.ts.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let B: Client;
let mem: Client;

beforeAll(async () => {
  ({ c: A } = await newTenant(base, outbox, "ann@apps-a.example", "Apps A"));
  ({ c: B } = await newTenant(base, outbox, "bob@apps-b.example", "Apps B"));
  await A.json("POST", "/api/admin/invitations", { email: "max@apps-a.example", role: "member" }, 201);
  mem = await signIn(base, outbox, "max@apps-a.example");
  const inv = (await A.json("GET", "/api/admin/members")).invitations.find(
    (i: any) => i.email === "max@apps-a.example",
  );
  await mem.json("POST", "/api/invitations/accept", { id: inv.id });
  await A.json("PUT", "/api/connectors/apps", {
    provider: "google",
    clientId: "google-client-apps",
    clientSecret: "google-secret-apps",
  });
});

afterAll(async () => {});

describe("the Apps catalog", () => {
  it("lists apps by category with licences; only OSI-licensed servers are connectable; the trial labels data", async () => {
    const r = await A.json("GET", "/api/apps");
    expect(r.mode).toBe("saas");
    const cats = new Set(r.cards.map((c: any) => c.category));
    for (const c of ["Email & calendar", "Files", "Chat", "CRM & sales", "Finance & accounting", "Developer"])
      expect(cats.has(c), c).toBe(true);
    const gl = r.cards.find((c: any) => c.id === "google");
    expect(gl).toMatchObject({ how: "ours", licence: "Apache-2.0" });
    expect(gl.dataLabel).toMatch(/^What bots read or send with Gmail.*passes through app\.inferazo\.com/i);
    const bw = r.cards.find((c: any) => c.id === "bitwarden");
    expect(bw).toMatchObject({ how: "planned", licence: "GPL-3.0" });
    expect(bw.connectHref).toBeUndefined();
    expect(r.modes.find((m: any) => m.id === "never").available).toBe(false);
    expect((await mem.get("/api/apps")).status).toBe(403);
  });

  it("holds several accounts of one app; each account has its own bots", async () => {
    const one = await A.json("POST", "/api/connectors", { kind: "gmail", name: "Front desk" }, 201);
    const two = await A.json("POST", "/api/connectors", { kind: "gmail", name: "Accounts" }, 201);
    const bot = (await A.json("POST", "/api/bots", { name: "Desk Bot", instructions: "Answer the desk." }, 201)).bot;
    const other = (await A.json("POST", "/api/bots", { name: "Books Bot", instructions: "Do the books." }, 201)).bot;

    let r = await A.json("GET", "/api/apps");
    expect(r.accounts.filter((a: any) => a.cardId === "google").map((a: any) => a.name)).toEqual([
      "Front desk",
      "Accounts",
    ]);

    await A.json("PUT", `/api/apps/${one.id}/bots`, { botId: bot.id, access: "read" });
    await A.json("PUT", `/api/apps/${two.id}/bots`, { botId: other.id, access: "read_write" });
    r = await A.json("GET", "/api/apps");
    const acc = (id: string) => r.accounts.find((a: any) => a.id === id);
    expect(acc(one.id).bots).toEqual([{ id: bot.id, name: "Desk Bot", access: "read" }]);
    expect(acc(two.id).bots).toEqual([{ id: other.id, name: "Books Bot", access: "read_write" }]);
    // It is the bot's own scope on that account's handle, as the bot settings page shows it.
    expect((await A.json("GET", `/api/bots/${bot.id}`)).bot.scopes).toEqual(
      expect.objectContaining({ [acc(one.id).handle]: "read" }),
    );
    await A.json("PUT", `/api/apps/${one.id}/bots`, { botId: bot.id, access: "none" });
    expect((await A.json("GET", `/api/bots/${bot.id}`)).bot.scopes[acc(one.id).handle]).toBeUndefined();
    expect((await A.req("PUT", `/api/apps/${one.id}/bots`, { botId: bot.id, access: "admin" })).status).toBe(400);
    expect((await mem.req("PUT", `/api/apps/${one.id}/bots`, { botId: bot.id, access: "read" })).status).toBe(403);
    const acts = (await A.json("GET", "/api/activity")).activity.map((a: any) => a.action);
    expect(acts).toContain("app.bot_access");
  });

  it("sets each app's approval mode; Never ask is for your own server; other workspaces can't touch it", async () => {
    const c = (await A.json("GET", "/api/apps")).accounts[0];
    await A.json("PATCH", `/api/apps/${c.id}`, { approvalMode: "auto" });
    expect((await A.json("GET", "/api/apps")).accounts[0].approvalMode).toBe("auto");
    const never = await A.req("PATCH", `/api/apps/${c.id}`, { approvalMode: "never" });
    expect(never.status).toBe(400);
    expect((await A.req("PATCH", `/api/apps/${c.id}`, { approvalMode: "sometimes" })).status).toBe(400);
    await A.json("PATCH", `/api/apps/${c.id}`, { approvalMode: null });
    expect((await A.json("GET", "/api/apps")).accounts[0].approvalMode).toBeNull();

    expect((await B.json("GET", "/api/apps")).accounts).toEqual([]);
    expect((await B.req("PATCH", `/api/apps/${c.id}`, { approvalMode: "auto" })).status).toBe(404);
    const botB = (await B.json("POST", "/api/bots", { name: "B Bot", instructions: "x" }, 201)).bot;
    expect((await B.req("PUT", `/api/apps/${c.id}/bots`, { botId: botB.id, access: "read" })).status).toBe(404);
  });
});
