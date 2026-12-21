import { describe, expect, it } from "vitest";
import {
  type CallContext,
  createOpener,
  DESKTOP_TOOLS,
  type DeskLogins,
  ExternalPool,
  Gateway,
  type GatewayError,
  MemoryStore,
  type Principal,
  SIGN_IN_TOOL,
} from "../src";

/**
 * sign_in (saved passwords, on-prem): the gateway looks the password up for the CALLING bot and hands it to
 * deskctl's internal fill_login; the bot, the call log, approvals and results never carry it.
 */
const PASSWORD = "Vault-Test-Pass-9137";
const botA: Principal = { key: "bot:a", kind: "bot", id: "a", label: "Bot A" };
const botB: Principal = { key: "bot:b", kind: "bot", id: "b", label: "Bot B" };
const person: Principal = { key: "user:u", kind: "user", id: "u", label: "admin@x" };

function setup(
  mode: "onprem" | "saas",
  auto = false,
  state = "signed_in",
  source?: { fetches: number; fail?: boolean },
) {
  const store = new MemoryStore();
  store.connectors.push({
    id: "ca",
    tenantId: "T",
    handle: "desk",
    kind: "computer",
    name: "Computer",
    config: { computerId: "pc" },
    secretsEnc: null,
    status: "ready",
  });
  for (const p of [botA, botB])
    store.scopes.push({
      tenantId: "T",
      connectorId: "ca",
      principal: p.key,
      access: "readwrite",
      tools: [...DESKTOP_TOOLS, SIGN_IN_TOOL].map((t) => t.name),
      approvalTools: [],
      caps: {},
    });
  const desk: { tool: string; args: Record<string, unknown> }[] = [];
  const used: string[] = [];
  const asked: string[] = [];
  const logins: DeskLogins = {
    credentials: async (ctx: CallContext, site: string) => {
      asked.push(`${ctx.tenantId}/${ctx.principal.key}/${site}`);
      // only bot A has a saved password, and only for this site
      return ctx.principal.key === "bot:a" && site === "intranet.example.com"
        ? { username: "mary", password: PASSWORD, autoSubmit: auto }
        : null;
    },
    used: async (_ctx, site, outcome) => {
      used.push(`${site}:${outcome}`);
    },
  };
  if (source) {
    // a password-manager login: saved() answers without the secret; credentials() is the just-in-time fetch
    logins.saved = async (ctx, site) =>
      ctx.principal.key === "bot:a" && site === "intranet.example.com" ? { autoSubmit: auto } : null;
    logins.credentials = async (ctx, site) => {
      if (ctx.principal.key !== "bot:a" || site !== "intranet.example.com") return null;
      source.fetches++;
      if (source.fail) throw new Error("Bitwarden sign-in failed (400)");
      return { username: "mary", password: PASSWORD, autoSubmit: auto };
    };
  }
  const open = createOpener({
    key: Buffer.alloc(32, 1),
    mode,
    env: { COMPUTERS_IN_SAAS: "1" },
    getOAuthApp: async () => null,
    saveSecrets: async () => {},
    pool: new ExternalPool(),
    desk: async () => ({
      call: async (tool, args) => {
        desk.push({ tool, args });
        if (tool === "fill_login") return { text: "done", meta: { state, url: "http://intranet.example.com/" } };
        return { text: `${tool} done` };
      },
    }),
    deskLogins: logins,
  });
  return { store, desk, used, asked, gw: new Gateway(store, open) };
}

const textOf = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

describe("sign_in through the gateway", () => {
  it("is not offered on Inferazo Cloud", async () => {
    const { gw } = setup("saas");
    const tools = await gw.listTools("T", botA);
    expect(tools.some((t) => t.name.endsWith("__sign_in"))).toBe(false);
    await expect(gw.callTool("T", botA, "desk__sign_in", { site: "intranet.example.com" })).rejects.toThrow();
  });

  it("asks a person first (confirmed_action), then deskctl gets the password; nothing else does", async () => {
    const { gw, desk, store, used } = setup("onprem");
    const held = await gw.callTool("T", botA, "desk__sign_in", { site: "intranet.example.com" });
    expect(held.isError).toBe(true);
    expect(textOf(held)).toMatch(/^HELD: this step signs in to intranet\.example\.com/);
    expect(desk).toEqual([]); // not typed while waiting
    let err: GatewayError | undefined;
    await gw
      .callTool("T", botA, "desk__confirmed_action", { tool: "sign_in", args: { site: "intranet.example.com" } })
      .catch((e) => {
        err = e;
      });
    expect(err?.code).toBe("approval_required");
    const done = await gw.approve("T", err?.approvalId ?? "", person, botA);
    expect(textOf(done)).toBe(
      `Signed in to intranet.example.com.\n${JSON.stringify({ url: "http://intranet.example.com/" })}`,
    );
    expect(desk).toEqual([
      { tool: "fill_login", args: { site: "intranet.example.com", username: "mary", password: PASSWORD } },
    ]);
    expect(used).toEqual(["intranet.example.com:signed_in"]);
    const everything = JSON.stringify({ calls: store.calls, approvals: store.approvals, done, held });
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain('"mary"');
  });

  it("signs in without asking when the admin ticked it; a 2-step page answers NEEDS_PERSON", async () => {
    const { gw } = setup("onprem", true, "needs_code");
    const r = await gw.callTool("T", botA, "desk__sign_in", { site: "http://intranet.example.com/login" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/^NEEDS_PERSON: intranet\.example\.com asks for a 2-step verification code/);
  });

  it("a password-manager login is fetched only when the fill happens; a failed fetch is said plainly", async () => {
    const src = { fetches: 0 };
    const { gw, desk } = setup("onprem", false, "signed_in", src);
    const held = await gw.callTool("T", botA, "desk__sign_in", { site: "intranet.example.com" });
    expect(textOf(held)).toMatch(/^HELD/);
    expect(src.fetches).toBe(0); // not read while a person decides
    let err: GatewayError | undefined;
    await gw
      .callTool("T", botA, "desk__confirmed_action", { tool: "sign_in", args: { site: "intranet.example.com" } })
      .catch((e) => {
        err = e;
      });
    await gw.approve("T", err?.approvalId ?? "", person, botA);
    expect(src.fetches).toBe(1);
    expect(desk.map((d) => d.tool)).toEqual(["fill_login"]);
    const bad = { fetches: 0, fail: true };
    const b = setup("onprem", true, "signed_in", bad);
    const r = await b.gw.callTool("T", botA, "desk__sign_in", { site: "intranet.example.com" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("Could not get the password for intranet.example.com: Bitwarden sign-in failed (400)");
    expect(b.desk).toEqual([]);
    expect(b.used).toEqual(["intranet.example.com:source_error"]);
    const none = setup("onprem", true, "signed_in", { fetches: 0 });
    expect(textOf(await none.gw.callTool("T", botB, "desk__sign_in", { site: "intranet.example.com" }))).toMatch(
      /^NEEDS_PERSON: there is no saved password/,
    );
  });

  it("bot B cannot use bot A's saved password", async () => {
    const { gw, desk, asked } = setup("onprem", true);
    const r = await gw.callTool("T", botB, "desk__sign_in", { site: "intranet.example.com" });
    expect(textOf(r)).toMatch(/^NEEDS_PERSON: there is no saved password/);
    expect(desk).toEqual([]);
    expect(asked).toEqual(["T/bot:b/intranet.example.com"]);
  });

  it("the bot cannot reach deskctl's internal login tools by name", async () => {
    const { gw } = setup("onprem", true);
    for (const t of ["fill_login", "fill_signup", "export_session", "restore_session"])
      await expect(gw.callTool("T", botA, `desk__${t}`, { site: "intranet.example.com" })).rejects.toThrow(
        /Unknown tool/,
      );
    const r = await gw
      .callTool("T", botA, "desk__confirmed_action", {
        tool: "fill_login",
        args: { password: "x" },
      })
      .catch((e: GatewayError) => e);
    expect((r as GatewayError).code).toBe("approval_required"); // held, and on approval it is refused (not CONFIRMABLE)
  });
});

describe("values from a secure form (the bots' form.request)", () => {
  const CODE = "Form-Code-552817";
  it("are typed with the recording paused and kept out of the call log and the answer", async () => {
    const { gw, desk, store } = setup("onprem");
    const r = await gw.callTool("T", botA, "desk__type", { text: CODE, enter: true }, { hidden: [CODE] });
    expect(r.isError).toBeFalsy();
    expect(desk).toEqual([{ tool: "type", args: { text: CODE, enter: true, secret: true } }]);
    expect(JSON.stringify({ calls: store.calls, r })).not.toContain(CODE);
  });

  it("a bot cannot ask for the paused recording itself", async () => {
    const { gw, desk } = setup("onprem");
    await gw.callTool("T", botA, "desk__type", { text: "hello", secret: true });
    expect(desk).toEqual([{ tool: "type", args: { text: "hello" } }]);
  });

  it("are never held for approval at the gateway (the held call would keep them)", async () => {
    const { gw, desk, store } = setup("onprem");
    store.scopes.find((s) => s.principal === "bot:a")!.approvalTools = ["type"];
    await expect(gw.callTool("T", botA, "desk__type", { text: CODE }, { hidden: [CODE] })).rejects.toThrow(
      /cannot carry a value from a secure form/,
    );
    expect(desk).toEqual([]);
    expect(JSON.stringify({ calls: store.calls, approvals: store.approvals })).not.toContain(CODE);
  });
});
