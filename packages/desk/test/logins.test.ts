import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LoopStep, type ModelMessage, runComputerTask, systemPrompt } from "../src/agent.ts";
import { STAFF_ACCOUNTS, STAFF_COOKIE, staffToken } from "../src/demo-sites.ts";
import { DEMO_HOST, demoTask, LOGIN_TASKS } from "../src/demo-tasks.ts";
import { createEgress, keepsCookies } from "../src/egress.ts";

/**
 * Saved logins on the desk side: the demo portal's staff sign-in (2-step for peter.otieno), the egress proxy keeping
 * cookies only for a desktop's login hosts (and while a person has control), and the loop using a saved password or
 * asking a person.
 */
const TOKEN = "t";
// An upstream "intranet" site on 127.0.0.1 that echoes the cookie it got and sets one.
const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    res.writeHead(200, { "set-cookie": "sid=abc; Path=/", "content-type": "text/plain" });
    res.end(`cookie=${req.headers.cookie ?? ""};method=${req.method};body=${Buffer.concat(chunks).toString()}`);
  });
});
// The test site listens on 127.0.0.1; it stands for a public address (loopback itself is never reachable).
const e = createEgress({
  controlToken: TOKEN,
  allowPrivate: true,
  resolve: async () => ["203.0.113.10"],
  dial: () => "127.0.0.1",
});
let pp = 0;
let cp = 0;
let up = 0;
beforeAll(async () => {
  await new Promise<void>((r) => e.proxy.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => e.control.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  pp = (e.proxy.address() as AddressInfo).port;
  cp = (e.control.address() as AddressInfo).port;
  up = (upstream.address() as AddressInfo).port;
});
afterAll(() => {
  e.proxy.close();
  e.control.close();
  upstream.close();
});

function via(method: string, url: string, o: { cookie?: string; body?: string } = {}) {
  return new Promise<{ status: number; text: string; setCookie: string[]; location?: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: pp,
        method,
        path: url,
        headers: {
          ...(o.cookie ? { cookie: o.cookie } : {}),
          ...(o.body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        },
      },
      (res) => {
        const c: Buffer[] = [];
        res.on("data", (b: Buffer) => c.push(b));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(c).toString(),
            setCookie: (res.headers["set-cookie"] as string[] | undefined) ?? [],
            location: res.headers.location,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}
const control = (method: string, body: unknown) =>
  fetch(`http://127.0.0.1:${cp}/__desk`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const cookieOf = (setCookie: string[], name: string) =>
  setCookie.find((c) => c.startsWith(`${name}=`))?.split(";")[0] ?? "";

describe("egress: cookies only for a desktop's login sites", () => {
  it("strips cookies (forms still go, without them) for allowed sites without a saved login", async () => {
    await control("PUT", { ip: "127.0.0.1", allow: ["intranet.example.com"] });
    const r = await via("GET", `http://intranet.example.com:${up}/`, { cookie: "sid=old" });
    expect(r.text).toMatch(/^cookie=;method=GET/);
    expect(r.setCookie).toEqual([]);
    const form = await via("POST", `http://intranet.example.com:${up}/login`, { cookie: "sid=old", body: "a=1" });
    expect(form.text).toBe("cookie=;method=POST;body=a=1");
    expect(form.setCookie).toEqual([]);
    // demo portal: the sign-in cookie never comes back, so the staff area stays behind its sign-in
    const login = await via("POST", `http://${DEMO_HOST}/staff/login`, {
      body: "username=mary.wanjiru&password=Northgate-Demo-2026%21",
    });
    expect(login.status).toBe(302);
    expect(login.setCookie).toEqual([]);
  });

  it("keeps cookies (both ways) and lets forms through for the bot's login hosts only", async () => {
    await control("PUT", { ip: "127.0.0.1", allow: ["intranet.example.com", "other.example.com"] });
    const p = await control("PATCH", { ip: "127.0.0.1", cookieHosts: ["intranet.example.com", "evil.example.org"] });
    // a login host must be on the allow-list: evil.example.org is dropped
    expect((await p.json()).cookieHosts).toEqual(["intranet.example.com"]);
    const r = await via("POST", `http://intranet.example.com:${up}/login`, { cookie: "sid=old", body: "a=1" });
    expect(r.text).toBe("cookie=sid=old;method=POST;body=a=1");
    expect(r.setCookie[0]).toMatch(/^sid=abc/);
    const o = await via("GET", `http://other.example.com:${up}/`, { cookie: "sid=old" });
    expect(o.text).toMatch(/^cookie=;/);
    expect(o.setCookie).toEqual([]);
  });

  it("while a person has control, cookies pass for every allowed site; after Give back only login hosts", async () => {
    await control("PUT", { ip: "127.0.0.1", allow: ["other.example.com"] });
    await control("PATCH", { ip: "127.0.0.1", person: true });
    expect((await via("GET", `http://other.example.com:${up}/`, { cookie: "x=1" })).text).toMatch(/^cookie=x=1/);
    await control("PATCH", { ip: "127.0.0.1", person: false });
    expect((await via("GET", `http://other.example.com:${up}/`, { cookie: "x=1" })).text).toMatch(/^cookie=;/);
    expect(keepsCookies({ person: false, cookieHosts: [], allow: [] }, DEMO_HOST)).toBe(false);
    expect(keepsCookies({ person: true, cookieHosts: [], allow: [] }, DEMO_HOST)).toBe(true);
    expect(keepsCookies({ person: true, cookieHosts: [], allow: [] }, "elsewhere.com")).toBe(false);
  });
});

describe("demo portal staff sign-in", () => {
  it("signs in, asks peter.otieno for a 2-step code, and an expired cookie goes back to the sign-in", async () => {
    await control("PUT", { ip: "127.0.0.1", allow: [], cookieHosts: [DEMO_HOST] });
    const first = await via("GET", `http://${DEMO_HOST}/staff/`);
    expect(first.status).toBe(302);
    expect(first.location).toMatch(/^\/staff\/login/);
    const bad = await via("POST", `http://${DEMO_HOST}/staff/login`, { body: "username=mary.wanjiru&password=nope" });
    expect(bad.status).toBe(401);
    const ok = await via("POST", `http://${DEMO_HOST}/staff/login`, {
      body: "username=mary.wanjiru&password=Northgate-Demo-2026%21",
    });
    const sid = cookieOf(ok.setCookie, STAFF_COOKIE);
    expect(sid).toBeTruthy();
    const page = await via("GET", `http://${DEMO_HOST}/staff/`, { cookie: sid });
    expect(page.text).toMatch(/Leave balance<\/th><td>17 days/);
    // a two-step account
    const p1 = await via("POST", `http://${DEMO_HOST}/staff/login`, {
      body: `username=peter.otieno&password=${encodeURIComponent(STAFF_ACCOUNTS["peter.otieno"]?.password ?? "")}`,
    });
    expect(p1.location).toBe("/staff/verify");
    const pre = cookieOf(p1.setCookie, "ngpre");
    const v = await via("GET", `http://${DEMO_HOST}/staff/verify`, { cookie: pre });
    expect(v.text).toMatch(/autocomplete="one-time-code"/);
    const p2 = await via("POST", `http://${DEMO_HOST}/staff/verify`, { cookie: pre, body: "code=246810" });
    expect(cookieOf(p2.setCookie, STAFF_COOKIE)).toBeTruthy();
    // expired
    const old = `${STAFF_COOKIE}=${staffToken("mary.wanjiru", Date.now() - 1000)}`;
    expect((await via("GET", `http://${DEMO_HOST}/staff/`, { cookie: old })).status).toBe(302);
    // the password is never recorded, only the username and the outcome
    expect(JSON.stringify(e.events)).not.toMatch(/Northgate-Demo-2026|Otieno-Demo-2026/);
    const t = demoTask("staff_leave", true);
    expect(t).toBe(LOGIN_TASKS[0]);
    expect(demoTask("staff_leave")).toBeUndefined();
  });
});

describe("the loop with saved logins", () => {
  const PASSWORD = "Vault-Test-Pass-9137";
  function deps(pages: string[], calls: { tool: string; args: Record<string, unknown> }[], extra = {}) {
    let i = 0;
    const steps: LoopStep[] = [];
    const sent: ModelMessage[][] = [];
    const asked: string[] = [];
    const host = DEMO_HOST;
    return {
      steps,
      sent,
      asked,
      d: {
        call: async (tool: string, args: Record<string, unknown>) => {
          calls.push({ tool, args });
          if (tool === "screenshot") {
            const p = pages[Math.min(i, pages.length - 1)];
            const login = p === "login" ? { host, password: true } : p === "code" ? { host, otp: true } : { host };
            return { text: `screen ${p}`, meta: { url: `http://${host}/staff/`, image: "AAAA", login } };
          }
          if (tool === "sign_in") {
            i++;
            return pages[i] === "code"
              ? { text: "NEEDS_PERSON: demo.inferazo.test asks for a 2-step verification code", isError: true }
              : { text: "Signed in to demo.inferazo.test." };
          }
          return { text: "ok" };
        },
        model: async (m: ModelMessage[]) => {
          sent.push(m);
          return { text: '{"thought":"read","action":{"tool":"done","answer":"17 days"}}', costUsd: 0 };
        },
        waitApproval: async () => ({ status: "approved" }),
        onStep: async (s: LoopStep) => {
          steps.push(s);
        },
        control: async () => "run" as const,
        needPerson: async (why: string) => {
          asked.push(why);
          i++;
          return "run" as const;
        },
        sleep: async () => {},
        ...extra,
      },
    };
  }
  const opts = (passwordSites: string[]) => ({
    task: "leave balance",
    maxSteps: 10,
    deadline: Date.now() + 60_000,
    logins: { passwordSites },
  });

  it("an expired session shows the sign-in page: the saved password is used without asking the model", async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const t = deps(["login", "in"], calls);
    const out = await runComputerTask(t.d, opts([DEMO_HOST]));
    expect(out.status).toBe("done");
    expect(calls.filter((c) => c.tool === "sign_in")).toEqual([{ tool: "sign_in", args: { site: DEMO_HOST } }]);
    expect(t.asked).toEqual([]);
    // one model call, on the signed-in page; nothing about a password in it
    expect(t.sent).toHaveLength(1);
    expect(JSON.stringify(t.sent)).not.toContain(PASSWORD);
    expect(JSON.stringify(t.steps)).not.toContain(PASSWORD);
    expect(systemPrompt({ passwordSites: [DEMO_HOST] })).toMatch(/sign_in \{"site"/);
  });

  it("a 2-step code page after the password asks a person, then goes on", async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const t = deps(["login", "code", "in"], calls);
    const out = await runComputerTask(t.d, opts([DEMO_HOST]));
    expect(out.status).toBe("done");
    expect(t.asked[0]).toMatch(/2-step verification code/);
    expect(t.steps.some((s) => s.kind === "approval" && /Needs you to finish signing in/.test(s.summary))).toBe(true);
  });

  it("no saved password: asks a person to sign in", async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const t = deps(["login", "in"], calls);
    const out = await runComputerTask(t.d, opts([]));
    expect(out.status).toBe("done");
    expect(calls.some((c) => c.tool === "sign_in")).toBe(false);
    expect(t.asked[0]).toMatch(/no saved password/);
  });

  it("Stop while waiting for a person ends the run", async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const t = deps(["code"], calls, { needPerson: async () => "stop" as const });
    expect((await runComputerTask(t.d, opts([]))).status).toBe("stopped");
  });

  it("without saved logins (the trial) nothing changes: the model decides", async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const t = deps(["login"], calls);
    const out = await runComputerTask(t.d, { task: "x", maxSteps: 5, deadline: Date.now() + 60_000 });
    expect(out.status).toBe("done");
    expect(t.asked).toEqual([]);
    expect(t.sent[0]?.[0]?.content).not.toMatch(/sign_in/);
  });
});

describe("Take over while the model is choosing a step", () => {
  it("drops the step: nothing reaches the computer until the person gives it back", async () => {
    const calls: string[] = [];
    let controls = 0;
    // run (top of loop) -> pause (the person took over while the model was thinking) -> pause -> run (given back)
    const seq = ["run", "pause", "pause", "run", "run", "run"] as const;
    let modelCalls = 0;
    const out = await runComputerTask(
      {
        call: async (tool) => {
          calls.push(tool);
          return tool === "screenshot" ? { text: "screen", meta: { image: "AAAA" } } : { text: "ok" };
        },
        model: async () => {
          modelCalls++;
          return {
            text:
              modelCalls === 1
                ? '{"thought":"click","action":{"tool":"click","element":3}}'
                : '{"thought":"done","action":{"tool":"done","answer":"ok"}}',
            costUsd: 0,
          };
        },
        waitApproval: async () => ({ status: "approved" }),
        onStep: async () => {},
        control: async () => seq[Math.min(controls++, seq.length - 1)] ?? "run",
        sleep: async () => {},
      },
      { task: "t", maxSteps: 5, deadline: Date.now() + 60_000 },
    );
    expect(out.status).toBe("done");
    expect(calls).toEqual(["screenshot", "screenshot"]); // the click chosen before the take over never ran
  });
});

describe("account check before signing up (a sign-up form, read from the page)", () => {
  const host = "shop.example.com";
  function deps(answer: "created" | "signin" | "skip" | "stop" | null, pages: ("signup" | "welcome")[]) {
    let i = 0;
    const asked: string[] = [];
    const steps: LoopStep[] = [];
    const sent: ModelMessage[][] = [];
    const calls: string[] = [];
    return {
      asked,
      steps,
      sent,
      calls,
      d: {
        call: async (tool: string) => {
          calls.push(tool);
          if (tool === "screenshot") {
            const p = pages[Math.min(i, pages.length - 1)];
            const login = p === "signup" ? { host, signup: true, password: false } : { host };
            return { text: `screen ${p}`, meta: { url: `https://${host}/${p}`, image: "AAAA", login } };
          }
          return { text: "ok" };
        },
        model: async (m: ModelMessage[]) => {
          sent.push(m);
          return { text: '{"thought":"ok","action":{"tool":"done","answer":"done"}}', costUsd: 0 };
        },
        waitApproval: async () => ({ status: "approved" }),
        onStep: async (s: LoopStep) => {
          steps.push(s);
        },
        control: async () => "run" as const,
        sleep: async () => {},
        ...(answer
          ? {
              needSignup: async (h: string) => {
                asked.push(h);
                i++;
                return answer;
              },
            }
          : {}),
      },
    };
  }
  const opts = { task: "buy the blue mug", maxSteps: 8, deadline: Date.now() + 60_000, logins: { passwordSites: [] } };

  it("never lets the model fill it: a person is asked first; after Create the bot goes on, with no password", async () => {
    const t = deps("created", ["signup", "welcome"]);
    const out = await runComputerTask(t.d, opts);
    expect(out.status).toBe("done");
    expect(t.asked).toEqual([host]);
    // the model was only asked on the welcome page, and was told an account was made (no password)
    expect(t.sent).toHaveLength(1);
    expect(JSON.stringify(t.sent)).toContain("an account was made on shop.example.com");
    expect(
      t.steps.some((s) => s.kind === "approval" && /create an account on shop\.example\.com/.test(s.summary)),
    ).toBe(true);
  });

  it("Sign in instead tells the model to sign in; Not now and Stop end the task there", async () => {
    const a = deps("signin", ["signup", "welcome"]);
    expect((await runComputerTask(a.d, opts)).status).toBe("done");
    expect(JSON.stringify(a.sent)).toContain("there is already an account on shop.example.com");
    const b = deps("skip", ["signup"]);
    const out = await runComputerTask(b.d, opts);
    expect(out).toMatchObject({ status: "stopped" });
    expect(out.answer).toMatch(/chose not to create an account/);
    expect(b.sent).toHaveLength(0);
    expect((await runComputerTask(deps("stop", ["signup"]).d, opts)).status).toBe("stopped");
  });

  it("asks once per site: the form still showing after the answer goes to the model", async () => {
    const t = deps("created", ["signup"]);
    await runComputerTask(t.d, opts);
    expect(t.asked).toEqual([host]);
    expect(t.sent.length).toBeGreaterThan(0);
  });

  it("without a person to ask (Inferazo Cloud) the task stops at a sign-up form", async () => {
    const t = deps(null, ["signup"]);
    const out = await runComputerTask(t.d, { task: "x", maxSteps: 5, deadline: Date.now() + 60_000 });
    expect(out.status).toBe("failed");
    expect(JSON.stringify(out)).toMatch(/never create accounts without asking/);
    expect(t.sent).toHaveLength(0);
  });
});
