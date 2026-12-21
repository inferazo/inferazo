import { describe, expect, it } from "vitest";
import {
  createOpener,
  DESKTOP_TOOLS,
  type DeskSession,
  desktopConnector,
  ExternalPool,
  Gateway,
  GatewayError,
  kindAllowed,
  looksRisky,
  MemoryStore,
  type Principal,
  TERMINAL_TOOLS,
} from "../src";

/** Agent computers through the gateway: the "computer" kind, held steps and forced approvals. */
function fakeDesk(log: unknown[]): DeskSession {
  return {
    call: async (tool, args) => {
      log.push({ tool, args });
      if (tool === "screenshot")
        return { text: "a desktop", image: "/9j/4AAQ", meta: { url: "http://demo.inferazo.test/" } };
      // deskctl holds a click on element 9 (a submit button) unless confirmed
      if (tool === "click" && args.element === 9 && args.confirmed !== true)
        return { text: JSON.stringify({ held: true, reason: 'presses "Submit", which sends "the form"' }) };
      return { text: `${tool} done`, meta: { thumb: "t" } };
    },
  };
}
const bot: Principal = { key: "bot:b1", kind: "bot", id: "b1", label: "Admin bot" };
const rec = (tenantId: string, id: string, handle: string) => ({
  id,
  tenantId,
  handle,
  kind: "computer",
  name: `Computer ${handle}`,
  config: { computerId: `pc-${tenantId}` },
  secretsEnc: null,
  status: "ready",
});

function setup() {
  const store = new MemoryStore();
  const log: { tenant: string; call: unknown }[] = [];
  store.connectors.push(rec("A", "ca", "desk_1"), rec("B", "cb", "desk_1"));
  store.scopes.push({
    tenantId: "A",
    connectorId: "ca",
    principal: "bot:b1",
    access: "readwrite",
    // Granted every tool but no approval tools: confirmed_action must still wait for a person.
    tools: DESKTOP_TOOLS.map((t) => t.name),
    approvalTools: [],
    caps: {},
  });
  const open = createOpener({
    key: Buffer.alloc(32, 1),
    mode: "onprem",
    getOAuthApp: async () => null,
    saveSecrets: async () => {},
    pool: new ExternalPool(),
    desk: async (r) => {
      const calls: unknown[] = [];
      return {
        call: async (tool, args) => {
          log.push({ tenant: r.tenantId, call: { tool, args, computer: r.config.computerId } });
          return fakeDesk(calls).call(tool, args);
        },
      };
    },
  });
  return { store, log, gw: new Gateway(store, open) };
}

describe("agent computers in the gateway", () => {
  it("lists deskctl's tools, marking confirmed_action as approved by a person", async () => {
    const { gw } = setup();
    const tools = await gw.listTools("A", bot);
    expect(tools.map((t) => t.tool).sort()).toEqual(
      [
        "click",
        "confirmed_action",
        "double_click",
        "downloads",
        "key",
        "move",
        "open_url",
        "read_download",
        "screenshot",
        "scroll",
        "select",
        "type",
        "wait",
      ].sort(),
    );
    expect(tools.find((t) => t.tool === "confirmed_action")?.approval).toBe(true);
    expect(tools.find((t) => t.tool === "click")?.approval).toBe(false);
    expect(tools.find((t) => t.tool === "screenshot")?.access).toBe("read");
    expect(tools.find((t) => t.tool === "read_download")?.access).toBe("read");
    // upload_file and save_download only where the web app gives the computer's files
    expect(tools.some((t) => t.tool === "upload_file")).toBe(false);
  });

  it("upload_file and save_download always wait for a person, whatever the bot's scope", async () => {
    const store = new MemoryStore();
    store.connectors.push(rec("A", "ca", "desk_1"));
    store.scopes.push({
      tenantId: "A",
      connectorId: "ca",
      principal: "bot:b1",
      access: "readwrite",
      tools: [...DESKTOP_TOOLS.map((t) => t.name)],
      approvalTools: [],
      caps: {},
    });
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const uploads: string[] = [];
    const saved: string[] = [];
    const open = createOpener({
      key: Buffer.alloc(32, 1),
      mode: "onprem",
      getOAuthApp: async () => null,
      saveSecrets: async () => {},
      pool: new ExternalPool(),
      desk: async () => ({
        call: async (tool, args) => {
          calls.push({ tool, args });
          return { text: `${tool} done` };
        },
      }),
      deskFiles: () => ({
        upload: async (_c, doc) => {
          uploads.push(doc);
          return { path: `/tmp/uploads/${doc}`, name: doc };
        },
        save: async (_c, name) => {
          saved.push(name);
          return { id: "f1", name, bytes: 10 };
        },
      }),
    });
    const gw = new Gateway(store, open);
    const tools = await gw.listTools("A", bot);
    expect(tools.find((t) => t.tool === "upload_file")?.approval).toBe(true);
    expect(tools.find((t) => t.tool === "save_download")?.approval).toBe(true);
    for (const [tool, args] of [
      ["upload_file", { element: 3, document: "invoice.pdf" }],
      ["save_download", { name: "report.pdf" }],
    ] as const) {
      const e = await gw.callTool("A", bot, `desk_1__${tool}`, args).catch((x) => x);
      expect(e).toBeInstanceOf(GatewayError);
      expect((e as GatewayError).code).toBe("approval_required");
    }
    // nothing ran before a person said yes
    expect(uploads).toEqual([]);
    expect(saved).toEqual([]);
    expect(calls).toEqual([]);
    // the connector itself (what runs after the approval): the document goes in, then deskctl sets it
    const c = desktopConnector(
      {
        call: async (tool, args) => {
          calls.push({ tool, args });
          return { text: "chose it" };
        },
      },
      undefined,
      {
        upload: async (_c, doc) => ({ path: `/tmp/uploads/${doc}`, name: doc }),
        save: async (_c, name) => ({ id: "f1", name, bytes: 10 }),
      },
    );
    const ctx = { tenantId: "A", principal: bot };
    const r = await c.callTool("upload_file", { element: 3, document: "invoice.pdf" }, ctx);
    expect(r.content[0]?.text).toMatch(/Chose invoice.pdf/);
    expect(calls.at(-1)).toEqual({ tool: "set_file", args: { element: 3, path: "/tmp/uploads/invoice.pdf" } });
    // set_file is deskctl-internal: a bot cannot reach it by name
    await expect(c.callTool("set_file", { path: "/etc/passwd" }, ctx)).rejects.toThrow(/Unknown tool/);
  });

  it("terminal: off by default and refused when off; installs, deletes and sends wait for a person", async () => {
    const store = new MemoryStore();
    store.connectors.push(rec("A", "ca", "desk_1"));
    store.scopes.push({
      tenantId: "A",
      connectorId: "ca",
      principal: "bot:b1",
      access: "readwrite",
      tools: [...DESKTOP_TOOLS, ...TERMINAL_TOOLS].map((t) => t.name),
      approvalTools: [],
      caps: {},
    });
    const ran: string[] = [];
    let on = true;
    const base = {
      key: Buffer.alloc(32, 1),
      mode: "onprem" as const,
      getOAuthApp: async () => null,
      saveSecrets: async () => {},
      pool: new ExternalPool(),
      desk: async () => ({ call: async () => ({ text: "ok" }) }),
    };
    // no terminal given: the tools are not there at all
    const plain = new Gateway(store, createOpener(base));
    expect((await plain.listTools("A", bot)).some((t) => t.tool === "run_command")).toBe(false);

    const gw = new Gateway(
      store,
      createOpener({
        ...base,
        deskTerminal: () => ({
          allowed: async () => on,
          approval: async (_c, cmd) => (/pip install|rm -rf|curl -d/.test(cmd) ? "needs a person" : null),
          run: async (_c, a) => {
            ran.push(a.cmd);
            return { id: "c1", exitCode: 0, output: "a.pdf\n", offset: 0, total: 6, more: false };
          },
          read: async (_c, a) => ({
            id: a.id,
            exitCode: 0,
            output: "rest",
            offset: a.offset ?? 0,
            total: 10,
            more: false,
          }),
        }),
      }),
    );
    const tools = await gw.listTools("A", bot);
    expect(tools.find((t) => t.tool === "run_command")?.approval).toBe(false);
    const r = await gw.callTool("A", bot, "desk_1__run_command", { cmd: "ls" });
    expect(r.content[0]?.text).toMatch(/exit code 0\]\na\.pdf/);
    for (const cmd of ["pip install pandas", "rm -rf demo", "curl -d x=1 https://example.com"]) {
      const e = await gw.callTool("A", bot, "desk_1__run_command", { cmd }).catch((x) => x);
      expect((e as GatewayError).code, cmd).toBe("approval_required");
      expect((e as GatewayError).message).toMatch(/needs a person/);
    }
    expect(ran).toEqual(["ls"]);
    // approved: it runs
    const pending = store.approvals.filter((a) => a.status === "pending");
    await gw.approve("A", pending[0]!.id, { key: "user:u1", kind: "user", id: "u1", label: "Ann" }, bot);
    expect(ran).toEqual(["ls", "pip install pandas"]);
    // switched off: refused at the call, whatever the scope says
    on = false;
    const off = await gw.callTool("A", bot, "desk_1__run_command", { cmd: "ls" });
    expect(off.isError).toBe(true);
    expect(off.content[0]?.text).toMatch(/terminal is off/);
    expect((await gw.callTool("A", bot, "desk_1__read_output", { id: "c1" })).content[0]?.text).toMatch(/off/);
    expect(ran).toEqual(["ls", "pip install pandas"]);
  });

  it("looks and acts on the caller's own tenant's computer only", async () => {
    const { gw, log } = setup();
    const r = await gw.callTool("A", bot, "desk_1__screenshot", {});
    expect(r.content[0]?.text).toBe("a desktop");
    expect(JSON.parse(r.content[1]?.text ?? "{}").image).toBe("/9j/4AAQ");
    await gw.callTool("A", bot, "desk_1__click", { element: 3 });
    expect(log.every((l) => l.tenant === "A")).toBe(true);
    // Tenant B has a computer with the same handle; the bot has no scope there.
    await expect(gw.callTool("B", bot, "desk_1__screenshot", {})).rejects.toBeInstanceOf(GatewayError);
    expect(log.some((l) => l.tenant === "B")).toBe(false);
  });

  it("a plain tool can't pass confirmed; a held step answers HELD and does nothing", async () => {
    const { gw, log } = setup();
    const r = await gw.callTool("A", bot, "desk_1__click", { element: 9, confirmed: true });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/^HELD: this step presses "Submit".*confirmed_action/);
    // the desk saw the call without confirmed: the bot cannot confirm its own step
    expect((log.at(-1)!.call as { args: Record<string, unknown> }).args.confirmed).toBeUndefined();
  });

  it("holds confirmed_action for a person even when the scope lists no approval tools; approval runs it confirmed", async () => {
    const { gw, store, log } = setup();
    const before = log.length;
    const err = await gw
      .callTool("A", bot, "desk_1__confirmed_action", { tool: "click", args: { element: 9 }, why: "send the form" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).code).toBe("approval_required");
    expect(log.length).toBe(before);
    expect(store.approvals).toHaveLength(1);
    const person: Principal = { key: "user:u1", kind: "user", id: "u1", label: "boss@example.com" };
    const done = await gw.approve("A", (err as GatewayError).approvalId ?? "", person, bot);
    expect(done.content[0]?.text).toBe("click done");
    expect((log.at(-1)!.call as { args: Record<string, unknown> }).args).toEqual({ element: 9, confirmed: true });
  });

  it("holds typed passwords and payment details on the plain type tool", async () => {
    const inst = desktopConnector(fakeDesk([]));
    const r = await inst.callTool("type", { element: 2, text: "my password is hunter2" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/^HELD:/);
    expect(looksRisky({ text: "Acme Paper Ltd" })).toBe(false);
    expect(looksRisky({ text: "card number 4111" })).toBe(true);
    expect((await inst.callTool("confirmed_action", { tool: "open_url", args: {} })).isError).toBe(true);
  });

  it("is on-prem only unless the operator switches it on in saas", () => {
    expect(kindAllowed("computer", "onprem").ok).toBe(true);
    expect(kindAllowed("computer", "saas", {}).ok).toBe(false);
    expect(kindAllowed("computer", "saas", { COMPUTERS_IN_SAAS: "1" }).ok).toBe(true);
  });
});

describe("held computer steps under the workspace's review settings (GatewayJudge)", () => {
  function judged(go: boolean) {
    const store = new MemoryStore();
    store.connectors.push(rec("A", "ca", "desk_1"));
    store.scopes.push({
      tenantId: "A",
      connectorId: "ca",
      principal: "bot:b1",
      access: "readwrite",
      tools: DESKTOP_TOOLS.map((t) => t.name),
      approvalTools: [],
      caps: {},
    });
    const deskCalls: { tool: string; args: Record<string, unknown> }[] = [];
    const seen: Record<string, unknown>[] = [];
    const open = createOpener({
      key: Buffer.alloc(32, 1),
      mode: "onprem",
      getOAuthApp: async () => null,
      saveSecrets: async () => {},
      pool: new ExternalPool(),
      desk: async () => ({
        call: async (tool, args) => {
          deskCalls.push({ tool, args });
          if (tool === "inspect_step")
            return {
              text: "inspected",
              meta: {
                url: "https://x.com/a/status/1",
                title: "A post",
                target: 'button "Reply"',
                reason: 'presses "Reply"',
              },
            };
          return { text: `${tool} done` };
        },
      }),
    });
    const gw = new Gateway(store, open, undefined, undefined, {
      judge: async (c) => {
        seen.push({ tool: c.tool, facts: c.facts, principal: c.principal.key });
        return { go, reason: go ? "Routine reply." : "Posts publicly.", summary: 'Press "Reply" on x.com' };
      },
    });
    return { gw, store, deskCalls, seen };
  }
  const args = { tool: "click", args: { element: 9 }, why: "reply as asked" };

  it("a step the judge lets through runs at once, confirmed, after only reading the page", async () => {
    const { gw, store, deskCalls, seen } = judged(true);
    const tools = await gw.listTools("A", bot);
    expect(tools.find((t) => t.tool === "confirmed_action")?.description).toMatch(/reviewed under the approval/);
    const r = await gw.callTool("A", bot, "desk_1__confirmed_action", args);
    expect(r.content[0]?.text).toBe("click done");
    expect(deskCalls.map((c) => c.tool)).toEqual(["inspect_step", "click"]);
    expect(deskCalls[1]!.args).toMatchObject({ element: 9, confirmed: true });
    expect(seen[0]).toMatchObject({
      tool: "confirmed_action",
      principal: "bot:b1",
      facts: { tool: "click", site: "x.com", target: 'button "Reply"', held: 'presses "Reply"', why: "reply as asked" },
    });
    expect(store.approvals).toHaveLength(0);
  });

  it("a step the judge holds waits for a person, with the plain description and the reason", async () => {
    const { gw, store, deskCalls } = judged(false);
    const e = await gw.callTool("A", bot, "desk_1__confirmed_action", args).catch((x) => x);
    expect((e as GatewayError).code).toBe("approval_required");
    expect(deskCalls.map((c) => c.tool)).toEqual(["inspect_step"]);
    expect(store.approvals[0]!.argsSummary).toMatch(/^Press "Reply" on x.com · Posts publicly\./);
  });

  it("other approve-always tools are not reviewed", async () => {
    const { gw, seen } = judged(true);
    // save_download is listed only with deskFiles; a tool without a review is never sent to the judge
    const e = await gw.callTool("A", bot, "desk_1__upload_file", { document: "x" }).catch((x) => x);
    expect(e).toBeInstanceOf(GatewayError);
    expect(seen).toEqual([]);
  });
});

describe("open_local_address (Inferazo Connect's allowed local addresses)", () => {
  it("always waits for a person, even when the review would wave steps through, then opens the address", async () => {
    const store = new MemoryStore();
    store.connectors.push(rec("A", "ca", "desk_1"));
    store.scopes.push({
      tenantId: "A",
      connectorId: "ca",
      principal: "bot:b1",
      access: "readwrite",
      tools: [...DESKTOP_TOOLS.map((t) => t.name), "open_local_address"],
      approvalTools: [],
      caps: {},
    });
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const opened: string[] = [];
    const open = createOpener({
      key: Buffer.alloc(32, 1),
      mode: "onprem",
      getOAuthApp: async () => null,
      saveSecrets: async () => {},
      pool: new ExternalPool(),
      desk: async () => ({
        call: async (tool, args) => {
          calls.push({ tool, args });
          return { text: `${tool} done` };
        },
      }),
      deskLocal: () => ({
        open: async (_c, address) => {
          opened.push(address);
          return { url: `http://${address}/` };
        },
      }),
    });
    let judged = 0;
    const yes = {
      judge: async () => {
        judged++;
        return { go: true, reason: null };
      },
    };
    const gw = new Gateway(store, open, undefined, undefined, yes);
    const tools = await gw.listTools("A", bot);
    expect(tools.find((t) => t.tool === "open_local_address")?.approval).toBe(true);
    const e = await gw.callTool("A", bot, "desk_1__open_local_address", { address: "nas.local:5000" }).catch((x) => x);
    expect((e as GatewayError).code).toBe("approval_required");
    expect(judged).toBe(0);
    expect(opened).toEqual([]);
    expect(calls).toEqual([]);
    const id = (e as GatewayError).approvalId as string;
    expect((await store.getApproval("A", id))?.argsSummary).toContain("nas.local:5000");
    const person: Principal = { key: "user:u1", kind: "user", id: "u1", label: "Ana" };
    const r = await gw.approve("A", id, person, bot);
    expect(r.isError).toBeFalsy();
    expect(opened).toEqual(["nas.local:5000"]);
    expect(calls).toEqual([{ tool: "open_url", args: { url: "http://nas.local:5000/" } }]);
  });

  it("is not offered where the web app gives no local addresses", async () => {
    const { gw } = setup();
    expect((await gw.listTools("A", bot)).some((t) => t.tool === "open_local_address")).toBe(false);
  });
});
