/**
 * The sign-in code beside the emailed link (packages/auth/src/signin-code.ts), for the desktop app: in the live test
 * on 21 Dec 2026 the link opened the system browser and the app's window never got signed in.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, inject, it } from "vitest";
import { Client } from "./helpers";

const saas = inject("saas");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;

function latestMail(email: string): { subject: string; text: string } {
  const files = readdirSync(outbox).sort().reverse();
  for (const f of files) {
    const m = JSON.parse(readFileSync(path.join(outbox, f), "utf8"));
    if (m.to === email) return m;
  }
  throw new Error(`no mail to ${email}`);
}

async function ask(c: Client, email: string) {
  const r = await c.post("/api/auth/sign-in/magic-link", { email, callbackURL: "/" });
  expect(r.status).toBe(200);
  const m = latestMail(email);
  const code = /(\d{3}) (\d{3})/.exec(m.text);
  expect(code).toBeTruthy();
  return { mail: m, code: `${code![1]}${code![2]}` };
}

describe("sign-in code", () => {
  it("the email carries a code; typing it opens the email's own link and signs this window in, once", async () => {
    const email = `code-${Date.now()}@example.com`;
    const c = new Client(base);
    const { mail, code } = await ask(c, email);
    expect(mail.subject).toContain(code);
    expect(mail.text).toMatch(/magic-link\/verify/);

    const r = await c.json("POST", "/api/sign-in-code", { email, code: `${code.slice(0, 3)} ${code.slice(3)}` });
    expect(r.url).toMatch(/^\/api\/auth\/magic-link\/verify\?token=/);
    const v = await c.get(r.url);
    expect(v.status).toBeLessThan(400);
    const s = await (await c.get("/api/auth/get-session")).json();
    expect(s?.user?.email).toBe(email);

    // Used: the same code, from anyone, does nothing more.
    const again = await new Client(base).post("/api/sign-in-code", { email, code });
    expect(again.status).toBe(400);
  });

  it("a wrong code, another email's code, and five wrong tries all fail; a new link ends the old code", async () => {
    const email = `code-wrong-${Date.now()}@example.com`;
    const other = `code-other-${Date.now()}@example.com`;
    const c = new Client(base);
    const first = await ask(c, email);
    const { code } = await ask(c, email); // a second request: the first code ends
    expect(
      (await c.post("/api/sign-in-code", { email, code: first.code === code ? "000000" : first.code })).status,
    ).toBe(400);
    // Another person's address with this code: nothing.
    expect((await c.post("/api/sign-in-code", { email: other, code })).status).toBe(400);
    // Four more wrong tries (five in all) end the code, so the right one no longer works.
    const wrong = code === "111111" ? "222222" : "111111";
    for (let i = 0; i < 4; i++) expect((await c.post("/api/sign-in-code", { email, code: wrong })).status).toBe(400);
    expect((await c.post("/api/sign-in-code", { email, code })).status).toBe(400);
    const s = await (await c.get("/api/auth/get-session")).json();
    expect(s?.user).toBeFalsy();
  });
});
