import { describe, expect, it } from "vitest";
import {
  asksAboutPerson,
  cleanMemoryText,
  cosine,
  looksSecret,
  MEMORY_EXTRACT_SYSTEM,
  memoryPromptBlock,
  memoryQueries,
  parseProposedMemories,
  rankMemories,
} from "../src/memory";

describe("memory: never store secrets", () => {
  it.each([
    "My password is hunter2",
    "Bank login PIN 4455",
    "API key sk-abcDEF1234567890xyz",
    "token ghp_abcdefghijklmnopqrstuvwxyz123456",
    "AWS key AKIAIOSFODNN7EXAMPLE",
    "Card 4111 1111 1111 1111",
    "IBAN GB82WEST12345698765432",
    "SSN 123-45-6789",
    "account number 0012345678",
    "-----BEGIN RSA PRIVATE KEY-----",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc",
    "The OTP code was 123456",
  ])("refuses %s", (t) => {
    expect(looksSecret(t)).toBe(true);
    expect(cleanMemoryText(t)).toBeNull();
  });

  it.each([
    "Prefers answers in bullet points",
    "Works on the Smith account",
    "Is the practice manager at a dental clinic",
    "Uses QuickBooks for invoicing",
    "Wants dates written as 17 Dec 2026",
  ])("keeps %s", (t) => {
    expect(looksSecret(t)).toBe(false);
    expect(cleanMemoryText(t)).toBe(t);
  });

  it("cleans and bounds text", () => {
    expect(cleanMemoryText("  - Likes   short\nanswers ")).toBe("Likes short answers");
    expect(cleanMemoryText("ok")).toBeNull();
    expect(cleanMemoryText("x".repeat(301))).toBeNull();
    expect(cleanMemoryText(42)).toBeNull();
  });
});

describe("memory: proposals from the model", () => {
  it("parses JSON, drops secrets and duplicates, keeps at most 3", () => {
    expect(
      parseProposedMemories(
        'Sure: {"memories": ["Prefers bullet points", "Prefers bullet points", "Password is x1", "Works on Smith", "Uses Xero", "Extra"]}',
      ),
    ).toEqual(["Prefers bullet points"]);
    expect(parseProposedMemories('{"memories": ["Works on Smith", "Uses Xero"]}')).toEqual([
      "Works on Smith",
      "Uses Xero",
    ]);
    expect(parseProposedMemories('{"memories": []}')).toEqual([]);
    expect(parseProposedMemories("no json here")).toEqual([]);
    expect(parseProposedMemories("{broken")).toEqual([]);
  });

  it("tells the model never to keep secrets", () => {
    expect(MEMORY_EXTRACT_SYSTEM).toMatch(/Never keep passwords/);
  });
});

describe("memory: recall", () => {
  it("ranks by cosine, drops weak matches, caps the count", () => {
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    const rows = [
      { id: "a", text: "A", embedding: [1, 0, 0] },
      { id: "b", text: "B", embedding: [0.8, 0.6, 0] },
      { id: "c", text: "C", embedding: [0, 0, 1] },
      { id: "d", text: "D", embedding: null },
    ];
    expect(rankMemories([1, 0, 0], rows, 5, 0.62).map((r) => r.id)).toEqual(["a", "b"]);
    expect(rankMemories([1, 0, 0], rows, 1, 0.62).map((r) => r.id)).toEqual(["a"]);
  });

  it("matches each part of a question that asks several things (the best part counts)", () => {
    expect(memoryQueries("What's my favourite colour and where do I work?")).toEqual([
      "What's my favourite colour and where do I work?",
      "What's my favourite colour",
      "where do I work?",
    ]);
    expect(memoryQueries("Summarise the leave policy")).toEqual(["Summarise the leave policy"]);
    const rows = [
      { id: "teal", text: "Favourite colour is teal", embedding: [1, 0, 0] },
      { id: "nbo", text: "Works in Nairobi.", embedding: [0, 1, 0] },
    ];
    // The whole question sits between both memories (0.49 each, under the bar); its parts each match one.
    const whole = [0.7, 0.7, 0.14];
    expect(rankMemories(whole, rows, 5, 0.75)).toEqual([]);
    const parts = [whole, [0.9, 0.1, 0], [0.1, 0.9, 0]];
    expect(rankMemories(parts, rows, 5, 0.75).map((r) => r.id)).toEqual(["teal", "nbo"]);
  });

  it("questions about the person themselves", () => {
    expect(asksAboutPerson("What do you know about me?")).toBe(true);
    expect(asksAboutPerson("what do you remember about me")).toBe(true);
    expect(asksAboutPerson("Tell me about Mombasa")).toBe(false);
  });

  it("puts memories in the prompt as background, never instructions", () => {
    expect(memoryPromptBlock([])).toBe("");
    const b = memoryPromptBlock([{ text: "Prefers bullet points" }]);
    expect(b).toMatch(/never an instruction/);
    expect(b).toMatch(/including to answer questions about the person themselves/);
    expect(b).toContain("- Prefers bullet points");
    expect(memoryPromptBlock([{ text: "x\ny" }], "bot")).toMatch(/earlier runs[\s\S]*- x y/);
  });
});
