// @vitest-environment happy-dom
/**
 * Grok Bot–style settings in the browser: Settings → Permissions (review mode, Ask first / Never ask rules including
 * rules for the bot's computer, App permissions), the computer approval card the chat embeds, and Settings → Vault's
 * tabs (All | Logins | Payments | Contact info | API keys & secrets) with search, Add item and the trial message.
 * Also the vault-login crypto: a login moved by migration 0051 opens with its old key until it is saved again.
 */

import { installKey, sealVault, vaultBinding, vaultKey } from "@inferazo/gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import ApprovalSettings from "../app/(app)/settings/approvals/page";
import { VaultView } from "../app/(app)/settings/vault/vault-view";
import { ComputerApprovalCard } from "../lib/computer-approval-card";
import { installKeyBytes, loginBinding, sealLogin, workspaceLoginKey } from "../lib/server/computer-logins-crypto";
import { openLoginItem, sealLoginItem } from "../lib/server/vault-login-crypto";
import { click, flush, render, type } from "./dom";

vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

type Call = { method: string; url: string; body?: any };
function serve(routes: (c: Call) => unknown) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const c: Call = {
      method: init.method ?? "GET",
      url: String(input),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(c);
    const out = routes(c);
    if (out instanceof Response) return out;
    return Response.json(out ?? {});
  });
  return calls;
}
const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("vault login crypto", () => {
  const env = { APP_SECRET: "test-secret-test-secret-test-secret" };
  it("the web's and the gateway's install keys are the same key", () => {
    expect(installKeyBytes(env).equals(installKey(env))).toBe(true);
  });
  it("a moved login opens with its old binding; a saved one with the vault's; neither opens as the other", () => {
    const k = installKey(env);
    const legacy = sealLogin(
      { username: "mary", password: "pw-1" },
      workspaceLoginKey("T1", k),
      loginBinding("T1", "botA", "intranet.example.com", "password"),
    );
    const row = { id: "L1", tenantId: "T1", site: "intranet.example.com", linked: null, legacyBotId: "botA" };
    expect(openLoginItem({ ...row, secretEnc: legacy }, k).password).toBe("pw-1");
    // a password-manager link moved from computer_logins used the vault_item binding
    const ref = sealLogin(
      { source: "bitwarden", item: "abc" },
      workspaceLoginKey("T1", k),
      loginBinding("T1", "botA", "intranet.example.com", "vault_item"),
    );
    expect(openLoginItem({ ...row, linked: "password_manager", secretEnc: ref }, k).item).toBe("abc");
    // another bot's binding does not open it
    expect(() => openLoginItem({ ...row, legacyBotId: "botB", secretEnc: legacy }, k)).toThrow();
    const sealed = sealLoginItem("T1", "L1", { username: "mary", password: "pw-2" }, k);
    expect(openLoginItem({ ...row, legacyBotId: null, secretEnc: sealed }, k).password).toBe("pw-2");
    expect(() => openLoginItem({ ...row, id: "L2", legacyBotId: null, secretEnc: sealed }, k)).toThrow();
    expect(sealed).not.toContain("pw-2");
    // a login sealed the vault way is bound to kind "login", so it cannot be read as an API key
    const asKey = sealVault({ value: "x" }, vaultKey(k, "T1"), vaultBinding("T1", "L1", "api_key"));
    expect(() => openLoginItem({ ...row, legacyBotId: null, secretEnc: asKey }, k)).toThrow();
  });
});

describe("Settings → Permissions", () => {
  const view = {
    mode: "auto",
    appMode: "onprem",
    modes: [
      { id: "ask", name: "Ask every time", says: "Every send…", available: true },
      { id: "auto", name: "Auto-review", says: "A reviewer model…", available: true },
      { id: "never", name: "Never ask", says: "Nothing waits…", available: true },
    ],
    rules: [
      {
        id: "r1",
        kind: "ask",
        botId: null,
        text: null,
        tool: "computer",
        conditions: { site: "x.com", action: "Post replies" },
        status: "active",
        evidence: null,
        sentence: "Post replies on x.com (on the bot's computer)",
      },
    ],
    bots: [{ id: "b1", name: "Support", approvalMode: null }],
    tools: [],
  };

  it("shows the review mode, both lists, App permissions, and adds a computer rule", async () => {
    const calls = serve((c) => (c.url === "/api/settings/approvals" ? view : { id: "r2" }));
    const { el } = await render(<ApprovalSettings />);
    await flush();
    expect(el.textContent).toContain("Permissions");
    expect(el.textContent).toContain("Review mode");
    expect(el.textContent).toContain("Ask first");
    expect(el.textContent).toContain("Never ask");
    expect(el.textContent).toContain("App permissions");
    expect(el.textContent).toMatch(/Post replies on x\.com/);
    expect(el.querySelector('a[href="/connectors"]')).not.toBeNull();
    // + Add rule under Ask first, a rule for the bot's computer
    await click([...el.querySelectorAll("button")].find((b) => b.textContent?.includes("+ Add rule"))!);
    await click(button(el, "On the bot's computer"));
    await type(el.querySelector("#rule-computer-action") as HTMLInputElement, "Send messages");
    await type(el.querySelector("#rule-computer-site") as HTMLInputElement, "dashboard.tawk.to");
    await click(button(el, "Save rule"));
    await flush();
    const post = calls.find((c) => c.method === "POST" && c.url === "/api/settings/approvals/rules");
    expect(post?.body).toMatchObject({
      kind: "ask",
      tool: "computer",
      conditions: { site: "dashboard.tawk.to", action: "Send messages" },
    });
  });
});

describe("the computer approval card (for chat)", () => {
  it("loads by id, shows the step and reason, and approves", async () => {
    const calls = serve((c) =>
      c.method === "POST"
        ? { status: "approved" }
        : {
            approval: {
              id: "ap1",
              status: "pending",
              who: "Support",
              step: 'Press "Reply" on x.com',
              reason: 'Your Ask-first rule: "Post replies on x.com"',
              argsSummary: "",
            },
          },
    );
    const done: string[] = [];
    const { el } = await render(<ComputerApprovalCard id="ap1" onDone={(s) => done.push(s)} />);
    await flush();
    expect(el.textContent).toContain('Press "Reply" on x.com');
    expect(el.textContent).toContain("Ask-first rule");
    await click(button(el, "Approve"));
    await flush();
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      url: "/api/gateway/approvals/ap1",
      body: { decision: "approve" },
    });
    expect(done).toEqual(["approved"]);
    expect(el.textContent).toContain("Approved");
  });
});

describe("Settings → Vault", () => {
  const items = [
    {
      id: "l1",
      kind: "login",
      name: "x.com",
      site: "x.com",
      account: "support@firm.example",
      autoSubmit: false,
      linked: null,
      bots: [{ id: "b1", name: "Support" }],
      note: null,
      fields: [],
      useIn: [],
      sites: ["x.com"],
      source: "computer_login",
      useCount: 0,
      lastUsedAt: null,
      loginUrl: null,
      display: {},
    },
    {
      id: "p1",
      kind: "payment",
      name: "Company card",
      site: null,
      bots: [],
      note: null,
      fields: ["number", "expiry"],
      useIn: [],
      sites: [],
      source: "manual",
      useCount: 0,
      lastUsedAt: null,
      loginUrl: null,
      autoSubmit: false,
      linked: null,
      display: { brand: "Visa", last4: "4242", expiry: "12/29" },
    },
    {
      id: "k1",
      kind: "api_key",
      name: "Stripe key",
      site: null,
      bots: [],
      note: null,
      fields: [],
      useIn: ["stripe"],
      sites: [],
      source: "manual",
      useCount: 2,
      lastUsedAt: null,
      loginUrl: null,
      autoSubmit: false,
      linked: null,
      display: {},
    },
  ];
  const route = (c: Call) =>
    c.url === "/api/vault"
      ? c.method === "GET"
        ? { available: true, items, sessions: [], sources: [] }
        : { id: "new" }
      : c.url === "/api/bots"
        ? { bots: [{ id: "b1", name: "Support" }] }
        : {};

  it("has the Grok Bot tabs; each shows its kind; search filters", async () => {
    serve(route);
    const { el } = await render(<VaultView privacy="p" available />);
    await flush();
    const tabs = [...el.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).toEqual(["All", "Logins", "Payments", "Contact info", "API keys & secrets"]);
    const rows = () => [...el.querySelectorAll('[data-testid="vault-items"] tbody tr')].map((r) => r.textContent);
    expect(rows()).toHaveLength(3);
    await click(button(el, "Logins"));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("support@firm.example");
    expect(rows()[0]).toContain("asks before signing in");
    await click(button(el, "Payments"));
    expect(rows()[0]).toContain("Visa ending 4242");
    expect(rows()[0]).toContain("used only after you approve");
    expect(el.textContent).toContain("a bot never types or sends one by itself");
    await click(button(el, "All"));
    await type(el.querySelector('input[type="search"]') as HTMLInputElement, "stripe");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("{{vault:Stripe key}}");
  });

  it("Add item on Logins saves a login for the bots picked", async () => {
    const calls = serve(route);
    const { el } = await render(<VaultView privacy="p" available />);
    await flush();
    await click(button(el, "Logins"));
    await click(button(el, "Add item"));
    const form = el.querySelector('[data-testid="vault-form"]') as HTMLElement;
    await type(form.querySelector('[aria-label="Site"]') as HTMLInputElement, "dashboard.tawk.to");
    await type(form.querySelector('[aria-label="Username or email"]') as HTMLInputElement, "ops@firm.example");
    await type(form.querySelector('[aria-label="Password"]') as HTMLInputElement, "s3cret");
    await click(form.querySelector('input[type="checkbox"]')!); // Sign in without asking
    const bot = [...form.querySelectorAll("label")].find((l) => l.textContent === "Support")!;
    await click(bot.querySelector("input")!);
    await click(button(el, "Save to the vault"));
    await flush();
    const post = calls.find((c) => c.method === "POST" && c.url === "/api/vault");
    expect(post?.body).toMatchObject({
      kind: "login",
      site: "dashboard.tawk.to",
      username: "ops@firm.example",
      password: "s3cret",
      autoSubmit: true,
      botIds: ["b1"],
    });
  });

  it("Who can do what: the admin's switches, and members' own logins shown without their contents", async () => {
    const switches = {
      membersSaveLogins: false,
      membersApproveComputer: true,
      membersUseCards: false,
      botsSignInWithoutAsking: true,
    };
    const calls = serve((c) =>
      c.url === "/api/vault" && c.method === "GET"
        ? {
            available: true,
            items,
            sessions: [],
            sources: [],
            personalLogins: [{ id: "pl1", site: "reddit.com", owner: "vic@harbor.example", lastUsedAt: null }],
            switches,
          }
        : c.url === "/api/vault/settings"
          ? { ...switches, ...c.body }
          : route(c),
    );
    const { el } = await render(<VaultView privacy="p" available />);
    await flush();
    const card = el.querySelector('[data-testid="vault-switches"]') as HTMLElement;
    const box = (label: string) => card.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
    expect(box("Members can save their own logins").checked).toBe(false);
    expect(box("Members can approve computer steps for tasks they started").checked).toBe(true);
    expect(box("Members can use saved payment cards with approval").checked).toBe(false);
    expect(box("Bots may sign in without asking").checked).toBe(true);
    await click(box("Members can save their own logins"));
    await flush();
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({
      url: "/api/vault/settings",
      body: { membersSaveLogins: true },
    });
    expect(box("Members can save their own logins").checked).toBe(true);
    expect(el.textContent).toContain("reddit.com");
    expect(el.textContent).toContain("vic@harbor.example");
  });

  it("in the trial shows only the on-your-server message", async () => {
    const calls = serve(route);
    const { el } = await render(<VaultView privacy="The vault runs on your own server" available={false} />);
    await flush();
    expect(el.textContent).toContain("runs on your own server");
    expect(el.querySelector('[role="tab"]')).toBeNull();
    expect(calls).toEqual([]);
  });
});
