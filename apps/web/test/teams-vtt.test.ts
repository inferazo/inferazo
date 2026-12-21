/** Teams' WebVTT transcript into speaker turns (apps/web/lib/server/teams-graph.ts). */
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/server/services", () => ({}));
vi.mock("../lib/server/features", () => ({}));
vi.mock("../lib/server/scribe", () => ({ MAX_AUDIO_BYTES: 500 * 1024 * 1024 }));

import { checkGraphConfig, parseTeamsVtt } from "../lib/server/teams-graph";

describe("parseTeamsVtt", () => {
  it("reads speakers and times, joins one speaker's consecutive cues, drops markup and empty cues", () => {
    const vtt = [
      "WEBVTT",
      "",
      "NOTE made by Teams",
      "",
      "a1b2/12-0",
      "00:00:01.000 --> 00:00:03.500",
      "<v Ann Organiser>Good morning.</v>",
      "",
      "00:00:03.900 --> 00:00:06.000",
      "<v Ann Organiser>Shall we <i>start</i>?</v>",
      "",
      "00:00:06.100 --> 00:00:06.900",
      "<v Bob Guest></v>",
      "",
      "01:02:03.250 --> 01:02:05.000",
      "<v Bob Guest>Yes,",
      "go ahead.</v>",
      "",
      "01:02:30.000 --> 01:02:31.000",
      "No speaker here",
    ].join("\r\n");
    expect(parseTeamsVtt(vtt)).toEqual([
      { start: 1, end: 6, speaker: "Ann Organiser", text: "Good morning. Shall we start?" },
      { start: 3723.25, end: 3725, speaker: "Bob Guest", text: "Yes, go ahead." },
      { start: 3750, end: 3751, speaker: "", text: "No speaker here" },
    ]);
    expect(parseTeamsVtt("not a transcript")).toEqual([]);
  });

  it("the same speaker after a long silence starts a new turn", () => {
    const vtt = "WEBVTT\n\n00:01.000 --> 00:02.000\n<v A>one</v>\n\n00:10.000 --> 00:11.000\n<v A>two</v>\n";
    expect(parseTeamsVtt(vtt).map((c) => c.text)).toEqual(["one", "two"]);
  });
});

describe("checkGraphConfig", () => {
  it("wants the two IDs as GUIDs", () => {
    const ok = {
      directoryId: " 11111111-2222-3333-4444-555555555555 ",
      clientId: "AAAAAAAA-bbbb-cccc-dddd-eeeeeeeeeeee",
    };
    expect(checkGraphConfig(ok)).toEqual({
      directoryId: "11111111-2222-3333-4444-555555555555",
      clientId: "AAAAAAAA-bbbb-cccc-dddd-eeeeeeeeeeee",
    });
    expect(() => checkGraphConfig({ ...ok, directoryId: "contoso.onmicrosoft.com" })).toThrow(/Directory/);
    expect(() => checkGraphConfig({ ...ok, clientId: "" })).toThrow(/Application/);
  });
});
