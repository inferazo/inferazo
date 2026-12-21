/**
 * Image, video and speech models Inferazo offers, with licences. Licences were read on each Hugging Face model
 * card (cardData.license) on 17 Dec 2026; speed and quality notes come from FACTS.md ("Media, cloud and cost
 * results", one Tesla P40, one run per test). Only OSI-licensed weights are offered; research-only,
 * non-commercial, revenue-capped and custom licences are listed as not offered, with the reason.
 */
export type MediaKind = "image" | "video" | "speech";

export interface CatalogModel {
  /** Our id; providers are matched on it or on one of `aliases` (case-insensitive substring of the served id). */
  id: string;
  kind: MediaKind;
  label: string;
  name: string;
  hf: string;
  licence: string;
  goodFor: string;
  measured: string;
  aliases: string[];
}

export interface NotOffered {
  name: string;
  kind: MediaKind;
  reason: string;
}

export const CATALOG: CatalogModel[] = [
  {
    id: "flux2-klein-4b",
    kind: "image",
    label: "Fast draft",
    name: "FLUX.2 klein 4B",
    hf: "black-forest-labs/FLUX.2-klein-4B",
    licence: "Apache-2.0",
    goodFor: "quick drafts, faces, crowds; misspells text in pictures",
    measured: "24 s a picture (median of 7 prompts, one P40)",
    aliases: ["flux.2-klein", "flux2-klein", "klein"],
  },
  {
    id: "z-image-turbo",
    kind: "image",
    label: "Text and posters",
    name: "Z-Image-Turbo",
    hf: "Tongyi-MAI/Z-Image-Turbo",
    licence: "Apache-2.0",
    goodFor: "posters, menus and signs: spelled every main word right in our test",
    measured: "70 s a picture (median of 7 prompts, one P40)",
    aliases: ["z-image", "zimage"],
  },
  {
    id: "wan2.2-ti2v-5b",
    kind: "video",
    label: "Short clip",
    name: "Wan 2.2 TI2V 5B",
    hf: "Wan-AI/Wan2.2-TI2V-5B",
    licence: "Apache-2.0",
    goodFor: "5-second clips at 832×480, no sound; text or picture to video",
    measured: "about 51.5 min a 5-second clip (one P40)",
    aliases: ["wan2.2-ti2v", "ti2v-5b", "wan2.2_ti2v"],
  },
  {
    id: "wan2.2-t2v-a14b",
    kind: "video",
    label: "Best clip",
    name: "Wan 2.2 T2V A14B",
    hf: "Wan-AI/Wan2.2-T2V-A14B",
    licence: "Apache-2.0",
    goodFor: "5-second clips; the only model in our test to spell a sign right",
    measured: "57 min a 5-second clip with 4-step LoRAs (one P40)",
    aliases: ["wan2.2-t2v", "t2v-a14b", "wan2.2_t2v"],
  },
  {
    id: "kokoro-82m",
    kind: "speech",
    label: "Kokoro",
    name: "Kokoro 82M",
    hf: "hexgrad/Kokoro-82M",
    licence: "Apache-2.0",
    goodFor: "fast, light, preset voices; the read-aloud voice",
    measured: "about 1 s for 5.6–8.6 s of audio (one P40)",
    aliases: ["kokoro"],
  },
  {
    id: "qwen3-tts",
    kind: "speech",
    label: "Qwen3-TTS",
    name: "Qwen3-TTS 1.7B",
    hf: "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
    licence: "Apache-2.0",
    goodFor: "designing a voice from a description; cloning",
    measured:
      "3.4–7.0 s a line; every word right on our test sentence of Kenyan names when copying a voice (one older P40 graphics card)",
    aliases: ["qwen3-tts", "qwen3tts"],
  },
  {
    id: "chatterbox",
    kind: "speech",
    label: "Chatterbox",
    name: "Chatterbox",
    hf: "ResembleAI/chatterbox",
    licence: "MIT",
    goodFor: "cloning from a short sample",
    measured: "5.0–6.2 s a line (one P40)",
    aliases: ["chatterbox"],
  },
  {
    id: "cosyvoice3",
    kind: "speech",
    label: "CosyVoice 3",
    name: "CosyVoice 3 0.5B",
    hf: "FunAudioLLM/Fun-CosyVoice3-0.5B-2512",
    licence: "Apache-2.0",
    goodFor: "many languages; cloning",
    measured: "4.1–5.7 s a line (one P40)",
    aliases: ["cosyvoice"],
  },
];

export const NOT_OFFERED: NotOffered[] = [
  { name: "Qwen-Image 2.1", kind: "image", reason: "non-commercial licence (as recorded in our tests)" },
  {
    name: "Ideogram 4.6 Dev",
    kind: "image",
    reason: "commercial use only under $1M revenue; no offering it as an API",
  },
  { name: "Krea 2", kind: "image", reason: "its own community licence, not OSI" },
  { name: "LTX-2.5", kind: "video", reason: "LTX-2 community licence agreement, not OSI" },
  { name: "Fish Audio S2 Pro", kind: "speech", reason: "research use only" },
  { name: "Fish Audio Drama 3", kind: "speech", reason: "revenue cap; no hosted use" },
  { name: "Higgs TTS 3", kind: "speech", reason: "YouTube use with credit only" },
  { name: "IndexTTS 2.5", kind: "speech", reason: "its own licence, not OSI" },
];

export function catalogFor(kind: MediaKind): CatalogModel[] {
  return CATALOG.filter((m) => m.kind === kind);
}

export function catalogModel(id: string): CatalogModel | undefined {
  return CATALOG.find((m) => m.id === id);
}

/** Which offered model a served model id is, if any. Unknown or not-offered ids are never used. */
export function matchCatalog(kind: MediaKind, servedId: string): CatalogModel | undefined {
  const s = servedId.toLowerCase();
  return catalogFor(kind).find((m) => s === m.id || m.aliases.some((a) => s.includes(a)));
}

/** Served ids mapped to offered models; ids that match nothing offered are dropped. */
export function offeredFromServed(
  kind: MediaKind,
  served: string[],
): { id: string; served: string; model: CatalogModel }[] {
  const out: { id: string; served: string; model: CatalogModel }[] = [];
  for (const s of served) {
    const m = matchCatalog(kind, s);
    if (m && !out.some((o) => o.id === m.id)) out.push({ id: m.id, served: s, model: m });
  }
  return out;
}

export const SIZES = {
  "16:9": { width: 1344, height: 768 },
  "1:1": { width: 1024, height: 1024 },
  "9:16": { width: 768, height: 1344 },
} as const;
export type SizeName = keyof typeof SIZES;

export const VIDEO_SIZES = {
  "16:9": { width: 832, height: 480 },
  "1:1": { width: 640, height: 640 },
  "9:16": { width: 480, height: 832 },
} as const;

/**
 * A guard, not a guarantee: pictures of named real people are off by default. Catches prompts that name a
 * person ("photo of Jane Smith", "Barack Obama shaking hands"); it cannot recognise every name or a description
 * of a real person without one.
 */
export function namesARealPerson(prompt: string): boolean {
  const name = "[A-Z][a-z'’-]+(?:\\s+[A-Z]\\.)?\\s+[A-Z][a-z'’-]+";
  const lead = new RegExp(`\\b(?:of|with|by|featuring|showing|like)\\s+${name}\\b`);
  const verb = new RegExp(
    `\\b${name}\\s+(?:smiling|standing|sitting|holding|wearing|giving|shaking|walking|speaking|posing|at|in front)\\b`,
  );
  return lead.test(prompt) || verb.test(prompt);
}
