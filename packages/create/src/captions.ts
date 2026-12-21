/**
 * Captions as an ASS subtitle file (burned in by ffmpeg's libass), from word timings: our own speech-to-text
 * service's words for recordings and narration, or, when it can't give words, times spread over a known span by
 * word length. Short lines (a few words, broken at pauses and punctuation) are what reads on a phone.
 */
export interface Word {
  start: number;
  end: number;
  word: string;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

/** Times for the words of a text spoken between start and end, shared out by word length. */
export function spreadWords(text: string, start: number, end: number): Word[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length || end <= start) return [];
  const weight = words.map((w) => Math.max(2, w.replace(/[^\p{L}\p{N}]/gu, "").length) + (/[.,;:!?]$/.test(w) ? 3 : 0));
  const total = weight.reduce((a, b) => a + b, 0);
  let t = start;
  return words.map((w, i) => {
    const d = ((end - start) * (weight[i] ?? 1)) / total;
    const out = { start: t, end: t + d, word: w };
    t += d;
    return out;
  });
}

/** Group words into caption lines: at most maxWords / maxChars, a new line after a pause or sentence end. */
export function cuesFromWords(words: Word[], o: { maxWords?: number; maxChars?: number; gap?: number } = {}): Cue[] {
  const maxWords = o.maxWords ?? 4;
  const maxChars = o.maxChars ?? 24;
  const gap = o.gap ?? 0.6;
  const cues: Cue[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    const first = cur[0] as Word;
    const last = cur[cur.length - 1] as Word;
    cues.push({
      start: first.start,
      end: Math.max(last.end, first.start + 0.3),
      text: cur.map((w) => w.word).join(" "),
    });
    cur = [];
  };
  for (const w of words) {
    const word = w.word.trim();
    if (!word) continue;
    const prev = cur[cur.length - 1];
    const len = cur.reduce((a, x) => a + x.word.length + 1, 0) + word.length;
    if (cur.length && (cur.length >= maxWords || len > maxChars || (prev && w.start - prev.end > gap))) flush();
    cur.push({ ...w, word });
    if (/[.!?;:]$/.test(word)) flush();
  }
  flush();
  // No overlaps: each cue ends when the next starts.
  for (let i = 0; i < cues.length - 1; i++) {
    const a = cues[i] as Cue;
    const b = cues[i + 1] as Cue;
    if (a.end > b.start) a.end = b.start;
  }
  return cues;
}

/** Move cues by offset seconds and keep only those inside [from, to) (clipped), for one clip of a recording. */
export function shiftCues(cues: Cue[], from: number, to: number): Cue[] {
  return cues
    .filter((c) => c.end > from && c.start < to)
    .map((c) => ({ start: Math.max(0, c.start - from), end: Math.min(to, c.end) - from, text: c.text }));
}

function assTime(t: number): string {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

/** ASS colours are &HAABBGGRR. */
function assColour(hex: string, alpha = 0): string {
  const n = hex.replace("#", "");
  return `&H${alpha.toString(16).padStart(2, "0").toUpperCase()}${n.slice(4, 6)}${n.slice(2, 4)}${n.slice(0, 2)}`.toUpperCase();
}

function assText(s: string): string {
  // Braces start override tags and backslashes escapes in ASS: neither may come from the words.
  return s.replace(/[{}\\]/g, "").replace(/\n/g, " ");
}

export interface AssOptions {
  width: number;
  height: number;
  font: string;
  style: "bold" | "clean" | "boxed";
  position: "bottom" | "middle";
  /** Highlight colour (the brand's) for bold captions' outline. */
  accent?: string;
}

export function toAss(cues: Cue[], o: AssOptions): string {
  const portrait = o.height > o.width;
  const size = Math.round((portrait ? 0.062 : 0.068) * Math.min(o.width, o.height) * (o.style === "clean" ? 0.85 : 1));
  const align = o.position === "middle" ? 5 : 2;
  const marginV = o.position === "middle" ? 0 : Math.round(o.height * (portrait ? 0.14 : 0.08));
  const bold = o.style === "clean" ? 0 : -1;
  const borderStyle = o.style === "boxed" ? 3 : 1;
  const outline =
    o.style === "boxed" ? Math.round(size * 0.22) : o.style === "bold" ? Math.max(3, Math.round(size * 0.09)) : 2;
  const shadow = o.style === "clean" ? 1 : 0;
  const outlineColour = o.style === "boxed" ? assColour("#000000", 0x40) : assColour("#000000");
  const style = [
    "Main",
    o.font,
    size,
    assColour("#ffffff"),
    assColour(o.accent ?? "#ffd84d"),
    outlineColour,
    assColour("#000000", 0x80),
    bold,
    0,
    0,
    0,
    100,
    100,
    0,
    0,
    borderStyle,
    outline,
    shadow,
    align,
    Math.round(o.width * 0.07),
    Math.round(o.width * 0.07),
    marginV,
    1,
  ].join(",");
  const lines = cues.map(
    (c) =>
      `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Main,,0,0,0,,${assText(o.style === "bold" ? c.text.toUpperCase() : c.text)}`,
  );
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${o.width}
PlayResY: ${o.height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: ${style}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join("\n")}
`;
}

/** A transcript with times for the model ("[12.4] sentence"), cut to a character budget. */
export function timedTranscript(segments: { start: number; end: number; text: string }[], maxChars = 24_000): string {
  const out: string[] = [];
  let n = 0;
  for (const s of segments) {
    const line = `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`;
    if (n + line.length > maxChars) break;
    out.push(line);
    n += line.length + 1;
  }
  return out.join("\n");
}
