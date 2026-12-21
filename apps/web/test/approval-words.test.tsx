// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalWords } from "../lib/approval-words";
import { ComputerApprovalCard } from "../lib/computer-approval-card";
import { flush, render } from "./dom";

/** What the gateway stores for held calls (packages/gateway/src/summary.ts), as seen live on 18 Dec 2026. */
const STORED: [string, string][] = [
  ["confirmed_action", '{"tool":"click","args":{"element":17}}'],
  ["confirmed_action", '{"tool":"type","args":{"element":8,"text":"Acme Ltd"}}'],
  ["confirmed_action", '{"tool":"key","args":{"keys":"Enter"}}'],
  ["confirmed_action", '{"tool":"open_url","args":{"url":"https://shop.example.com/checkout"}}'],
  ["confirmed_action", '{"tool":"upload_file","args":{"element":3,"path":"/tmp/x.pdf"}} (needs approval: Ask first)'],
  ["confirmed_action", '{"tool":"weird_tool","args":{}}'],
  ["send_email", '{"to":"ann@example.com","subject":"Invoice","body":"<120 chars>"} (needs approval: send)'],
  ["create_event", "{}"],
  ["confirmed_action", '{"tool":"click","args":{"elem'],
];

describe("approvals in plain words", () => {
  it("never show the stored JSON", () => {
    for (const [tool, summary] of STORED) {
      const w = approvalWords(tool, summary);
      expect(w.step, summary).not.toMatch(/[{}]|"tool"/);
      expect(w.step.length, summary).toBeGreaterThan(3);
    }
  });

  it("say what the step does, and why it waits", () => {
    expect(approvalWords("confirmed_action", '{"tool":"type","args":{"element":8,"text":"Acme Ltd"}}').step).toBe(
      'Type "Acme Ltd"',
    );
    expect(approvalWords("confirmed_action", '{"tool":"key","args":{"keys":"Enter"}}').step).toBe("Press Enter");
    expect(
      approvalWords("confirmed_action", '{"tool":"open_url","args":{"url":"https://www.shop.example.com/x"}}').step,
    ).toBe("Open shop.example.com");
    expect(
      approvalWords(
        "send_email",
        '{"to":"ann@example.com","subject":"Invoice","body":"<120 chars>"} (needs approval: send)',
      ),
    ).toEqual({ step: "Send email (to: ann@example.com, subject: Invoice, body: <120 chars>)", reason: "send" });
    // already words: kept
    expect(approvalWords("confirmed_action", 'Click button "Submit order"').step).toBe('Click button "Submit order"');
  });
});

describe("the chat's approval card", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows the step in words even when the server sends only the stored summary", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              approval: {
                id: "ap1",
                status: "pending",
                who: "Test Bot",
                step: null,
                reason: null,
                tool: "confirmed_action",
                argsSummary: '{"tool":"click","args":{"element":17}}',
              },
            }),
            { headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const { el, unmount } = await render(<ComputerApprovalCard id="ap1" />);
    await flush();
    expect(el.textContent).toContain("Press a button or link on the page");
    expect(el.textContent).not.toContain('{"tool"');
    expect(el.querySelector("pre")).toBeNull();
    unmount();
  });
});
