import { readFileSync } from "node:fs";
import path from "node:path";
import { kindAllowed } from "@inferazo/gateway";
import { describe, expect, it } from "vitest";
import { DEFAULT_EMAIL_CATEGORIES, PACKS, packById, removeWarning } from "../lib/packs";
import { lengthText } from "../lib/scribe-ui";

const app = path.resolve(__dirname, "../app/(app)");
const read = (p: string) => readFileSync(path.join(app, p), "utf8");

describe("privacy wording comes from the helper", () => {
  it("Scribe and Email triage pages carry no hard-coded server claims", () => {
    for (const p of ["ask/scribe-tab.tsx", "scribe/record/page.tsx", "email/page.tsx", "email/connect/page.tsx"]) {
      const src = read(p);
      expect(src, p).not.toMatch(/never sent to a model company|own speech server|on this server instead of/i);
    }
    expect(read("ask/scribe-tab.tsx")).toMatch(/<WhereItRuns work="scribe"/);
    expect(read("email/connect/page.tsx")).toMatch(/<WhereItRuns work="email"/);
  });
});

describe("email triage defaults", () => {
  it("are neutral, not law-firm categories", () => {
    expect(DEFAULT_EMAIL_CATEGORIES).not.toContain("Existing matter");
    expect(DEFAULT_EMAIL_CATEGORIES).toContain("Billing");
    expect(packById("email")!.settings.emailCategories).toEqual(DEFAULT_EMAIL_CATEGORIES);
  });
});

describe("packs", () => {
  it("Document Q&A is built into Ask, so it is never offered as an add", () => {
    expect(packById("docqa")!.builtIn).toMatch(/Ask/);
    expect(PACKS.filter((p) => p.builtIn).map((p) => p.id)).toEqual(["docqa"]);
  });
  it("Remove says what happens to stored data", () => {
    expect(removeWarning("invoices")).toMatch(/Invoices already read.*kept/);
    expect(removeWarning("scribe")).toMatch(/Notes already written are kept/);
    expect(removeWarning("law")).toMatch(/stay on/);
    expect(removeWarning("nope")).toBe("");
  });
});

describe("scribe length", () => {
  it("shows seconds under a minute", () => {
    expect(lengthText(42)).toBe("42 s");
    expect(lengthText(0.4)).toBe("1 s");
    expect(lengthText(59.6)).toBe("1 min");
    expect(lengthText(125)).toBe("2 min");
    expect(lengthText(null)).toBe("—");
  });
});

describe("trial-impossible connectors", () => {
  it("are refused in saas with a 'Runs on your own server' reason, allowed on an install", () => {
    for (const k of ["external", "local_files", "computer"]) {
      const r = kindAllowed(k, "saas", {});
      expect(r.ok, k).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/^Runs on your own server:/);
      expect(kindAllowed(k, "onprem", {}).ok).toBe(true);
    }
  });
});
