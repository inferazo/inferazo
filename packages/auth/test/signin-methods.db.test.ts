/**
 * Email and password, Turnstile and desktop handoff through the real better-auth handler and a real Postgres.
 *
 * Needs a throwaway Postgres: AUTH_TEST_DB=postgres://owner:pw@127.0.0.1:port/db (it is migrated here), and
 * internet access for Turnstile's siteverify (Cloudflare's published test keys: the "always passes" pair, so no
 * real widget is needed). Skipped without AUTH_TEST_DB.
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const OWNER = process.env.AUTH_TEST_DB;
const APP = "http://127.0.0.1:3999";
const outbox = mkdtempSync(path.join(os.tmpdir(), "iz-auth-outbox-"));
const PASS = { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" };

type Handler = (r: Request) => Promise<Response>;
let handler: Handler;
let owner: import("pg").Client;

class Jar {
  cookies = new Map<string, string>();
  async send(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const h: Record<string, string> = {
      origin: APP,
      cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      ...headers,
    };
    if (body !== undefined) h["content-type"] = "application/json";
    const r = await handler(
      new Request(APP + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }),
    );
    for (const c of r.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair?.indexOf("=") ?? -1;
      if (!pair || i < 0) continue;
      const v = pair.slice(i + 1);
      if (v === "" || /max-age=0/i.test(c)) this.cookies.delete(pair.slice(0, i));
      else this.cookies.set(pair.slice(0, i), v);
    }
    return r;
  }
  async me(): Promise<{ user: { email: string }; session: { id: string } } | null> {
    const r = await this.send("GET", "/api/auth/get-session");
    return r.json();
  }
}

function lastLink(to: string, re: RegExp): string {
  for (const f of readdirSync(outbox).sort().reverse()) {
    const m = JSON.parse(readFileSync(path.join(outbox, f), "utf8"));
    const hit = m.to === to ? re.exec(m.text)?.[0] : undefined;
    if (hit) return hit.replace(APP, "");
  }
  throw new Error(`no mail to ${to} matching ${re}`);
}

async function magicSignIn(email: string): Promise<Jar> {
  const j = new Jar();
  const r = await j.send("POST", "/api/auth/sign-in/magic-link", { email, callbackURL: "/" }, PASS);
  expect(r.status).toBe(200);
  await j.send("GET", lastLink(email, /https?:\/\/\S+magic-link\/verify\S+/));
  expect((await j.me())?.user.email).toBe(email);
  return j;
}

describe.skipIf(!OWNER)("sign-in methods (real better-auth, real Postgres)", () => {
  beforeAll(async () => {
    const pg = await import("pg");
    const { runMigrations } = await import("../../db/src/migrate");
    // A fresh database each run: the tests reuse email addresses.
    const admin = new pg.default.Client({ connectionString: OWNER });
    await admin.connect();
    await admin.query("DROP DATABASE IF EXISTS iz_auth_methods WITH (FORCE)");
    await admin.query("CREATE DATABASE iz_auth_methods");
    await admin.end();
    const ownerUrl = new URL(OWNER as string);
    ownerUrl.pathname = "/iz_auth_methods";
    await runMigrations({ ownerUrl: ownerUrl.toString(), appUser: "inferazo_app", appPassword: "inferazo_app" });
    const u = new URL(ownerUrl.toString());
    u.username = "inferazo_app";
    u.password = "inferazo_app";
    Object.assign(process.env, {
      INFERAZO_MODE: "saas",
      APP_URL: APP,
      DATABASE_URL: u.toString(),
      APP_SECRET: "test-secret-test-secret-test-secret",
      BETTER_AUTH_SECRET: "test-auth-secret-test-auth-secret-xx",
      MAIL_TRANSPORT: "outbox",
      MAIL_OUTBOX_DIR: outbox,
      LOG_LEVEL: "error",
      // Cloudflare's documented test keys: this pair always passes.
      TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
      TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
    });
    const { getAuth } = await import("../src/auth");
    handler = getAuth().handler;
    owner = new pg.default.Client({ connectionString: ownerUrl.toString() });
    await owner.connect();
  }, 120_000);
  afterAll(async () => {
    await owner?.end();
  });

  it("Turnstile guards sign-up, password sign-in and email links", async () => {
    const j = new Jar();
    const body = { email: "nobot@example.com", password: "correct-horse-battery", name: "N" };
    expect((await j.send("POST", "/api/auth/sign-up/email", body)).status).toBe(400);
    expect((await j.send("POST", "/api/auth/sign-in/magic-link", { email: "nobot@example.com" })).status).toBe(400);
    expect((await j.send("POST", "/api/auth/sign-up/email", body, PASS)).status).toBe(200);
  });

  it("a password account must confirm its email first, then signs in", async () => {
    const email = "pat@example.com";
    const j = new Jar();
    const up = await j.send(
      "POST",
      "/api/auth/sign-up/email",
      { email, password: "pat-password-1", name: "Pat" },
      PASS,
    );
    expect(up.status).toBe(200);
    expect(await j.me()).toBeNull();
    const early = await j.send("POST", "/api/auth/sign-in/email", { email, password: "pat-password-1" }, PASS);
    expect(early.status).toBe(403);
    // Confirming from the email signs in (autoSignInAfterVerification).
    await j.send("GET", lastLink(email, /https?:\/\/\S+verify-email\S+/));
    expect((await j.me())?.user.email).toBe(email);
    const k = new Jar();
    const ok = await k.send("POST", "/api/auth/sign-in/email", { email, password: "pat-password-1" }, PASS);
    expect(ok.status).toBe(200);
    expect((await k.me())?.user.email).toBe(email);
    const bad = await new Jar().send("POST", "/api/auth/sign-in/email", { email, password: "wrong-password" }, PASS);
    expect(bad.status).toBe(401);
  });

  async function credentials(email: string): Promise<number> {
    const r = await owner.query(
      `select count(*)::int n from account a join "user" u on u.id = a.user_id where u.email = $1 and a.provider_id = 'credential'`,
      [email],
    );
    return r.rows[0].n;
  }
  // What a Google (or SSO) sign-in does to an existing unconfirmed account: links it and marks the address confirmed,
  // without better-auth's own clean-up (that runs only for email links and email codes).
  const confirmLikeGoogle = (email: string) =>
    owner.query(`update "user" set email_verified = true where email = $1`, [email]);

  it("an email link wipes a password nobody confirmed (better-auth's own clean-up)", async () => {
    const victim = "vic@example.com";
    const attacker = new Jar();
    const body = { email: victim, password: "attacker-chose-this", name: "Vic" };
    expect((await attacker.send("POST", "/api/auth/sign-up/email", body, PASS)).status).toBe(200);
    await magicSignIn(victim);
    const r = await attacker.send("POST", "/api/auth/sign-in/email", { email: victim, password: body.password }, PASS);
    expect(r.status).toBe(401);
    expect(await credentials(victim)).toBe(0);
  });

  it("after Google confirms the address, a password nobody confirmed is removed at its first use", async () => {
    const victim = "vic2@example.com";
    const attacker = new Jar();
    const body = { email: victim, password: "attacker-chose-this", name: "Vic" };
    expect((await attacker.send("POST", "/api/auth/sign-up/email", body, PASS)).status).toBe(200);
    await confirmLikeGoogle(victim);
    const r = await attacker.send("POST", "/api/auth/sign-in/email", { email: victim, password: body.password }, PASS);
    expect(r.status).toBe(403);
    expect(await r.text()).toMatch(/removed/);
    expect(await attacker.me()).toBeNull();
    expect(await credentials(victim)).toBe(0);
  });

  it("a password the owner set by reset still works after Google confirms the address", async () => {
    const email = "res@example.com";
    await new Jar().send("POST", "/api/auth/sign-up/email", { email, password: "first-password-1", name: "R" }, PASS);
    const fr = await new Jar().send(
      "POST",
      "/api/auth/request-password-reset",
      { email, redirectTo: "/reset-password" },
      PASS,
    );
    expect(fr.status).toBe(200);
    const link = lastLink(email, /https?:\/\/\S+reset-password\/\S+/);
    const token = /reset-password\/([^?\s]+)/.exec(link)?.[1] as string;
    const rs = await new Jar().send("POST", "/api/auth/reset-password", { newPassword: "owner-new-password", token });
    expect(rs.status).toBe(200);
    await confirmLikeGoogle(email);
    const ok = await new Jar().send("POST", "/api/auth/sign-in/email", { email, password: "owner-new-password" }, PASS);
    expect(ok.status).toBe(200);
    expect(await credentials(email)).toBe(1);
  });

  it("desktop handoff: the browser approves, the app gets a session of its own, once", async () => {
    const browser = await magicSignIn("desk@example.com");
    const app = new Jar();
    const start = await app.send("POST", "/api/auth/desktop-handoff/start", {});
    const h = (await start.json()) as { id: string; key: string; code: string };
    expect(h.code).toMatch(/^[A-Z2-9]{4}$/);
    const wait = await app.send("POST", "/api/auth/desktop-handoff/redeem", { id: h.id, key: h.key });
    expect((await wait.json()).status).toBe("waiting");
    // The browser sees the code before approving; approving needs a signed-in browser.
    const info = await new Jar().send("POST", "/api/auth/desktop-handoff/info", { id: h.id });
    expect((await info.json()).code).toBe(h.code);
    expect((await new Jar().send("POST", "/api/auth/desktop-handoff/approve", { id: h.id })).status).toBe(401);
    // A wrong key never redeems, before or after approval.
    expect(
      (await (await app.send("POST", "/api/auth/desktop-handoff/redeem", { id: h.id, key: "x".repeat(22) })).json())
        .status,
    ).toBe("gone");
    expect((await browser.send("POST", "/api/auth/desktop-handoff/approve", { id: h.id })).status).toBe(200);
    expect((await browser.send("POST", "/api/auth/desktop-handoff/approve", { id: h.id })).status).toBe(400);
    const done = await app.send("POST", "/api/auth/desktop-handoff/redeem", { id: h.id, key: h.key });
    expect((await done.json()).status).toBe("done");
    const a = await app.me();
    const b = await browser.me();
    expect(a?.user.email).toBe("desk@example.com");
    expect(a?.session.id).not.toBe(b?.session.id);
    const again = await new Jar().send("POST", "/api/auth/desktop-handoff/redeem", { id: h.id, key: h.key });
    expect((await again.json()).status).toBe("gone");
    // Signing out in the browser leaves the app signed in.
    await browser.send("POST", "/api/auth/sign-out", {});
    expect((await app.me())?.user.email).toBe("desk@example.com");
  });
});
