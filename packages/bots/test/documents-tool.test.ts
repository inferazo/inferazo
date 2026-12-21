import { describe, expect, it } from "vitest";
import { systemPrompt } from "../src/broker";
import { type DocumentIndex, type Passage, WorkspaceDocsGateway } from "../src/documents-tool";
import { StubGateway } from "../src/gateway";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const data: Record<string, Passage[]> = {
  A: [{ id: ID_A, filename: "hours.pdf", page: 2, text: "Open Saturdays 9 to 1." }],
  B: [{ id: ID_B, filename: "b.docx", page: null, text: "B's secret." }],
};
const index: DocumentIndex = {
  async search(t, _q, n) {
    return (data[t] ?? []).slice(0, n);
  },
  async passage(t, id) {
    return (data[t] ?? []).find((p) => p.id === id) ?? null;
  },
};
const ctx = (tenantId: string) => ({ tenantId, botId: "b", runId: "r", actor: "bot:b" });

describe("workspace documents tool", () => {
  const g = new WorkspaceDocsGateway(new StubGateway(), index);
  it("lists its two read-only tools before the connectors' tools", async () => {
    const tools = await g.listTools("A");
    expect(tools.slice(0, 2).map((t) => [t.name, t.effect])).toEqual([
      ["workspace.search_documents", "read"],
      ["workspace.read_passage", "read"],
    ]);
    expect(tools.some((t) => t.name === "mail.send")).toBe(true);
  });
  it("searches and reads only the run's tenant, citing file and page", async () => {
    const s = await g.callTool(ctx("A"), "workspace.search_documents", { query: "saturday" });
    expect(s.content).toContain("hours.pdf, page 2");
    expect(s.content).toContain(ID_A);
    expect((await g.callTool(ctx("A"), "workspace.read_passage", { id: ID_B })).isError).toBe(true);
    const own = await g.callTool(ctx("B"), "workspace.read_passage", { id: ID_B, tenantId: "A" });
    expect(own.content).toContain("b.docx");
    expect((await g.callTool(ctx("A"), "workspace.read_passage", { id: "../x" })).isError).toBe(true);
    expect((await g.callTool(ctx("A"), "workspace.search_documents", { query: " " })).isError).toBe(true);
    expect((await g.callTool(ctx("C"), "workspace.search_documents", { query: "x" })).content).toMatch(/No passages/);
  });
  it("passes other tools to the connector gateway", async () => {
    expect((await g.callTool(ctx("A"), "mail.list", {})).content).toContain("4471");
  });
});

describe("bot system prompt", () => {
  const bot = { name: "Desk", instructions: "Help." };
  it("says where the reply goes, so the bot never claims it can't post", () => {
    expect(systemPrompt(bot, { room: "general", trigger: "mention" })).toContain(
      "posted automatically in the #general chat room",
    );
    expect(systemPrompt(bot, { room: "ops", trigger: "schedule" })).toContain("as this routine's result");
    expect(systemPrompt(bot, { trigger: "schedule" })).toContain("saved automatically as this routine's result");
    expect(systemPrompt(bot, { trigger: "manual" })).toContain("shown automatically to the person who asked");
    expect(systemPrompt(bot)).toContain('"nothing pending"');
  });
});
