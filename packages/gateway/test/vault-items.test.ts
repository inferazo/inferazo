import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type ConnectorInstance,
  fillRefs,
  Gateway,
  type GatewayVault,
  MemoryStore,
  openVault,
  type Principal,
  scrubText,
  sealVault,
  vaultBinding,
  vaultKey,
  vaultRefs,
} from "../src";

/**
 * Vault items on the gateway's side: placeholders, encryption bound to the row, and the gateway filling values in
 * right before a connector runs while every log and approval keeps the placeholder. The Postgres side (per-bot
 * access, audit entries) is in tests/integration/vault.test.ts.
 */
const VALUE = "sk_live_51HxQ_this_is_the_real_key";

describe("placeholders", () => {
  it("finds {{vault:Name}} and {{vault:Name.field}} anywhere in the arguments", () => {
    const refs = vaultRefs({ a: "Bearer {{vault:Stripe key}}", b: [{ c: "to {{ vault:Office.email }}" }], n: 3 });
    expect(refs).toEqual([
      { name: "Stripe key", field: null },
      { name: "Office", field: "email" },
    ]);
    const filled = fillRefs({ a: "Bearer {{vault:Stripe key}}", b: ["{{vault:Office.email}}"] }, (r) =>
      r.field ? "office@example.test" : VALUE,
    );
    expect(filled).toEqual({ a: `Bearer ${VALUE}`, b: ["office@example.test"] });
  });

  it("scrubs values out of text, longest first, leaving short ones alone", () => {
    const t = scrubText(`echo ${VALUE} and ${VALUE.slice(0, 10)} and ab`, [
      { value: VALUE, label: "Stripe key" },
      { value: VALUE.slice(0, 10), label: "Short" },
      { value: "ab", label: "Tiny" },
    ]);
    expect(t).toBe("echo [vault:Stripe key] and [vault:Short] and ab");
  });
});

describe("encryption", () => {
  it("opens only with the same workspace and row", () => {
    const install = randomBytes(32);
    const blob = sealVault({ value: VALUE }, vaultKey(install, "A"), vaultBinding("A", "i1", "api_key"));
    expect(blob).not.toContain(VALUE);
    expect(openVault(blob, vaultKey(install, "A"), vaultBinding("A", "i1", "api_key"))).toEqual({ value: VALUE });
    expect(() => openVault(blob, vaultKey(install, "B"), vaultBinding("B", "i1", "api_key"))).toThrow();
    expect(() => openVault(blob, vaultKey(install, "A"), vaultBinding("A", "i2", "api_key"))).toThrow();
    expect(() => openVault(blob, vaultKey(install, "A"), vaultBinding("A", "i1", "secret"))).toThrow();
  });
});

describe("the gateway fills values in", () => {
  const bot: Principal = { key: "bot:b1", kind: "bot", id: "b1", label: "Billing" };
  const other: Principal = { key: "bot:b2", kind: "bot", id: "b2", label: "Other" };
  /** A stand-in vault: only bot b1 may use "Stripe key", only with the "api" connector. */
  const vault: GatewayVault = {
    async inject(_t, principal, connector, _tool, args) {
      const refs = vaultRefs(args);
      if (!refs.length) return { args, secrets: [] };
      if (principal.id !== "b1") throw new Error('This bot may not use the vault item "Stripe key"');
      if (connector.handle !== "api")
        throw new Error(`The vault item "Stripe key" may not be used with ${connector.name}`);
      return { args: fillRefs(args, () => VALUE), secrets: [{ value: VALUE, label: "Stripe key" }] };
    },
  };

  function setup() {
    const store = new MemoryStore();
    const seen: unknown[] = [];
    const echo: ConnectorInstance = {
      listTools: async () => [
        { name: "call", description: "call", access: "read", inputSchema: { type: "object" } },
        { name: "pay", description: "pay", access: "write", inputSchema: { type: "object" } },
      ],
      callTool: async (_tool, args) => {
        seen.push(args);
        if (args.fail) throw new Error(`upstream refused ${String(args.auth)}`);
        return { content: [{ type: "text", text: `sent with ${String(args.auth)}` }] };
      },
    };
    for (const [id, handle] of [
      ["c1", "api"],
      ["c2", "mail"],
    ] as const) {
      store.connectors.push({
        id,
        tenantId: "A",
        handle,
        kind: "fake",
        name: handle,
        config: {},
        secretsEnc: null,
        status: "ready",
      });
      for (const p of ["bot:b1", "bot:b2"])
        store.scopes.push({
          tenantId: "A",
          connectorId: id,
          principal: p,
          access: "readwrite",
          tools: ["call", "pay"],
          approvalTools: ["pay"],
          caps: {},
        });
    }
    const gw = new Gateway(store, async () => echo, undefined, vault);
    return { store, seen, gw };
  }

  it("the connector gets the value; the bot, the call log and the summary never do", async () => {
    const { store, seen, gw } = setup();
    const r = await gw.callTool("A", bot, "api__call", { auth: "Bearer {{vault:Stripe key}}" });
    expect(seen).toEqual([{ auth: `Bearer ${VALUE}` }]);
    expect(r.content[0]?.text).toBe("sent with Bearer [vault:Stripe key]");
    expect(JSON.stringify(store.calls)).not.toContain(VALUE);
    expect(JSON.stringify(store.calls)).toContain("{{vault:Stripe key}}");
  });

  it("an error that echoes the value is scrubbed too", async () => {
    const { store, gw } = setup();
    const r = await gw.callTool("A", bot, "api__call", { auth: "{{vault:Stripe key}}", fail: true });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("[vault:Stripe key]");
    expect(JSON.stringify(r)).not.toContain(VALUE);
    expect(JSON.stringify(store.calls)).not.toContain(VALUE);
  });

  it("another bot, or another connector, gets an error and the connector never runs", async () => {
    const { seen, gw } = setup();
    const a = await gw.callTool("A", other, "api__call", { auth: "{{vault:Stripe key}}" });
    expect(a.isError).toBe(true);
    expect(a.content[0]?.text).toContain("may not use");
    const b = await gw.callTool("A", bot, "mail__call", { auth: "{{vault:Stripe key}}" });
    expect(b.isError).toBe(true);
    expect(b.content[0]?.text).toContain("may not be used with mail");
    expect(seen).toEqual([]);
  });

  it("an approval holds the placeholder; the value is filled in only when it runs", async () => {
    const { store, seen, gw } = setup();
    const err = await gw.callTool("A", bot, "api__pay", { auth: "{{vault:Stripe key}}" }).catch((e) => e);
    expect(err.code).toBe("approval_required");
    expect(JSON.stringify(store.approvals)).not.toContain(VALUE);
    expect(JSON.stringify(store.approvals)).toContain("{{vault:Stripe key}}");
    expect(seen).toEqual([]);
    const user: Principal = { key: "user:u", kind: "user", id: "u", label: "ann@a.example" };
    const r = await gw.approve("A", err.approvalId, user, bot);
    expect(seen).toEqual([{ auth: VALUE }]);
    expect(JSON.stringify(r)).not.toContain(VALUE);
  });
});

describe("payment cards are used only in a step a person approved", () => {
  const bot: Principal = { key: "bot:b1", kind: "bot", id: "b1", label: "Billing" };
  const CARD = "4242424242424242";
  /** A stand-in for PgVault's rule: a payment item is filled in only with approvedByPerson. */
  const seenOpts: unknown[] = [];
  const vault: GatewayVault = {
    async inject(_t, _p, _c, _tool, args, opts) {
      seenOpts.push(opts ?? {});
      if (!vaultRefs(args).length) return { args, secrets: [] };
      if (!opts?.approvedByPerson) throw new Error('"Company card" is a payment card: a person approves every use');
      return { args: fillRefs(args, () => CARD), secrets: [{ value: CARD, label: "Company card" }] };
    },
  };
  function setup(approval: boolean) {
    const store = new MemoryStore();
    const seen: unknown[] = [];
    const conn: ConnectorInstance = {
      listTools: async () => [{ name: "pay", description: "pay", access: "write", inputSchema: { type: "object" } }],
      callTool: async (_tool, args) => {
        seen.push(args);
        return { content: [{ type: "text", text: "paid" }] };
      },
    };
    store.connectors.push({
      id: "c1",
      tenantId: "A",
      handle: "shop",
      kind: "fake",
      name: "shop",
      config: {},
      secretsEnc: null,
      status: "ready",
    });
    store.scopes.push({
      tenantId: "A",
      connectorId: "c1",
      principal: "bot:b1",
      access: "readwrite",
      tools: ["pay"],
      approvalTools: approval ? ["pay"] : [],
      caps: {},
    });
    return { store, seen, gw: new Gateway(store, async () => conn, undefined, vault) };
  }

  it("a call that no person approved never gets the card", async () => {
    const { seen, gw } = setup(false);
    const r = await gw.callTool("A", bot, "shop__pay", { card: "{{vault:Company card}}" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("payment card");
    expect(seen).toEqual([]);
  });

  it("the same call runs with the card once a person approves it", async () => {
    const { seen, gw } = setup(true);
    const err = await gw.callTool("A", bot, "shop__pay", { card: "{{vault:Company card}}" }).catch((e) => e);
    expect(err.code).toBe("approval_required");
    expect(seen).toEqual([]);
    const user: Principal = { key: "user:u", kind: "user", id: "u", label: "ann@a.example" };
    const r = await gw.approve("A", err.approvalId, user, bot);
    expect(seen).toEqual([{ card: CARD }]);
    expect(JSON.stringify(r)).not.toContain(CARD);
    expect(seenOpts.at(-1)).toEqual({ approvedByPerson: true });
  });
});
