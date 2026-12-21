import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseCsv, parseVaultExport } from "../lib/server/vault-import";

/** Vault import parsers: read locally, cards never imported, values kept only in rows (the preview drops them). */
const enc = (s: string) => new TextEncoder().encode(s);

describe("CSV", () => {
  it("reads quotes, doubled quotes and newlines inside quotes", () => {
    expect(parseCsv('a,b\n"x, y","he said ""hi""\nnext"\n')).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"\nnext'],
    ]);
  });

  it("the plain template: api keys, secrets, contacts, logins; cards skipped", () => {
    const r = parseVaultExport(
      "vault.csv",
      enc(
        "name,kind,value,note,email,phone,url,username,password,card number\n" +
          "Stripe key,api_key,sk_test_1,For billing,,,,,,\n" +
          "Account no,secret,12345678,,,,,,,\n" +
          "Office,contact,,,office@example.test,+1 555 0100,,,,\n" +
          "Portal,,,,,,https://portal.example.test/login,ann,pw1,\n" +
          "Visa,card,,,,,,,,4111111111111111\n",
      ),
    );
    expect(r.source).toBe("csv");
    expect(r.rows.map((x) => [x.kind, x.name])).toEqual([
      ["api_key", "Stripe key"],
      ["secret", "Account no"],
      ["contact", "Office"],
      ["login", "Portal"],
    ]);
    expect(r.rows[2]?.value).toEqual({ email: "office@example.test", phone: "+1 555 0100" });
    expect(r.rows[3]?.site).toBe("portal.example.test");
    expect(r.skipped).toEqual([{ name: "Visa", reason: expect.stringContaining("Payment cards") }]);
    expect(JSON.stringify(r)).not.toContain("4111111111111111");
  });

  it("1Password CSV (Title, Url, Username, Password)", () => {
    const r = parseVaultExport("1p.csv", enc("Title,Url,Username,Password,Notes\nCRM,crm.example.test,ann,pw,\n"));
    expect(r.source).toBe("1password");
    expect(r.rows[0]).toMatchObject({ kind: "login", name: "CRM", site: "crm.example.test" });
  });

  it("Bitwarden CSV", () => {
    const r = parseVaultExport(
      "bitwarden_export.csv",
      enc(
        "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n" +
          ",,login,Bank,,,0,https://bank.example.test,ann,pw,\n" +
          ",,note,API token for maps,tok_123,,0,,,,\n" +
          ",,card,Amex,,,0,,,,\n",
      ),
    );
    expect(r.source).toBe("bitwarden");
    expect(r.rows.map((x) => x.kind)).toEqual(["login", "api_key"]);
    expect(r.skipped[0]?.reason).toContain("Payment cards");
  });
});

describe("Bitwarden JSON", () => {
  it("maps logins, notes and identities; skips cards", () => {
    const data = {
      encrypted: false,
      items: [
        {
          type: 1,
          name: "Portal",
          login: { username: "ann", password: "pw", uris: [{ uri: "https://p.example.test" }] },
        },
        { type: 2, name: "Client account", notes: "ACC-998877" },
        { type: 3, name: "Visa", card: { number: "4111111111111111" } },
        {
          type: 4,
          name: "Me",
          identity: { firstName: "Ann", lastName: "Lee", email: "ann@example.test", city: "Nairobi" },
        },
      ],
    };
    const r = parseVaultExport("bw.json", enc(JSON.stringify(data)));
    expect(r.rows.map((x) => [x.kind, x.name])).toEqual([
      ["login", "Portal"],
      ["secret", "Client account"],
      ["contact", "Me"],
    ]);
    expect(r.rows[2]?.value).toEqual({ name: "Ann Lee", email: "ann@example.test", city: "Nairobi" });
    expect(r.skipped.map((s) => s.name)).toEqual(["Visa"]);
  });

  it("refuses an encrypted export", () => {
    expect(() => parseVaultExport("bw.json", enc(JSON.stringify({ encrypted: true, items: [] })))).toThrow(/encrypted/);
  });
});

describe("1Password .1pux", () => {
  it("reads export.data from the zip", () => {
    const data = {
      accounts: [
        {
          vaults: [
            {
              items: [
                {
                  categoryUuid: "001",
                  overview: { title: "CRM", url: "https://crm.example.test" },
                  details: {
                    loginFields: [
                      { designation: "username", value: "ann" },
                      { designation: "password", value: "pw" },
                    ],
                  },
                },
                {
                  categoryUuid: "112",
                  overview: { title: "Maps API" },
                  details: { sections: [{ fields: [{ id: "credential", value: { concealed: "key_abc" } }] }] },
                },
                { categoryUuid: "002", overview: { title: "Card" }, details: {} },
                { categoryUuid: "003", state: "archived", overview: { title: "Old" }, details: { notesPlain: "x" } },
              ],
            },
          ],
        },
      ],
    };
    const zip = zipSync({ "export.data": strToU8(JSON.stringify(data)), "export.attributes": strToU8("{}") });
    const r = parseVaultExport("export.1pux", zip);
    expect(r.source).toBe("1password");
    expect(r.rows.map((x) => [x.kind, x.name])).toEqual([
      ["login", "CRM"],
      ["api_key", "Maps API"],
    ]);
    expect(r.rows[1]?.value).toEqual({ value: "key_abc" });
    expect(r.skipped).toEqual([{ name: "Card", reason: expect.stringContaining("Payment cards") }]);
  });

  it("refuses a file that is not an export", () => {
    expect(() => parseVaultExport("x.1pux", zipSync({ "other.txt": strToU8("hi") }))).toThrow(/1Password/);
  });
});
