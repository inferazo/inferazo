import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

/** Settings › Approvals over HTTP: the trial refuses Never ask, rules are admin-only, every change is audited. */
const saas = inject("saas");
const onprem = inject("onprem");
let A: Client;
let tenantA = "";
let owner: pg.Client;

const audit = async (action: string) =>
  (
    await owner.query("select detail from activity_log where tenant_id = $1 and action = $2 order by created_at", [
      tenantA,
      action,
    ])
  ).rows.map((r) => r.detail);

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(
    saas.APP_URL as string,
    saas.MAIL_OUTBOX_DIR as string,
    "ria@rules-a.example",
    "Rules A",
  ));
});
afterAll(async () => {
  await owner?.end();
});

/** An invited person signs in and accepts the invitation into Rules A. */
async function join(email: string): Promise<Client> {
  const c = await signIn(saas.APP_URL as string, saas.MAIL_OUTBOX_DIR as string, email);
  await c.json("POST", "/api/invitations/accept", { id: inviteLink(saas.MAIL_OUTBOX_DIR as string, email) });
  return c;
}

describe("approval settings in the trial", () => {
  it("starts in Ask; Auto-review can be chosen; Never ask is refused", async () => {
    const v = await A.json("GET", "/api/settings/approvals");
    expect(v.mode).toBe("ask");
    expect(v.appMode).toBe("saas");
    expect(v.modes.find((m: any) => m.id === "never").available).toBe(false);
    const r = await A.req("PATCH", "/api/settings/approvals", { mode: "never" });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/not available on app\.inferazo\.com/);
    await A.json("PATCH", "/api/settings/approvals", { mode: "auto" });
    expect((await A.json("GET", "/api/settings/approvals")).mode).toBe("auto");
    expect(await audit("approval.mode.change")).toEqual([{ mode: "auto" }]);
    // A bot can't be set to Never ask in the trial either.
    const b = await A.req("POST", "/api/bots", { name: "Careless", instructions: "Do things.", approvalMode: "never" });
    expect(b.status).toBe(400);
    const ok = await A.json(
      "POST",
      "/api/bots",
      { name: "Careful", instructions: "Do things.", approvalMode: "auto" },
      201,
    );
    expect(ok.bot.approvalMode).toBe("auto");
  });

  it("the approval model is chosen from the trial's models", async () => {
    const me = await A.json("GET", "/api/me");
    expect(me.approvalModels.length).toBeGreaterThan(0);
    await A.json("PATCH", "/api/settings/tenant", { approvalModel: me.approvalModels[0] });
    const bad = await A.req("PATCH", "/api/settings/tenant", { approvalModel: "openai/gpt-9" });
    expect(bad.status).toBe(400);
    expect((await A.req("PATCH", "/api/settings/tenant", { approvalSourceId: "x" })).status).toBe(400);
  });

  it("rules: plain words or a real tool with conditions; edit, delete; all audited", async () => {
    const plain = await A.json(
      "POST",
      "/api/settings/approvals/rules",
      { kind: "ask", text: "Ask before emailing anyone outside our company" },
      201,
    );
    expect(plain.rule.sentence).toBe("Ask before emailing anyone outside our company");
    const { tools } = await A.json("GET", "/api/settings/approvals");
    const docs = tools.find((t: any) => t.name.startsWith("workspace."))!;
    const s = await A.json(
      "POST",
      "/api/settings/approvals/rules",
      { kind: "never", tool: docs.name, conditions: {} },
      201,
    );
    expect(s.rule.tool).toBe(docs.name);
    const eff = await A.json(
      "POST",
      "/api/settings/approvals/rules",
      { kind: "ask", tool: "effect:send", conditions: { recipientDomain: { notIn: "rules-a.example" } } },
      201,
    );
    expect(eff.rule.sentence).toBe("Send with any app to anyone outside rules-a.example");
    expect((await A.req("POST", "/api/settings/approvals/rules", { kind: "ask", tool: "nope.send" })).status).toBe(400);
    expect((await A.req("POST", "/api/settings/approvals/rules", { kind: "maybe", text: "hello there" })).status).toBe(
      400,
    );
    expect(
      (
        await A.req("POST", "/api/settings/approvals/rules", {
          kind: "ask",
          tool: "effect:send",
          conditions: { recipientDomain: { in: "not a domain" } },
        })
      ).status,
    ).toBe(400);
    const edited = await A.json("PATCH", `/api/settings/approvals/rules/${plain.rule.id}`, {
      text: "Ask before emailing clients",
    });
    expect(edited.rule.sentence).toBe("Ask before emailing clients");
    await A.json("DELETE", `/api/settings/approvals/rules/${s.rule.id}`);
    const v = await A.json("GET", "/api/settings/approvals");
    expect(v.rules.map((r: any) => r.id).sort()).toEqual([plain.rule.id, eff.rule.id].sort());
    expect((await audit("approval.rule.create")).length).toBe(3);
    expect(await audit("approval.rule.update")).toEqual([{ kind: "ask", rule: "Ask before emailing clients" }]);
    expect((await audit("approval.rule.delete")).length).toBe(1);
  });

  it("a bot's suggestion becomes a rule only when an admin accepts it", async () => {
    const id = crypto.randomUUID();
    await owner.query(
      "insert into approval_rules (id, tenant_id, kind, tool, conditions, status, evidence) values ($1, $2, 'never', 'effect:send', '{}', 'suggested', 3)",
      [id, tenantA],
    );
    const v = await A.json("GET", "/api/settings/approvals");
    expect(v.rules.find((r: any) => r.id === id).status).toBe("suggested");
    await A.json("PATCH", `/api/settings/approvals/rules/${id}`, { status: "active" });
    expect((await A.req("PATCH", `/api/settings/approvals/rules/${id}`, { status: "dismissed" })).status).toBe(409);
    expect((await audit("approval.rule.accept")).length).toBe(1);
  });

  it("members can't see or change approval settings", async () => {
    await A.json("POST", "/api/admin/invitations", { email: "max@rules-a.example", role: "member" }, 201);
    const m = await join("max@rules-a.example");
    expect((await m.json("GET", "/api/me")).role).toBe("member");
    expect((await m.req("GET", "/api/settings/approvals")).status).toBe(403);
    expect((await m.req("PATCH", "/api/settings/approvals", { mode: "ask" })).status).toBe(403);
    expect(
      (await m.req("POST", "/api/settings/approvals/rules", { kind: "never", text: "never ask anything" })).status,
    ).toBe(403);
  });
});

describe("approval settings on-prem", () => {
  it("Never ask can be chosen on-prem (admins only)", async () => {
    const base = onprem.APP_URL as string;
    const outbox = onprem.MAIL_OUTBOX_DIR as string;
    // On-prem is one workspace: whoever signs in first owns it (api-onprem.test.ts expects dana@harbor.example).
    let O = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    if (!O || (await O.req("GET", "/api/me")).status !== 200)
      O = (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    const v = await O.json("GET", "/api/settings/approvals");
    expect(v.modes.find((m: any) => m.id === "never").available).toBe(true);
    await O.json("PATCH", "/api/settings/approvals", { mode: "never" });
    expect((await O.json("GET", "/api/settings/approvals")).mode).toBe("never");
    await O.json("PATCH", "/api/settings/approvals", { mode: "ask" });
  });
});

describe("draft cards over HTTP", () => {
  let max: Client;
  let zoe: Client;
  let zoeId = "";
  let botId = "";

  async function pending(createdBy: string, args: Record<string, unknown>) {
    const run = crypto.randomUUID();
    const id = crypto.randomUUID();
    await owner.query(
      "insert into bot_runs (id, tenant_id, bot_id, trigger, input, status, created_by) values ($1, $2, $3, 'manual', 'Tell Ana', 'waiting_approval', $4)",
      [run, tenantA, botId, createdBy],
    );
    await owner.query(
      "insert into bot_approvals (id, tenant_id, run_id, bot_id, tool_call_id, tool, effect, args, expires_at) values ($1, $2, $3, $4, 't1', 'mail.send', 'send', $5, now() + interval '1 day')",
      [id, tenantA, run, botId, JSON.stringify(args)],
    );
    return id;
  }
  const row = async (id: string) =>
    (await owner.query("select status, args, edited_args from bot_approvals where id = $1", [id])).rows[0];

  beforeAll(async () => {
    const base = saas.APP_URL as string;
    const outbox = saas.MAIL_OUTBOX_DIR as string;
    max = await signIn(base, outbox, "max@rules-a.example");
    await A.json("POST", "/api/admin/invitations", { email: "zoe@rules-a.example", role: "member" }, 201);
    zoe = await join("zoe@rules-a.example");
    zoeId = (await zoe.json("GET", "/api/me")).user.id;
    botId = crypto.randomUUID();
    await owner.query(
      "insert into bots (id, tenant_id, name, instructions, created_by) values ($1, $2, 'Mailer', 'Answer mail.', $3)",
      [botId, tenantA, zoeId],
    );
  });

  it("only the person who asked (or an admin) can send; the edited version is what is stored to send", async () => {
    const id = await pending(zoeId, { to: "ana@client.org", subject: "Invoice", body: "Paid." });
    const list = (await zoe.json("GET", "/api/bots/approvals")).approvals;
    expect(list.find((a: any) => a.id === id)).toMatchObject({ tool: "mail.send", status: "pending" });
    const no = await max.req("POST", `/api/bots/approvals/${id}`, { decision: "send", edits: { subject: "Hacked" } });
    expect(no.status).toBe(403);
    expect((await row(id)).status).toBe("pending");
    const ok = await zoe.json("POST", `/api/bots/approvals/${id}`, {
      decision: "send",
      edits: { subject: "Invoice 4471 is paid", body: "Hello Ana, it was paid." },
    });
    expect(ok.approval).toEqual({ id, status: "approved", edited: true });
    const r = await row(id);
    expect(r.args.subject).toBe("Invoice");
    expect(r.edited_args).toEqual({
      to: "ana@client.org",
      subject: "Invoice 4471 is paid",
      body: "Hello Ana, it was paid.",
    });
    const [act] = (
      await owner.query(
        "select detail, actor_email from activity_log where target_id = $1 and action = 'bot.approval.approve'",
        [id],
      )
    ).rows;
    expect(act).toMatchObject({ actor_email: "zoe@rules-a.example", detail: { edited: ["subject", "body"] } });
    expect((await zoe.req("POST", `/api/bots/approvals/${id}`, { decision: "send" })).status).toBe(409);
  });

  it("a bad edit is refused and nothing changes; an admin can discard", async () => {
    const id = await pending(zoeId, { to: "ana@client.org", subject: "Invoice", body: "Paid." });
    const bad = await zoe.req("POST", `/api/bots/approvals/${id}`, { decision: "send", edits: { to: "ana" } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("invalid_edit");
    expect(await row(id)).toMatchObject({ status: "pending", edited_args: null });
    await A.json("POST", `/api/bots/approvals/${id}`, { decision: "discard" });
    expect(await row(id)).toMatchObject({ status: "rejected", edited_args: null });
    expect(
      (await owner.query("select 1 from activity_log where target_id = $1 and action = 'bot.approval.reject'", [id]))
        .rowCount,
    ).toBe(1);
  });
});
