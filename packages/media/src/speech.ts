import { call, type Endpoint, listModelIds, MediaProviderError } from "./http";

/**
 * Text to speech on the office's own server, through the OpenAI speech API that Kokoro-FastAPI and similar
 * servers speak:
 *   POST {base}/audio/speech {model, input, voice, speed, response_format: "mp3"|"wav"} -> audio bytes
 *   GET  {base}/audio/voices -> {voices:[...]} or [...]  (optional; Kokoro-FastAPI offers it)
 *   GET  {base}/models
 * Cloning, only on services that offer it (Qwen3-TTS, Chatterbox and CosyVoice wrappers) and only after the
 * admin says so: POST {base}/audio/voices (multipart: name, audio) -> {voice: "<new voice id>"}.
 */
export type SpeechFormat = "mp3" | "wav";

export interface SpeakRequest {
  model: string;
  input: string;
  voice: string;
  speed: number;
  format: SpeechFormat;
}

export const MAX_SPEECH_CHARS = 4000;

export class OpenAISpeech {
  readonly kind = "openai-speech" as const;
  constructor(private readonly e: Endpoint) {}

  models() {
    return listModelIds(this.e);
  }

  async voices(): Promise<string[]> {
    try {
      const j = (await (await call(this.e, "/audio/voices", { timeoutMs: 10_000 })).json()) as
        | { voices?: (string | { id?: string; name?: string })[] }
        | (string | { id?: string; name?: string })[];
      const arr = Array.isArray(j) ? j : (j.voices ?? []);
      return arr.map((v) => (typeof v === "string" ? v : (v.id ?? v.name ?? ""))).filter(Boolean);
    } catch (x) {
      if (x instanceof MediaProviderError && x.status === 404) return [];
      throw x;
    }
  }

  async speak(r: SpeakRequest): Promise<{ bytes: Uint8Array; mime: string }> {
    if (!r.input.trim()) throw new MediaProviderError("Nothing to say");
    if (r.input.length > MAX_SPEECH_CHARS) throw new MediaProviderError(`Text is over ${MAX_SPEECH_CHARS} characters`);
    const res = await call(this.e, "/audio/speech", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: r.model,
        input: r.input,
        voice: r.voice,
        speed: r.speed,
        response_format: r.format,
      }),
      timeoutMs: 600_000,
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0) throw new MediaProviderError("The speech service returned no audio");
    return { bytes, mime: r.format === "wav" ? "audio/wav" : "audio/mpeg" };
  }

  async clone(name: string, sample: { bytes: Uint8Array; mime: string }): Promise<string> {
    const fd = new FormData();
    fd.append("name", name);
    fd.append("audio", new Blob([sample.bytes as BlobPart], { type: sample.mime }), "sample");
    const j = (await (
      await call(this.e, "/audio/voices", { method: "POST", body: fd, timeoutMs: 300_000 })
    ).json()) as {
      voice?: string;
      id?: string;
    };
    const v = j.voice ?? j.id;
    if (!v) throw new MediaProviderError("The speech service did not return a voice id");
    return v;
  }
}
