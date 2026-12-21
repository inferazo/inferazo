import { describe, expect, it } from "vitest";
import { checkFormValues, LiveDocError, liveRefs, parseLiveDoc, withOwnerRuns } from "../src/live-blocks";

const invoices = {
  blocks: [
    { id: "intro", type: "text", text: "# Open invoices" },
    {
      id: "open",
      type: "table",
      source: { kind: "question", questionId: "q-1" },
      refreshMinutes: 15,
    },
    {
      id: "trend",
      type: "chart",
      chart: "line",
      source: { kind: "sql", sourceId: "s-1", sql: "select month, total from invoices" },
    },
    {
      id: "refresh",
      type: "button",
      label: "Chase overdue",
      action: { kind: "ask_bot", botId: "b-1", prompt: "Chase" },
    },
    {
      id: "add",
      type: "form",
      fields: [
        { name: "client", label: "Client", required: true },
        { name: "amount", type: "number" },
        { name: "status", type: "select", options: ["open", "paid"] },
      ],
      target: { kind: "data_table", sourceId: "s-2", table: "invoices" },
    },
  ],
};

describe("live page blocks", () => {
  it("accepts a page of every block type and fills defaults", () => {
    const d = parseLiveDoc(JSON.stringify(invoices));
    expect(d.version).toBe(1);
    expect(d.blocks.map((b) => b.type)).toEqual(["text", "table", "chart", "button", "form"]);
    expect(d.blocks[1]).toMatchObject({ maxRows: 200, refreshMinutes: 15 });
    expect(d.blocks[4]).toMatchObject({ submitLabel: "Send" });
    const refs = liveRefs(d);
    expect([...refs.questions]).toEqual(["q-1"]);
    expect([...refs.sources].sort()).toEqual(["s-1", "s-2"]);
    expect([...refs.bots]).toEqual(["b-1"]);
  });

  it("refuses scripts, unknown types and bad bindings in plain words", () => {
    const bad = (blocks: unknown[]) => () => parseLiveDoc({ blocks });
    expect(bad([{ type: "html", html: "<script>alert(1)</script>" }])).toThrow(/type must be/);
    expect(bad([{ type: "table", source: { kind: "url", url: "https://x.example" } }])).toThrow(LiveDocError);
    expect(bad([{ type: "table", source: { kind: "connector", tool: "nope" } }])).toThrow(/connector__tool/);
    expect(bad([{ type: "table", source: { kind: "question", questionId: "q" }, refreshMinutes: 1 }])).toThrow(
      /5 to 1,440/,
    );
    expect(bad([{ type: "button", label: "Go", action: { kind: "js", code: "x" } }])).toThrow(/routine or asks a bot/);
    expect(
      bad([
        { id: "a", type: "text", text: "x" },
        { id: "a", type: "text", text: "y" },
      ]),
    ).toThrow(/same|id "a"/);
    expect(() => parseLiveDoc({ blocks: [] })).toThrow(/at least one/);
    expect(() => parseLiveDoc("{not json")).toThrow(/not valid JSON/);
    expect(() =>
      parseLiveDoc({ blocks: Array.from({ length: 31 }, (_, i) => ({ type: "text", text: `${i}` })) }),
    ).toThrow(/at most 30/);
  });

  it("keeps run-as-owner only where the owner turned it on", () => {
    const d = parseLiveDoc({
      blocks: [
        { id: "a", type: "table", runAsOwner: true, source: { kind: "question", questionId: "q" } },
        { id: "b", type: "table", source: { kind: "question", questionId: "q" } },
      ],
    });
    expect(d.blocks[0]).toMatchObject({ runAsOwner: true });
    const after = withOwnerRuns(d, ["b"]);
    expect(after.blocks[0]).not.toHaveProperty("runAsOwner");
    expect(after.blocks[1]).toMatchObject({ runAsOwner: true });
  });

  it("checks form values against the fields", () => {
    const d = parseLiveDoc(invoices);
    const form = d.blocks[4];
    if (form?.type !== "form") throw new Error("no form");
    expect(checkFormValues(form.fields, {})).toEqual({ ok: false, error: "Fill in Client" });
    expect(checkFormValues(form.fields, { client: "Acme", amount: "12x" })).toMatchObject({ ok: false });
    expect(checkFormValues(form.fields, { client: "Acme", status: "lost" })).toMatchObject({ ok: false });
    expect(checkFormValues(form.fields, { client: " Acme ", amount: "12.5", status: "open" })).toEqual({
      ok: true,
      values: { client: "Acme", amount: 12.5, status: "open" },
    });
  });
});
