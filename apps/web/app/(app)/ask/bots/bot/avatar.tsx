import { botAvatar, luminance, type StoredAvatar } from "@/lib/bot-avatar";
import { BotGlyph, CharacterArt } from "@/lib/bot-characters";

/**
 * A bot's picture: its drawn character in its colour (no tile behind it, as in Grok Bot), its uploaded image, or a
 * coloured circle with its name's letters (a plain bot head while it has no name). Made from its name unless someone
 * picked one. `color` overrides the colour (New Bot's live preview and grid).
 */
export function BotAvatarIcon({
  bot,
  size = 28,
  color,
}: {
  bot: { id: string; name: string; avatar?: StoredAvatar | null };
  size?: number;
  color?: string;
}) {
  const a = botAvatar(bot);
  const fill = color ?? a.color;
  const kind = a.character ? " art" : a.image ? " img" : a.shape ? ` shape-${a.shape}` : "";
  return (
    <span
      className={`bot-av${kind}`}
      aria-hidden="true"
      data-character={a.character}
      data-color={a.character ? fill : undefined}
      style={{
        width: size,
        height: size,
        background: a.character ? undefined : fill,
        color: a.character || a.image ? undefined : luminance(fill) > 0.35 ? "#121212" : "#ffffff",
        fontSize: Math.round(size * 0.4),
      }}
    >
      {a.character ? (
        <CharacterArt k={a.character} color={fill} />
      ) : a.image ? (
        // biome-ignore lint/performance/noImgElement: a small data: URL picture; next/image adds nothing here
        <img src={a.image} alt="" width={size} height={size} />
      ) : (
        a.glyph || <BotGlyph />
      )}
    </span>
  );
}
