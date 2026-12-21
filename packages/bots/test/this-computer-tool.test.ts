import { describe, expect, it } from "vitest";
import type { McpGateway } from "../src/gateway";
import {
  type AskStatus,
  internalThisComputerToken,
  parseAsk,
  resultText,
  THIS_COMPUTER_TOOLS,
  type ThisComputerDeps,
  ThisComputerGateway,
  webThisComputerDeps,
} from "../src/this-computer-tool";

const inner: McpGateway = {
  listTools: async () => [{ name: "mail.send", connector: "mail", effect: "send", description: "", inputSchema: {} }],
  callTool: async (_c, name) => ({ content: `inner ${name}` }),
};
const ctx = { tenantId: "t1", botId: "b1", runId: "r1", actor: "bot:b1" };

function deps(over: Partial<ThisComputerDeps> = {}, statuses: AskStatus[] = []) {
  let t = 0;
  const asked: unknown[] = [];
  const d: ThisComputerDeps = {
    available: async () => true,
    ask: async (_c, a) => {
      asked.push(a);
      return { id: "q1" };
    },
    status: async () => statuses.shift() ?? { status: "sent" },
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
    ...over,
  };
  return { d, asked };
}

describe("this_computer tools", () => {
  it("are listed only while someone has the desktop app open with the switch on", async () => {
    const on = new ThisComputerGateway(inner, deps().d);
    expect((await on.listTools("t1")).map((t) => t.name)).toEqual([
      "mail.send",
      "this_computer.open_file",
      "this_computer.run",
    ]);
    const off = new ThisComputerGateway(inner, deps({ available: async () => false }).d);
    expect((await off.listTools("t1")).map((t) => t.name)).toEqual(["mail.send"]);
    const broken = new ThisComputerGateway(inner, deps({ available: async () => Promise.reject(new Error("x")) }).d);
    expect((await broken.listTools("t1")).length).toBe(1);
    expect(THIS_COMPUTER_TOOLS.every((t) => t.connector === "this_computer")).toBe(true);
  });

  it("checks the arguments before asking anyone", () => {
    expect(parseAsk("this_computer.run", { command: " ls -la ", reason: "see files" })).toEqual({
      kind: "run",
      command: "ls -la",
      cwd: null,
      reason: "see files",
    });
    expect(parseAsk("this_computer.open_file", { reason: "the invoice", command: "rm -rf /" })).toEqual({
      kind: "open_file",
      command: null,
      cwd: null,
      reason: "the invoice",
    });
    expect(() => parseAsk("this_computer.run", { command: "  " })).toThrow(/command/);
    expect(() => parseAsk("this_computer.run", { command: "x".repeat(2001) })).toThrow(/under/);
    expect(() => parseAsk("this_computer.format", {})).toThrow(/unknown/);
  });

  it("waits for the person's answer and gives the bot the output as data", async () => {
    const { d, asked } = deps({}, [{ status: "sent" }, { status: "approved", result: { exitCode: 0, output: "hi" } }]);
    const g = new ThisComputerGateway(inner, d);
    const r = await g.callTool(ctx, "this_computer.run", { command: "echo hi", reason: "test" });
    expect(asked).toEqual([{ kind: "run", command: "echo hi", cwd: null, reason: "test" }]);
    expect(r).toEqual({ content: "[exit code 0]\n<<<output\nhi\n>>>", isError: false });
    expect(await g.callTool(ctx, "mail.send", {})).toEqual({ content: "inner mail.send" });
  });

  it("is a No when the person denies, does not answer, or nobody is there", async () => {
    const g1 = new ThisComputerGateway(inner, deps({}, [{ status: "denied" }]).d);
    expect((await g1.callTool(ctx, "this_computer.open_file", { reason: "x" })).content).toContain("said no");
    // Nothing ever comes back: the tool stops after WAIT_SECONDS.
    const g2 = new ThisComputerGateway(inner, deps().d);
    expect((await g2.callTool(ctx, "this_computer.run", { command: "ls", reason: "x" })).content).toContain(
      "did not answer",
    );
    const g3 = new ThisComputerGateway(
      inner,
      deps({ ask: async () => Promise.reject(new Error("Their desktop app is not open")) }).d,
    );
    const r3 = await g3.callTool(ctx, "this_computer.run", { command: "ls", reason: "x" });
    expect(r3.isError).toBe(true);
    expect(r3.content).toContain("not open");
  });

  it("words the results", () => {
    const run = parseAsk("this_computer.run", { command: "false", reason: "" });
    expect(resultText(run, { status: "approved", result: { exitCode: 1, output: "" } }).isError).toBe(true);
    expect(resultText(run, { status: "approved", result: { timedOut: true } }).content).toContain("60 s");
    expect(resultText(run, { status: "failed", error: "The folder /x does not exist here" }).content).toContain("/x");
    const file = parseAsk("this_computer.open_file", { reason: "" });
    expect(
      resultText(file, { status: "approved", result: { name: "a.txt", bytes: 3, text: "abc" } }).content,
    ).toContain("<<<file\nabc\n>>>");
  });

  it("calls the web app's internal API with its own token", async () => {
    const seen: { url: string; auth: string | null; body?: string }[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: init.body as string });
      if (url.includes("/q1?")) return Response.json({ status: "approved", result: { exitCode: 0 } });
      if (init.method === "POST") return Response.json({ id: "q1" }, { status: 201 });
      return Response.json({ available: true });
    }) as typeof fetch;
    const d = webThisComputerDeps("http://web:3000/", "secret", f);
    expect(await d.available("t1")).toBe(true);
    expect(await d.available("t1")).toBe(true); // cached
    expect(await d.ask(ctx, { kind: "run", command: "ls", cwd: null, reason: "" })).toEqual({ id: "q1" });
    expect((await d.status("t1", "q1")).status).toBe("approved");
    expect(seen.length).toBe(3);
    expect(seen[0]!.url).toBe("http://web:3000/api/internal/this-computer?tenantId=t1");
    expect(seen.every((s) => s.auth === `Bearer ${internalThisComputerToken("secret")}`)).toBe(true);
    expect(JSON.parse(seen[1]!.body!)).toMatchObject({ tenantId: "t1", actor: "bot:b1", kind: "run", command: "ls" });
  });
});
