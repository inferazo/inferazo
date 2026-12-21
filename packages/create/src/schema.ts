/**
 * Create (Ask → Create): what the model may write. The model never writes code, HTML or commands: it writes one of
 * these specs as JSON, which is cleaned (unknown fields dropped, over-long text cut, counts clamped) and then
 * checked against the JSON schema below before anything is rendered. The templates (html.ts) turn a checked spec
 * into pages whose every text is escaped, and the renderer (render/) only ever reads a checked spec.
 *
 * Inputs (attached pictures, videos, recordings, sounds) are referred to by the ids the server gave them ("in1",
 * "in2", ...); a picture the model wants made is "gen:" plus a short description, which the server makes (and
 * meters) before rendering, or drops when picture-making is off.
 */
import { type Static, Type } from "typebox";
import Value from "typebox/value";

/** Open fonts the render image has (Debian packages; OFL, Roboto Apache-2.0). */
export const FONTS = ["Inter", "Roboto", "Open Sans", "Lato", "Noto Sans", "Noto Serif"] as const;
export type Font = (typeof FONTS)[number];

export const STYLES = ["bold", "clean", "editorial"] as const;
export type Style = (typeof STYLES)[number];

const OneOf = <T extends readonly string[]>(xs: T) =>
  Type.Unsafe<T[number]>(Type.Union(xs.map((x) => Type.Literal(x))));
const Hex = Type.String({ pattern: "^#[0-9a-fA-F]{6}$" });
/** An input id ("in3") or a picture to make ("gen:a calm dentist's waiting room"). */
export const IMAGE_REF = "^(in[0-9]{1,3}|gen:.{3,200})$";
const ImageRef = Type.String({ pattern: IMAGE_REF });
const InputRef = Type.String({ pattern: "^in[0-9]{1,3}$" });

export const BrandSchema = Type.Object(
  {
    /** Input id of the logo picture (the server fills it from the workspace's brand settings). */
    logo: Type.Optional(InputRef),
    colors: Type.Tuple([Hex, Hex]),
    font: OneOf(FONTS),
  },
  { additionalProperties: false },
);
export type Brand = Static<typeof BrandSchema>;
export const DEFAULT_BRAND: Brand = { colors: ["#1f3a5f", "#f2a541"], font: "Inter" };

export const LIMITS = {
  title: 80,
  heading: 90,
  body: 280,
  point: 100,
  points: 5,
  statValue: 14,
  statLabel: 90,
  quote: 240,
  quoteBy: 60,
  cta: 60,
  say: 420,
  slidesMin: 2,
  slidesMax: 12,
  scenesMax: 20,
  sceneSecondsMin: 2,
  sceneSecondsMax: 15,
  videoSecondsMax: 90,
  clipsMax: 6,
  clipSecondsMin: 5,
  clipSecondsMax: 90,
} as const;

const Text = (max: number) => Type.String({ minLength: 1, maxLength: max });

export const SLIDE_LAYOUTS = ["cover", "points", "steps", "stat", "quote", "image", "text", "closing"] as const;
export type SlideLayout = (typeof SLIDE_LAYOUTS)[number];

export const SlideSchema = Type.Object(
  {
    layout: OneOf(SLIDE_LAYOUTS),
    heading: Text(LIMITS.heading),
    body: Type.Optional(Text(LIMITS.body)),
    points: Type.Optional(Type.Array(Text(LIMITS.point), { minItems: 1, maxItems: LIMITS.points })),
    stat: Type.Optional(
      Type.Object({ value: Text(LIMITS.statValue), label: Text(LIMITS.statLabel) }, { additionalProperties: false }),
    ),
    quote: Type.Optional(
      Type.Object(
        { text: Text(LIMITS.quote), by: Type.Optional(Text(LIMITS.quoteBy)) },
        { additionalProperties: false },
      ),
    ),
    image: Type.Optional(ImageRef),
    cta: Type.Optional(Text(LIMITS.cta)),
  },
  { additionalProperties: false },
);
export type Slide = Static<typeof SlideSchema>;

export const CAROUSEL_SIZES = ["1080x1350", "1080x1080"] as const;
export const PLATFORMS = ["linkedin", "instagram", "x"] as const;

export const CarouselSpecSchema = Type.Object(
  {
    kind: Type.Literal("carousel"),
    title: Text(LIMITS.title),
    platform: OneOf(PLATFORMS),
    size: OneOf(CAROUSEL_SIZES),
    style: OneOf(STYLES),
    slides: Type.Array(SlideSchema, { minItems: LIMITS.slidesMin, maxItems: LIMITS.slidesMax }),
  },
  { additionalProperties: false },
);
export type CarouselSpec = Static<typeof CarouselSpecSchema>;

export const SCENE_LAYOUTS = ["title", "text", "points", "stat", "quote", "image", "closing"] as const;
export const MOTIONS = ["zoom-in", "zoom-out", "pan", "still"] as const;

export const SceneSchema = Type.Object(
  {
    layout: OneOf(SCENE_LAYOUTS),
    heading: Text(LIMITS.heading),
    body: Type.Optional(Text(LIMITS.body)),
    points: Type.Optional(Type.Array(Text(LIMITS.point), { minItems: 1, maxItems: LIMITS.points })),
    stat: Type.Optional(
      Type.Object({ value: Text(LIMITS.statValue), label: Text(LIMITS.statLabel) }, { additionalProperties: false }),
    ),
    quote: Type.Optional(
      Type.Object(
        { text: Text(LIMITS.quote), by: Type.Optional(Text(LIMITS.quoteBy)) },
        { additionalProperties: false },
      ),
    ),
    image: Type.Optional(ImageRef),
    /** A video input to show instead of a picture (product demos, recordings); its first seconds are used. */
    clip: Type.Optional(InputRef),
    motion: Type.Optional(OneOf(MOTIONS)),
    seconds: Type.Number({ minimum: LIMITS.sceneSecondsMin, maximum: LIMITS.sceneSecondsMax }),
    /** What the narrator says over this scene (only when narration is on). */
    say: Type.Optional(Text(LIMITS.say)),
  },
  { additionalProperties: false },
);
export type Scene = Static<typeof SceneSchema>;

export const VIDEO_SIZES = ["1080x1920", "1920x1080", "1080x1080"] as const;

export const VideoSpecSchema = Type.Object(
  {
    kind: Type.Literal("video"),
    title: Text(LIMITS.title),
    size: OneOf(VIDEO_SIZES),
    style: OneOf(STYLES),
    captions: Type.Boolean(),
    narration: Type.Boolean(),
    /** An attached sound (input id) played under the video, or none. */
    sound: Type.Optional(InputRef),
    scenes: Type.Array(SceneSchema, { minItems: 1, maxItems: LIMITS.scenesMax }),
  },
  { additionalProperties: false },
);
export type VideoSpec = Static<typeof VideoSpecSchema>;

export const ClipSchema = Type.Object(
  {
    start: Type.Number({ minimum: 0 }),
    end: Type.Number({ minimum: 0 }),
    title: Text(LIMITS.title),
  },
  { additionalProperties: false },
);
export type Clip = Static<typeof ClipSchema>;

export const ClipsSpecSchema = Type.Object(
  {
    kind: Type.Literal("clips"),
    title: Text(LIMITS.title),
    source: InputRef,
    size: Type.Union([Type.Literal("1080x1920"), Type.Literal("1080x1080"), Type.Literal("original")]),
    captions: Type.Boolean(),
    clips: Type.Array(ClipSchema, { minItems: 1, maxItems: LIMITS.clipsMax }),
  },
  { additionalProperties: false },
);
export type ClipsSpec = Static<typeof ClipsSpecSchema>;

export const CAPTION_STYLES = ["bold", "clean", "boxed"] as const;

export const CaptionsSpecSchema = Type.Object(
  {
    kind: Type.Literal("captions"),
    title: Text(LIMITS.title),
    source: InputRef,
    style: OneOf(CAPTION_STYLES),
    position: Type.Union([Type.Literal("bottom"), Type.Literal("middle")]),
  },
  { additionalProperties: false },
);
export type CaptionsSpec = Static<typeof CaptionsSpecSchema>;

export type Spec = CarouselSpec | VideoSpec | ClipsSpec | CaptionsSpec;
export type SpecKind = Spec["kind"];

export const SCHEMAS = {
  carousel: CarouselSpecSchema,
  video: VideoSpecSchema,
  clips: ClipsSpecSchema,
  captions: CaptionsSpecSchema,
} as const;

/** The JSON schema of one kind, as given to the model and documented. */
export function jsonSchema(kind: SpecKind): unknown {
  return JSON.parse(JSON.stringify(SCHEMAS[kind]));
}

export class SpecError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`The draft did not fit the template: ${problems.slice(0, 5).join("; ")}`);
    this.problems = problems;
  }
}

/** Check a spec against its schema plus the rules a schema can't say. Returns the problems (empty when it fits). */
export function specProblems(spec: unknown): string[] {
  const kind = (spec as { kind?: unknown } | null)?.kind;
  if (typeof kind !== "string" || !(kind in SCHEMAS)) return ["kind must be carousel, video, clips or captions"];
  const schema = SCHEMAS[kind as SpecKind];
  const out = [...Value.Errors(schema, spec)]
    .filter((e) => e.keyword !== "boolean")
    .map((e) => `${e.instancePath || "/"} ${e.message}`);
  if (out.length) return out.slice(0, 20);
  if (kind === "video") {
    const v = spec as VideoSpec;
    const total = v.scenes.reduce((s, x) => s + x.seconds, 0);
    if (total > LIMITS.videoSecondsMax) out.push(`the video is ${total} s; at most ${LIMITS.videoSecondsMax} s`);
  }
  if (kind === "clips") {
    for (const [i, c] of (spec as ClipsSpec).clips.entries()) {
      const len = c.end - c.start;
      if (len < LIMITS.clipSecondsMin || len > LIMITS.clipSecondsMax)
        out.push(`/clips/${i} is ${len.toFixed(1)} s; clips are ${LIMITS.clipSecondsMin}-${LIMITS.clipSecondsMax} s`);
    }
  }
  return out;
}

export function assertSpec<T extends Spec>(spec: unknown): T {
  const p = specProblems(spec);
  if (p.length) throw new SpecError(p);
  return spec as T;
}

/** Every input id a spec refers to (pictures, clips, the sound, the source recording). */
export function inputRefs(spec: Spec): string[] {
  const out = new Set<string>();
  const add = (v?: string) => {
    if (v && /^in\d+$/.test(v)) out.add(v);
  };
  if (spec.kind === "carousel") for (const s of spec.slides) add(s.image);
  if (spec.kind === "video") {
    for (const s of spec.scenes) {
      add(s.image);
      add(s.clip);
    }
    add(spec.sound);
  }
  if (spec.kind === "clips" || spec.kind === "captions") add(spec.source);
  return [...out];
}

/** The pictures a spec asks to be made ("gen:..."), in order, without repeats. */
export function generatedImages(spec: Spec): string[] {
  const out: string[] = [];
  const add = (v?: string) => {
    if (v?.startsWith("gen:") && !out.includes(v)) out.push(v);
  };
  if (spec.kind === "carousel") for (const s of spec.slides) add(s.image);
  if (spec.kind === "video") for (const s of spec.scenes) add(s.image);
  return out;
}

/** Replace picture references (after "gen:" pictures were made, or dropped when they can't be). */
export function mapImages<T extends Spec>(spec: T, f: (ref: string) => string | undefined): T {
  const c = structuredClone(spec);
  const fix = <S extends { image?: string }>(s: S) => {
    if (s.image) {
      const v = f(s.image);
      if (v) s.image = v;
      else delete s.image;
    }
  };
  if (c.kind === "carousel") c.slides.forEach(fix);
  if (c.kind === "video") c.scenes.forEach(fix);
  return c;
}

export function parseSize(size: string): { width: number; height: number } {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(size);
  if (!m) throw new Error(`bad size ${size}`);
  return { width: Number(m[1]), height: Number(m[2]) };
}
