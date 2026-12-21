import { describe, expect, it } from "vitest";
import { dataUserPrompt, extractSql, schemaText } from "../src/ask";
import { pickChart } from "../src/chart";
import { openDataSecret, sealDataSecret } from "../src/crypto";
import { HostRefused, pinHost } from "../src/hosts";
import { resultMarkdown } from "../src/report";
import { toCell } from "../src/types";

describe("where a database connection goes", () => {
  const dns = (answers: string[][]) => {
    let call = 0;
    const fn = async () => (answers[Math.min(call++, answers.length - 1)] ?? []).map((address) => ({ address }));
    return Object.assign(fn, { calls: () => call });
  };

  it("on an office server any address is allowed and the name is used as typed", async () => {
    expect(await pinHost("db.office.lan", "onprem")).toEqual({ address: "db.office.lan", servername: "db.office.lan" });
    expect(await pinHost("192.168.1.20", "onprem")).toEqual({ address: "192.168.1.20" });
  });

  it("the trial refuses private, loopback, link-local and metadata addresses", async () => {
    for (const h of [
      "127.0.0.1",
      "10.0.0.5",
      "192.168.1.20",
      "172.16.4.4",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "[fd00::1]",
      "0.0.0.0",
    ])
      await expect(pinHost(h, "saas"), h).rejects.toThrow(HostRefused);
    await expect(pinHost("internal.example", "saas", dns([["10.1.2.3"]]))).rejects.toThrow(/private or local/);
    // One private answer among public ones is enough to refuse.
    await expect(pinHost("mixed.example", "saas", dns([["93.184.216.34", "127.0.0.1"]]))).rejects.toThrow(HostRefused);
    await expect(pinHost("gone.example", "saas", dns([[]]))).rejects.toThrow(/could not be found/);
    await expect(pinHost("bad host/../x", "saas")).rejects.toThrow(HostRefused);
  });

  it("the trial connects to the address it checked, so a name that changes its answer is never asked twice", async () => {
    // A rebinding name: public the first time it is asked, private ever after.
    const rebinding = dns([["93.184.216.34"], ["10.0.0.5"]]);
    const pinned = await pinHost("rebind.example", "saas", rebinding);
    expect(pinned).toEqual({ address: "93.184.216.34", servername: "rebind.example" });
    expect(rebinding.calls()).toBe(1);
    expect(await pinHost("8.8.8.8", "saas")).toEqual({ address: "8.8.8.8" });
  });
});

describe("data source passwords", () => {
  it("are sealed per workspace and bound to their own source", () => {
    process.env.APP_SECRET ??= "test-secret-test-secret-test-secret";
    const blob = sealDataSecret("tenant_a", "src1", { password: "s3cret" });
    expect(blob).not.toContain("s3cret");
    expect(openDataSecret("tenant_a", "src1", blob)).toEqual({ password: "s3cret" });
    expect(() => openDataSecret("tenant_b", "src1", blob)).toThrow();
    expect(() => openDataSecret("tenant_a", "src2", blob)).toThrow();
  });
});

describe("question to SQL", () => {
  const tables = [
    {
      name: "orders",
      columns: [
        { name: "id", type: "integer" },
        { name: "total", type: "numeric" },
      ],
    },
    { name: "customers", columns: [{ name: "id", type: "integer" }] },
  ];
  it("shows the model table and column names only, and cuts a huge schema", () => {
    expect(schemaText(tables).text).toBe("orders(id integer, total numeric)\ncustomers(id integer)");
    expect(schemaText(tables, 40).shown).toBe(1);
    const p = dataUserPrompt(tables, "Total by customer?", { sql: "SELECT x", error: "column x does not exist" });
    expect(p).toContain("<question>Total by customer?</question>");
    expect(p).toContain("column x does not exist");
  });
  it("takes the query out of a reply", () => {
    expect(extractSql("Here:\n```sql\nSELECT 1\n```\nDone")).toEqual({ sql: "SELECT 1" });
    expect(extractSql("<think>hmm select</think>\nSELECT a FROM t")).toEqual({ sql: "SELECT a FROM t" });
    expect(extractSql("CANNOT: there is no table of salaries")).toEqual({ cannot: "there is no table of salaries" });
    expect(extractSql("I am not sure.")).toHaveProperty("cannot");
  });
});

describe("charts and cells", () => {
  it("bars for categories, a line for dates, nothing when there is nothing to draw", () => {
    expect(
      pickChart(
        ["region", "total"],
        [
          ["North", 15],
          ["South", 32],
        ],
      ),
    ).toEqual({ type: "bar", x: 0, y: 1 });
    expect(
      pickChart(
        ["month", "total"],
        [
          ["2026-01", 1],
          ["2026-02", 4],
          ["2026-03", 2],
        ],
      ),
    ).toEqual({ type: "line", x: 0, y: 1 });
    expect(
      pickChart(
        ["year", "n"],
        [
          [2024, 1],
          [2025, 4],
          [2026, 2],
        ],
      ),
    ).toEqual({ type: "line", x: 0, y: 1 });
    expect(
      pickChart(
        ["id", "name"],
        [
          [1, "a"],
          [2, "b"],
        ],
      ),
    ).toEqual({ type: "bar", x: 1, y: 0 });
    expect(
      pickChart(
        ["a", "b"],
        [
          ["x", "y"],
          ["z", "w"],
        ],
      ),
    ).toBeNull();
    expect(pickChart(["n"], [[1], [2]])).toBeNull();
    expect(pickChart(["a", "n"], [["x", 1]])).toBeNull();
  });
  it("cells are short plain values", () => {
    expect(toCell(12n)).toBe(12);
    expect(toCell(new Date("2026-01-05T00:00:00Z"))).toBe("2026-01-05");
    expect(toCell({ a: 1 })).toBe('{"a":1}');
    expect(toCell("x".repeat(3000))).toHaveLength(2001);
    expect(toCell(new Uint8Array(4))).toBe("(4 bytes)");
  });
  it("a result becomes a report page with its table and query", () => {
    const md = resultMarkdown({
      question: "Total by region?",
      sourceName: "Sales",
      sql: "SELECT region, sum(amount) FROM sales GROUP BY 1",
      result: {
        columns: ["region", "total"],
        rows: [
          ["North | East", 15],
          ["South", 32],
        ],
        truncated: false,
      },
      ranAt: new Date("2026-12-17T09:30:00Z"),
    });
    expect(md).toContain("| region | total |");
    expect(md).toContain("| North \\| East | 15 |");
    expect(md).toContain("```sql\nSELECT region");
    expect(md).toContain("2026-12-17 09:30 UTC");
  });
});
