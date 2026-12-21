/**
 * The voice picker's cards (Grok Bot style: a name and a short line under it). Our voices are Kokoro's, whose ids
 * say the accent and the voice: "af_heart" is American English, female. Voices from another speech service show
 * their id as the name and no line.
 */
const ACCENT: Record<string, string> = {
  a: "US",
  b: "UK",
  e: "Spanish",
  f: "French",
  h: "Hindi",
  i: "Italian",
  j: "Japanese",
  p: "Brazilian",
  z: "Mandarin",
};
const TONE: Record<string, string> = {
  heart: "Warm & clear",
  bella: "Bright & lively",
  michael: "Calm & steady",
  adam: "Deep & relaxed",
  emma: "Soft & friendly",
  george: "Measured & formal",
};

export interface VoiceCard {
  id: string;
  name: string;
  line: string;
}

export function voiceCard(id: string, name?: string): VoiceCard {
  const m = /^([a-z])([fm])_([a-z]+)$/.exec(id);
  if (!m) return { id, name: name ?? id, line: "" };
  const [, a, g, n] = m as unknown as [string, string, string, string];
  const who = g === "f" ? "female" : "male";
  const tone = TONE[n];
  const line = tone ? `${tone} · ${ACCENT[a] ?? who}` : [ACCENT[a], who].filter(Boolean).join(" ");
  return { id, name: n.charAt(0).toUpperCase() + n.slice(1), line };
}

/** What a voice's ▶ reads, the same for every voice so one sample per voice can be kept. */
export const VOICE_SAMPLE = "Hi, this is how I sound when I read my answers to you.";
