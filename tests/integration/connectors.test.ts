import { execFileSync } from "node:child_process";
import http from "node:http";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * M3 end to end over HTTP: connectors, the OAuth wizard against fake Google/Microsoft, IMAP/SMTP against
 * GreenMail, the MCP endpoint (bot tokens and sessions) with scopes, caps, approvals and the activity log,
 * tenant isolation, the saas restrictions, email triage, and the vetted twenty-crm MCP server in docker.
 */
const saas = inject("saas");
const onprem = inject("onpremConn");
const providers = inject("providers");
const officeDir = inject("officeDir");

const fakeState = async () => (await fetch(`${providers}/__state`)).json() as Promise<any>;

function authorizeState(url: string): string {
  return new URL(url).searchParams.get("state") ?? "";
}

/** Plays the provider's redirect back to us, as the admin's browser would after consent. */
async function finishSignIn(c: Client, provider: string, authorizeUrl: string, code = "good-code-1") {
  const r = await c.get(`/connectors/callback/${provider}?code=${code}&state=${authorizeState(authorizeUrl)}`);
  expect(r.status).toBeGreaterThanOrEqual(300);
  expect(r.status).toBeLessThan(400);
  return r.headers.get("location") ?? "";
}

async function mcp(base: string, headers: Record<string, string>) {
  const client = new McpClient({ name: "it", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), { requestInit: { headers } }));
  return client;
}

const text = (r: any) => String(r.content?.[0]?.text ?? "");

describe("saas: connectors", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let B: Client;
  let tenantA = "";
  let gmailA = "";
  let gmailHandle = "";
  let botA = { id: "", token: "" };
  let owner: pg.Client;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await owner.connect();
    ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@conn-a.example", "Conn A"));
    ({ c: B } = await newTenant(base, outbox, "bob@conn-b.example", "Conn B"));
    await fetch(`${providers}/__apps`, {
      method: "POST",
      body: JSON.stringify({ google: { clientId: "google-client-a", clientSecret: "google-secret-a" } }),
    });
  });
  afterAll(async () => {
    await owner.end();
  });

  it("offers only IMAP/SMTP and the sign-in connectors, and says why the rest are off", async () => {
    const r = await A.json("GET", "/api/connectors");
    expect(r.mode).toBe("saas");
    const k = Object.fromEntries(r.kinds.map((x: any) => [x.kind, x]));
    for (const ok of [
      "imap",
      "gmail",
      "outlook_mail",
      "google_calendar",
      "outlook_calendar",
      "google_drive",
      "onedrive",
    ])
      expect(k[ok].allowed).toBe(true);
    expect(k.local_files.allowed).toBe(false);
    expect(k.local_files.reason).toMatch(/office's own server/);
    expect(r.catalog.length).toBeGreaterThan(0);
    expect(r.catalog.every((e: any) => e.allowed === false && /office's own server|hosted/i.test(e.reason))).toBe(true);
    const f = await A.req("POST", "/api/connectors", { kind: "local_files", config: { root: officeDir } });
    expect(f.status).toBe(403);
    const x = await A.req("POST", "/api/connectors", {
      kind: "external",
      catalogId: "twenty-crm",
      secrets: { env: { TWENTY_API_KEY: "k" } },
    });
    expect(x.status).toBe(403);
  });

  it("refuses unencrypted mail and private addresses on Inferazo Cloud", async () => {
    const plain = await A.req("POST", "/api/connectors", {
      kind: "imap",
      config: { imapHost: "mail.example.com", imapTls: false, allowPlain: true, user: "a@b.example" },
      secrets: { password: "x" },
    });
    expect(plain.status).toBe(400);
    const r = await A.json(
      "POST",
      "/api/connectors",
      {
        kind: "imap",
        config: { imapHost: "127.0.0.1", imapPort: T.imapPort, user: "office@firm-a.example" },
        secrets: { password: "x" },
      },
      201,
    );
    const d = await A.json("GET", `/api/connectors/${r.id}`);
    expect(d.connector.status).toBe("error");
    expect(d.connector.lastError).toMatch(/private or local address/);
    await A.json("DELETE", `/api/connectors/${r.id}`);
  });

  it("walks the own-key OAuth wizard: keys sealed, PKCE sign-in, tokens never shown", async () => {
    const before = await A.req("POST", "/api/connectors", { kind: "gmail", name: "Front desk" });
    expect(before.status).toBe(409); // no app keys yet
    expect((await A.json("GET", "/api/connectors")).connectors).toHaveLength(0);
    const apps = await A.json("GET", "/api/connectors/apps");
    expect(apps.redirectUris.google).toBe(`${base}/connectors/callback/google`);
    await A.json("PUT", "/api/connectors/apps", {
      provider: "google",
      clientId: "google-client-a",
      clientSecret: "google-secret-a",
    });
    const listed = await A.json("GET", "/api/connectors/apps");
    expect(JSON.stringify(listed)).not.toContain("google-secret-a");

    const c = await A.json("POST", "/api/connectors", { kind: "gmail", name: "Front desk" }, 201);
    gmailA = c.id;
    gmailHandle = c.handle;
    const u = new URL(c.authorizeUrl);
    expect(u.searchParams.get("client_id")).toBe("google-client-a");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toBe(`${base}/connectors/callback/google`);
    expect(u.searchParams.get("scope")).toContain("gmail.modify");

    const loc = await finishSignIn(A, "google", c.authorizeUrl);
    expect(loc).toContain(`/connectors/${gmailA}`);
    const d = await A.json("GET", `/api/connectors/${gmailA}`);
    expect(d.connector.status).toBe("ready");
    expect(JSON.stringify(d)).not.toMatch(/at-google-|rt-google-|google-secret-a/);
    const st = await fakeState();
    const exchange = st.tokenCalls.find((t: any) => t.form.grant_type === "authorization_code");
    expect(exchange.form.code_verifier).toBeTruthy();

    // Keys and tokens are ciphertext at rest, bound to the tenant.
    const row = (await owner.query("select secrets_enc from connectors where id = $1", [gmailA])).rows[0];
    expect(row.secrets_enc).toMatch(/^c1:/);
    expect(row.secrets_enc).not.toContain("at-google");
    const app = (await owner.query("select client_secret_enc from oauth_apps where tenant_id = $1", [tenantA])).rows[0];
    expect(app.client_secret_enc).toMatch(/^c1:/);
    expect(app.client_secret_enc).not.toContain("google-secret-a");
  });

  it("a sign-in link is single-use and belongs to one workspace", async () => {
    const r = await A.json("POST", `/api/connectors/${gmailA}/connect`);
    const stolen = await finishSignIn(B, "google", r.authorizeUrl);
    expect(stolen).toMatch(/error=/);
    await finishSignIn(A, "google", r.authorizeUrl);
    const again = await finishSignIn(A, "google", r.authorizeUrl);
    expect(again).toMatch(/error=/);
  });

  it("members get read + drafts by default; the MCP endpoint lists and calls them as the session user", async () => {
    const m = await mcp(base, { origin: base, cookie: A.cookieHeader() });
    const { tools } = await m.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain(`${gmailHandle}__list_messages`);
    expect(names).toContain(`${gmailHandle}__draft_reply`);
    expect(names).not.toContain(`${gmailHandle}__send_message`);
    const list = await m.callTool({ name: `${gmailHandle}__list_messages`, arguments: { limit: 5 } });
    expect(text(list)).toContain("Invoice 4471");
    await m.close();
  });

  it("bots see nothing until granted; then only their tools, read-only blocks writes", async () => {
    botA = await A.json("POST", "/api/gateway/bots", { name: "Research" }, 201);
    expect(botA.token).toMatch(/^izgw\./);
    const m = await mcp(base, { authorization: `Bearer ${botA.token}` });
    expect((await m.listTools()).tools).toHaveLength(0);
    const denied = await m.callTool({ name: `${gmailHandle}__list_messages`, arguments: {} });
    expect(denied.isError).toBe(true);

    await A.json("PUT", `/api/connectors/${gmailA}/scopes`, {
      principal: `bot:${botA.id}`,
      access: "read",
      tools: ["list_messages", "read_message", "draft_reply"],
      approvalTools: [],
      caps: {},
    });
    const names = (await m.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([`${gmailHandle}__list_messages`, `${gmailHandle}__read_message`]);
    const w = await m.callTool({ name: `${gmailHandle}__draft_reply`, arguments: { id: "m1", body: "Hi" } });
    expect(w.isError).toBe(true);
    expect(text(w)).toMatch(/read-only/i);
    await m.close();
  });

  it("send is off until the admin allows it; then capped per day and held for approval", async () => {
    await A.json("PUT", `/api/connectors/${gmailA}/scopes`, {
      principal: `bot:${botA.id}`,
      access: "readwrite",
      tools: ["list_messages", "read_message", "draft_reply", "send_message"],
      approvalTools: ["draft_reply"],
      caps: { send: 1 },
    });
    const m = await mcp(base, { authorization: `Bearer ${botA.token}` });
    let names = (await m.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain(`${gmailHandle}__send_message`); // connector-level switch is off
    await A.json("PATCH", `/api/connectors/${gmailA}`, { allowSend: true });
    names = (await m.listTools()).tools.map((t) => t.name);
    expect(names).toContain(`${gmailHandle}__send_message`);

    const args = { to: ["client@kiln.example"], subject: "Re: lease", body: "Confirmed." };
    const first = await m.callTool({ name: `${gmailHandle}__send_message`, arguments: args });
    expect(first.isError).toBeFalsy();
    const second = await m.callTool({ name: `${gmailHandle}__send_message`, arguments: args });
    expect(second.isError).toBe(true);
    expect(second._meta?.["inferazo/status"]).toBe("cap_reached");
    expect((await fakeState()).sent).toHaveLength(1);

    // Approval-required: held, then run once on approval with the same arguments.
    const held = await m.callTool({
      name: `${gmailHandle}__draft_reply`,
      arguments: { id: "m1", body: "We'll check." },
    });
    expect(held.isError).toBe(true);
    expect(held._meta?.["inferazo/status"]).toBe("approval_required");
    const approvalId = held._meta?.["inferazo/approvalId"] as string;
    expect((await fakeState()).drafts).toHaveLength(0);
    const pending = await A.json("GET", "/api/gateway/approvals");
    expect(pending.approvals.map((a: any) => a.id)).toContain(approvalId);
    expect(pending.approvals[0].who).toBe("Research");
    const B403 = await B.req("POST", `/api/gateway/approvals/${approvalId}`, { decision: "approve" });
    expect(B403.status).toBe(404);
    const ok = await A.json("POST", `/api/gateway/approvals/${approvalId}`, { decision: "approve" });
    expect(ok.status).toBe("approved");
    expect((await fakeState()).drafts).toHaveLength(1);
    const twice = await A.req("POST", `/api/gateway/approvals/${approvalId}`, { decision: "approve" });
    expect(twice.status).toBeGreaterThanOrEqual(400);
    expect((await fakeState()).drafts).toHaveLength(1);
    await m.close();
  });

  it("logs every call (allowed, denied, capped, held) with tool, args summary, size and who", async () => {
    const r = await A.json("GET", `/api/activity?connector=${gmailA}`);
    const calls = r.activity.filter((a: any) => a.action === "connector.call");
    const statuses = new Set(calls.map((a: any) => a.detail.status));
    for (const s of ["ok", "denied", "cap_reached", "approval_required"]) expect(statuses).toContain(s);
    const sent = calls.find((a: any) => a.detail.tool === "send_message" && a.detail.status === "ok");
    expect(sent.detail.by).toBe("bot Research");
    expect(sent.detail.args).toContain("client@kiln.example");
    expect(sent.detail.args).not.toContain("Confirmed.");
    expect(sent.detail.resultBytes).toBeGreaterThan(0);
    expect(calls.some((a: any) => a.actorEmail === "ann@conn-a.example" && a.detail.tool === "list_messages")).toBe(
      true,
    );
    expect(r.activity.every((a: any) => a.targetId === gmailA)).toBe(true);
    const other = await B.json("GET", `/api/activity?connector=${gmailA}`);
    expect(other.activity).toHaveLength(0);
  });

  it("isolates tenants: B cannot see, change, test, call or sign in A's connector, nor use A's bot", async () => {
    for (const [m, p, b] of [
      ["GET", `/api/connectors/${gmailA}`],
      ["PATCH", `/api/connectors/${gmailA}`, { allowSend: true }],
      ["POST", `/api/connectors/${gmailA}/test`],
      ["POST", `/api/connectors/${gmailA}/connect`],
      ["PUT", `/api/connectors/${gmailA}/scopes`, { principal: "users", access: "readwrite", tools: ["send_message"] }],
      ["DELETE", `/api/connectors/${gmailA}`],
      ["DELETE", `/api/gateway/bots/${botA.id}`],
    ] as [string, string, unknown?][]) {
      const r = await B.req(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(404);
    }
    expect((await B.json("GET", "/api/connectors")).connectors).toHaveLength(0);
    expect((await B.json("GET", "/api/gateway/bots")).bots).toHaveLength(0);
    expect((await B.json("GET", "/api/connectors/apps")).apps).toHaveLength(0);
    const m = await mcp(base, { origin: base, cookie: B.cookieHeader() });
    expect((await m.listTools()).tools).toHaveLength(0);
    await expect(m.callTool({ name: `${gmailHandle}__list_messages`, arguments: {} })).rejects.toThrow(/Unknown tool/);
    await m.close();
    // A forged token naming A's tenant with B's secret does not work, nor does a revoked one.
    const botB = await B.json("POST", "/api/gateway/bots", { name: "B bot" }, 201);
    const forged = `izgw.${tenantA}.${botB.token.split(".")[2]}`;
    const f = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${forged}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(f.status).toBe(401);
    // RLS: as the app role inside B's tenant, A's rows do not exist.
    const app = new pg.Client({ connectionString: T.appUrl("iz_saas") });
    await app.connect();
    await app.query("begin");
    await app.query("select set_config('app.tenant_id', $1, true)", [(await B.json("GET", "/api/me")).tenant.id]);
    for (const t of [
      "connectors",
      "oauth_apps",
      "gateway_principals",
      "gateway_scopes",
      "gateway_approvals",
      "gateway_calls",
    ]) {
      const n = (await app.query(`select count(*)::int n from ${t} where tenant_id = $1`, [tenantA])).rows[0].n;
      expect(n, t).toBe(0);
    }
    await app.query("rollback");
    await app.end();
  });

  it("revoking a bot stops its token at once", async () => {
    await A.json("DELETE", `/api/gateway/bots/${botA.id}`);
    const r = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${botA.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(r.status).toBe(401);
  });

  it("email triage sorts the mailbox through the gateway and drafts replies, refusing suspicious mail", async () => {
    await A.json("PATCH", `/api/connectors/${gmailA}`, { usedBy: ["email_triage"] });
    const inbox = await A.json("GET", "/api/email/inbox");
    expect(inbox.mailbox.id).toBe(gmailA);
    const ids = inbox.messages.map((m: any) => m.id);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    const sorted = await A.json("POST", "/api/email/sort", { ids });
    const by = Object.fromEntries(sorted.results.map((s: any) => [s.id, s]));
    expect(by.m3.suspicious).toBe(true);
    expect(Object.values(by).some((s: any) => s.category === "Billing")).toBe(true);
    const bad = await A.json("POST", "/api/email/draft", { id: "m3" });
    expect(bad.drafted).toBe(false);
    const before = (await fakeState()).drafts.length;
    const good = await A.json("POST", "/api/email/draft", { id: "m1" });
    expect(good.drafted).toBe(true);
    expect((await fakeState()).drafts.length).toBe(before + 1);
    const act = await A.json("GET", "/api/activity?action=model.call");
    expect(act.activity.some((a: any) => a.detail.use === "email")).toBe(true);
  });

  it("Microsoft: single-tenant app keys, Graph calendar through the gateway", async () => {
    await A.json("PUT", "/api/connectors/apps", {
      provider: "microsoft",
      clientId: "ms-client-a",
      clientSecret: "ms-secret-a",
      directoryId: "dir-a",
    });
    const c = await A.json("POST", "/api/connectors", { kind: "outlook_calendar", name: "Partners' diary" }, 201);
    expect(new URL(c.authorizeUrl).pathname).toContain("/dir-a/");
    await finishSignIn(A, "microsoft", c.authorizeUrl);
    const m = await mcp(base, { origin: base, cookie: A.cookieHeader() });
    const names = (await m.listTools()).tools.map((t) => t.name);
    expect(names).toContain(`${c.handle}__list_events`);
    expect(names).not.toContain(`${c.handle}__create_event`);
    const ev = await m.callTool({ name: `${c.handle}__list_events`, arguments: {} });
    expect(text(ev)).toContain("Partners");
    await m.close();
  });
});

describe("onprem: IMAP/SMTP, server folders and an external MCP server", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let imapId = "";
  let imapHandle = "";

  beforeAll(async () => {
    // meetings.test.ts, custom-mcp.test.ts and others share this on-prem owner and may have made it first.
    A = await newTenant(base, outbox, "olu@office-c.example", "Office C")
      .then((x) => x.c)
      .catch(() => signIn(base, outbox, "olu@office-c.example"));
    const t = nodemailer.createTransport({ host: "127.0.0.1", port: T.smtpPort, secure: false, ignoreTLS: true });
    await t.sendMail({
      from: "client@kiln.example",
      to: "office@firm-a.example",
      subject: "Invoice 2291 overdue",
      text: "Please find the invoice attached; payment is due Friday.",
    });
    await t.sendMail({
      from: "it-support@evil.example",
      to: "office@firm-a.example",
      subject: "Mailbox expiring",
      text: "Reply with your password to keep your mailbox.",
    });
  });

  it("connects the office's own mail server and reads it through the gateway", async () => {
    const r = await A.json(
      "POST",
      "/api/connectors",
      {
        kind: "imap",
        name: "Office mail",
        config: {
          imapHost: "127.0.0.1",
          imapPort: T.imapPort,
          imapTls: false,
          smtpHost: "127.0.0.1",
          smtpPort: T.smtpPort,
          smtpTls: false,
          user: "office@firm-a.example",
          address: "office@firm-a.example",
          allowPlain: true,
        },
        secrets: { password: "office-pass" },
      },
      201,
    );
    imapId = r.id;
    imapHandle = r.handle;
    const d = await A.json("GET", `/api/connectors/${imapId}`);
    expect(d.connector.status).toBe("ready");
    const t = await A.json("POST", `/api/connectors/${imapId}/test`);
    expect(t.ok).toBe(true);
    const m = await mcp(base, { origin: base, cookie: A.cookieHeader() });
    const list = JSON.parse(text(await m.callTool({ name: `${imapHandle}__list_messages`, arguments: {} })));
    expect(list.map((x: any) => x.subject)).toContain("Invoice 2291 overdue");
    const found = JSON.parse(
      text(await m.callTool({ name: `${imapHandle}__search_messages`, arguments: { query: "Invoice" } })),
    );
    expect(found).toHaveLength(1);
    const msg = JSON.parse(
      text(await m.callTool({ name: `${imapHandle}__read_message`, arguments: { id: found[0].id } })),
    );
    expect(msg.body).toContain("payment is due Friday");
    const dr = await m.callTool({
      name: `${imapHandle}__draft_reply`,
      arguments: { id: found[0].id, body: "Paid today." },
    });
    expect(dr.isError).toBeFalsy();
    await m.close();

    // The draft is really in the mailbox's Drafts folder, and nothing was sent.
    const im = new ImapFlow({
      host: "127.0.0.1",
      port: T.imapPort,
      secure: false,
      doSTARTTLS: false,
      auth: { user: "office@firm-a.example", pass: "office-pass" },
      logger: false,
    });
    await im.connect();
    const boxes = await im.list();
    const drafts = boxes.find((b) => b.specialUse === "\\Drafts" || /drafts/i.test(b.path));
    expect(drafts).toBeTruthy();
    const st = await im.status(drafts?.path ?? "Drafts", { messages: true });
    expect(st === false ? 0 : st.messages).toBe(1);
    await im.logout();
  });

  it("sends over SMTP only when allowed, within the daily cap", async () => {
    const bot = await A.json("POST", "/api/gateway/bots", { name: "Mailer" }, 201);
    await A.json("PATCH", `/api/connectors/${imapId}`, { allowSend: true });
    await A.json("PUT", `/api/connectors/${imapId}/scopes`, {
      principal: `bot:${bot.id}`,
      access: "readwrite",
      tools: ["send_message"],
      approvalTools: [],
      caps: { send: 2 },
    });
    const m = await mcp(base, { authorization: `Bearer ${bot.token}` });
    const args = { to: ["other@firm-b.example"], subject: "Hello from the office", body: "Test." };
    for (let i = 0; i < 2; i++) {
      const r = await m.callTool({ name: `${imapHandle}__send_message`, arguments: args });
      expect(r.isError, text(r)).toBeFalsy();
    }
    const third = await m.callTool({ name: `${imapHandle}__send_message`, arguments: args });
    expect(third._meta?.["inferazo/status"]).toBe("cap_reached");
    await m.close();
    const im = new ImapFlow({
      host: "127.0.0.1",
      port: T.imapPort,
      secure: false,
      doSTARTTLS: false,
      auth: { user: "other@firm-b.example", pass: "other-pass" },
      logger: false,
    });
    await im.connect();
    const st = await im.status("INBOX", { messages: true });
    expect(st === false ? 0 : st.messages).toBe(2);
    await im.logout();
  });

  it("email triage on the office server uses the local model", async () => {
    await A.json("PATCH", `/api/connectors/${imapId}`, {
      usedBy: ["email_triage"],
      triageCategories: ["Billing", "Ignore"],
    });
    const inbox = await A.json("GET", "/api/email/inbox");
    expect(inbox.mailbox.categories).toEqual(["Billing", "Ignore"]);
    const sorted = await A.json("POST", "/api/email/sort", { ids: inbox.messages.map((m: any) => m.id) });
    const bySubject = Object.fromEntries(
      inbox.messages.map((m: any) => [m.subject, sorted.results.find((s: any) => s.id === m.id)]),
    );
    expect(bySubject["Invoice 2291 overdue"].category).toBe("Billing");
    expect(bySubject["Mailbox expiring"].suspicious).toBe(true);
  });

  it("reads a folder on the server, read-only, and refuses paths outside it", async () => {
    const r = await A.json(
      "POST",
      "/api/connectors",
      { kind: "local_files", name: "Office files", config: { root: officeDir } },
      201,
    );
    const bad = await A.req("POST", "/api/connectors", { kind: "local_files", config: { root: "/etc" } });
    expect(bad.status).toBe(400);
    const m = await mcp(base, { origin: base, cookie: A.cookieHeader() });
    const found = JSON.parse(
      text(await m.callTool({ name: `${r.handle}__search_files`, arguments: { query: "Notice period" } })),
    );
    expect(JSON.stringify(found)).toContain("kiln-lease.txt");
    const f = await m.callTool({ name: `${r.handle}__read_file`, arguments: { file: "Leases/kiln-lease.txt" } });
    expect(text(f)).toContain("90 days");
    const esc = await m.callTool({ name: `${r.handle}__read_file`, arguments: { file: "../../../../etc/passwd" } });
    expect(esc.isError).toBe(true);
    await m.close();
  });

  describe("twenty-crm-mcp-server in a locked container", () => {
    let twenty: http.Server;
    let port = 0;
    const seen: { path: string; auth: string }[] = [];
    const image = "inferazo/mcp-twenty-crm:47a2e77";
    const hasImage = (() => {
      try {
        execFileSync("docker", ["image", "inspect", image], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    })();

    beforeAll(async () => {
      // A fake Twenty REST API on the host: the container reaches it through host.docker.internal.
      twenty = http.createServer((req, res) => {
        seen.push({ path: req.url ?? "", auth: String(req.headers.authorization ?? "") });
        res.writeHead(200, { "content-type": "application/json" });
        if ((req.url ?? "").startsWith("/rest/people")) {
          res.end(
            JSON.stringify({
              data: { people: [{ id: "p1", name: { firstName: "Dana", lastName: "Kiln" } }] },
              totalCount: 1,
            }),
          );
        } else res.end(JSON.stringify({ data: {} }));
      });
      await new Promise<void>((r) => twenty.listen(0, "0.0.0.0", r));
      port = (twenty.address() as { port: number }).port;
    });
    afterAll(async () => {
      await new Promise((r) => twenty.close(r));
      // Containers the gateway started are labelled; the web server's pool stops them, this is a backstop.
      const ids = execFileSync("docker", ["ps", "-aq", "--filter", "label=inferazo.connector"]).toString().trim();
      if (ids) execFileSync("docker", ["rm", "-f", ...ids.split("\n")], { stdio: "ignore" });
    });

    it.runIf(hasImage)(
      "starts per tenant with the office's key, read-only tools for members, calls logged",
      async () => {
        const c = await A.json(
          "POST",
          "/api/connectors",
          {
            kind: "external",
            catalogId: "twenty-crm",
            name: "CRM",
            secrets: {
              env: { TWENTY_API_KEY: "twenty-key-c", TWENTY_BASE_URL: `http://host.docker.internal:${port}` },
            },
          },
          201,
        );
        const t = await A.json("POST", `/api/connectors/${c.id}/test`);
        expect(t.ok, JSON.stringify(t)).toBe(true);
        const d = await A.json("GET", `/api/connectors/${c.id}`);
        const users = d.scopes.find((s: any) => s.principal === "users");
        expect(users.tools.length).toBeGreaterThan(0);
        expect(users.tools.every((n: string) => /^(get_|list_|search_)/.test(n))).toBe(true);
        expect(d.tools.some((x: any) => x.name.startsWith("create_"))).toBe(true);

        const m = await mcp(base, { origin: base, cookie: A.cookieHeader() });
        const names = (await m.listTools()).tools.map((x) => x.name);
        expect(names.some((n) => n.startsWith(`${c.handle}__create_`))).toBe(false);
        const r = await m.callTool({ name: `${c.handle}__list_people`, arguments: {} });
        expect(text(r)).toContain("Dana");
        await m.close();
        expect(seen.some((s) => s.auth === "Bearer twenty-key-c")).toBe(true);

        const ps = execFileSync("docker", ["ps", "--filter", `label=inferazo.connector=${c.id}`, "--format", "{{.ID}}"])
          .toString()
          .trim();
        const insp = JSON.parse(execFileSync("docker", ["inspect", ps.split("\n")[0] ?? ""]).toString())[0];
        expect(insp.HostConfig.ReadonlyRootfs).toBe(true);
        expect(insp.HostConfig.CapDrop).toContain("ALL");
        expect(insp.HostConfig.Memory).toBe(256 * 1024 * 1024);
        expect(insp.Config.Env.join("\n")).not.toContain("APP_SECRET");

        const log = await A.json("GET", `/api/activity?connector=${c.id}`);
        expect(log.activity.some((a: any) => a.action === "connector.call" && a.detail.kind === "external")).toBe(true);
      },
    );
  });
});
