import {
  availableTemplates,
  CLINICAL_CONSENT,
  CLINICAL_WARNING,
  clock,
  consentFor,
  GENERAL_CONSENT,
  GENERAL_WARNING,
  highlight,
  medicinesList,
  parseSections,
  templateById,
  templateSystem,
  warningFor,
} from "@inferazo/scribe/templates";
import { describe, expect, it } from "vitest";

const marked = (t: string) =>
  highlight(t)
    .filter((p) => p.mark)
    .map((p) => [p.text, p.mark]);

describe("Scribe review aids", () => {
  it("wording per template: clinical asks about drugs and the patient; the rest are neutral", () => {
    const clinical = templateById("clinical");
    const meeting = templateById("meeting");
    expect(warningFor(clinical)).toBe(CLINICAL_WARNING);
    expect(CLINICAL_WARNING).toBe("Draft: check drug names, doses and numbers against the recording before you save.");
    expect(consentFor(clinical)).toBe(CLINICAL_CONSENT);
    expect(CLINICAL_CONSENT).toBe("The patient agreed to be recorded");
    for (const id of ["meeting", "client_call", "interview", "lecture", "legal_interview"]) {
      expect(warningFor(templateById(id))).toBe(GENERAL_WARNING);
      expect(consentFor(templateById(id))).toBe(GENERAL_CONSENT);
    }
    expect(GENERAL_WARNING).toBe(
      "Draft: check names, numbers and decisions against the recording before you share it.",
    );
    expect(GENERAL_CONSENT).toBe("Everyone being recorded agreed to it");
    expect(warningFor(meeting)).not.toMatch(/drug|patient/i);
  });

  it("packs add templates; switching a pack off takes its template out of the picker", () => {
    const ids = (packs: string[], custom = [] as { id: string; name: string; instructions: string }[]) =>
      availableTemplates(packs, custom).map((t) => t.id);
    expect(ids([])).toEqual(["meeting", "client_call", "interview", "lecture"]);
    expect(ids(["scribe"])).toContain("clinical");
    expect(ids(["clinic"])).toContain("clinical"); // the Clinic pack includes Clinical notes
    expect(ids(["law"])).toEqual(["meeting", "client_call", "interview", "lecture", "legal_interview"]);
    expect(ids(["email", "invoices"])).not.toContain("clinical");
    expect(ids([], [{ id: "t1", name: "Board meeting", instructions: "Minutes with motions and votes." }])).toContain(
      "custom:t1",
    );
    // An old note still shows its template after the pack is switched off.
    expect(templateById("clinical").name).toBe("Clinical consultation");
    expect(templateById("nope").id).toBe("meeting");
  });

  it("prompts ask for the template's headings; custom templates carry the admin's instructions", () => {
    expect(templateSystem(templateById("meeting"))).toContain("## ': Summary, Decisions, Action items");
    const custom = templateById("custom:t1", [
      { id: "t1", name: "Board", instructions: "Minutes with motions and votes." },
    ]);
    expect(custom.name).toBe("Board");
    expect(templateSystem(custom)).toContain("Minutes with motions and votes.");
  });

  it("splits a note into its sections", () => {
    const s = parseSections(
      "## Summary\nBudget agreed.\n\n**Decisions**\n- Hire two\nAction items:\n- Ann: draft ad by Friday",
      ["Summary", "Decisions", "Action items"],
    );
    expect(s).toEqual([
      { title: "Summary", body: "Budget agreed." },
      { title: "Decisions", body: "- Hire two" },
      { title: "Action items", body: "- Ann: draft ad by Friday" },
    ]);
    expect(parseSections("## Motions\nCarried 5-2", [])).toEqual([{ title: "Motions", body: "Carried 5-2" }]);
    expect(parseSections("no headings", ["Summary"])).toEqual([{ title: "Notes", body: "no headings" }]);
  });

  it("lists medicines and doses from a clinical note", () => {
    expect(medicinesList("Start amlodipine 5 mg daily.\nReview in 2 weeks.\nStopped ibuprofen.")).toBe(
      "- Start amlodipine 5 mg daily.\n- Stopped ibuprofen.",
    );
    expect(medicinesList("Rest and fluids.")).toBe("None mentioned.");
  });
  it("marks blood pressures, doses and numbers spoken as words", () => {
    expect(marked("BP was 148 over 92 today")).toEqual([["148 over 92", "number"]]);
    expect(marked("Start amlodipine 5 mg daily")).toEqual([
      ["amlodipine", "drug"],
      ["5 mg", "number"],
    ]);
    expect(marked("glucose below 260, take two tablets")).toEqual([
      ["260", "number"],
      ["two", "number"],
    ]);
  });
  it("marks likely drug names by list and by suffix, not ordinary words", () => {
    expect(marked("Allergic to codeine and penicillin")).toEqual([
      ["codeine", "drug"],
      ["penicillin", "drug"],
    ]);
    expect(marked("Switch to rosuvastatin and empagliflozin")).toEqual([
      ["rosuvastatin", "drug"],
      ["empagliflozin", "drug"],
    ]);
    expect(marked("The patient feels better and is sleeping well")).toEqual([]);
    // General templates mark numbers only.
    expect(
      highlight("Paid 300 for codeine", { drugs: false })
        .filter((p) => p.mark)
        .map((p) => p.text),
    ).toEqual(["300"]);
  });
  it("keeps every character in order", () => {
    const t = "Allergic to codeine; BP 148/92, metformin 500mg twice.";
    expect(
      highlight(t)
        .map((p) => p.text)
        .join(""),
    ).toBe(t);
  });
  it("clock", () => {
    expect(clock(5.7)).toBe("0:05");
    expect(clock(65)).toBe("1:05");
    expect(clock(3725)).toBe("1:02:05");
  });
});
