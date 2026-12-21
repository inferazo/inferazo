/**
 * Voice calls with a bot: the choices a person makes for a call and the piece of a streaming answer that is ready to be
 * read aloud. Shared by the call bar (browser) and the bot routes (server).
 */

export type CallMode = "handsfree" | "ptt";
export type CallPrefs = { voice?: string; speed?: number; language?: string; mode?: CallMode };

/** Speeds the speech services accept (the Voice tab offers the same three). */
export const CALL_SPEEDS = [0.9, 1, 1.1] as const;

/** Languages the person may speak in ("auto" lets our speech-to-text detect it). ISO 639-1 codes, as Whisper takes. */
export const CALL_LANGUAGES: { id: string; label: string }[] = [
  { id: "auto", label: "Detect automatically" },
  { id: "en", label: "English" },
  { id: "fr", label: "French" },
  { id: "es", label: "Spanish" },
  { id: "de", label: "German" },
  { id: "pt", label: "Portuguese" },
  { id: "it", label: "Italian" },
  { id: "nl", label: "Dutch" },
  { id: "sw", label: "Swahili" },
  { id: "ar", label: "Arabic" },
  { id: "hi", label: "Hindi" },
  { id: "ja", label: "Japanese" },
  { id: "zh", label: "Chinese" },
];

export class PrefsError extends Error {}

/** The keys present in `b`, checked; an absent key is left as it was, null clears it. */
/**
 * The call languages a speech-to-text model can take. Whisper's ".en" sizes (tiny.en ... medium.en, distil-*.en) know
 * English only: offering French or "Detect automatically" with them gave English-sounding nonsense (18 Dec 2026).
 * Every other Whisper size, and an unknown model (a server the admin pointed STT_URL at), gets the whole list.
 */
export function languagesFor(model: string | null | undefined): { id: string; label: string }[] {
  const m = (model ?? "").toLowerCase().replace(/^faster-whisper\//, "");
  if (/(^|[-_/.])en$/.test(m) || m.endsWith(".en")) return CALL_LANGUAGES.filter((l) => l.id === "en");
  return CALL_LANGUAGES;
}

/** The language to send with a recording: one the model takes, else English. */
export function sttLanguage(model: string | null | undefined, wanted: string | null | undefined): string {
  const w = wanted ?? "en";
  return languagesFor(model).some((l) => l.id === w) ? w : "en";
}

export function cleanCallPrefs(b: Record<string, unknown>): Partial<Record<keyof CallPrefs, unknown>> {
  const out: Partial<Record<keyof CallPrefs, unknown>> = {};
  if ("voice" in b) {
    const v = b.voice === null || b.voice === "" ? null : String(b.voice);
    if (v !== null && !/^[\w.:-]{1,80}$/.test(v)) throw new PrefsError("Pick a voice");
    out.voice = v;
  }
  if ("speed" in b) {
    const n = b.speed === null ? null : Number(b.speed);
    if (n !== null && !(CALL_SPEEDS as readonly number[]).includes(n))
      throw new PrefsError("Speed must be 0.9, 1 or 1.1");
    out.speed = n;
  }
  if ("language" in b) {
    const l = b.language === null ? null : String(b.language);
    if (l !== null && !CALL_LANGUAGES.some((x) => x.id === l)) throw new PrefsError("Pick a language from the list");
    out.language = l;
  }
  if ("mode" in b) {
    const m = b.mode === null ? null : String(b.mode);
    if (m !== null && m !== "handsfree" && m !== "ptt") throw new PrefsError("Mode is hands-free or push to talk");
    out.mode = m;
  }
  return out;
}

const MIN_PIECE = 24;
const MAX_PIECE = 400;

/**
 * Where the next piece to read aloud ends, starting at `from` in an answer that may still be streaming: after a
 * sentence end (. ! ? or a line break) once the piece is long enough to sound natural, or at a word break when a
 * sentence runs very long. When the answer is final, the rest. Returns null when nothing is ready yet.
 */
export function nextPiece(body: string, from: number, final: boolean): number | null {
  if (from >= body.length) return null;
  const rest = body.slice(from);
  const re = /[.!?…]+["')\]]*(?=\s)|\n+/g;
  for (let m = re.exec(rest); m; m = re.exec(rest)) {
    const end = m.index + m[0].length;
    if (end >= MIN_PIECE || (final && end === rest.trimEnd().length)) return from + end;
  }
  if (rest.length > MAX_PIECE) {
    const cut = rest.lastIndexOf(" ", MAX_PIECE);
    return from + (cut > MIN_PIECE ? cut : MAX_PIECE);
  }
  return final ? body.length : null;
}
