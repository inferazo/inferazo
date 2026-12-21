/**
 * The model's answer is untrusted text. These functions find the JSON object in it and tidy what small models
 * commonly get slightly wrong (a heading a few words too long, six points instead of five, "Zoom in" instead of
 * "zoom-in", a field the template doesn't have), so a usable draft isn't thrown away for a detail. Nothing here
 * invents content: it only drops, cuts and clamps. The result still has to pass assertSpec (schema.ts).
 */
import {
  CAPTION_STYLES,
  CAROUSEL_SIZES,
  LIMITS,
  MOTIONS,
  PLATFORMS,
  SCENE_LAYOUTS,
  SLIDE_LAYOUTS,
  type SpecKind,
  STYLES,
  VIDEO_SIZES,
} from "./schema.ts";

/** The first JSON object in a model's answer (fenced or bare). Throws when there is none. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  if (start < 0) throw new Error("the answer had no JSON object");
  // Walk to the matching brace, honouring strings, so trailing chatter is ignored.
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(body.slice(start, i + 1));
    }
  }
  throw new Error("the answer's JSON object was cut off");
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Cut to max characters at a word boundary when possible; collapse whitespace; drop control characters. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

export function cut(v: unknown, max: number): string | undefined {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const s = String(v).replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  if (s.length <= max) return s;
  const hard = s.slice(0, max - 1);
  const sp = hard.lastIndexOf(" ");
  return `${(sp > max * 0.6 ? hard.slice(0, sp) : hard).replace(/[\s,;:.-]+$/, "")}…`;
}

const slug = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
function pick<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  const s = slug(v);
  return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
}
const num = (v: unknown, min: number, max: number, d: number) => {
  const n = typeof v === "string" ? Number.parseFloat(v) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const ref = (v: unknown, gen = true): string | undefined => {
  const s = typeof v === "string" ? v.trim() : "";
  if (/^in\d{1,3}$/.test(s)) return s;
  if (gen && /^gen:/i.test(s)) return cut(`gen:${s.slice(4).trim()}`, 204);
  return undefined;
};
const list = (v: unknown, max: number, each: number) =>
  Array.isArray(v)
    ? v
        .map((x) => cut(isObj(x) ? (x.text ?? x.title ?? x.point) : x, each))
        .filter((x): x is string => !!x)
        .slice(0, max)
    : undefined;

function common(s: Obj) {
  const out: Obj = { heading: cut(s.heading ?? s.title, LIMITS.heading) };
  const body = cut(s.body ?? s.text ?? s.subheading, LIMITS.body);
  if (body) out.body = body;
  const points = list(s.points ?? s.bullets ?? s.steps, LIMITS.points, LIMITS.point);
  if (points?.length) out.points = points;
  if (isObj(s.stat)) {
    const value = cut(s.stat.value, LIMITS.statValue);
    const label = cut(s.stat.label, LIMITS.statLabel);
    if (value && label) out.stat = { value, label };
  }
  if (isObj(s.quote) || typeof s.quote === "string") {
    const q = isObj(s.quote) ? s.quote : { text: s.quote };
    const text = cut(q.text, LIMITS.quote);
    const by = cut(q.by ?? q.author, LIMITS.quoteBy);
    if (text) out.quote = by ? { text, by } : { text };
  }
  const image = ref(s.image);
  if (image) out.image = image;
  return out;
}

/** Make each layout's required parts present, or fall back to a layout that needs nothing extra. */
function fitLayout(o: Obj, layout: string, plain: string): string {
  if (layout === "points" || layout === "steps") return o.points ? layout : plain;
  if (layout === "stat") return o.stat ? layout : plain;
  if (layout === "quote") return o.quote ? layout : plain;
  if (layout === "image") return o.image || o.clip ? layout : plain;
  return layout;
}

export function normaliseCarousel(raw: unknown, defaults: { size?: string; platform?: string; style?: string } = {}) {
  const r = isObj(raw) ? raw : {};
  const slides = (Array.isArray(r.slides) ? r.slides : []).filter(isObj).slice(0, LIMITS.slidesMax);
  return {
    kind: "carousel",
    title: cut(r.title, LIMITS.title) ?? cut(slides[0]?.heading, LIMITS.title) ?? "Carousel",
    platform: pick(r.platform ?? defaults.platform, PLATFORMS, "linkedin"),
    size: pick(r.size ?? defaults.size, CAROUSEL_SIZES, "1080x1350"),
    style: pick(r.style ?? defaults.style, STYLES, "bold"),
    slides: slides.map((s, i) => {
      const o = common(s);
      const want = pick(s.layout, SLIDE_LAYOUTS, i === 0 ? "cover" : i === slides.length - 1 ? "closing" : "text");
      o.layout = fitLayout(o, want, "text");
      const cta = cut(s.cta, LIMITS.cta);
      if (cta) o.cta = cta;
      return o;
    }),
  };
}

export function normaliseVideo(
  raw: unknown,
  defaults: { size?: string; style?: string; captions?: boolean; narration?: boolean } = {},
) {
  const r = isObj(raw) ? raw : {};
  const scenes = (Array.isArray(r.scenes) ? r.scenes : []).filter(isObj).slice(0, LIMITS.scenesMax);
  const narration = typeof r.narration === "boolean" ? r.narration : (defaults.narration ?? false);
  const out = {
    kind: "video",
    title: cut(r.title, LIMITS.title) ?? cut(scenes[0]?.heading, LIMITS.title) ?? "Video",
    size: pick(r.size ?? defaults.size, VIDEO_SIZES, "1080x1920"),
    style: pick(r.style ?? defaults.style, STYLES, "bold"),
    captions: typeof r.captions === "boolean" ? r.captions : (defaults.captions ?? true),
    narration,
    ...(ref(r.sound, false) ? { sound: ref(r.sound, false) } : {}),
    scenes: scenes.map((s, i) => {
      const o = common(s);
      const clip = ref(s.clip, false);
      if (clip) o.clip = clip;
      const want = pick(s.layout, SCENE_LAYOUTS, i === 0 ? "title" : "text");
      o.layout = fitLayout(o, want, "text");
      if (s.motion !== undefined) o.motion = pick(s.motion, MOTIONS, "still");
      o.seconds = Math.round(num(s.seconds ?? s.duration, LIMITS.sceneSecondsMin, LIMITS.sceneSecondsMax, 4) * 10) / 10;
      const say = cut(s.say ?? s.narration ?? s.voiceover, LIMITS.say);
      if (say && narration) o.say = say;
      return o;
    }),
  };
  // Keep within the length cap by shortening scenes evenly, never below the minimum.
  const total = out.scenes.reduce((a, s) => a + (s.seconds as number), 0);
  if (total > LIMITS.videoSecondsMax) {
    const k = LIMITS.videoSecondsMax / total;
    for (const s of out.scenes)
      s.seconds = Math.max(LIMITS.sceneSecondsMin, Math.floor((s.seconds as number) * k * 10) / 10);
  }
  return out;
}

export function normaliseClips(raw: unknown, defaults: { source: string; size?: string; captions?: boolean }) {
  const r = isObj(raw) ? raw : {};
  const clips = (Array.isArray(r.clips) ? r.clips : [])
    .filter(isObj)
    .map((c) => ({
      start: Math.round(num(c.start, 0, 86_400, 0) * 100) / 100,
      end: Math.round(num(c.end, 0, 86_400, 0) * 100) / 100,
      title: cut(c.title, LIMITS.title) ?? "Clip",
    }))
    .filter((c) => c.end - c.start >= LIMITS.clipSecondsMin)
    .map((c) => (c.end - c.start > LIMITS.clipSecondsMax ? { ...c, end: c.start + LIMITS.clipSecondsMax } : c))
    .slice(0, LIMITS.clipsMax);
  return {
    kind: "clips",
    title: cut(r.title, LIMITS.title) ?? "Clips",
    source: defaults.source,
    size: (["1080x1920", "1080x1080", "original"] as const).includes(r.size as "original")
      ? r.size
      : (defaults.size ?? "1080x1920"),
    captions: typeof r.captions === "boolean" ? r.captions : (defaults.captions ?? true),
    clips,
  };
}

export function normaliseCaptions(raw: unknown, defaults: { source: string }) {
  const r = isObj(raw) ? raw : {};
  return {
    kind: "captions",
    title: cut(r.title, LIMITS.title) ?? "Captions",
    source: defaults.source,
    style: pick(r.style, CAPTION_STYLES, "bold"),
    position: r.position === "middle" ? "middle" : "bottom",
  };
}

export function normalise(kind: SpecKind, raw: unknown, defaults: Record<string, unknown> = {}): unknown {
  if (kind === "carousel") return normaliseCarousel(raw, defaults as never);
  if (kind === "video") return normaliseVideo(raw, defaults as never);
  if (kind === "clips") return normaliseClips(raw, defaults as never);
  return normaliseCaptions(raw, defaults as never);
}
