import { describe, expect, it } from "vitest";
import { parseSse, StreamDemux, sseFrame, stripAnsi, terminalEvent, trimLog } from "../src/index";

describe("terminal protocol", () => {
  it("splits Docker's multiplexed stream across chunk boundaries", () => {
    const frame = (kind: number, s: string) => {
      const p = Buffer.from(s);
      const h = Buffer.alloc(8);
      h[0] = kind;
      h.writeUInt32BE(p.length, 4);
      return Buffer.concat([h, p]);
    };
    const got: string[] = [];
    const d = new StreamDemux((b, k) => got.push(`${k}:${b}`));
    const all = Buffer.concat([frame(1, "hello "), frame(2, "oops"), frame(1, "world")]);
    d.push(all.subarray(0, 5));
    d.push(all.subarray(5, 17));
    d.push(all.subarray(17));
    expect(got).toEqual(["out:hello ", "err:oops", "out:world"]);
  });

  it("frames and parses server-sent events", () => {
    const s = sseFrame(terminalEvent("agent", "$ npm test\n")) + sseFrame({ type: "x" });
    const { events, rest } = parseSse(`${s}data: {"partial`);
    expect(events).toEqual([{ type: "terminal", source: "agent", text: "$ npm test\n" }, { type: "x" }]);
    expect(rest).toBe('data: {"partial');
  });

  it("keeps logs bounded and plain", () => {
    expect(trimLog(`a\n${"b".repeat(100)}\nlast`, 20)).toBe("last");
    expect(stripAnsi("\u001b[32m✓ passed\u001b[0m")).toBe("✓ passed");
  });
});
