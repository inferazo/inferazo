import { parseSkillMd } from "@inferazo/desk/playbooks";
import { describe, expect, it } from "vitest";
import { PACKS } from "../lib/packs";
import { DEMO_PORTAL, OFFICE_DRAFTS } from "../lib/playbooks-catalog";

describe("shipped site playbooks", () => {
  it("every one reads as a SKILL.md playbook with a check, and ships as a draft", () => {
    for (const md of [...DEMO_PORTAL, ...Object.values(OFFICE_DRAFTS)]) {
      const d = parseSkillMd(md);
      expect(d.kind).toBe("playbook");
      expect(d.status).toBe("draft");
      expect(d.check.length).toBeGreaterThan(0);
      expect(d.check[0]).toHaveProperty("open");
    }
  });

  it("real third-party sites are read-only, and their checks only open, read, search and click", () => {
    for (const md of Object.values(OFFICE_DRAFTS)) {
      const d = parseSkillMd(md);
      expect(d.allowed).toBe("read_only");
      expect(d.domains.some((x) => x.includes("inferazo"))).toBe(false);
      for (const s of d.check) expect(Object.keys(s)[0]).toMatch(/^(open|expect|expect_element|type|click|wait)$/);
      expect(md).toMatch(/never sign in|Do not install|Do not give|Do not report|Never sign in/i);
    }
  });

  it("packs carry them: demo portal, and drafts in the Clinic, Law and Accounting packs", () => {
    const by = (id: string) => PACKS.find((p) => p.id === id)?.playbooks ?? [];
    expect(by("demo-portal")).toHaveLength(3);
    for (const id of ["clinic", "law", "accounting"]) expect(by(id).length).toBeGreaterThan(0);
  });
});
