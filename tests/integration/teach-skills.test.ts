import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, newTenant, signIn } from "./helpers";

/**
 * Teach a task (fake desktops: COMPUTERS_RUNNER=fake replays a canned demonstration of finding invoice INV-1043,
 * with a password typed on the way): a person teaches, the steps show live, a password never reaches the step list,
 * the model or the draft, the draft is reviewed and saved as the bot's skill (SKILL.md), and Run has the bot follow
 * it with its normal loop, stopping to ask a person when the screen does not match.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("fakeLlm") as string;
const SECRET = "Teach-Secret-Pass-7731";

async function until(c: Client, path: string, ok: (s: any) => boolean, tries = 120) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", path);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`never got there: ${JSON.stringify({ status: s?.status })}`);
}

describe("onprem: Teach a task", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let M: Client;
  let botId = "";
  let teachId = "";
  let draft = "";
  let skillId = "";

  beforeAll(async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    await A.req("POST", "/api/admin/invitations", { email: "theo@harbor.example", role: "member" });
    M = await signIn(base, outbox, "theo@harbor.example");
    const { invitations } = await A.json("GET", "/api/admin/members");
    const inv = invitations.find((i: any) => i.email === "theo@harbor.example");
    if (inv) await M.req("POST", "/api/invitations/accept", { id: inv.id });
    const bot = await A.json(
      "POST",
      "/api/bots",
      { name: `Finance helper ${Date.now() % 100000}`, instructions: "Finance." },
      201,
    );
    botId = bot.id ?? bot.bot?.id;
  });

  it("only admins teach, from an allowed site", async () => {
    expect((await M.req("POST", "/api/teach", { botId })).status).toBe(403);
    const r = await A.req("POST", "/api/teach", { botId, startUrl: "http://169.254.169.254/latest/" });
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("site_not_allowed");
  });

  it("records what the person does, live, without the password", async () => {
    const t = await A.json(
      "POST",
      "/api/teach",
      { botId, startUrl: "http://demo.inferazo.test/invoices/", title: "Look up an invoice" },
      201,
    );
    teachId = t.id;
    expect(t.url).toMatch(/^\/desk\/[\w-]+\.[\w-]+\/vnc\.html\?/);
    expect(t.interactive).toBe(true);
    // The computer is in use: no second task or teaching session.
    expect((await A.req("POST", "/api/computer-sessions", { task: "anything", botId })).status).toBe(409);
    const first = await A.json("GET", `/api/teach/${teachId}`);
    expect(first.status).toBe("teaching");
    const all = await until(A, `/api/teach/${teachId}`, (s) => s.steps.length >= 8);
    expect(all.steps.map((s: any) => s.summary)).toEqual(
      expect.arrayContaining([
        "Opened http://demo.inferazo.test/invoices/",
        'Typed a password into field "Password" (not recorded)',
        'Typed "INV-1043" into field "Invoice number or supplier"',
        'Clicked button "Search"',
        'Clicked link "INV-1043"',
      ]),
    );
    expect(JSON.stringify(all)).not.toContain(SECRET);
    expect((await M.req("PATCH", `/api/teach/${teachId}`, { narration: "x" })).status).toBe(403);
    await A.json("PATCH", `/api/teach/${teachId}`, { narration: "Look an invoice up by number. Never mark it paid." });
  });

  it("Finish writes a draft skill for review; the model never saw the password", { timeout: 150_000 }, async () => {
    const d = await A.json("POST", `/api/teach/${teachId}/finish`, {});
    expect(d.status).toBe("done");
    draft = d.draft;
    expect(draft).toMatch(/^---\nname: look-up-an-invoice\n/);
    expect(draft).toMatch(
      /inferazo-inputs: \[\{"name":"invoice_number","description":"The invoice number","example":"INV-1043"\}\]/,
    );
    expect(draft).toMatch(/## Steps\n1\. Type \{invoice_number\}/);
    expect(draft).toMatch(/Never mark an invoice paid/);
    expect(draft).not.toContain(SECRET);
    expect(d.recording).toBe(`/api/computer-sessions/${teachId}/recording`);
    const reqs = await fakeRequests(fake);
    const drafting = reqs.filter((r: any) => String(r.body.messages[0]?.content).startsWith("You turn a recorded"));
    expect(drafting.length).toBeGreaterThan(0);
    expect(JSON.stringify(reqs)).not.toContain(SECRET);
    expect((await A.req("POST", `/api/teach/${teachId}/finish`, {})).status).toBe(409);
    const s = await A.json("GET", `/api/computer-sessions/${teachId}`);
    expect(s.mode).toBe("teach");
  });

  it("saves the reviewed draft as the bot's skill; members see it but cannot change it", async () => {
    const edited = draft.replace("Click the link with the invoice number.", 'Click the link "{invoice_number}".');
    expect((await M.req("POST", "/api/skills", { skillMd: edited, sessionId: teachId })).status).toBe(403);
    expect((await A.req("POST", "/api/skills", { skillMd: "nonsense", sessionId: teachId })).status).toBe(400);
    const s = await A.json("POST", "/api/skills", { skillMd: edited, sessionId: teachId }, 201);
    skillId = s.id;
    expect(s).toMatchObject({ botId, kind: "skill", status: "draft", source: "teach", sessionId: teachId });
    expect(s.skillMd).toContain('Click the link "{invoice_number}"');
    const mine = await M.json("GET", `/api/skills?botId=${botId}`);
    expect(mine.skills.map((x: any) => x.id)).toContain(skillId);
    expect(mine.admin).toBe(false);
    expect((await A.json("GET", `/api/teach/${teachId}`)).skillId).toBe(skillId);
    for (const a of ["computer.teach_start", "computer.teach_finish", "skill.save"]) {
      const list = await A.json("GET", `/api/activity?action=${a}`);
      expect(list.activity.length, a).toBeGreaterThan(0);
    }
  });

  it("Run: the bot follows the skill, and stops to ask when the screen does not match", async () => {
    const missing = await A.req("POST", `/api/skills/${skillId}/run`, { inputs: {} });
    expect(missing.status).toBe(400);
    expect((await M.req("POST", `/api/skills/${skillId}/run`, { inputs: { invoice_number: "INV-1043" } })).status).toBe(
      403,
    );
    const r = await A.json("POST", `/api/skills/${skillId}/run`, { inputs: { invoice_number: "INV-1043" } }, 201);
    const s = await until(A, `/api/computer-sessions/${r.id}`, (x) => x.status === "waiting_person");
    expect(s.needs).toBe("The screen does not match the skill: there is no Search button");
    expect(s.skillId).toBe(skillId);
    expect(s.steps.some((x: any) => x.summary.startsWith("Asks you: The screen does not match"))).toBe(true);
    const reqs = await fakeRequests(fake);
    const loop = JSON.stringify(
      reqs.filter((x: any) => String(x.body.messages[0]?.content).startsWith("You operate")).at(-1),
    );
    expect(loop).toContain('Follow the skill \\"Look up an invoice\\"');
    expect(loop).toContain("Type INV-1043 into");
    await A.json("POST", `/api/computer-sessions/${r.id}/stop`);
    await until(A, `/api/computer-sessions/${r.id}`, (x) => !x.active);
  });

  it("Stop ends a teaching session and removes the desktop; edit and remove a skill", async () => {
    const t = await A.json("POST", "/api/teach", { botId, title: "Nothing" }, 201);
    await A.json("POST", `/api/computer-sessions/${t.id}/stop`);
    await until(A, `/api/teach/${t.id}`, (x) => x.status === "stopped");
    const got = await A.json("GET", `/api/skills/${skillId}`);
    const u = await A.json("PUT", `/api/skills/${skillId}`, {
      skillMd: got.skillMd.replace("Look up an invoice", "Look up one invoice"),
    });
    expect(u.title).toBe("Look up one invoice");
    expect((await M.req("DELETE", `/api/skills/${skillId}`)).status).toBe(403);
    await A.json("DELETE", `/api/skills/${skillId}`);
    expect((await A.req("GET", `/api/skills/${skillId}`)).status).toBe(404);
  });
});

describe("saas: skills open public websites only", () => {
  it("runs a skill on a public site on Inferazo Cloud, never one for an internal site", async () => {
    const { c } = await newTenant(
      saas.APP_URL as string,
      saas.MAIL_OUTBOX_DIR as string,
      "sky@teach-saas.example",
      "Teach SaaS",
    );
    const md = `---\nname: wiki-lookup\ndescription: Look a word up.\nmetadata:\n  inferazo-domains: ["en.wikipedia.org"]\n---\n# Wiki lookup\n\n1. Search.`;
    const s = await c.json("POST", "/api/skills", { skillMd: md }, 201);
    const r = await c.json("POST", `/api/skills/${s.id}/run`, {}, 201);
    await c.json("POST", `/api/computer-sessions/${r.id}/stop`);
    for (const site of ["intranet.corp", "10.0.0.5", "169.254.169.254", "app.inferazo.com"]) {
      const other = md.replace("en.wikipedia.org", site).replace("wiki-lookup", "intranet");
      expect((await c.req("POST", "/api/skills", { skillMd: other })).status, site).toBe(400);
    }
  });
});
