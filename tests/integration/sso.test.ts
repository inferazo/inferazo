import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { Client, newTenant, signIn } from "./helpers";

// Single sign-on against a real OIDC provider: Dex in the test stack, whose mock connector signs in as
// kilgore@kilgore.trout with groups ["authors"]. Runs on the on-prem server (the trial refuses local addresses).
const onprem = inject("onprem");
const base = onprem.APP_URL as string;
const outbox = onprem.MAIL_OUTBOX_DIR as string;
let admin: Client;
let owner: pg.Client;
let tenantId = "";

/** The browser part: start SSO, follow Dex's redirects, land on our callback with the session cookie. */
async function ssoSignIn(email: string): Promise<{ c: Client; landed: string }> {
  const c = new Client(base);
  const r = await c.json("POST", "/api/auth/sign-in/sso", {
    email,
    callbackURL: "/ask",
    errorCallbackURL: "/sign-in?error=sso",
  });
  let url: string = r.url;
  expect(url.startsWith(T.dex)).toBe(true);
  for (let i = 0; i < 10 && !url.startsWith(base); i++) {
    const res = await fetch(url, { redirect: "manual" });
    const loc = res.headers.get("location");
    if (!loc) throw new Error(`Dex stopped at ${url} with ${res.status}: ${(await res.text()).slice(0, 200)}`);
    url = new URL(loc, url).toString();
  }
  expect(url.startsWith(`${base}/api/auth/sso/callback`)).toBe(true);
  const cb = await c.get(url.slice(base.length));
  return { c, landed: cb.headers.get("location") ?? `status ${cb.status}` };
}

beforeAll(async () => {
  admin = await signIn(base, outbox, "dana@harbor.example").catch(
    async () => (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c,
  );
  if ((await admin.req("GET", "/api/me")).status !== 200)
    await admin.json("POST", "/api/onboarding", { name: "Harbor Legal" }, 201);
  tenantId = (await admin.json("GET", "/api/me")).tenant.id;
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_onprem") });
  await owner.connect();
});

afterAll(async () => {
  // Leave the shared on-prem workspace as other suites expect it: no SSO, no Kilgore.
  await admin.req("PUT", "/api/settings/sso", { requireSso: false, strongAuthForAdmins: false });
  await admin.req("DELETE", "/api/settings/sso");
  const list = await admin.json("GET", "/api/admin/members");
  const k = list.members.find((m: any) => m.email === "kilgore@kilgore.trout");
  if (k) await admin.req("DELETE", `/api/admin/members/${k.id}`);
  await owner.end();
});

describe("single sign-on (OIDC, Dex)", () => {
  it("shows the one redirect URI to register", async () => {
    const v = await admin.json("GET", "/api/settings/sso");
    expect(v.redirectUri).toBe(`${base}/api/auth/sso/callback`);
    expect(v.provider).toBeNull();
  });

  it("saves the provider after reading its discovery document; the secret is encrypted at rest", async () => {
    const bad = await admin.put("/api/settings/sso", {
      issuer: `${T.dex}/nope`,
      clientId: "inferazo-test",
      clientSecret: "x",
      domains: "kilgore.trout",
    });
    expect(bad.status).toBe(400);
    const v = await admin.json("PUT", "/api/settings/sso", {
      issuer: T.dex,
      clientId: "inferazo-test",
      clientSecret: "inferazo-test-secret-not-real",
      domains: "kilgore.trout",
      extraScopes: "groups",
      groupRoles: [{ group: "authors", role: "admin" }],
    });
    expect(v.provider).toMatchObject({
      issuer: T.dex,
      clientId: "inferazo-test",
      hasClientSecret: true,
      domains: ["kilgore.trout"],
    });
    expect(JSON.stringify(v)).not.toContain("inferazo-test-secret-not-real");
    const row = await owner.query("select oidc_config from sso_provider where organization_id = $1", [tenantId]);
    expect(row.rows[0].oidc_config).toMatch(/^v1:/);
    expect(row.rows[0].oidc_config).not.toContain("inferazo-test-secret");
  });

  it("Test sign-in checks discovery, keys and the client secret", async () => {
    const t = await admin.json("POST", "/api/settings/sso/test");
    expect(t.ok).toBe(true);
    expect(t.steps.map((s: any) => s.step)).toEqual(["Configuration", "Signing keys", "Client id and secret"]);
    await admin.json("PUT", "/api/settings/sso", { clientSecret: "wrong-secret" });
    const t2 = await admin.json("POST", "/api/settings/sso/test");
    expect(t2.ok).toBe(false);
    expect(t2.steps[2]).toMatchObject({ ok: false });
    await admin.json("PUT", "/api/settings/sso", { clientSecret: "inferazo-test-secret-not-real" });
  });

  it("a new person signs in through the provider, joins just in time with the role their group gives", async () => {
    const { c, landed } = await ssoSignIn("kilgore@kilgore.trout");
    expect(landed).toContain("/ask");
    const me = await c.json("GET", "/api/me");
    expect(me).toMatchObject({ role: "admin", tenant: { id: tenantId } });
    const log = await admin.json("GET", "/api/activity?action=member.join");
    expect(log.activity.some((r: any) => r.actorEmail === "kilgore@kilgore.trout" && r.detail.via === "sso")).toBe(
      true,
    );
    const si = await admin.json("GET", "/api/activity?action=auth.sign_in");
    expect(si.activity.some((r: any) => r.actorEmail === "kilgore@kilgore.trout" && r.detail.method === "sso")).toBe(
      true,
    );
  });

  it("the role follows the groups at the next sign-in", async () => {
    await admin.json("PUT", "/api/settings/sso", { groupRoles: [{ group: "authors", role: "member" }] });
    const { c } = await ssoSignIn("kilgore@kilgore.trout");
    expect((await c.json("GET", "/api/me")).role).toBe("member");
    const log = await admin.json("GET", "/api/activity?action=auth.sso_role_change");
    expect(log.activity[0].detail).toMatchObject({ from: "admin", to: "member" });
  });

  it("an email at another domain finds no provider", async () => {
    const c = new Client(base);
    const r = await c.post("/api/auth/sign-in/sso", { email: "someone@elsewhere.example", callbackURL: "/" });
    expect(r.status).toBe(404);
  });

  it("Require SSO: email links stop for everyone but the break-glass owner", async () => {
    const v = await admin.json("PUT", "/api/settings/sso", { requireSso: true });
    expect(v.settings.requireSso).toBe(true);
    expect(v.settings.breakGlassUserId).toBeTruthy();
    const k = new Client(base);
    const r = await k.post("/api/auth/sign-in/magic-link", { email: "kilgore@kilgore.trout", callbackURL: "/" });
    expect(r.status).toBe(403);
    expect((await r.json()).message).toMatch(/single sign-on/);
    // The break-glass owner still gets in with a link.
    const again = await signIn(base, outbox, "dana@harbor.example");
    expect((await again.json("GET", "/api/me")).role).toBe("owner");
    // SSO itself still works.
    const { c } = await ssoSignIn("kilgore@kilgore.trout");
    expect((await c.req("GET", "/api/me")).status).toBe(200);
    // Members can't change SSO.
    expect((await c.put("/api/settings/sso", { requireSso: false })).status).toBe(403);
    await admin.json("PUT", "/api/settings/sso", { requireSso: false });
  });
});

describe("single sign-on on Inferazo Cloud", () => {
  const saas = inject("saas");
  it("is allowed, but refuses private addresses, plain http and public email domains", async () => {
    const { c } = await newTenant(
      saas.APP_URL as string,
      saas.MAIL_OUTBOX_DIR as string,
      "it@sso-trial.example",
      "SSO Trial",
    );
    const v = await c.json("GET", "/api/settings/sso");
    expect(v.redirectUri).toBe(`${saas.APP_URL}/api/auth/sso/callback`);
    const r = await c.put("/api/settings/sso", {
      issuer: T.dex,
      clientId: "a",
      clientSecret: "b",
      domains: "sso-trial.example",
    });
    expect(r.status).toBe(400);
    expect(await r.text()).toMatch(/https|private or local/);
    const r2 = await c.put("/api/settings/sso", {
      issuer: "https://idp.example",
      clientId: "a",
      clientSecret: "b",
      domains: "gmail.com",
    });
    expect(r2.status).toBe(400);
    expect(await r2.text()).toMatch(/public email service/);
    expect((await c.put("/api/settings/sso", { requireSso: true })).status).toBe(400);
  });
});
