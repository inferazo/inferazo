// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { ApprovalCard } from "../lib/approval-card";
import { render } from "./dom";

const a = {
  id: "ap1",
  status: "pending",
  tool: "tasks.create",
  effect: "write",
  args: { title: "Check the server" },
  summary: 'New task "Check the server", due 2026-12-23.',
};
const count = (html: string, s: string) => html.split(s).length - 1;

describe("approval card under a chat message", () => {
  it("does not repeat the summary the message already says", async () => {
    const body = `${a.summary} It waits for a person to approve.`;
    const { el, unmount } = await render(<ApprovalCard a={a} compact messageBody={body} onDecide={async () => {}} />);
    expect(count(el.innerHTML, "New task")).toBe(0);
    expect(el.textContent).toContain("Approve");
    unmount();
  });
  it("shows the summary when the message does not say it (Approvals pages)", async () => {
    const { el, unmount } = await render(<ApprovalCard a={a} onDecide={async () => {}} />);
    expect(count(el.innerHTML, "New task")).toBe(1);
    unmount();
  });
});
