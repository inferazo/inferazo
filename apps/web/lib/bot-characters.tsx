import { CHARACTERS, type CharacterKey, shade } from "./bot-avatar";

/*
 * The bots' drawn characters: our own simple shapes with dot eyes (never another product's mascots). Each is drawn
 * in the bot's colour (one of the New Bot swatches) on a clear background, with a darker and a lighter tint of that
 * colour for its details, so one swatch click recolours every character. Inline SVG on a 48x48 grid: no files, no
 * network, any size.
 */

const INK = "#161616";
const Eyes = ({ l, r, y, s = 2.2 }: { l: number; r: number; y: number; s?: number }) => (
  <>
    <ellipse cx={l} cy={y} rx={s * 0.85} ry={s * 1.15} fill={INK} />
    <ellipse cx={r} cy={y} rx={s * 0.85} ry={s * 1.15} fill={INK} />
  </>
);

type Tints = { c: string; d: string; l: string };

const ART: Record<CharacterKey, (t: Tints) => React.ReactNode> = {
  blob: ({ c, l }) => (
    <>
      <path d="M8 32c0-12 7-21 16-21s16 9 16 21c0 7-6 8-16 8s-16-1-16-8z" fill={c} />
      <Eyes l={19} r={29} y={27} />
      <circle cx={14.5} cy={32} r={2.2} fill={l} opacity={0.8} />
      <circle cx={33.5} cy={32} r={2.2} fill={l} opacity={0.8} />
    </>
  ),
  robot: ({ c, d, l }) => (
    <>
      <line x1={24} y1={8} x2={24} y2={14} stroke={d} strokeWidth={2.2} strokeLinecap="round" />
      <circle cx={24} cy={7.5} r={3} fill={l} />
      <rect x={10} y={14} width={28} height={24} rx={7} fill={c} />
      <rect x={6.5} y={22} width={3.5} height={9} rx={1.7} fill={d} />
      <rect x={38} y={22} width={3.5} height={9} rx={1.7} fill={d} />
      <Eyes l={18.5} r={29.5} y={25} />
      <rect x={20} y={31} width={8} height={2.2} rx={1.1} fill={INK} />
    </>
  ),
  cat: ({ c, d }) => (
    <>
      <path d="M10 22 12.5 8l7.5 7h8l7.5-7L38 22c0 11-6 17-14 17s-14-6-14-17z" fill={c} />
      <path d="M13.5 12.5 18 16.5 14.3 18z M34.5 12.5 30 16.5 33.7 18z" fill={d} />
      <Eyes l={18.5} r={29.5} y={25} />
      <path d="M22.5 30h3L24 32z" fill={INK} />
    </>
  ),
  owl: ({ c, d }) => (
    <>
      <path d="M11 14l5 4h16l5-4v14c0 8-6 12-13 12s-13-4-13-12z" fill={c} />
      <circle cx={18.5} cy={25} r={5.2} fill="#ffffff" />
      <circle cx={29.5} cy={25} r={5.2} fill="#ffffff" />
      <Eyes l={18.5} r={29.5} y={25} s={2} />
      <path d="M22 30h4l-2 3z" fill={d} />
    </>
  ),
  ghost: ({ c }) => (
    <>
      <path d="M11 39V23a13 13 0 0 1 26 0v16l-4.3-3.4-4.4 3.4-4.3-3.4-4.3 3.4-4.4-3.4z" fill={c} />
      <Eyes l={19.5} r={28.5} y={24} />
    </>
  ),
  sprout: ({ c, d }) => (
    <>
      <path d="M24 19c0-6 3.5-10 10-10 0 6.5-3.5 10-10 10z" fill={d} />
      <path d="M24 19c0-6-3.5-10-10-10 0 6.5 3.5 10 10 10z" fill={d} />
      <circle cx={24} cy={29} r={11} fill={c} />
      <Eyes l={19.5} r={28.5} y={29} />
    </>
  ),
  drop: ({ c, l }) => (
    <>
      <path d="M24 7c7 9 12.5 15.5 12.5 22.5a12.5 12.5 0 0 1-25 0C11.5 22.5 17 16 24 7z" fill={c} />
      <path d="M16.5 28a8 8 0 0 1 3.5-7" stroke={l} strokeWidth={2} strokeLinecap="round" fill="none" />
      <Eyes l={20} r={28} y={30} />
    </>
  ),
  star: ({ c }) => (
    <>
      <path
        d="M24 9.5 28.3 19.6 39.2 20.5 30.9 27.6 33.4 38.3 24 32.6 14.6 38.3 17.1 27.6 8.8 20.5 19.7 19.6z"
        fill={c}
        stroke={c}
        strokeWidth={3}
        strokeLinejoin="round"
      />
      <Eyes l={21} r={27} y={26} s={1.8} />
    </>
  ),
  cube: ({ c, d, l }) => (
    <>
      <path d="M24 9l14 7-14 7-14-7z" fill={l} />
      <path d="M10 16l14 7v16l-14-7z" fill={c} />
      <path d="M38 16l-14 7v16l14-7z" fill={d} />
      <Eyes l={16.5} r={31.5} y={27} s={1.9} />
    </>
  ),
  moon: ({ c }) => (
    <>
      <path
        d="M24.29 13A12 12 0 1 0 35.9 26.55A9 9 0 0 1 24.29 13Z"
        fill={c}
        transform="translate(-1 -1) scale(1.08)"
      />
      <Eyes l={16} r={22.5} y={29} s={1.9} />
    </>
  ),
  octo: ({ c }) => (
    <>
      <rect x={11} y={27} width={4.5} height={11} rx={2.25} fill={c} />
      <rect x={18} y={27} width={4.5} height={12.5} rx={2.25} fill={c} />
      <rect x={25.5} y={27} width={4.5} height={12.5} rx={2.25} fill={c} />
      <rect x={32.5} y={27} width={4.5} height={11} rx={2.25} fill={c} />
      <ellipse cx={24} cy={21} rx={13.5} ry={11.5} fill={c} />
      <Eyes l={19.5} r={28.5} y={22} />
    </>
  ),
  cloud: ({ c }) => (
    <>
      <circle cx={17} cy={26} r={8} fill={c} />
      <circle cx={26} cy={20} r={10} fill={c} />
      <circle cx={33} cy={27} r={7} fill={c} />
      <rect x={10} y={26} width={30} height={10} rx={5} fill={c} />
      <Eyes l={21} r={28.5} y={27} />
    </>
  ),
  bean: ({ c }) => (
    <>
      <rect x={14} y={8} width={20} height={32} rx={10} fill={c} />
      <Eyes l={20.5} r={27.5} y={20} />
      <path d="M20.5 27q3.5 3.2 7 0" stroke={INK} strokeWidth={1.9} fill="none" strokeLinecap="round" />
    </>
  ),
  ladybug: ({ c }) => (
    <>
      <circle cx={24} cy={16} r={6.5} fill={INK} />
      <circle cx={24} cy={28} r={12} fill={c} />
      <line x1={24} y1={17} x2={24} y2={40} stroke={INK} strokeWidth={1.6} />
      <circle cx={18.5} cy={25} r={2.2} fill={INK} />
      <circle cx={29.5} cy={25} r={2.2} fill={INK} />
      <circle cx={19} cy={33} r={1.8} fill={INK} />
      <circle cx={29} cy={33} r={1.8} fill={INK} />
      <circle cx={21.8} cy={14.5} r={1.4} fill="#ffffff" />
      <circle cx={26.2} cy={14.5} r={1.4} fill="#ffffff" />
    </>
  ),
};

/** A drawn character in a colour (default: its own), on a clear background, filling its box. */
export function CharacterArt({ k, color }: { k: CharacterKey; color?: string }) {
  const c = color ?? CHARACTERS[k].color;
  const white = c.toLowerCase() === "#ffffff";
  const tints = { c, d: white ? "#c9c9c9" : shade(c, -0.3), l: white ? "#e6e6e6" : shade(c, 0.4) };
  return (
    <svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true" focusable="false">
      {ART[k](tints)}
    </svg>
  );
}

/** A plain bot head, for a letter tile with no name yet (never "?"). */
export function BotGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="55%" height="55%" aria-hidden="true" focusable="false">
      <line x1={12} y1={3} x2={12} y2={6} stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" />
      <rect x={4.5} y={6} width={15} height={12} rx={3.5} fill="none" stroke="currentColor" strokeWidth={1.8} />
      <circle cx={9.5} cy={12} r={1.4} fill="currentColor" />
      <circle cx={14.5} cy={12} r={1.4} fill="currentColor" />
    </svg>
  );
}
