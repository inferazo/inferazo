// @vitest-environment happy-dom
import { useRef } from "react";
import { describe, expect, it } from "vitest";
import {
  MessageActions,
  type Quote,
  QuoteBar,
  QuotedBlock,
  quoteIn,
  SelectReplyButton,
  selectedQuote,
  useSelectReply,
} from "../lib/message-extras";
import { click, flush, key, render } from "./dom";

const authorOf = (id: string) => ({ "1": "Test Bot", "2": "dana@harbor.example" })[id];

function Msgs({ onQuote }: { onQuote: (q: Quote) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const s = useSelectReply(box, authorOf);
  return (
    <>
      <div ref={box}>
        <div id="m-1" className="msg bot">
          <div className="who">
            <b>Test Bot</b>
          </div>
          <p>Annual leave: 21 days a year, booked two weeks ahead.</p>
        </div>
        <div id="m-2" className="msg user">
          <p>Thanks</p>
        </div>
      </div>
      <SelectReplyButton pending={s.pending} onQuote={onQuote} />
    </>
  );
}

function select(node: Node, start: number, end: number, endNode: Node = node) {
  const r = document.createRange();
  r.setStart(node, start);
  r.setEnd(endNode, end);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(r);
  document.dispatchEvent(new Event("selectionchange"));
}

describe("select-to-reply", () => {
  it("offers Reply for words selected inside one message, by mouse, touch or Alt+R", async () => {
    const got: Quote[] = [];
    const { el, unmount } = await render(<Msgs onQuote={(q) => got.push(q)} />);
    const text = el.querySelector("#m-1 p")!.firstChild!;
    select(text, 0, 21);
    await flush();
    const btn = document.querySelector<HTMLButtonElement>(".select-reply")!;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute("aria-label")).toBe("Reply quoting the selected text (Alt+R)");
    await click(btn);
    expect(got[0]).toEqual({ messageId: "1", text: "Annual leave: 21 days", author: "Test Bot" });
    // the keyboard way
    await key(document.body, "r", { altKey: true, code: "KeyR" });
    expect(got).toHaveLength(2);
    unmount();
  });

  it("offers nothing for a selection across two messages, in a header, or an empty one", async () => {
    const { el, unmount } = await render(<Msgs onQuote={() => {}} />);
    const a = el.querySelector("#m-1 p")!.firstChild!;
    const b = el.querySelector("#m-2 p")!.firstChild!;
    select(a, 3, 3, b);
    await flush();
    expect(document.querySelector(".select-reply")).toBeNull();
    expect(selectedQuote(window.getSelection(), authorOf)).toBeNull();
    select(el.querySelector("#m-1 .who b")!.firstChild!, 0, 4);
    expect(selectedQuote(window.getSelection(), authorOf)).toBeNull();
    select(a, 2, 2);
    expect(selectedQuote(window.getSelection(), authorOf)).toBeNull();
    unmount();
  });

  it("the message's Quote action quotes its start when nothing is selected", async () => {
    window.getSelection()?.removeAllRanges();
    const got: Quote[] = [];
    const m = { id: "9", body: "x".repeat(300), authorName: "Test Bot" };
    const { el, unmount } = await render(
      <MessageActions
        m={m}
        unread={false}
        canReply
        onReply={() => {}}
        onMark={async () => {}}
        onQuote={(q) => got.push(q)}
      />,
    );
    await click(el.querySelector('[aria-label="Quote Test Bot\'s message in your reply"]')!);
    expect(got[0]).toMatchObject({ messageId: "9", author: "Test Bot" });
    expect(got[0]!.text).toHaveLength(201);
    unmount();
  });

  it("shows the quote above the box and on the sent message, linked to its source", async () => {
    let gone = false;
    const q = { messageId: "1", text: "Annual leave: 21 days", author: "Test Bot" };
    const bar = await render(<QuoteBar quote={q} onCancel={() => (gone = true)} />);
    expect(bar.el.textContent).toContain("Replying to Test Bot");
    expect(bar.el.querySelector("q")?.textContent).toBe("Annual leave: 21 days");
    await click(bar.el.querySelector('[aria-label="Remove the quote"]')!);
    expect(gone).toBe(true);
    bar.unmount();

    const sent = await render(<QuotedBlock q={q} />);
    const a = sent.el.querySelector<HTMLAnchorElement>("a.msg-quote")!;
    expect(a.getAttribute("href")).toBe("#m-1");
    expect(a.textContent).toContain("Annual leave: 21 days");
    sent.unmount();

    expect(
      quoteIn([
        { type: "document", id: "d" },
        { type: "quote", ...q },
      ]),
    ).toMatchObject(q);
    expect(quoteIn(null)).toBeNull();
  });
});
