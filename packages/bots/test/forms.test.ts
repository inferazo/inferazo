import { describe, expect, it } from "vitest";
import {
  checkFormValues,
  FormError,
  filledLine,
  filledText,
  fillPlaceholders,
  hideFormValues,
  normaliseFormFields,
  openFormValues,
  placeholderKeys,
  sealFormValues,
} from "../src/forms";

/** Secure forms: the rules the broker and the web app share (forms.ts). */
describe("secure forms", () => {
  it("checks the bot's fields and gives each a unique placeholder key", () => {
    const f = normaliseFormFields([
      { label: "6-digit code from your phone", kind: "code" },
      { key: "acct", label: "Account number", kind: "number", why: "to find the invoice" },
      { label: "Account number", kind: "secret" },
      { label: "Branch", kind: "choice", choices: ["Nairobi", "Mombasa"] },
    ]);
    expect(f.map((x) => x.key)).toEqual(["6_digit_code_from_your_phone", "acct", "account_number", "branch"]);
    expect(f[1]!.why).toBe("to find the invoice");
    expect(() => normaliseFormFields([])).toThrow(FormError);
    expect(() => normaliseFormFields([{ label: "x", kind: "file" }])).toThrow(/kind must be/);
    expect(() => normaliseFormFields([{ label: "Pick", kind: "choice", choices: ["one"] }])).toThrow(/two choices/);
    expect(() => normaliseFormFields(Array.from({ length: 7 }, (_, i) => ({ label: `f${i}`, kind: "text" })))).toThrow(
      /at most 6/,
    );
    const dup = normaliseFormFields([
      { key: "code", label: "a", kind: "code" },
      { key: "code", label: "b", kind: "code" },
    ]);
    expect(dup.map((x) => x.key)).toEqual(["code", "code_2"]);
  });

  it("checks what the person typed", () => {
    const f = normaliseFormFields([
      { key: "code", label: "Code", kind: "code" },
      { key: "n", label: "Number", kind: "number" },
      { key: "c", label: "Branch", kind: "choice", choices: ["A", "B"] },
    ]);
    expect(checkFormValues(f, { code: "123 456", n: "0712", c: "B" })).toEqual({ code: "123456", n: "0712", c: "B" });
    expect(() => checkFormValues(f, { code: "", n: "1", c: "A" })).toThrow(/Fill in "Code"/);
    expect(() => checkFormValues(f, { code: "12345", n: "abc", c: "A" })).toThrow(/digits only/);
    expect(() => checkFormValues(f, { code: "12345", n: "1", c: "Z" })).toThrow(/Pick one/);
  });

  it("seals values to one form of one workspace", () => {
    const blob = sealFormValues("secret-1", "T1", "form-1", { code: "481516" });
    expect(blob).not.toContain("481516");
    expect(openFormValues("secret-1", "T1", "form-1", blob)).toEqual({ code: "481516" });
    expect(() => openFormValues("secret-1", "T2", "form-1", blob)).toThrow();
    expect(() => openFormValues("secret-1", "T1", "form-2", blob)).toThrow();
    expect(() => openFormValues("secret-2", "T1", "form-1", blob)).toThrow();
  });

  it("fills placeholders anywhere in a call's arguments and hides the values again", () => {
    const args = { text: "{{form:code}}", nested: [{ note: "acct {{ form:acct }} ok" }], keep: "{{form:none}}", n: 3 };
    expect(placeholderKeys(args).sort()).toEqual(["acct", "code", "none"]);
    const real = fillPlaceholders(args, { code: "481516", acct: "99-1" });
    expect(real).toEqual({ text: "481516", nested: [{ note: "acct 99-1 ok" }], keep: "{{form:none}}", n: 3 });
    expect(args.text).toBe("{{form:code}}"); // the original is untouched (the step log keeps it)
    expect(hideFormValues("typed 481516 into the field, account 99-1", ["481516", "99-1"])).toBe(
      "typed [form value] into the field, account [form value]",
    );
  });

  it("tells the bot placeholders, and the log only how many fields", () => {
    const f = normaliseFormFields([{ key: "code", label: "Code", kind: "code" }]);
    expect(filledText(f)).toContain("{{form:code}} (Code)");
    expect(filledLine(1)).toBe("form filled: 1 field");
    expect(filledLine(2)).toBe("form filled: 2 fields");
  });
});
