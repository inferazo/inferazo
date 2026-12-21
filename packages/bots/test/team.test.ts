import { describe, expect, it } from "vitest";
import { addressedBots, departmentLead, mentionedDepartmentLeads, noMentionHint, normaliseBot } from "../src/service";
import { MAX_DEPTH, TEAM_TOOLS, teamBlock } from "../src/team";
import { departmentFor, parseProposal, suggestTeam, teamMap } from "../src/team-proposal";

const B = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id,
  name,
  department: null as string | null,
  teamRole: "",
  leadBotId: null as string | null,
  coordinator: false,
  enabled: true,
  ...more,
});

const ctx = {
  existing: [
    {
      id: "b-acc",
      name: "Accounts Assistant",
      profile: "Chases overdue invoices",
      instructions: "You help the office's accounts.",
      scopes: { workspace: "read" as const },
    },
  ],
  apps: ["workspace", "mail", "routines"],
};

describe("@department in a room", () => {
  const bots = [
    B("1", "Ledger", { department: "Finance", leadBotId: "2" }),
    B("2", "Finance Lead", { department: "Finance", coordinator: true }),
    B("3", "Chaser", { department: "Finance", leadBotId: "2" }),
    B("4", "Helper"),
  ];
  it("goes to the department's lead", () => {
    expect(departmentLead("finance", bots)?.name).toBe("Finance Lead");
    expect(addressedBots("@Finance please close March", bots).map((b) => b.name)).toEqual(["Finance Lead"]);
    expect(mentionedDepartmentLeads("@Financed", bots)).toEqual([]);
    expect(addressedBots("@Helper and @finance", bots).map((b) => b.name)).toEqual(["Helper", "Finance Lead"]);
  });
  it("a bot named like a department wins, and the hint lists departments", () => {
    const named = [...bots, B("5", "Finance")];
    expect(addressedBots("@Finance hi", named).map((b) => b.name)).toEqual(["Finance"]);
    expect(noMentionHint(bots)).toContain("@Finance");
  });
  it("with no coordinator, the one reporting to nobody in the department leads", () => {
    const d = [B("a", "Zed", { department: "Ops" }), B("b", "Amy", { department: "Ops", leadBotId: "a" })];
    expect(departmentLead("Ops", d)?.name).toBe("Zed");
  });
});

describe("team fields on a bot", () => {
  it("are checked and default to none", () => {
    const b = normaliseBot({ name: "X", instructions: "Do things" });
    expect(b).toMatchObject({ department: null, teamRole: "", leadBotId: null, coordinator: false });
    expect(() => normaliseBot({ name: "X", instructions: "y", department: "<script>" })).toThrow(/Department/);
    expect(() => normaliseBot({ name: "X", instructions: "y", teamRole: "x".repeat(61) })).toThrow(/Role/);
    expect(normaliseBot({ name: "X", instructions: "y", department: " Sales ops ", coordinator: true })).toMatchObject({
      department: "Sales ops",
      coordinator: true,
    });
  });
});

describe("team tools", () => {
  it("are read-only built-ins and the prompt lists the team", () => {
    expect(TEAM_TOOLS.map((t) => [t.name, t.effect])).toEqual([
      ["team.delegate", "read"],
      ["team.wait", "read"],
    ]);
    expect(MAX_DEPTH).toBe(2);
    expect(teamBlock([])).toBe("");
    expect(teamBlock([{ id: "1", name: "Ledger", teamRole: "Bookkeeper", profile: "Books entries" }])).toContain(
      "- Ledger (Bookkeeper): Books entries",
    );
  });
});

describe("goal -> team", () => {
  it("reads the model's JSON, keeps existing bots and only known apps", () => {
    const text = `Here you go:\n${JSON.stringify({
      department: "Finance",
      lead: { name: "Books Lead", role: "Lead", instructions: "Coordinate month end.", tools: ["workspace", "bank"] },
      members: [
        { name: "Accounts Assistant", role: "Chaser", existing: true },
        { name: "Reconciler", role: "Checks", instructions: "Match statements.", tools: ["mail"] },
        { name: "Reconciler", role: "dup", instructions: "dup" },
        { name: "", instructions: "no name" },
      ],
    })}`;
    const p = parseProposal("Close the books", text, ctx);
    expect(p.source).toBe("model");
    expect(p.lead).toMatchObject({ name: "Books Lead", tools: { workspace: "read" } });
    expect(p.members.map((m) => [m.name, m.existingBotId ?? null])).toEqual([
      ["Accounts Assistant", "b-acc"],
      ["Reconciler", null],
    ]);
    expect(p.members[1]!.tools).toEqual({ mail: "read_write" });
    expect(() => parseProposal("x", "sorry, no", ctx)).toThrow();
    expect(() =>
      parseProposal("x", JSON.stringify({ lead: { name: "L", instructions: "i" }, members: [] }), ctx),
    ).toThrow(/few/);
  });
  it("without a model, builds a lead and 2-5 members from the goal's words", () => {
    const p = suggestTeam("Chase overdue invoices and close the books every month", ctx);
    expect(p).toMatchObject({ source: "suggested", department: "Finance", lead: { name: "Finance Lead" } });
    expect(p.members.length).toBeGreaterThanOrEqual(2);
    expect(p.members.length).toBeLessThanOrEqual(5);
    expect(p.members.map((m) => m.name)).toContain("Accounts Assistant");
    expect(new Set(p.members.map((m) => m.name)).size).toBe(p.members.length);
    expect(departmentFor("plan our newsletter")).toBe("Marketing");
    expect(departmentFor("water the plants")).toBe("Operations");
  });
});

describe("team map", () => {
  it("groups by department under the lead", () => {
    const m = teamMap([
      B("1", "Ledger", { department: "Finance", leadBotId: "2" }),
      B("2", "Finance Lead", { department: "Finance", coordinator: true }),
      B("3", "Loose"),
      B("4", "Scout", { department: "Research" }),
    ]);
    expect(m.departments.map((d) => [d.name, d.lead?.name, d.bots.map((b) => b.name)])).toEqual([
      ["Finance", "Finance Lead", ["Ledger"]],
      ["Research", "Scout", []],
    ]);
    expect(m.others.map((b) => b.name)).toEqual(["Loose"]);
  });
});
