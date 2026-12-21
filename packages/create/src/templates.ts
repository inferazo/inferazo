/**
 * What a person can make (the cards on Ask → Create) and the same list for the bot tools. A template fixes the kind
 * (carousel, video, clips, captions), the defaults (size, style, captions, narration), what it needs attached, a
 * short note to the model about the shape of a good result, and a sample spec that doubles as the card's preview.
 * Packs add their own templates (registerTemplates); they can only reuse the four kinds and the layouts in
 * schema.ts, never add code.
 */
import type { CarouselSpec, SpecKind, Style, VideoSpec } from "./schema.ts";

export interface Template {
  id: string;
  kind: SpecKind;
  name: string;
  /** One line for the card. */
  description: string;
  /** What the person needs to attach: nothing, pictures, a video/recording. */
  needs: "nothing" | "images" | "video";
  /** Accepts attached documents as source text. */
  takesDocuments: boolean;
  defaults: {
    size: string;
    style?: Style;
    platform?: "linkedin" | "instagram" | "x";
    captions?: boolean;
    narration?: boolean;
    slides?: number;
    seconds?: number;
    clips?: number;
  };
  /** Sizes offered on the card. */
  sizes: { id: string; label: string }[];
  /** Guidance added to the model's instructions for this template. */
  guide: string;
  /** Shown as the card's preview (its first slide or scene). */
  sample: CarouselSpec | VideoSpec | null;
  /** Set for templates a pack registered. */
  pack?: string;
}

const CAROUSEL_SIZES = [
  { id: "1080x1350", label: "Portrait 4:5 (1080×1350)" },
  { id: "1080x1080", label: "Square (1080×1080)" },
];

export const BUILTIN_TEMPLATES: Template[] = [
  {
    id: "carousel",
    kind: "carousel",
    name: "Carousel",
    description: "Swipeable slides for LinkedIn, Instagram or X. Pictures plus a PDF for LinkedIn.",
    needs: "nothing",
    takesDocuments: true,
    defaults: { size: "1080x1350", style: "bold", platform: "linkedin", slides: 7 },
    sizes: CAROUSEL_SIZES,
    guide:
      "A carousel people swipe through: slide 1 is a cover with a hook (a promise or a surprising fact, under 10 words), the middle slides each make ONE point with very few words, the last slide is a closing with a call to action. Prefer points, steps and stat layouts over long text.",
    sample: {
      kind: "carousel",
      title: "5 ways to cut admin time",
      platform: "linkedin",
      size: "1080x1350",
      style: "bold",
      slides: [
        { layout: "cover", heading: "5 ways to cut admin time this month", body: "What worked for our team" },
        {
          layout: "points",
          heading: "Start here",
          points: ["Batch email twice a day", "Templates for repeat replies"],
        },
      ],
    },
  },
  {
    id: "short-video",
    kind: "video",
    name: "Short video",
    description: "A 9:16 video for Reels, Shorts or TikTok from text, pictures or a recording, with captions.",
    needs: "nothing",
    takesDocuments: true,
    defaults: { size: "1080x1920", style: "bold", captions: true, narration: true, seconds: 30 },
    sizes: [
      { id: "1080x1920", label: "Vertical 9:16" },
      { id: "1080x1080", label: "Square 1:1" },
    ],
    guide:
      "A short vertical video: scene 1 hooks in under 3 seconds, then 4-7 quick scenes of 3-6 seconds, each with one idea and very few words on screen; narration (say) is conversational, about 2.5 words per second of the scene. End with a closing scene.",
    sample: {
      kind: "video",
      title: "Three tips",
      size: "1080x1920",
      style: "bold",
      captions: true,
      narration: true,
      scenes: [{ layout: "title", heading: "Three tips that save an hour a day", seconds: 3 }],
    },
  },
  {
    id: "product-video",
    kind: "video",
    name: "Product or feature video",
    description: "A 16:9 walkthrough built from your screenshots, with headings and optional narration.",
    needs: "images",
    takesDocuments: true,
    defaults: { size: "1920x1080", style: "clean", captions: true, narration: true, seconds: 45 },
    sizes: [
      { id: "1920x1080", label: "Landscape 16:9" },
      { id: "1080x1920", label: "Vertical 9:16" },
    ],
    guide:
      "A product or feature walkthrough: open with a title scene naming the product and the problem, then one image scene per screenshot (use every attached picture once, in a sensible order) with a short heading saying what it shows, then a closing scene with a call to action. Narration explains the benefit, not the clicks.",
    sample: {
      kind: "video",
      title: "Meet the new dashboard",
      size: "1920x1080",
      style: "clean",
      captions: true,
      narration: true,
      scenes: [
        {
          layout: "title",
          heading: "Meet the new dashboard",
          body: "Everything due this week, at a glance",
          seconds: 4,
        },
      ],
    },
  },
  {
    id: "slideshow",
    kind: "video",
    name: "Photo slideshow",
    description: "Your photos with gentle motion, titles and an optional sound you choose.",
    needs: "images",
    takesDocuments: false,
    defaults: { size: "1920x1080", style: "editorial", captions: false, narration: false, seconds: 40 },
    sizes: [
      { id: "1920x1080", label: "Landscape 16:9" },
      { id: "1080x1920", label: "Vertical 9:16" },
      { id: "1080x1080", label: "Square 1:1" },
    ],
    guide:
      "A photo slideshow: a title scene, then one image scene per attached photo (4-5 seconds each, motion zoom-in, zoom-out or pan, alternating) with a very short heading, then a closing scene. No narration unless asked.",
    sample: {
      kind: "video",
      title: "Our year",
      size: "1920x1080",
      style: "editorial",
      captions: false,
      narration: false,
      scenes: [{ layout: "title", heading: "Our year, in pictures", seconds: 4 }],
    },
  },
  {
    id: "clips",
    kind: "clips",
    name: "Clips from a recording",
    description: "Finds the best moments of a talk, webinar or meeting and cuts them into short captioned clips.",
    needs: "video",
    takesDocuments: false,
    defaults: { size: "1080x1920", captions: true, clips: 3 },
    sizes: [
      { id: "1080x1920", label: "Vertical 9:16" },
      { id: "1080x1080", label: "Square 1:1" },
      { id: "original", label: "Same as the recording" },
    ],
    guide:
      "Pick the strongest self-contained moments: each clip starts at the beginning of a sentence and ends at the end of one, makes sense without the rest, and is 20-60 seconds unless asked otherwise. Give each a short title.",
    sample: null,
  },
  {
    id: "captions",
    kind: "captions",
    name: "Captions on a video",
    description: "Adds easy-to-read captions to a video you already have.",
    needs: "video",
    takesDocuments: false,
    defaults: { size: "original" },
    sizes: [{ id: "original", label: "Same as the video" }],
    guide: "Choose the caption style and position that suit the request.",
    sample: null,
  },
];

/** What a pack declares for a template of its own: a built-in template to start from, and its own words. */
export interface PackTemplateDef {
  id: string;
  base: string;
  name: string;
  description: string;
  /** Added to the base template's guidance for the model. */
  guide: string;
  defaults?: Partial<Template["defaults"]>;
}

/** A pack's template, built on a built-in one: same kind, layouts and limits; only words and defaults change. */
export function packTemplate(pack: string, d: PackTemplateDef): Template | null {
  const base = BUILTIN_TEMPLATES.find((t) => t.id === d.base);
  if (!base || !/^[a-z0-9-]{2,40}$/.test(d.id) || BUILTIN_TEMPLATES.some((t) => t.id === d.id)) return null;
  return {
    ...base,
    id: d.id,
    name: d.name.slice(0, 60),
    description: d.description.slice(0, 200),
    guide: `${base.guide} ${d.guide.slice(0, 1200)}`,
    defaults: { ...base.defaults, ...(d.defaults ?? {}) },
    pack,
  };
}

/** The built-in templates plus those of the packs this workspace has switched on. */
export function allTemplates(packs: { id: string; templates: PackTemplateDef[] }[] = []): Template[] {
  const out = [...BUILTIN_TEMPLATES];
  for (const p of packs)
    for (const d of p.templates) {
      const t = packTemplate(p.id, d);
      if (t && !out.some((x) => x.id === t.id)) out.push(t);
    }
  return out;
}

export function findTemplate(
  id: string,
  packs: { id: string; templates: PackTemplateDef[] }[] = [],
): Template | undefined {
  return allTemplates(packs).find((t) => t.id === id);
}

/**
 * Templates the built-in packs add (apps/web/lib/packs.ts points at these). Kept here so the web app and the bot
 * worker offer the same list: a workspace sees a pack's templates while the pack is switched on.
 */
export const PACK_CREATE_TEMPLATES: Record<string, PackTemplateDef[]> = {
  marketing: [
    {
      id: "weekly-carousel",
      base: "carousel",
      name: "Weekly update carousel",
      description: "Last week's notes or report as a 6-8 slide carousel: what happened, the numbers, what's next.",
      guide:
        "It sums up a week for followers: a cover naming the week's single most interesting result, then what happened, one stat slide if the material has a number, what's next, and a closing slide inviting a reply.",
      defaults: { style: "bold", platform: "linkedin", size: "1080x1350", slides: 7 },
    },
  ],
  clinic: [
    {
      id: "patient-education",
      base: "carousel",
      name: "Patient education slides",
      description: "Plain-language slides for the waiting room screen or social posts, from a leaflet or your notes.",
      guide:
        "These are for patients: reading age 12, no jargon, one idea per slide, kind and calm. Never give individual medical advice or doses that are not in the material; end with when to contact the practice.",
      defaults: { style: "clean", platform: "instagram", size: "1080x1080", slides: 6 },
    },
  ],
  law: [
    {
      id: "law-explainer",
      base: "short-video",
      name: "Legal explainer",
      description: "A short video explaining a point of law or a process for clients, from your guide or notes.",
      guide:
        "Explain for a client with no legal training: what it is, who it affects, the key dates or steps, and to get advice for their own situation. Never state a deadline, fee or rule that is not in the material.",
      defaults: { style: "editorial", size: "1080x1920", seconds: 45 },
    },
  ],
};

/** The templates a workspace with these packs switched on can use. */
export function templatesForPacks(packIds: Iterable<string>): Template[] {
  const on = new Set(packIds);
  return allTemplates(
    Object.entries(PACK_CREATE_TEMPLATES)
      .filter(([id]) => on.has(id))
      .map(([id, templates]) => ({ id, templates })),
  );
}
