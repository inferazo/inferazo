/**
 * The templates: a checked spec (schema.ts) plus the workspace's brand → one self-contained HTML page per slide or
 * scene. Pure functions with no scripts in the output, so the same pages are the draft preview in the browser (in a
 * sandboxed iframe) and what headless Chromium renders. Every piece of text from the spec or the brand is escaped
 * here; pictures are only ever the URLs the caller maps input ids to.
 *
 * Videos use the same pages with CSS animations (entrances, slow zoom/pan on pictures). The renderer pauses every
 * animation and steps it frame by frame, so the result is exact and does not depend on the machine's speed.
 */
import {
  type Brand,
  type CarouselSpec,
  parseSize,
  type Scene,
  type Slide,
  type Style,
  type VideoSpec,
} from "./schema.ts";

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only URLs we made: same-site paths, file: paths of the render folder, data: pictures, blob: previews. */
export function safeUrl(u: string | undefined): string | null {
  if (!u) return null;
  if (/^(\/(?!\/)|file:\/\/\/|data:image\/(png|jpeg|webp|gif|svg\+xml);base64,|blob:)/.test(u)) return u;
  return null;
}

function hexRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance(hex: string): number {
  const [r, g, b] = hexRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}
/** Dark or light text, whichever reads better on this colour. */
export function inkOn(bg: string): string {
  return contrast(bg, "#ffffff") >= contrast(bg, "#111418") ? "#ffffff" : "#111418";
}

export interface Palette {
  bg: string;
  ink: string;
  muted: string;
  accent: string;
  accentInk: string;
  /** A second accent that reads on bg (the brand's second colour, or the first when the second doesn't). */
  mark: string;
  headingFont: string;
  bodyFont: string;
}

const FALLBACK = `"Noto Sans", "DejaVu Sans", Arial, sans-serif`;

export function palette(style: Style, brand: Brand): Palette {
  const [primary, secondary] = brand.colors;
  const font = `"${brand.font}", ${FALLBACK}`;
  if (style === "bold") {
    const ink = inkOn(primary);
    const mark = contrast(secondary, primary) >= 2.2 ? secondary : ink;
    return {
      bg: primary,
      ink,
      muted: ink === "#ffffff" ? "rgba(255,255,255,.78)" : "rgba(17,20,24,.72)",
      accent: mark,
      accentInk: inkOn(mark),
      mark,
      headingFont: font,
      bodyFont: font,
    };
  }
  const bg = style === "editorial" ? "#f6f1e7" : "#fbfbfa";
  const ink = "#15181d";
  const accent = contrast(primary, bg) >= 3 ? primary : "#15181d";
  const mark = contrast(secondary, bg) >= 2.2 ? secondary : accent;
  return {
    bg,
    ink,
    muted: "rgba(21,24,29,.68)",
    accent,
    accentInk: inkOn(accent),
    mark,
    headingFont: style === "editorial" ? `"Noto Serif", Georgia, serif` : font,
    bodyFont: font,
  };
}

export interface PageOptions {
  /** Input id → URL the page may load (pictures and the logo). Unknown ids show no picture. */
  assets: Record<string, string>;
  /** CSS @font-face rules (the renderer passes the fonts it has; previews rely on installed fonts). */
  fontCss?: string;
  /** Video scenes: animate entrances and pictures; null for still slides. */
  animate?: { seconds: number } | null;
  /** Video scenes with captions: keep the lower part clear for them. */
  captionSafe?: boolean;
  /** Transparent page (overlays on top of a video clip). */
  transparent?: boolean;
}

/** Font size for a heading by its length and the page's width: long headings get smaller type. */
export function headingSize(text: string, width: number, layout: string): number {
  const n = text.length;
  const base = layout === "cover" || layout === "title" ? 116 : layout === "closing" ? 96 : 84;
  const k = n <= 24 ? 1 : n <= 40 ? 0.86 : n <= 60 ? 0.74 : 0.64;
  return Math.round(base * k * (width / 1080));
}

function css(p: Palette, w: number, h: number, o: PageOptions): string {
  const u = w / 1080;
  const pad = Math.round(88 * u);
  const bottomSafe = o.captionSafe ? Math.round(h * 0.24) : pad;
  return `${o.fontCss ?? ""}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${w}px;height:${h}px;overflow:hidden;background:${o.transparent ? "transparent" : p.bg}}
body{font-family:${p.bodyFont};color:${p.ink};-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.page{position:relative;width:${w}px;height:${h}px;padding:${pad}px ${pad}px ${bottomSafe}px;display:flex;flex-direction:column;overflow:hidden}
.top{display:flex;align-items:center;justify-content:space-between;height:${Math.round(64 * u)}px;flex:none}
.logo{max-height:${Math.round(64 * u)}px;max-width:${Math.round(260 * u)}px;object-fit:contain}
.brandbar{width:${Math.round(72 * u)}px;height:${Math.round(10 * u)}px;border-radius:99px;background:${p.mark}}
.main{flex:1;display:flex;flex-direction:column;justify-content:center;gap:${Math.round(34 * u)}px;min-height:0}
h1{font-family:${p.headingFont};font-weight:800;line-height:1.08;letter-spacing:-.015em}
.body{font-size:${Math.round(44 * u)}px;line-height:1.38;color:${p.muted};max-width:92%}
.foot{display:flex;align-items:center;justify-content:space-between;font-size:${Math.round(26 * u)}px;color:${p.muted};height:${Math.round(48 * u)}px;flex:none}
.count{font-variant-numeric:tabular-nums;letter-spacing:.04em}
.swipe{display:flex;align-items:center;gap:${Math.round(14 * u)}px;font-weight:700;color:${p.ink}}
.swipe i{display:inline-block;width:${Math.round(54 * u)}px;height:${Math.round(54 * u)}px;border-radius:50%;background:${p.accent};color:${p.accentInk};font-style:normal;text-align:center;line-height:${Math.round(54 * u)}px}
ul.points{list-style:none;display:flex;flex-direction:column;gap:${Math.round(34 * u)}px}
ul.points li{display:flex;gap:${Math.round(26 * u)}px;align-items:flex-start;font-size:${Math.round(48 * u)}px;line-height:1.3}
ul.points li b{flex:none;width:${Math.round(20 * u)}px;height:${Math.round(20 * u)}px;margin-top:${Math.round(14 * u)}px;border-radius:50%;background:${p.mark}}
ol.steps{list-style:none;display:flex;flex-direction:column;gap:${Math.round(34 * u)}px}
ol.steps li{display:flex;gap:${Math.round(28 * u)}px;align-items:center;font-size:${Math.round(48 * u)}px;line-height:1.28}
ol.steps li b{flex:none;width:${Math.round(76 * u)}px;height:${Math.round(76 * u)}px;border-radius:${Math.round(22 * u)}px;background:${p.accent};color:${p.accentInk};font-size:${Math.round(38 * u)}px;display:flex;align-items:center;justify-content:center;font-weight:800}
.stat{font-family:${p.headingFont};font-weight:900;color:${p.mark};line-height:.95;letter-spacing:-.03em}
.statlabel{font-size:${Math.round(54 * u)}px;font-weight:700;line-height:1.2}
.qmark{font-family:Georgia,serif;font-size:${Math.round(220 * u)}px;line-height:.6;color:${p.mark};height:${Math.round(100 * u)}px}
blockquote{font-family:${p.headingFont};font-weight:700;line-height:1.25}
.by{font-size:${Math.round(34 * u)}px;color:${p.muted};font-weight:600}
.pic{position:relative;flex:1;min-height:0;border-radius:${Math.round(28 * u)}px;overflow:hidden;background:rgba(127,127,127,.18)}
.pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.full{position:absolute;inset:0}
.full img{width:100%;height:100%;object-fit:cover}
.shade{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,0) 35%,rgba(0,0,0,.78) 100%)}
.onpic{position:absolute;left:${pad}px;right:${pad}px;bottom:${bottomSafe}px;color:#fff;display:flex;flex-direction:column;gap:${Math.round(22 * u)}px}
.onpic .body{color:rgba(255,255,255,.88)}
.cta{align-self:flex-start;background:${p.accent};color:${p.accentInk};font-weight:800;font-size:${Math.round(38 * u)}px;padding:${Math.round(22 * u)}px ${Math.round(40 * u)}px;border-radius:99px}
.deco{position:absolute;right:${Math.round(-140 * u)}px;top:${Math.round(-140 * u)}px;width:${Math.round(460 * u)}px;height:${Math.round(460 * u)}px;border-radius:50%;border:${Math.round(56 * u)}px solid ${p.mark};opacity:.22}
.band{background:${p.bg};border-radius:${Math.round(26 * u)}px;padding:${Math.round(34 * u)}px ${Math.round(40 * u)}px;display:flex;flex-direction:column;gap:${Math.round(16 * u)}px;box-shadow:0 ${Math.round(12 * u)}px ${Math.round(40 * u)}px rgba(0,0,0,.25)}
${o.animate ? animationCss(o.animate.seconds) : ""}`;
}

/** Entrances (staggered rise) and the slow zoom/pan on pictures; the renderer steps these frame by frame. */
function animationCss(seconds: number): string {
  const s = Math.max(1, seconds);
  return `
@keyframes rise{from{opacity:0;transform:translateY(36px)}to{opacity:1;transform:none}}
@keyframes fade{from{opacity:0}to{opacity:1}}
@keyframes zoomin{from{transform:scale(1)}to{transform:scale(1.12)}}
@keyframes zoomout{from{transform:scale(1.12)}to{transform:scale(1)}}
@keyframes pan{from{transform:scale(1.12) translateX(-3%)}to{transform:scale(1.12) translateX(3%)}}
.a{animation:rise .7s cubic-bezier(.2,.7,.2,1) both}
.a1{animation-delay:.15s}.a2{animation-delay:.35s}.a3{animation-delay:.55s}.a4{animation-delay:.75s}.a5{animation-delay:.95s}.a6{animation-delay:1.15s}
.m-zoom-in img.move{animation:zoomin ${s}s linear both}
.m-zoom-out img.move{animation:zoomout ${s}s linear both}
.m-pan img.move{animation:pan ${s}s linear both}
.fadein{animation:fade .5s ease-out both}`;
}

function doc(title: string, style: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${style}</style></head><body>${body}</body></html>`;
}

interface Part {
  layout: string;
  heading: string;
  body?: string;
  points?: string[];
  stat?: { value: string; label: string };
  quote?: { text: string; by?: string };
  image?: string;
  cta?: string;
}

function inner(s: Part, p: Palette, w: number, o: PageOptions, anim: boolean, imgClass = ""): string {
  const u = w / 1080;
  const a = (n: number) => (anim ? ` a a${n}` : "");
  const hs = headingSize(s.heading, w, s.layout);
  const h1 = `<h1 class="fit${a(1)}" style="font-size:${hs}px">${esc(s.heading)}</h1>`;
  const body = s.body ? `<p class="body fit${a(2)}">${esc(s.body)}</p>` : "";
  const img = safeUrl(s.image ? o.assets[s.image] : undefined);
  switch (s.layout) {
    case "points":
      return `${h1}<ul class="points">${(s.points ?? []).map((x, i) => `<li class="${a(i + 2).trim()}"><b></b><span>${esc(x)}</span></li>`).join("")}</ul>`;
    case "steps":
      return `${h1}<ol class="steps">${(s.points ?? []).map((x, i) => `<li class="${a(i + 2).trim()}"><b>${i + 1}</b><span>${esc(x)}</span></li>`).join("")}</ol>`;
    case "stat": {
      const v = s.stat?.value ?? "";
      const size = Math.round((v.length <= 4 ? 260 : v.length <= 7 ? 200 : 140) * u);
      return `<div class="stat${a(1)}" style="font-size:${size}px">${esc(v)}</div><div class="statlabel${a(2)}">${esc(s.stat?.label)}</div><h1 class="fit${a(3)}" style="font-size:${Math.round(hs * 0.62)}px">${esc(s.heading)}</h1>${body.replace(` a a2`, ` a a4`)}`;
    }
    case "quote": {
      const qs = Math.round(
        ((s.quote?.text.length ?? 0) <= 90 ? 64 : (s.quote?.text.length ?? 0) <= 160 ? 52 : 44) * u,
      );
      return `<div class="qmark${a(1)}">&ldquo;</div><blockquote class="fit${a(2)}" style="font-size:${qs}px">${esc(s.quote?.text)}</blockquote>${s.quote?.by ? `<div class="by${a(3)}">${esc(s.quote.by)}</div>` : ""}<h1 class="${a(4).trim()}" style="font-size:${Math.round(30 * u)}px;font-weight:700;opacity:.8">${esc(s.heading)}</h1>`;
    }
    case "image":
      return `${h1}${body}<div class="pic${anim ? " fadein" : ""}">${img ? `<img class="${imgClass}" src="${esc(img)}" alt="">` : ""}</div>`;
    case "closing":
      return `${h1}${body}${s.cta ? `<div class="cta${a(3)}">${esc(s.cta)}</div>` : ""}`;
    default:
      return `${h1}${body}${img ? `<div class="pic${anim ? " fadein" : ""}" style="flex:0 0 38%"><img class="${imgClass}" src="${esc(img)}" alt=""></div>` : ""}`;
  }
}

function logoTag(brand: Brand, o: PageOptions): string {
  const u = safeUrl(brand.logo ? o.assets[brand.logo] : undefined);
  return u ? `<img class="logo" src="${esc(u)}" alt="">` : `<span class="brandbar"></span>`;
}

/** One carousel slide as a full HTML page. */
export function slideHtml(spec: CarouselSpec, i: number, brand: Brand, o: PageOptions): string {
  const s = spec.slides[i] as Slide;
  const { width: w, height: h } = parseSize(spec.size);
  const p = palette(spec.style, brand);
  const total = spec.slides.length;
  const last = i === total - 1;
  const img = safeUrl(s.image ? o.assets[s.image] : undefined);
  const count = `<span class="count">${i + 1} / ${total}</span>`;
  const swipe = !last ? `<span class="swipe">Swipe <i>&rarr;</i></span>` : `<span></span>`;
  // A cover or closing slide with a picture puts the text over it.
  if ((s.layout === "cover" || s.layout === "closing") && img) {
    const body = `<div class="page"><div class="full"><img src="${esc(img)}" alt=""></div><div class="shade"></div>
<div class="top" style="position:relative">${logoTag(brand, o)}${count.replace('class="count"', 'class="count" style="color:#fff"')}</div>
<div class="onpic"><h1 class="fit" style="font-size:${headingSize(s.heading, w, s.layout)}px">${esc(s.heading)}</h1>${s.body ? `<p class="body">${esc(s.body)}</p>` : ""}${s.cta ? `<div class="cta">${esc(s.cta)}</div>` : ""}</div></div>`;
    return doc(spec.title, css(p, w, h, o), body);
  }
  const deco = s.layout === "cover" || s.layout === "closing" ? `<div class="deco"></div>` : "";
  const foot =
    s.layout === "cover"
      ? `<div class="foot"><span>${esc(spec.title)}</span>${swipe}</div>`
      : `<div class="foot">${count}${swipe}</div>`;
  const body = `<div class="page">${deco}<div class="top">${logoTag(brand, o)}${s.layout === "cover" ? "" : `<span class="count" style="opacity:.7">${esc(spec.title)}</span>`}</div><div class="main">${inner(s, p, w, o, false)}</div>${foot}</div>`;
  return doc(spec.title, css(p, w, h, o), body);
}

export function carouselPages(spec: CarouselSpec, brand: Brand, o: PageOptions): string[] {
  return spec.slides.map((_, i) => slideHtml(spec, i, brand, o));
}

/** One video scene as a full HTML page with its animations (seconds = the scene's final length). */
export function sceneHtml(spec: VideoSpec, i: number, brand: Brand, o: PageOptions & { seconds?: number }): string {
  const s = spec.scenes[i] as Scene;
  const { width: w, height: h } = parseSize(spec.size);
  const p = palette(spec.style, brand);
  const seconds = o.seconds ?? s.seconds;
  const opts: PageOptions = { ...o, animate: { seconds }, captionSafe: spec.captions };
  const motion = `m-${s.motion ?? (s.image ? "zoom-in" : "still")}`;
  const img = safeUrl(s.image ? opts.assets[s.image] : undefined);
  // A clip scene: the page is a transparent overlay (heading band) composited on the clip by ffmpeg.
  if (s.clip) {
    const band = `<div class="page" style="justify-content:flex-start"><div class="band a a1" style="align-self:flex-start;max-width:100%"><h1 class="fit" style="font-size:${Math.round(headingSize(s.heading, w, "text") * 0.8)}px">${esc(s.heading)}</h1>${s.body ? `<p class="body" style="font-size:${Math.round(32 * (w / 1080))}px">${esc(s.body)}</p>` : ""}</div></div>`;
    return doc(spec.title, css(p, w, h, { ...opts, transparent: true }), band);
  }
  if ((s.layout === "title" || s.layout === "image" || s.layout === "closing") && img && s.layout !== "image") {
    const body = `<div class="page ${motion}"><div class="full"><img class="move" src="${esc(img)}" alt=""></div><div class="shade"></div>
<div class="top" style="position:relative">${logoTag(brand, opts)}<span></span></div>
<div class="onpic"><h1 class="fit a a1" style="font-size:${headingSize(s.heading, w, s.layout)}px">${esc(s.heading)}</h1>${s.body ? `<p class="body a a2">${esc(s.body)}</p>` : ""}</div></div>`;
    return doc(spec.title, css(p, w, h, opts), body);
  }
  if (s.layout === "image" && img) {
    // Full-bleed picture (screenshots, photos) with the heading in a band; pictures that aren't the page's shape
    // are shown whole on a blurred copy of themselves rather than cropped.
    const body = `<div class="page ${motion}" style="padding:0"><div class="full" style="filter:blur(40px) brightness(.6);transform:scale(1.2)"><img src="${esc(img)}" alt=""></div>
<div class="full"><img class="move" src="${esc(img)}" alt="" style="object-fit:contain"></div>
<div class="onpic"><div class="band a a1"><h1 class="fit" style="font-size:${Math.round(headingSize(s.heading, w, "text") * 0.8)}px;color:${p.ink}">${esc(s.heading)}</h1>${s.body ? `<p class="body" style="color:${p.muted}">${esc(s.body)}</p>` : ""}</div></div></div>`;
    return doc(spec.title, css(p, w, h, opts), body);
  }
  const lay = s.layout === "title" ? "cover" : s.layout;
  const deco = s.layout === "title" || s.layout === "closing" ? `<div class="deco"></div>` : "";
  const body = `<div class="page ${motion}">${deco}<div class="top">${logoTag(brand, opts)}<span></span></div><div class="main">${inner({ ...s, layout: lay }, p, w, opts, true, "move")}</div></div>`;
  return doc(spec.title, css(p, w, h, opts), body);
}

/** A whole carousel in one document with a page per slide, for the PDF. */
export function carouselPrintHtml(spec: CarouselSpec, brand: Brand, o: PageOptions): string {
  const { width: w, height: h } = parseSize(spec.size);
  const pages = carouselPages(spec, brand, o).map((d) => {
    const body = /<body>([\s\S]*)<\/body>/.exec(d)?.[1] ?? "";
    return `<section style="width:${w}px;height:${h}px;page-break-after:always;break-after:page;overflow:hidden;position:relative">${body}</section>`;
  });
  const style = /<style>([\s\S]*?)<\/style>/.exec(carouselPages(spec, brand, o)[0] ?? "")?.[1] ?? "";
  return doc(
    spec.title,
    `${style}\n@page{size:${w}px ${h}px;margin:0}html,body{height:auto;overflow:visible}`,
    pages.join(""),
  );
}
