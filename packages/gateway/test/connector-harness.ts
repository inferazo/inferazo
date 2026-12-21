import { expect } from "vitest";
import type { BuiltinDeps } from "../src/connectors/common";
import { type AccessTokens, endpoints, staticToken } from "../src/connectors/oauth";
import { type BuiltinKind, builtinKind, offeredTools } from "../src/connectors/registry";
import type { ConnectorInstance, ToolResult } from "../src/types";

/**
 * Opens a built-in connector against a mock server, the way the gateway's opener does (offered tools filtered by
 * the connector's settings), without a database. Shared by the connector tests.
 */
export function openKind(
  kindOrDef: string | BuiltinKind,
  o: {
    config?: Record<string, unknown>;
    secrets?: Record<string, unknown>;
    token?: string;
    tokens?: AccessTokens;
    env?: Record<string, string>;
    mode?: "saas" | "onprem";
  } = {},
): ConnectorInstance {
  const def = typeof kindOrDef === "string" ? builtinKind(kindOrDef) : kindOrDef;
  if (!def) throw new Error(`no kind ${String(kindOrDef)}`);
  const kind = def.kind;
  const config = o.config ?? {};
  const env = o.env ?? {};
  const d: BuiltinDeps = {
    record: { id: "c1", tenantId: "t1", handle: "h", kind, name: def.label, config, secretsEnc: null, status: "ready" },
    config,
    secrets: o.secrets ?? {},
    tokens: o.tokens ?? (o.token ? staticToken(o.token) : undefined),
    endpoints: endpoints(env),
    fetchFn: fetch,
    mode: o.mode ?? "onprem",
    env,
  };
  const inst = def.factory(d);
  return {
    listTools: async () => offeredTools(kind, config, await inst.listTools(), def),
    callTool: async (name, args, ctx) => {
      if (!offeredTools(kind, config, await inst.listTools(), def).some((t) => t.name === name))
        throw new Error(`${name} is switched off`);
      return inst.callTool(name, args, ctx);
    },
  };
}

/** Calls a tool and parses its JSON answer; fails the test on an error result. */
export async function call(c: ConnectorInstance, tool: string, args: Record<string, unknown> = {}) {
  const r: ToolResult = await c.callTool(tool, args);
  expect(r.isError, r.content[0]?.text).toBeFalsy();
  return JSON.parse(r.content[0]!.text);
}

/** The kind's read tools are all "read", writes all "write", and the write switch hides writes until it is on. */
export async function expectWriteSwitch(kindOrDef: string | BuiltinKind, extra: Record<string, unknown> = {}) {
  const def = typeof kindOrDef === "string" ? builtinKind(kindOrDef)! : kindOrDef;
  const kind = def.kind;
  const off = offeredTools(kind, { ...extra }, def.tools, def);
  const on = offeredTools(kind, { ...extra, allowWrite: true }, def.tools, def);
  expect(off.every((t) => t.access === "read")).toBe(true);
  expect(on.length).toBe(def.tools.length);
  expect(on.some((t) => t.access === "write")).toBe(true);
  if (def.probe) expect(off.map((t) => t.name)).toContain(def.probe.tool);
  // Every write tool's name says what it does, so the bots' approval rules see send/delete/… (bots effectOf).
  for (const t of def.tools.filter((x) => x.access === "write"))
    expect(t.name, t.name).toMatch(
      /^(create|update|add|delete|remove|move|upload|send|reply|comment|set|archive|close|assign|transition|append|write|post|make)_/,
    );
  expect(def.setup?.doc, "setup.doc").toBeTruthy();
}
