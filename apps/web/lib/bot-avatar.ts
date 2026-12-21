/**
 * A bot's picture (bots.avatar): one of our drawn characters, an uploaded image, or a coloured tile with the name's
 * letters. Made from the bot's name and id unless an admin picked one. Pure, so the server, the list and the page
 * agree.
 */
export interface BotAvatar {
  color: string;
  glyph: string;
  /** The letter tile's shape (before 18 Dec 2026 New Bot offered shapes); absent = circle. */
  shape?: AvatarShape;
  /** One of BOT_CHARACTERS (lib/bot-characters.tsx draws them). */
  character?: CharacterKey;
  /** An uploaded picture, made small in the browser: a data: URL of a PNG, JPEG or WebP. */
  image?: string;
}

/**
 * The twelve colours of New Bot's swatch row (Grok Bot's row: white, brown, red, orange, amber, yellow / green, teal,
 * blue, purple, pink, grey; sampled from its dialog). A character is drawn in one of them, and the colour is also the
 * bot's accent: the person's bubbles and the voice button take it (accentOf).
 */
export const SWATCHES = [
  { name: "White", hex: "#ffffff" },
  { name: "Brown", hex: "#996e42" },
  { name: "Red", hex: "#e84447" },
  { name: "Orange", hex: "#e87031" },
  { name: "Amber", hex: "#e9993a" },
  { name: "Yellow", hex: "#f8d648" },
  { name: "Green", hex: "#5ac078" },
  { name: "Teal", hex: "#55b5a4" },
  { name: "Blue", hex: "#3e82f4" },
  { name: "Purple", hex: "#895df3" },
  { name: "Pink", hex: "#e74897" },
  { name: "Grey", hex: "#777777" },
] as const;
const SW = Object.fromEntries(SWATCHES.map((s) => [s.name.toLowerCase(), s.hex])) as Record<string, string>;

/**
 * The drawn characters and the colour each starts in. Our own art (lib/bot-characters.tsx), inline SVG drawn in the
 * chosen colour, so self-hosted installs show them with no network. `legacy` is the dark tile colour stored with a
 * character before 18 Dec 2026 (characters then sat on a fixed tile); such a picture is drawn in its default colour.
 */
export const CHARACTERS = {
  blob: { label: "Blob", color: SW.purple!, legacy: "#3a2f6b" },
  robot: { label: "Robot", color: SW.teal!, legacy: "#12343b" },
  cat: { label: "Cat", color: SW.orange!, legacy: "#4a2a1a" },
  owl: { label: "Owl", color: SW.green!, legacy: "#1f3a2a" },
  ghost: { label: "Ghost", color: SW.white!, legacy: "#2b2d42" },
  sprout: { label: "Sprout", color: SW.green!, legacy: "#27402b" },
  drop: { label: "Drop", color: SW.blue!, legacy: "#13315c" },
  star: { label: "Star", color: SW.yellow!, legacy: "#4a3b10" },
  cube: { label: "Cube", color: SW.pink!, legacy: "#3b1f3b" },
  moon: { label: "Moon", color: SW.amber!, legacy: "#1d1f3f" },
  octo: { label: "Octopus", color: SW.red!, legacy: "#3a1d2e" },
  cloud: { label: "Cloud", color: SW.blue!, legacy: "#1e3446" },
  bean: { label: "Bean", color: SW.brown!, legacy: "#3d2e12" },
  ladybug: { label: "Ladybug", color: SW.red!, legacy: "#3b1414" },
} as const;
export type CharacterKey = keyof typeof CHARACTERS;
export const CHARACTER_KEYS = Object.keys(CHARACTERS) as CharacterKey[];
export const isCharacter = (k: unknown): k is CharacterKey => typeof k === "string" && Object.hasOwn(CHARACTERS, k);

/** A character's colour as stored: the picked one, else (missing, or an old tile colour) its default. */
function characterColor(k: CharacterKey, stored: unknown): string {
  const c = typeof stored === "string" ? stored.toLowerCase() : "";
  return isAvatarColor(c) && c !== CHARACTERS[k].legacy ? c : CHARACTERS[k].color;
}

/** Largest uploaded picture kept (the browser shrinks it to 128px first, so real ones are a few KB). */
export const AVATAR_IMAGE_MAX = 60_000;
export const isAvatarImage = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length <= AVATAR_IMAGE_MAX &&
  /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(s);

/** The shapes a bot's picture can take. */
export const AVATAR_SHAPES = ["circle", "square", "hexagon", "flower"] as const;
export type AvatarShape = (typeof AVATAR_SHAPES)[number];
export const isAvatarShape = (s: unknown): s is AvatarShape => AVATAR_SHAPES.includes(s as AvatarShape);

/** The letter tile's colours: the swatch row (a name's default is one of them, chosen from the bot's id). */
export const AVATAR_COLORS: string[] = SWATCHES.map((s) => s.hex);

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** "Deadline Watch" -> "DW", "kimi" -> "KI", "Bot 2" -> "B2". */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/[\s._-]+/u)
    .filter(Boolean);
  if (words.length >= 2) return (Array.from(words[0]!)[0]! + Array.from(words[1]!)[0]!).toUpperCase();
  // No name yet: no letters (the picture shows a plain bot instead of "?").
  return Array.from(words[0] ?? "")
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

/** A picture as stored (bots.avatar) or sent: every field is checked before use. */
export type StoredAvatar = { color?: string; glyph?: string; shape?: string; character?: string; image?: string };

export function botAvatar(b: { id: string; name: string; avatar?: StoredAvatar | null }): BotAvatar {
  const color =
    b.avatar?.color && isAvatarColor(b.avatar.color)
      ? b.avatar.color
      : AVATAR_COLORS[hash(b.id) % AVATAR_COLORS.length]!;
  const glyph = b.avatar?.glyph?.trim() ? b.avatar.glyph.trim() : initials(b.name);
  if (isCharacter(b.avatar?.character)) {
    const k = b.avatar.character;
    return { color: characterColor(k, b.avatar.color), glyph, character: k };
  }
  if (isAvatarImage(b.avatar?.image)) return { color, glyph, image: b.avatar.image };
  return isAvatarShape(b.avatar?.shape) && b.avatar.shape !== "circle"
    ? { color, glyph, shape: b.avatar.shape }
    : { color, glyph };
}

export const isAvatarColor = (c: string) => /^#[0-9a-f]{6}$/i.test(c);

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
const toHex = (c: number[]) =>
  `#${c
    .map((v) =>
      Math.round(Math.max(0, Math.min(255, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
/** Mix a colour towards black (amount < 0) or white (amount > 0), 0..1. */
export function shade(hex: string, amount: number): string {
  const t = amount < 0 ? 0 : 255;
  const a = Math.abs(amount);
  return toHex(rgb(hex).map((v) => v + (t - v) * a));
}
/** WCAG relative luminance, 0 (black) .. 1 (white). */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrastWithWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);

/**
 * The bot's accent, Grok Bot style (its avatar colour, SPEC fact 3): the person's bubbles and the voice button.
 * Grok darkens the colour a little for the bubble (brown #996e42 gives #86613b, blue #3e82f4 gives #346dcb: about
 * 13%); we do the same, then darken further until white text on it reaches 4.5:1 (yellow and the light colours
 * would not otherwise). A white or near-white bot gives grey bubbles (#222222) and a white voice button, as Grok does.
 */
export function accentOf(color: string): { bubble: string; button: string; buttonInk: string } {
  const c = isAvatarColor(color) ? color.toLowerCase() : "#777777";
  if (luminance(c) > 0.8) return { bubble: "#222222", button: "#f5f5f5", buttonInk: "#121212" };
  let bubble = shade(c, -0.13);
  for (let i = 0; i < 12 && contrastWithWhite(bubble) < 4.5; i++) bubble = shade(bubble, -0.08);
  return { bubble, button: bubble, buttonInk: "#ffffff" };
}

/**
 * What an admin may store: a character ({ character }), an uploaded picture ({ image }: a small PNG/JPEG/WebP data
 * URL), or a letter tile: a #rrggbb colour, 0-2 letters or digits (one emoji counts as one; none = the name's
 * letters, kept up to date when the bot is renamed) and a shape.
 */
export function cleanAvatar(input: unknown): BotAvatar | null {
  if (input === null) return null;
  const i = (input ?? {}) as Record<string, unknown>;
  if (i.character !== undefined && i.character !== null) {
    if (!isCharacter(i.character)) throw new Error("Pick one of the characters");
    if (i.color !== undefined && i.color !== null && !isAvatarColor(String(i.color)))
      throw new Error("Pick a colour like #3e82f4");
    return { color: characterColor(i.character, i.color), glyph: "", character: i.character };
  }
  if (i.image !== undefined && i.image !== null) {
    if (!isAvatarImage(i.image)) throw new Error("Use a PNG, JPEG or WebP picture (it is made small before saving)");
    return {
      color: isAvatarColor(String(i.color ?? "")) ? String(i.color).toLowerCase() : "#2a2a2a",
      glyph: "",
      image: i.image,
    };
  }
  const color = String(i.color ?? "");
  const glyph = String(i.glyph ?? "").trim();
  if (!isAvatarColor(color)) throw new Error("Pick a colour like #ffb547");
  const chars = Array.from(glyph);
  if (chars.length > 2 || /[<>&"'\s]/.test(glyph)) throw new Error("Use one or two letters");
  if (i.shape !== undefined && i.shape !== null && !isAvatarShape(i.shape))
    throw new Error(`Pick a shape: ${AVATAR_SHAPES.join(", ")}`);
  const shape = isAvatarShape(i.shape) && i.shape !== "circle" ? { shape: i.shape } : {};
  return { color: color.toLowerCase(), glyph: glyph.toUpperCase(), ...shape };
}
