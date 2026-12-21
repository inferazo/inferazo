import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, newTenant, signIn } from "./helpers";

/**
 * The bot terminal on agent computers (fake desktops and fake model): off by default and refused when off; an admin
 * switches it on per bot, in the trial and on an install; a command's output reaches the model and the step log,
 * only the command text reaches the activity log; curl to a site that is not allowed fails; an install waits for a
 * person; the admin's own terminal needs Take over.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("fakeLlm") as string;

async function until(c: Client, id: string, ok: (s: any) => boolean, tries = 100) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `session never got there: ${JSON.stringify({ status: s?.status, steps: s?.steps?.map((x: any) => x.summary) })}`,
  );
}

for (const [mode, env] of [
  ["saas", saas],
  ["onprem", onprem],
] as const) {
  describe(`${mode}: the bot terminal`, () => {
    const base = env.APP_URL as string;
    const outbox = env.MAIL_OUTBOX_DIR as string;
    let A: Client;
    let botId = "";

    beforeAll(async () => {
      if (mode === "saas") ({ c: A } = await newTenant(base, outbox, "tia@term-saas.example", "Term SaaS"));
      else {
        const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
        A =
          a && (await a.get("/api/me")).status === 200
            ? a
            : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
      }
    });

    it("is off by default: no run_command for the bot, and the switch refuses unknown bots", async () => {
      const first = await A.json("GET", "/api/computer-sessions");
      expect(first.settings.terminalBots).toEqual([]);
      expect((await A.req("PUT", "/api/computers/settings", { terminalBots: ["no-such-bot"] })).status).toBe(400);
      if (mode === "saas") {
        // the trial runs demo tasks only: the bot is its helper bot, made by the first session
        botId = first.bots.find((b: any) => /helper/i.test(b.name))?.id ?? first.bots[0]?.id ?? "";
        if (!botId) {
          const { id } = await A.json("POST", "/api/computer-sessions", { taskKey: first.tasks[0].key }, 201);
          const s = await until(A, id, (x) => !!x.botId);
          botId = s.botId;
          await A.json("POST", `/api/computer-sessions/${id}/stop`).catch(() => null);
          await until(A, id, (x) => !x.active);
          expect(s.terminal).toBeNull();
        }
        return;
      }
      const { id } = await A.json("POST", "/api/computer-sessions", { task: "TERMINAL-TEST off" }, 201);
      const s = await until(A, id, (x) => !x.active);
      botId = s.botId;
      expect(s.terminal).toBeNull();
      expect(s.answer ?? s.error ?? "").toMatch(/no terminal offered/);
    }, 90_000);

    it("an admin switches it on for one bot (logged); commands run with output, curl off the list fails, installs wait", async () => {
      if (mode === "saas") return; // the trial runs demo tasks only; the switch itself is checked below
      const r = await A.json("PUT", "/api/computers/settings", { terminalBots: [botId], alwaysAsk: "python3\n/([/" });
      expect(r.settings.terminalBots).toEqual([botId]);
      expect(r.settings.alwaysAsk).toEqual(["python3"]);
      const { id } = await A.json("POST", "/api/computer-sessions", { task: "TERMINAL-TEST on", botId }, 201);
      let s = await until(A, id, (x) => x.status === "waiting_approval");
      expect(s.approval.tool).toBe("run_command");
      expect(JSON.stringify(s.approval)).toMatch(/pip install pandas/);
      const steps = s.steps.map((x: any) => x.summary);
      expect(steps).toEqual(expect.arrayContaining(["Run: echo hello-terminal", "Run: curl https://evil.example/x"]));
      const echo = s.steps.find((x: any) => x.summary === "Run: echo hello-terminal");
      expect(echo.result).toMatch(/exit code 0\]\nhello-terminal/);
      const curl = s.steps.find((x: any) => x.summary === "Run: curl https://evil.example/x");
      expect(curl.result).toMatch(/403/);
      expect(curl.isError).toBe(true);
      expect(s.terminal.on).toBe(true);
      expect(s.terminal.log).toMatch(/echo hello-terminal\nhello-terminal/);
      expect(s.terminal.canOpen).toBe(false);
      // the model saw the output
      expect(JSON.stringify(await fakeRequests(fake))).toContain("CONNECT tunnel failed, response 403");
      // the admin's terminal needs Take over
      expect((await A.req("POST", `/api/computer-sessions/${id}/terminal`)).status).toBe(409);
      await A.json("POST", `/api/gateway/approvals/${s.approval.id}`, { decision: "approve" });
      s = await until(A, id, (x) => !x.active);
      expect(s.status, JSON.stringify(s.steps.map((x: any) => x.summary))).toBe("done");
      const act = await A.req("GET", "/api/activity?limit=300");
      const text = await act.text();
      expect(text).toContain("computer.terminal_settings");
      expect(text).toContain("computer.command");
      expect(text).toContain("echo hello-terminal");
      expect(text).not.toContain("CONNECT tunnel failed"); // command text only, never output
    }, 120_000);

    it("the switch is admin-only and works in both modes; off again refuses at once", async () => {
      expect((await A.json("PUT", "/api/computers/settings", { terminalBots: [botId] })).settings.terminalBots).toEqual(
        [botId],
      );
      await A.json("POST", "/api/admin/invitations", { email: `m-${mode}@term.example`, role: "member" }, 201).catch(
        () => null,
      );
      const M = await signIn(base, outbox, `m-${mode}@term.example`);
      const inv = (await A.json("GET", "/api/admin/members")).invitations.find(
        (i: any) => i.email === `m-${mode}@term.example`,
      );
      if (inv) await M.json("POST", "/api/invitations/accept", { id: inv.id });
      expect((await M.req("PUT", "/api/computers/settings", { terminalBots: [] })).status).toBe(403);
      expect((await A.json("PUT", "/api/computers/settings", { terminalBots: [] })).settings.terminalBots).toEqual([]);
    });
  });
}
