/**
 * Scribe "Record now" in the browser: pieces are sent as they are made, a dropped connection is retried without
 * losing or reordering anything, a refusal stops sending with the server's words, and Stop resends what the server
 * says is missing before the note is written.
 */
import { describe, expect, it } from "vitest";
import { LiveSender, type LiveState } from "../lib/live-recording";

const ok = (body: unknown = {}, status = 200) => Response.json(body, { status });
const piece = (s: string) => new Blob([s]);

function server(over: { fail?: (n: number, tries: number) => Response | "drop" | null } = {}) {
  const got = new Map<number, string>();
  const tries = new Map<number, number>();
  const calls: string[] = [];
  let forget: number[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push(`${init.method} ${url}`);
    const m = /\/pieces\/(\d+)$/.exec(url);
    if (m) {
      const n = Number(m[1]);
      tries.set(n, (tries.get(n) ?? 0) + 1);
      const bad = over.fail?.(n, tries.get(n)!);
      if (bad === "drop") throw new TypeError("Failed to fetch");
      if (bad) return bad;
      got.set(n, await (init.body as Blob).text());
      return ok({ received: got.size });
    }
    if (url.endsWith("/finish")) {
      const { count } = JSON.parse(String(init.body));
      for (const n of forget) got.delete(n);
      forget = [];
      const missing = Array.from({ length: count }, (_, i) => i).filter((i) => !got.has(i));
      if (missing.length) return ok({ code: "missing", missing }, 409);
      return ok({ note: { id: "note1" } }, 201);
    }
    return ok({}, 404);
  }) as typeof fetch;
  return { f, got, calls, tries, forgetOnFinish: (n: number[]) => (forget = n) };
}

// The pause between retries must really yield (a timer), or a connection that stays down never lets the test go on.
const fast = { backoff: () => 1, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

describe("LiveSender", () => {
  it("sends pieces in order as they are made and reports progress", async () => {
    const s = server();
    const states: LiveState[] = [];
    const l = new LiveSender({ sessionId: "s1", fetch: s.f, onState: (x) => states.push(x), ...fast });
    l.add(piece("a"));
    l.add(piece("b"));
    l.add(piece("c"));
    expect(await l.flush(2000)).toBe(true);
    expect([...s.got]).toEqual([
      [0, "a"],
      [1, "b"],
      [2, "c"],
    ]);
    expect(s.calls.slice(0, 3)).toEqual([
      "PUT /api/scribe/live/s1/pieces/0",
      "PUT /api/scribe/live/s1/pieces/1",
      "PUT /api/scribe/live/s1/pieces/2",
    ]);
    expect(states.at(-1)).toEqual({ made: 3, sent: 3, offline: false, fatal: "" });
  });

  it("a dropped connection and a 502 are retried; nothing is lost and the state says so meanwhile", async () => {
    const s = server({
      fail: (n, t) => (n === 1 && t <= 2 ? "drop" : n === 2 && t === 1 ? ok({}, 502) : null),
    });
    const states: LiveState[] = [];
    const l = new LiveSender({ sessionId: "s1", fetch: s.f, onState: (x) => states.push(x), ...fast });
    for (const x of ["a", "b", "c", "d"]) l.add(piece(x));
    expect(await l.flush(2000)).toBe(true);
    expect([...s.got.values()].join("")).toBe("abcd");
    expect(s.tries.get(1)).toBe(3);
    expect(states.some((x) => x.offline)).toBe(true);
    expect(states.at(-1)).toMatchObject({ sent: 4, offline: false });
    expect((await l.finish(2000)).note.id).toBe("note1");
  });

  it("while the connection is down the pieces wait in the tab, and Stop says so instead of losing them", async () => {
    let down = true;
    const s = server({ fail: () => (down ? "drop" : null) });
    const l = new LiveSender({ sessionId: "s1", fetch: s.f, ...fast });
    l.add(piece("a"));
    l.add(piece("b"));
    await expect(l.finish(150)).rejects.toThrow(/kept in this tab/);
    expect(l.state).toMatchObject({ made: 2, sent: 0, offline: true });
    down = false;
    l.nudge();
    expect((await l.finish(2000)).note.id).toBe("note1");
    expect([...s.got.values()].join("")).toBe("ab");
  });

  it("a refusal (the recording was finished elsewhere) stops sending and shows the server's words", async () => {
    const s = server({ fail: (n) => (n === 1 ? ok({ error: "This recording is already finished" }, 409) : null) });
    const l = new LiveSender({ sessionId: "s1", fetch: s.f, ...fast });
    l.add(piece("a"));
    l.add(piece("b"));
    l.add(piece("c"));
    expect(await l.flush(500)).toBe(false);
    expect(l.state.fatal).toBe("This recording is already finished");
    expect(s.tries.get(1)).toBe(1);
    expect(s.tries.get(2)).toBeUndefined();
    await expect(l.finish(200)).rejects.toThrow("This recording is already finished");
  });

  it("Stop resends pieces the server says it does not have, then the note is written", async () => {
    const s = server();
    const l = new LiveSender({ sessionId: "s1", fetch: s.f, ...fast });
    for (const x of ["a", "b", "c"]) l.add(piece(x));
    expect(await l.flush(2000)).toBe(true);
    s.forgetOnFinish([1]);
    expect((await l.finish(2000)).note.id).toBe("note1");
    expect(s.tries.get(1)).toBe(2);
    expect(s.calls.filter((c) => c.endsWith("/finish"))).toHaveLength(2);
    expect([...s.got.keys()].sort()).toEqual([0, 1, 2]);
  });
});
