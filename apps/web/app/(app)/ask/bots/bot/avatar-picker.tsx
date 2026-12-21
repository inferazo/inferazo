"use client";
import { Upload } from "lucide-react";
import { useRef, useState } from "react";
import {
  AVATAR_IMAGE_MAX,
  type BotAvatar,
  botAvatar,
  CHARACTER_KEYS,
  CHARACTERS,
  type CharacterKey,
  isCharacter,
  SWATCHES,
} from "@/lib/bot-avatar";
import { BotAvatarIcon } from "./avatar";

/** What the picker hands back: a drawn character in a colour, an uploaded picture, or a letter tile in a colour. */
export type AvatarChoice =
  { character: CharacterKey; color?: string } | { image: string; color?: string } | { color: string };

/** The choice a bot's current picture corresponds to (old colour/shape pictures become the letter tile). */
export function choiceOf(a: Partial<BotAvatar> | null | undefined, fallbackColor: string): AvatarChoice {
  if (isCharacter(a?.character))
    return { character: a.character, color: botAvatar({ id: "", name: "", avatar: a }).color };
  if (a?.image) return { image: a.image, color: a.color };
  return { color: a?.color ?? fallbackColor };
}

/** The colour a choice is drawn in (a character without one: its own colour). */
export function choiceColor(v: AvatarChoice): string {
  if ("character" in v) return v.color ?? CHARACTERS[v.character].color;
  return v.color ?? SWATCHES[0].hex;
}

/** Shrinks a picked image to a 128px square (centre crop), as WebP (PNG where the browser can't write WebP). */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, bad) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => bad(new Error("That file isn't a picture this browser can open"));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const c = document.createElement("canvas");
    c.width = c.height = 128;
    c.getContext("2d")!.drawImage(
      img,
      (img.naturalWidth - side) / 2,
      (img.naturalHeight - side) / 2,
      side,
      side,
      0,
      0,
      128,
      128,
    );
    let out = c.toDataURL("image/webp", 0.85);
    if (!out.startsWith("data:image/webp")) out = c.toDataURL("image/png");
    if (out.length > AVATAR_IMAGE_MAX) out = c.toDataURL("image/jpeg", 0.7);
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * The bot's picture, Grok Bot style (New Bot dialog, bot settings): a grid of our drawn characters, then Upload (your
 * own picture) and the name's letters, every one drawn in the current colour; under it the twelve colour swatches.
 * Picking a swatch recolours the preview and every character at once. The chosen tile has a thin ring, hover a
 * fainter one; the chosen swatch a ring with a gap.
 */
export function AvatarPicker({
  name,
  value,
  onChange,
}: {
  name: string;
  value: AvatarChoice;
  onChange: (c: AvatarChoice) => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const [err, setErr] = useState("");
  const color = choiceColor(value);
  const uploaded = "image" in value ? value.image : "";

  async function pick(f: File | undefined) {
    if (!f) return;
    setErr("");
    try {
      onChange({ image: await shrink(f), color });
    } catch (x) {
      setErr((x as Error).message);
    }
  }
  const recolour = (c: string) =>
    onChange("character" in value ? { ...value, color: c } : "image" in value ? { ...value, color: c } : { color: c });

  return (
    <div className="avp">
      <fieldset className="avp-grid">
        <legend className="sr-only">Character</legend>
        {CHARACTER_KEYS.map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={"character" in value && value.character === k}
            aria-label={CHARACTERS[k].label}
            title={CHARACTERS[k].label}
            onClick={() => onChange({ character: k, color })}
          >
            <BotAvatarIcon bot={{ id: "pick", name, avatar: { character: k } }} size={34} color={color} />
          </button>
        ))}
        <button
          type="button"
          className="avp-upload"
          aria-pressed={!!uploaded}
          aria-label={uploaded ? "Your picture (choose another)" : "Upload a picture"}
          title="Upload a picture"
          onClick={() => file.current?.click()}
        >
          {uploaded ? (
            <BotAvatarIcon bot={{ id: "pick", name, avatar: { image: uploaded } }} size={34} />
          ) : (
            <span className="avp-up">
              <Upload size={15} aria-hidden="true" />
            </span>
          )}
        </button>
        <button
          type="button"
          aria-pressed={!("character" in value) && !uploaded}
          aria-label="Letters of the name"
          title="Letters of the name"
          onClick={() => onChange({ color })}
        >
          <BotAvatarIcon bot={{ id: "pick", name, avatar: { color, glyph: "" } }} size={34} />
        </button>
      </fieldset>
      <input
        ref={file}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <fieldset className="avp-colors">
        <legend className="sr-only">Colour</legend>
        {SWATCHES.map((s) => (
          <button
            key={s.hex}
            type="button"
            className="avp-swatch"
            aria-pressed={color.toLowerCase() === s.hex}
            aria-label={s.name}
            title={s.name}
            style={{ background: s.hex }}
            onClick={() => recolour(s.hex)}
          />
        ))}
      </fieldset>
      {err && <p className="err">{err}</p>}
    </div>
  );
}
