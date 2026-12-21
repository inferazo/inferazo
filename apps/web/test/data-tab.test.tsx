// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { DataTab } from "../app/(app)/ask/data-tab";
import { ACTIONS } from "../lib/activity-labels";
import { dataPrivacy } from "../lib/privacy";
import { click, flush, render, type } from "./dom";

const calls: { path: string; opts?: any }[] = [];
let answer: (path: string, opts?: any) => any = () => ({});
vi.mock("@/lib/client", async (orig) => ({
  ...(await orig<typeof import("../lib/client")>()),
  api: async (path: string, opts?: any) => {
    calls.push({ path, opts });
    return answer(path, opts);
  },
}));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

const SOURCE = {
  id: "s1",
  name: "Shop",
  kind: "postgres",
  config: { host: "db.example.com", port: 5432, database: "shop", user: "reader", ssl: "require" },
  tables: [
    {
      name: "orders",
      columns: [
        { name: "customer", type: "text" },
        { name: "total", type: "numeric" },
      ],
    },
  ],
  workspace: false,
  mine: true,
  canChange: true,
};
const info = (sources: unknown[], canConnect = true) => ({
  sources,
  mode: "saas",
  canConnect,
  maxUploadBytes: 25 * 1024 * 1024,
  privacy: dataPrivacy("saas"),
});

describe("Ask → Data page", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("with nothing added it offers an upload, and tells a member that an admin connects databases", async () => {
    answer = (p) => (p === "/api/data/sources" ? info([], false) : { questions: [] });
    const { el, unmount } = await render(<DataTab />);
    await flush();
    expect(el.textContent).toContain("Add data");
    expect(el.textContent).toContain("Upload a file");
    expect(el.textContent).toContain("not through the model");
    const db = [...el.querySelectorAll("input[type=radio]")][1] as HTMLInputElement;
    await click(db);
    expect(el.textContent).toContain("Only a workspace admin can connect a database");
    expect(el.querySelector("input[type=password]")).toBeNull();
    unmount();
  });

  it("asks a question and shows the query, the chart and the table; the query can be edited and run again", async () => {
    answer = (p, o) => {
      if (p === "/api/data/sources") return info([SOURCE]);
      if (p === "/api/data/questions" && !o) return { questions: [] };
      if (p === "/api/data/sources/s1/ask" || p === "/api/data/sources/s1/run")
        return {
          sql: "SELECT customer, SUM(total) AS total FROM orders GROUP BY customer",
          columns: ["customer", "total"],
          rows: [
            ["Cedar", 300],
            ["Acme", 160.5],
          ],
          truncated: false,
          ms: 12,
          chart: { type: "bar", x: 0, y: 1 },
          model: p.endsWith("/ask") ? "local-qwen" : null,
        };
      if (p === "/api/data/questions") return { id: "q1", pageId: "p1", when: "Mondays at 08:00 (UTC)" };
      return {};
    };
    const { el, unmount } = await render(<DataTab />);
    await flush();
    expect(el.textContent).toContain("reader@db.example.com:5432/shop");
    expect(el.textContent).toContain("only you can ask");
    await type(el.querySelector('textarea[aria-label="Your question"]') as HTMLTextAreaElement, "Total by customer?");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Ask") as Element);
    await flush();
    const ask = calls.find((c) => c.path === "/api/data/sources/s1/ask");
    expect(ask?.opts.json).toEqual({ question: "Total by customer?" });
    expect((el.querySelector('textarea[aria-label="SQL"]') as HTMLTextAreaElement).value).toContain("SUM(total)");
    expect(el.textContent).toContain("Written by local-qwen");
    expect(el.textContent).toContain("2 rows");
    expect(el.querySelector("figure svg")?.getAttribute("aria-label")).toBe("total by customer");
    expect([...el.querySelectorAll(".data-table td")].map((t) => t.textContent)).toEqual([
      "Cedar",
      "300",
      "Acme",
      "160.5",
    ]);
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Run this query") as Element);
    await flush();
    expect(calls.find((c) => c.path === "/api/data/sources/s1/run")?.opts.json.sql).toContain("SELECT customer");
    // Save: the title defaults to the question; the page link appears.
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Save") as Element);
    await flush();
    const save = calls.find((c) => c.path === "/api/data/questions" && c.opts?.method === "POST");
    expect(save?.opts.json).toMatchObject({ sourceId: "s1", title: "Total by customer?", schedule: null });
    expect(el.querySelector('a[href="/pages/p1"]')).not.toBeNull();
    unmount();
  });

  it("removing a source clears the result that came from it", async () => {
    let sources: unknown[] = [SOURCE];
    answer = (p, o) => {
      if (p === "/api/data/sources") return info(sources);
      if (p === "/api/data/questions") return { questions: [] };
      if (p === "/api/data/sources/s1" && o?.method === "DELETE") {
        sources = [];
        return {};
      }
      if (p === "/api/data/sources/s1/ask")
        return { sql: "SELECT 1 AS n", columns: ["n"], rows: [[1]], truncated: false, ms: 1, chart: null, model: null };
      return {};
    };
    const { el, unmount } = await render(<DataTab />);
    await flush();
    await type(el.querySelector('textarea[aria-label="Your question"]') as HTMLTextAreaElement, "One?");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Ask") as Element);
    await flush();
    expect(el.querySelector(".data-table")).not.toBeNull();
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Remove") as Element);
    await click([...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Yes, remove it")) as Element);
    await flush();
    expect(calls.some((c) => c.path === "/api/data/sources/s1" && c.opts?.method === "DELETE")).toBe(true);
    expect(el.querySelector(".data-table")).toBeNull();
    expect(el.querySelector('textarea[aria-label="SQL"]')).toBeNull();
    unmount();
  });

  it("a question the tables cannot answer is said plainly, with no table", async () => {
    answer = (p, o) => {
      if (p === "/api/data/sources") return info([SOURCE]);
      if (p === "/api/data/questions" && !o) return { questions: [] };
      return { cannot: "there is no table of salaries here.", model: "local-qwen" };
    };
    const { el, unmount } = await render(<DataTab />);
    await flush();
    await type(el.querySelector('textarea[aria-label="Your question"]') as HTMLTextAreaElement, "Salaries?");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Ask") as Element);
    await flush();
    expect(el.querySelector('[role="status"]')?.textContent).toContain("no table of salaries");
    expect(el.querySelector(".data-table")).toBeNull();
    unmount();
  });
});

describe("Ask → Data wording", () => {
  it("says what the model is sent, in both modes, without claiming compliance", () => {
    for (const s of [dataPrivacy("onprem"), dataPrivacy("onprem", { cloud: true }), dataPrivacy("saas")]) {
      expect(s).toMatch(/names of your tables and columns/);
      expect(s).toMatch(/not through the model/);
      expect(s).toMatch(/read-only/);
      expect(s).not.toMatch(/HIPAA|GDPR|compliant/i);
    }
  });
  it("on an office server the model is local unless OpenRouter was allowed for Ask", () => {
    expect(dataPrivacy("onprem")).toMatch(/runs on your office's server/);
    expect(dataPrivacy("onprem")).not.toMatch(/OpenRouter/);
    expect(dataPrivacy("onprem", { cloud: true })).toMatch(/OpenRouter's zero-data-retention/);
  });
  it("the trial says what it connects to and warns about real data", () => {
    const s = dataPrivacy("saas");
    expect(s).toMatch(/uploaded files and databases on the public internet/);
    expect(s).toMatch(/don't use real client data/);
  });
  it("every data event has a label", () => {
    for (const a of ["source_add", "ask", "query_refused", "question_save", "report_run", "report_failed"])
      expect(ACTIONS[`data.${a}`], a).toBeTruthy();
  });
});
