import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

// Passkeys in a real Chrome with a virtual WebAuthn authenticator (Chrome DevTools Protocol). The servers listen on
// 127.0.0.1, which cannot hold passkeys, so the browser uses the same port on "localhost" (the app's relying party
// there). Hosted-trial server: its own workspace, nothing shared with other suites.
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const web = base.replace("127.0.0.1", "localhost");

let owner: Client;
let admin: Client;
let browser: Browser;
let ctx: BrowserContext;
let page: Page;

async function addAdmin(email: string): Promise<Client> {
  await owner.json("POST", "/api/admin/invitations", { email, role: "admin" }, 201);
  const c = await signIn(base, outbox, email);
  await c.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, email) });
  return c;
}

/** The browser takes over a signed-in API client's session. */
async function useSession(c: Client) {
  await ctx.clearCookies();
  await ctx.addCookies([...c.cookies].map(([name, value]) => ({ name, value, url: web })));
}

/** Passkey sign-in from the sign-in page: resolves once the browser has left it (or shows why it could not). */
async function passkeySignIn() {
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await Promise.race([
    page.waitForURL((u) => !u.pathname.startsWith("/sign-in"), { timeout: 15_000 }),
    page
      .locator(".err")
      .waitFor({ timeout: 15_000 })
      .then(async () => {
        throw new Error(`passkey sign-in refused: ${await page.locator(".err").textContent()}`);
      }),
  ]);
}

async function session(): Promise<{ user?: { email: string } } | null> {
  return page.evaluate(async () => (await fetch("/api/auth/get-session")).json());
}

const browserDialogs: string[] = [];

beforeAll(async () => {
  owner = (await newTenant(base, outbox, "olga@passkeys.example", "Passkey Co")).c;
  admin = await addAdmin("abe@passkeys.example");
  browser = await chromium.launch({ channel: "chrome", headless: true });
  ctx = await browser.newContext();
  page = await ctx.newPage();
  // The product never uses the browser's own dialogs; any that opens is recorded and fails the removal test.
  page.on("dialog", (d) => {
    browserDialogs.push(d.message());
    void d.dismiss();
  });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

describe("passkeys", () => {
  it("an admin adds a passkey in their profile; it is logged", async () => {
    await useSession(admin);
    await page.goto(`${web}/profile`);
    await page.getByText("No passkeys yet.").waitFor();
    await page.getByLabel("Passkey name").fill("Test laptop");
    await page.getByRole("button", { name: "Add a passkey" }).click();
    await page.getByText("Test laptop").waitFor({ timeout: 15_000 });
    const log = await owner.json("GET", "/api/activity?action=auth.passkey_add");
    expect(log.activity[0]).toMatchObject({ actorEmail: "abe@passkeys.example", detail: { name: "Test laptop" } });
  });

  it("signs in with the passkey alone (no email), logged as a passkey sign-in", async () => {
    await ctx.clearCookies();
    await page.goto(`${web}/sign-in`);
    expect(await session()).toBeNull();
    await passkeySignIn();
    expect((await session())?.user?.email).toBe("abe@passkeys.example");
    const log = await owner.json("GET", "/api/activity?action=auth.sign_in");
    expect(log.activity[0]).toMatchObject({ actorEmail: "abe@passkeys.example", detail: { method: "passkey" } });
  });

  it("an admin without a passkey cannot turn on 'passkey or SSO for admins' (would lock themselves out)", async () => {
    const cy = await addAdmin("cy@passkeys.example");
    const r = await cy.req("PUT", "/api/settings/sso", { strongAuthForAdmins: true });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/passkey/i);
    const v = await owner.json("GET", "/api/settings/sso");
    expect(v.admins.find((a: any) => a.email === "abe@passkeys.example").hasPasskey).toBe(true);
    expect(v.admins.find((a: any) => a.email === "cy@passkeys.example").hasPasskey).toBe(false);
  });

  it("with the policy on, admins cannot use email links but can use passkeys; the break-glass owner still can", async () => {
    const on = await owner.json("PUT", "/api/settings/sso", { strongAuthForAdmins: true });
    expect(on.settings.strongAuthForAdmins).toBe(true);
    await expect(signIn(base, outbox, "abe@passkeys.example")).rejects.toThrow(/403|passkey/);
    await expect(signIn(base, outbox, "cy@passkeys.example")).rejects.toThrow(/403|passkey/);
    expect((await (await signIn(base, outbox, "olga@passkeys.example")).req("GET", "/api/me")).status).toBe(200);
    await ctx.clearCookies();
    await page.goto(`${web}/sign-in`);
    await passkeySignIn();
    expect((await session())?.user?.email).toBe("abe@passkeys.example");
    await owner.json("PUT", "/api/settings/sso", { strongAuthForAdmins: false });
  });

  it("removing the passkey in the profile stops it signing in", async () => {
    await page.goto(`${web}/profile`);
    await page.getByText("Test laptop").waitFor();
    await page.getByRole("button", { name: "Remove" }).click();
    // It asks in the page (an alertdialog), not with window.confirm.
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    await page.getByText("No passkeys yet.").waitFor({ timeout: 15_000 });
    expect(browserDialogs).toEqual([]);
    const log = await owner.json("GET", "/api/activity?action=auth.passkey_remove");
    expect(log.activity[0]).toMatchObject({ actorEmail: "abe@passkeys.example" });
    await ctx.clearCookies();
    await page.goto(`${web}/sign-in`);
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await page.locator(".err").waitFor({ timeout: 15_000 });
    expect(await session()).toBeNull();
  });
});
