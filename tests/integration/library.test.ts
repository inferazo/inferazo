import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * The Library over HTTP (saas, two tenants): Inferazo's signed items, preview and install (a copy: the bot, its own
 * skills, routines paused), uninstall, "Share as template" with admin approval, community items, and bot files
 * moved between workspaces. Members look; only admins install. Another workspace sees none of it.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let B: Client;
let mem: Client;

beforeAll(async () => {
  ({ c: A } = await newTenant(base, outbox, "ann@lib-a.example", "Library A"));
  ({ c: B } = await newTenant(base, outbox, "bob@lib-b.example", "Library B"));
  await A.json("POST", "/api/admin/invitations", { email: "max@lib-a.example", role: "member" }, 201);
  mem = await signIn(base, outbox, "max@lib-a.example");
  const inv = (await A.json("GET", "/api/admin/members")).invitations.find((i: any) => i.email === "max@lib-a.example");
  await mem.json("POST", "/api/invitations/accept", { id: inv.id });
});

afterAll(async () => {});

describe("the Library", () => {
  it("lists Inferazo's items as verified; members may look but not install", async () => {
    const l = await mem.json("GET", "/api/marketplace");
    expect(l.catalog.signature).toBe("good");
    const fd = l.inferazo.find((i: any) => i.key === "inferazo:bot:front-desk");
    expect(fd).toMatchObject({ kind: "bot", verified: true, installs: [] });
    expect(l.inferazo.every((i: any) => i.verified)).toBe(true);
    expect(l.canManage).toBe(false);
    expect((await mem.post("/api/marketplace/install", { key: "inferazo:bot:front-desk" })).status).toBe(403);
  });

  it("previews what a bot adds: instructions, skills, routines paused, the apps it needs", async () => {
    const { preview } = await A.json("GET", "/api/marketplace/preview?key=inferazo:bot:front-desk");
    expect(preview.bot.instructions).toContain("front desk");
    expect(preview.bot.skills.map((s: any) => s.name)).toEqual(["referral-letter"]);
    expect(preview.bot.routines[0].when).toMatch(/every weekday at 08:00, paused/);
    expect(preview.bot.needs.map((n: any) => [n.id, n.connected])).toEqual([
      ["mail", []],
      ["calendar", []],
    ]);
    expect((await A.get("/api/marketplace/preview?key=inferazo:bot:nope")).status).toBe(404);
  });

  it("install copies the bot with its own skill and a paused routine; again makes a second copy; uninstall removes it", async () => {
    const r = await A.json("POST", "/api/marketplace/install", { key: "inferazo:bot:front-desk" }, 201);
    const bot = (await A.json("GET", `/api/bots/${r.botId}`)).bot;
    expect(bot).toMatchObject({ name: "Front Desk", scopes: { workspace: "read", routines: "read_write" } });
    const k = (await A.json("GET", `/api/bots/${r.botId}/skills`)).skills;
    expect(k.find((s: any) => s.name === "referral-letter")).toMatchObject({ source: "bot", enabled: true });
    const routines = (await A.json("GET", "/api/bots/routines")).routines.filter((x: any) => x.botId === r.botId);
    expect(routines).toHaveLength(1);
    expect(routines[0]).toMatchObject({ name: "Morning inbox summary", enabled: false });
    const again = await A.json("POST", "/api/marketplace/install", { key: "inferazo:bot:front-desk" }, 201);
    expect((await A.json("GET", `/api/bots/${again.botId}`)).bot.name).toBe("Front Desk 2");
    await A.json("DELETE", `/api/marketplace/installs/${again.installId}`);
    expect((await A.get(`/api/bots/${again.botId}`)).status).toBe(404);
    expect((await A.json("GET", "/api/bots/routines")).routines.some((x: any) => x.botId === again.botId)).toBe(false);
    const l = await A.json("GET", "/api/marketplace");
    expect(l.installs.map((i: any) => i.id)).toEqual([r.installId]);
  });

  it("a library skill becomes a workspace-wide skill and goes with its uninstall", async () => {
    const r = await A.json("POST", "/api/marketplace/install", { key: "inferazo:skill:month-end-close" }, 201);
    const s = (await A.json("GET", "/api/agent-skills")).skills.find((x: any) => x.name === "month-end-close");
    expect(s).toMatchObject({ scope: "library", origin: { kind: "library" } });
    await A.json("DELETE", `/api/marketplace/installs/${r.installId}`);
    expect((await A.json("GET", "/api/agent-skills")).skills.some((x: any) => x.name === "month-end-close")).toBe(
      false,
    );
  });

  it("Share as template waits for an admin's approval before anyone else sees or installs it", async () => {
    const bot = (
      await A.json("POST", "/api/bots", { name: "Intake Clerk", instructions: "Log new client enquiries." }, 201)
    ).bot;
    await A.json(
      "POST",
      "/api/agent-skills",
      {
        scope: "bot",
        botId: bot.id,
        body: "---\nname: intake-steps\ndescription: How we log an enquiry.\n---\n\n1. Log it.",
      },
      201,
    );
    expect((await mem.post("/api/marketplace/items", { botId: bot.id })).status).toBe(403);
    const shared = (
      await A.json("POST", "/api/marketplace/items", { botId: bot.id, description: "Logs enquiries" }, 201)
    ).item;
    expect(shared.status).toBe("pending");
    expect((await mem.json("GET", "/api/marketplace")).shared.map((i: any) => i.key)).not.toContain(shared.key);
    expect((await A.post("/api/marketplace/install", { key: shared.key })).status).toBe(409);
    // Another workspace can't see, approve or install it.
    expect((await B.json("GET", "/api/marketplace")).shared).toEqual([]);
    expect((await B.post(`/api/marketplace/items/${shared.id}/review`, { decision: "approve" })).status).toBe(404);
    expect((await B.post("/api/marketplace/install", { key: shared.key })).status).toBe(404);
    expect((await mem.post(`/api/marketplace/items/${shared.id}/review`, { decision: "approve" })).status).toBe(403);
    await A.json("POST", `/api/marketplace/items/${shared.id}/review`, { decision: "approve" });
    expect((await A.post(`/api/marketplace/items/${shared.id}/review`, { decision: "reject" })).status).toBe(409);
    expect((await mem.json("GET", "/api/marketplace")).shared.find((i: any) => i.key === shared.key)).toMatchObject({
      status: "approved",
      verified: false,
    });
    const r = await A.json("POST", "/api/marketplace/install", { key: shared.key }, 201);
    expect((await A.json("GET", `/api/bots/${r.botId}`)).bot.name).toBe("Intake Clerk 2");
    expect(
      (await A.json("GET", `/api/bots/${r.botId}/skills`)).skills.some((s: any) => s.name === "intake-steps"),
    ).toBe(true);
  });

  it("a bot file moves a bot to another workspace: preview, then install with its skills and paused routines", async () => {
    const r = await A.json("POST", "/api/marketplace/install", { key: "inferazo:bot:accounts-assistant" }, 201);
    const res = await A.get(`/api/bots/${r.botId}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("accounts-assistant.inferazo-bot.json");
    const text = await res.text();
    const file = JSON.parse(text);
    expect(file).toMatchObject({ format: "inferazo.bot/1", bot: { name: "Accounts Assistant" } });
    expect(JSON.stringify(file)).not.toMatch(/tenant|connectorId|secret/i);
    expect((await B.get(`/api/bots/${r.botId}/export`)).status).toBe(404);

    const fd = new FormData();
    fd.set("file", new File([text], "accounts.inferazo-bot.json"));
    fd.set("preview", "1");
    const pv = await B.json("POST", "/api/marketplace/import", fd);
    expect(pv.preview.bot.skills.map((s: any) => s.name)).toEqual(["month-end-close"]);
    expect((await B.json("GET", "/api/bots")).bots).toEqual([]);
    const fd2 = new FormData();
    fd2.set("file", new File([text], "accounts.inferazo-bot.json"));
    const done = await B.json("POST", "/api/marketplace/import", fd2, 201);
    expect((await B.json("GET", "/api/bots/routines")).routines.filter((x: any) => x.botId === done.botId)).toEqual([
      expect.objectContaining({ enabled: false }),
    ]);

    const agent = new FormData();
    agent.set(
      "file",
      new File(
        ["---\nname: contract-reader\ndescription: Reads contracts\n---\n\nYou read contracts."],
        "contract-reader.md",
      ),
    );
    expect((await B.json("POST", "/api/marketplace/import", agent, 201)).name).toBe("Contract Reader");
    const bad = new FormData();
    bad.set("file", new File(['{"format":"something"}'], "x.json"));
    expect((await B.post("/api/marketplace/import", bad)).status).toBe(422);
  });

  it("community items come only from public GitHub addresses", async () => {
    expect((await A.post("/api/marketplace/import", { url: "https://evil.example/bot.json" })).status).toBe(400);
    expect((await mem.post("/api/marketplace/import", { url: "https://github.com/a/b" })).status).toBe(403);
  });
});
