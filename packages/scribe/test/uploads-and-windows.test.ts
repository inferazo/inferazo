import { ModelNoAnswerError } from "@inferazo/models";
import { describe, expect, it } from "vitest";
import {
  draftWithRoom,
  extractAudio,
  limitConcurrency,
  NOTE_MAX_TOKENS,
  NOTE_NO_ROOM,
  NOTE_RETRY_MAX_TOKENS,
  TOO_LONG,
  transcriptionWindows,
} from "../src";

describe("long recordings", () => {
  it("are transcribed whole up to 15 minutes, else in 10-minute windows", () => {
    expect(transcriptionWindows(null)).toEqual([null]);
    expect(transcriptionWindows(14 * 60)).toEqual([null]);
    expect(transcriptionWindows(13 * 60 + 20 + 600)).toEqual([
      { start: 0, end: 600 },
      { start: 600, end: 1200 },
      { start: 1200, end: 1400 },
    ]);
    expect(transcriptionWindows(3600)).toHaveLength(6);
  });

  it("one job at a time through the STT server; the others wait in order", async () => {
    const slot = limitConcurrency(1);
    const log: string[] = [];
    let running = 0;
    let most = 0;
    const job = (name: string) =>
      slot(async () => {
        running++;
        most = Math.max(most, running);
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`end ${name}`);
        running--;
      });
    await Promise.all([job("a"), job("b"), job("c")]);
    expect(most).toBe(1);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });
});

describe("extractAudio", () => {
  const f = (res: Response) => (async () => res) as unknown as typeof fetch;
  it("returns the FLAC and its length", async () => {
    const r = await extractAudio(
      { url: "http://stt/" },
      new Uint8Array([1]),
      "a.mp4",
      "video/mp4",
      f(new Response(new Uint8Array([9, 9]), { headers: { "x-duration-seconds": "61.5" } })),
    );
    expect(r).toEqual({ audio: new Uint8Array([9, 9]), durationS: 61.5 });
  });
  it("too long or too big: the plain limits", async () => {
    const e = await extractAudio(
      { url: "http://stt" },
      new Uint8Array([1]),
      "a.mp4",
      "video/mp4",
      f(Response.json({ detail: TOO_LONG }, { status: 413 })),
    ).catch((x) => x);
    expect(e.message).toBe("Files up to 60 minutes / 500 MB");
  });
  it("a server without the endpoint (an office's own STT): null, the file is transcribed as it is", async () => {
    expect(
      await extractAudio(
        { url: "http://stt" },
        new Uint8Array([1]),
        "a.wav",
        "audio/wav",
        f(new Response("", { status: 404 })),
      ),
    ).toBeNull();
  });
});

describe("drafting a long note", () => {
  const res = (text: string, finishReason = "stop") =>
    ({ text, model: "m", finishReason, usage: { promptTokens: 1, completionTokens: 1 } }) as any;

  it("asks once more with twice the room when the model ran out (thinking or a long note), and flags a draft still cut off", async () => {
    const asked: number[] = [];
    const once = await draftWithRoom(async (n) => {
      asked.push(n);
      return res("S: ok");
    });
    expect(once).toMatchObject({ cut: false, retried: false });
    expect(asked).toEqual([NOTE_MAX_TOKENS]);

    asked.length = 0;
    const thought = await draftWithRoom(async (n) => {
      asked.push(n);
      if (n === NOTE_MAX_TOKENS) throw new ModelNoAnswerError(res("", "length"));
      return res("S: full note");
    });
    expect(asked).toEqual([NOTE_MAX_TOKENS, NOTE_RETRY_MAX_TOKENS]);
    expect(thought).toMatchObject({ cut: false, retried: true });
    expect(thought.r.text).toBe("S: full note");

    const cut = await draftWithRoom(async () => res("S: half a no", "length"));
    expect(cut).toMatchObject({ cut: true, retried: true });

    await expect(
      draftWithRoom(async () => {
        throw new ModelNoAnswerError(res("", "length"));
      }),
    ).rejects.toThrow(NOTE_NO_ROOM);
    // Other failures are not retried here.
    let calls = 0;
    await expect(
      draftWithRoom(async () => {
        calls++;
        throw new Error("Model server returned 500");
      }),
    ).rejects.toThrow(/500/);
    expect(calls).toBe(1);
  });
});
