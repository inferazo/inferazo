import { describe, expect, it } from "vitest";
import { checkNote, noteToMarkdown, parseSoap } from "../src/soap";

const TRANSCRIPT =
  "My throat has been really sore for 3 days. No cough at all. Penicillin gives me a rash. I was on cetirizine but I stopped it. " +
  "Your temperature is 38.2 degrees. The rapid strep test is positive. I'll give you azithromycin 250 milligrams, sorry, " +
  "500 milligrams on day 1, then 250 milligrams daily for 4 more days. Come back in 1 week if you're not better.";

describe("parseSoap", () => {
  it("splits markdown headings", () => {
    const n = parseSoap(
      "**Subjective:** Sore throat for 3 days.\nDenies cough.\n\n**Objective:**\nTemp 38.2.\n\n## Assessment\nStrep pharyngitis.\n\nPlan:\n- Azithromycin 500 mg day 1",
    );
    expect(n.subjective).toBe("Sore throat for 3 days.\nDenies cough.");
    expect(n.objective).toBe("Temp 38.2.");
    expect(n.assessment).toBe("Strep pharyngitis.");
    expect(n.plan).toContain("Azithromycin 500 mg");
  });

  it("accepts S:/O:/A:/P: and keeps unheaded text in Subjective", () => {
    const n = parseSoap("S: a\nO: b\nA: c\nP: d");
    expect(n).toEqual({ subjective: "a", objective: "b", assessment: "c", plan: "d" });
    expect(parseSoap("just text").subjective).toBe("just text");
    expect(parseSoap("A patient came in.\nPlan: rest").subjective).toBe("");
  });
});

describe("checkNote", () => {
  it("flags doses missing from the transcript, heard once, and corrections", () => {
    const flags = checkNote(
      {
        subjective: "Sore throat 3 days.",
        objective: "Temp 38.2.",
        assessment: "Strep.",
        plan: "Azithromycin 500 mg day 1, then 250 mg daily for 4 days. Ibuprofen 400 mg.",
      },
      TRANSCRIPT,
    );
    expect(flags).toContain(
      "Please check 500 mg: the recording says it only once, so confirm it is the dose you meant.",
    );
    expect(flags).toContain("Please check 400 mg: it is in the note, but the recording never says it.");
    expect(flags.some((f) => f.includes("250 mg"))).toBe(false);
    expect(flags).toContain("Please check the doses and numbers: one was corrected during the consultation.");
  });

  it("exports markdown with the approval line", () => {
    const md = noteToMarkdown(
      "Consult",
      [
        { title: "Subjective", body: "s" },
        { title: "Plan", body: "p" },
      ],
      {
        approvedBy: "dr@example.com",
        at: new Date("2026-12-16T10:00:00Z"),
      },
    );
    expect(md).toContain("## Plan\np");
    expect(md).toContain("Approved by dr@example.com");
  });
});
