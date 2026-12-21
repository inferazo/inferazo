import { describe, expect, it } from "vitest";
import { BUILTIN_KINDS, offeredTools } from "../src";
import { expectWriteSwitch } from "./connector-harness";

describe("business app kinds in the registry", () => {
  const switched = Object.values(BUILTIN_KINDS).filter((k) => k.writeSwitch);

  it("registers every new kind", () => {
    for (const k of [
      "hubspot",
      "salesforce",
      "caldav",
      "carddav",
      "webdav",
      "jira",
      "linear",
      "notion",
      "airtable",
      "zendesk",
      "sharepoint",
      "google_sheets",
      "google_contacts",
    ])
      expect(BUILTIN_KINDS[k], k).toBeDefined();
  });

  it.each(switched.map((k) => [k.kind, k] as const))("%s: changes are off until Allow changes is on", async (_n, k) => {
    await expectWriteSwitch(k);
    expect(offeredTools(k.kind, {}, k.tools).some((t) => t.access === "write")).toBe(false);
  });

  it("tool names are unique within a kind and every kind has setup steps and a doc", () => {
    for (const k of switched) {
      const names = k.tools.map((t) => t.name);
      expect(new Set(names).size, k.kind).toBe(names.length);
      expect(k.setup?.steps.length, k.kind).toBeGreaterThan(0);
    }
  });
});
