/**
 * Speech-to-text behind one interface: any server with OpenAI's /v1/audio/transcriptions shape.
 * saas: services/stt (faster-whisper on CPU, in our compose project; audio stays on our server, it is not sent to a model company).
 * onprem: STT_URL, pointed at a server running Cohere Transcribe 2 (the clinical-scribe test's best,
 * 1.97% WER) when the office has one, else the same services/stt container.
 */
export interface SttConfig {
  url: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  /** ISO 639-1 code of the spoken language; "auto" lets the model detect it. Default English. */
  language?: string;
}

export interface Transcript {
  text: string;
  model: string;
  durationS: number | null;
  /** Timed sentences (verbose_json); empty when the server gives none. Times are from the start of the file. */
  segments: { start: number; end: number; text: string }[];
  /** Timed words, when asked for (captions); empty when the server gives none. */
  words: { start: number; end: number; word: string }[];
}

export class SttError extends Error {}

/** Shown when a recording is over the limits (500 MB, 60 minutes). */
export const TOO_LONG = "Files up to 60 minutes / 500 MB";

export async function transcribe(
  cfg: SttConfig,
  audio: Uint8Array | Blob,
  filename: string,
  mime: string,
  f: typeof fetch = fetch,
  /** Transcribe only this window of the recording, in seconds (long recordings go 10 minutes at a time). */
  clip?: { start: number; end: number },
  /** Ask for word timings too (captions). */
  o: { words?: boolean; language?: string | null } = {},
): Promise<Transcript> {
  const fd = new FormData();
  const blob =
    audio instanceof Blob ? audio : new Blob([new Uint8Array(audio)], { type: mime || "application/octet-stream" });
  fd.append("file", blob, filename);
  if (cfg.model) fd.append("model", cfg.model);
  // Captions and clips take any language (null: empty, so the service detects it); otherwise the configured one.
  if (o.language === null) fd.append("language", "");
  else if (o.language) fd.append("language", o.language);
  else if (cfg.language !== "auto") fd.append("language", cfg.language || "en");
  if (o.words) fd.append("timestamp_granularities[]", "word");
  fd.append("response_format", "verbose_json");
  if (clip) {
    fd.append("clip_start", String(clip.start));
    fd.append("clip_end", String(clip.end));
  }
  let res: Response;
  try {
    res = await f(`${cfg.url.replace(/\/+$/, "")}/v1/audio/transcriptions`, {
      method: "POST",
      body: fd,
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 30 * 60_000),
    });
  } catch (e) {
    throw new SttError(`Speech-to-text server unreachable: ${(e as Error).message}`);
  }
  const raw = await res.text();
  if (!res.ok) throw new SttError(`Speech-to-text returned ${res.status}: ${raw.slice(0, 300)}`);
  const j = JSON.parse(raw) as {
    text?: string;
    model?: string;
    duration?: number;
    segments?: { start?: number; end?: number; text?: string }[] | null;
    words?: { start?: number; end?: number; word?: string }[] | null;
  };
  const segments = (Array.isArray(j.segments) ? j.segments : [])
    .filter((x) => typeof x.start === "number" && typeof x.text === "string" && x.text.trim())
    .map((x) => ({ start: x.start!, end: typeof x.end === "number" ? x.end : x.start!, text: x.text!.trim() }));
  return {
    text: (j.text ?? "").trim(),
    model: j.model ?? cfg.model ?? "stt",
    durationS: typeof j.duration === "number" ? j.duration : null,
    segments,
    words: (Array.isArray(j.words) ? j.words : [])
      .filter(
        (w) => typeof w.start === "number" && typeof w.end === "number" && typeof w.word === "string" && w.word.trim(),
      )
      .map((w) => ({ start: w.start!, end: w.end!, word: w.word!.trim() })),
  };
}

export interface ExtractedAudio {
  audio: Uint8Array;
  durationS: number;
}

/**
 * The recording's sound only, as 16 kHz mono FLAC (services/stt /v1/audio/extract: PyAV, no other copy kept), and
 * its length. A video of 150 MB becomes a few MB. Returns null when the STT server has no extract endpoint (an
 * office's own server): the original file is transcribed as it is then.
 */
export async function extractAudio(
  cfg: SttConfig,
  file: Uint8Array | Blob,
  filename: string,
  mime: string,
  f: typeof fetch = fetch,
): Promise<ExtractedAudio | null> {
  const fd = new FormData();
  const blob =
    file instanceof Blob ? file : new Blob([new Uint8Array(file)], { type: mime || "application/octet-stream" });
  fd.append("file", blob, filename);
  let res: Response;
  try {
    res = await f(`${cfg.url.replace(/\/+$/, "")}/v1/audio/extract`, {
      method: "POST",
      body: fd,
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 30 * 60_000),
    });
  } catch (e) {
    throw new SttError(`Speech-to-text server unreachable: ${(e as Error).message}`);
  }
  if (res.status === 404 || res.status === 405) return null;
  if (!res.ok) {
    const raw = await res.text();
    let detail = raw.slice(0, 300);
    try {
      detail = String((JSON.parse(raw) as { detail?: string }).detail ?? detail);
    } catch {}
    if (res.status === 413) throw new SttError(TOO_LONG);
    if (res.status === 422 && /no sound track/i.test(detail)) throw new SttError("The file has no sound track");
    throw new SttError(`The recording could not be read (${res.status}): ${detail}`);
  }
  return {
    audio: new Uint8Array(await res.arrayBuffer()),
    durationS: Number(res.headers.get("x-duration-seconds") ?? 0) || 0,
  };
}
