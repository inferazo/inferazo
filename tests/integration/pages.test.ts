import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { Client, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Pages over HTTP on the hosted-trial server: publish an answer, build a page by asking, the sandboxed frame's CSP,
 * versions (edit by asking, restore), sharing in the workspace, links with password / expiry (at most 14 days in the
 * trial) / revoke / view count, the admin switch for links, the Library, and isolation between people and workspaces.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client; // owner of workspace A
let M: Client; // a member of workspace A
let C: Client; // owner of workspace C
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A } = await newTenant(base, outbox, "pia@pages-a.example", "Pages A"));
  ({ c: C } = await newTenant(base, outbox, "cy@pages-c.example", "Pages C"));
  await A.json("POST", "/api/admin/invitations", { email: "mo@pages-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "mo@pages-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "mo@pages-a.example") });
});
afterAll(async () => {
  await owner.end();
});

async function answerId(c: Client, question: string) {
  const r = await c.json("POST", "/api/ask", { question, mode: "general" });
  const chat = await c.json("GET", `/api/chats/${r.chatId}`);
  return chat.messages.find((m: any) => m.role === "assistant").id as string;
}

describe("report pages", () => {
  let pageId = "";
  it("publishes one of my answers; nobody else can read it until it's shared in the workspace", async () => {
    const mid = await answerId(A, "Summarise our filing calendar");
    pageId = (await A.json("POST", "/api/pages", { messageId: mid }, 201)).id;
    const p = await A.json("GET", `/api/pages/${pageId}`);
    expect(p.page).toMatchObject({ kind: "report", canChange: true, workspace: false });
    expect(p.content).toContain("Summarise our filing calendar");
    // Someone else's answer can't be published by me.
    await M.json("POST", "/api/pages", { messageId: mid }, 404);
    await M.json("GET", `/api/pages/${pageId}`, undefined, 404);
    await C.json("GET", `/api/pages/${pageId}`, undefined, 404);
    await A.json("PATCH", `/api/pages/${pageId}`, { workspace: true });
    const seen = await M.json("GET", `/api/pages/${pageId}`);
    expect(seen.page.canChange).toBe(false);
    expect(seen.links).toEqual([]);
    await M.json("PATCH", `/api/pages/${pageId}`, { title: "Mine now" }, 403);
    await M.json("DELETE", `/api/pages/${pageId}`, undefined, 403);
    await C.json("GET", `/api/pages/${pageId}`, undefined, 404);
    expect((await M.json("GET", "/api/pages")).pages.map((x: any) => x.id)).toContain(pageId);
    expect((await C.json("GET", "/api/pages")).pages).toEqual([]);
  });

  it("shares by link: unguessable, password, at most 14 days in the trial, view count, revoke", async () => {
    const l = await A.json("POST", `/api/pages/${pageId}/links`, { days: 90, password: "letmein1" }, 201);
    expect(l.url).toMatch(/\/s\/[A-Za-z0-9_-]{32}$/);
    const days = (new Date(l.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeLessThanOrEqual(14.01);
    expect(days).toBeGreaterThan(13.9);
    await M.json("POST", `/api/pages/${pageId}/links`, {}, 403);
    const token = l.url.split("/s/")[1];
    const visitor = new Client(base);
    let html = await (await visitor.get(`/s/${token}`)).text();
    expect(html).toContain("needs a password");
    expect(html).not.toContain("filing calendar");
    await visitor.json("POST", `/api/s/${token}`, { password: "wrong-one" }, 403);
    await visitor.json("POST", `/api/s/${token}`, { password: "letmein1" });
    html = await (await visitor.get(`/s/${token}`)).text();
    expect(html).toContain("filing calendar");
    // The unlock cookie is for this link only.
    const l2 = await A.json("POST", `/api/pages/${pageId}/links`, { password: "another1" }, 201);
    const t2 = l2.url.split("/s/")[1];
    expect(await (await visitor.get(`/s/${t2}`)).text()).toContain("needs a password");
    const links = (await A.json("GET", `/api/pages/${pageId}`)).links;
    expect(links.find((x: any) => x.id === l.id)).toMatchObject({ views: 1, password: true });
    const [row] = (await owner.query("select token_hash, password_hash from page_links where id = $1", [l.id])).rows;
    expect(row.token_hash).not.toBe(token);
    expect(row.password_hash).not.toContain("letmein1");
    await A.json("DELETE", `/api/pages/${pageId}/links/${l.id}`);
    expect(await (await visitor.get(`/s/${token}`)).text()).toContain("doesn't open");
    expect(await (await new Client(base).get("/s/not-a-real-token-at-all-0000000")).text()).toContain("doesn't open");
  });

  it("expired links don't open", async () => {
    const l = await A.json("POST", `/api/pages/${pageId}/links`, {}, 201);
    await owner.query("update page_links set expires_at = now() - interval '1 minute' where id = $1", [l.id]);
    expect(await (await new Client(base).get(new URL(l.url).pathname)).text()).toContain("doesn't open");
  });

  it("an admin can turn links off: no new links, and existing ones stop opening", async () => {
    const l = await A.json("POST", `/api/pages/${pageId}/links`, {}, 201);
    const path = new URL(l.url).pathname;
    expect(await (await new Client(base).get(path)).text()).toContain("filing calendar");
    await A.json("PATCH", "/api/settings/tenant", { allowPageLinks: false });
    await A.json("POST", `/api/pages/${pageId}/links`, {}, 403);
    expect(await (await new Client(base).get(path)).text()).toContain("doesn't open");
    await A.json("PATCH", "/api/settings/tenant", { allowPageLinks: true });
  });
});

describe("pages built by asking", () => {
  let id = "";
  it("builds a page with data; it's served only in the sandboxed frame with a strict CSP", async () => {
    const r = await A.json("POST", "/api/pages", { build: { request: "A counter", data: { n: 7 } } }, 201);
    id = r.id;
    expect(r.version).toBe(1);
    const p = await A.json("GET", `/api/pages/${id}`);
    expect(p.page).toMatchObject({ kind: "app", title: "Counter" });
    expect(p.content).toBeNull(); // the HTML never comes back to the app's own origin as data to inject
    const f = await A.get(`/pf/${id}`);
    expect(f.status).toBe(200);
    const csp = f.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(f.headers.get("x-frame-options")).toBeNull();
    expect(await f.text()).toContain('window.PAGE_DATA = {"n":7}');
    // The app's own pages keep refusing to be framed.
    expect((await A.get("/pages")).headers.get("x-frame-options")).toBe("DENY");
    // Not mine, not shared: no frame either.
    expect((await M.get(`/pf/${id}`)).status).toBe(404);
    expect((await C.get(`/pf/${id}`)).status).toBe(404);
    expect((await new Client(base).get(`/pf/${id}`)).status).toBeGreaterThanOrEqual(400);
  });

  it("edit by asking makes a new version; restore brings an older one back as the newest", async () => {
    expect((await A.json("POST", `/api/pages/${id}/edit`, { request: "make it bigger" }, 201)).version).toBe(2);
    expect(await (await A.get(`/pf/${id}`)).text()).toContain("Counter (edited)");
    expect(await (await A.get(`/pf/${id}?v=1`)).text()).not.toContain("(edited)");
    await M.json("POST", `/api/pages/${id}/edit`, { request: "mine" }, 404);
    expect((await A.json("POST", `/api/pages/${id}/restore`, { version: 1 }, 201)).version).toBe(3);
    const p = await A.json("GET", `/api/pages/${id}`);
    expect(p.versions.map((v: any) => v.version)).toEqual([3, 2, 1]);
    expect(p.versions[0].note).toBe("Restored version 1");
    expect(await (await A.get(`/pf/${id}`)).text()).not.toContain("(edited)");
    // The data snapshot carries over to new versions.
    expect(await (await A.get(`/pf/${id}`)).text()).toContain('"n":7');
  });

  it("a reply without a page is an error, and nothing is saved", async () => {
    const before = (await A.json("GET", "/api/pages")).pages.length;
    await A.json("POST", "/api/pages", { build: { request: "nothing please" } }, 424);
    expect((await A.json("GET", "/api/pages")).pages.length).toBe(before);
  });

  it("a shared built page opens in a sandboxed frame from its link", async () => {
    const l = await A.json("POST", `/api/pages/${id}/links`, {}, 201);
    const token = l.url.split("/s/")[1];
    const v = new Client(base);
    const html = await (await v.get(`/s/${token}`)).text();
    expect(html).toContain(`src="/pf/s/${token}"`);
    expect(html).toContain('sandbox="allow-scripts"');
    const f = await v.get(`/pf/s/${token}`);
    expect(f.status).toBe(200);
    expect(f.headers.get("content-security-policy")).toContain("connect-src 'none'");
  });

  it("shows pages in the Library and logs activity with labels", async () => {
    const lib = await A.json("GET", "/api/library?type=page");
    expect(lib.items.map((i: any) => i.id)).toContain(id);
    const act = await A.json("GET", "/api/activity?limit=100");
    const actions = act.activity.map((x: any) => x.action);
    for (const a of ["page.publish", "page.build", "page.edit", "page.restore", "page.link_create", "page.link_revoke"])
      expect(actions).toContain(a);
  });

  it("deleting a page removes its versions and links", async () => {
    await A.json("DELETE", `/api/pages/${id}`);
    await A.json("GET", `/api/pages/${id}`, undefined, 404);
    const n = (await owner.query("select count(*)::int n from page_versions where page_id = $1", [id])).rows[0].n;
    expect(n).toBe(0);
  });
});
