"use client";
import { Copy, Download, RotateCcw, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

/** A picture or clip as the Images tab and the Library show it. */
export interface MediaCardItem {
  id: string;
  kind: "image" | "video";
  prompt: string;
  modelName: string;
  size: string | null;
  status: "running" | "ready" | "failed" | string;
  error: string | null;
  createdAt: string;
  url: string | null;
}

/** "Z-Image · 16:9 · 10:43" (today) or "Z-Image · 16:9 · 12 Dec": the muted line under a card's prompt. */
export function mediaMeta(i: Pick<MediaCardItem, "modelName" | "size" | "createdAt">, now = new Date()): string {
  const d = new Date(i.createdAt);
  const today = d.toDateString() === now.toDateString();
  const when = Number.isNaN(d.getTime())
    ? ""
    : today
      ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
      : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return [shortModel(i.modelName), i.size, when].filter(Boolean).join(" · ");
}

/** "Z-Image-Turbo" -> "Z-Image", "FLUX.2 klein 4B" stays: the family name is enough on a card. */
export function shortModel(name: string): string {
  return name.replace(/-Turbo$/i, "").trim();
}

/** The newest pictures for the Images tab; the rest are in the Library. */
export const IMAGES_TAB_LATEST = 6;
export function latestItems<T extends { createdAt: string }>(items: T[], n = IMAGES_TAB_LATEST): T[] {
  return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, n);
}

/**
 * One result: the picture or clip, its prompt (two lines; the whole prompt on hover via title, or opened), one muted
 * meta line, and icon actions (Download, Copy prompt, Use again, Delete) shown on hover/focus and always on touch.
 * No per-card trial or retention text: that is said once at the top of the tab (AboutTrialPictures).
 */
export function MediaCard(p: {
  item: MediaCardItem;
  onUseAgain?: (prompt: string) => void;
  onDelete?: () => void;
  extra?: React.ReactNode;
}) {
  const i = p.item;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <figure className="mcard">
      {i.status === "ready" && i.url ? (
        i.kind === "video" ? (
          // biome-ignore lint/a11y/useMediaCaption: generated clips have no speech
          <video src={i.url} controls playsInline preload="metadata" />
        ) : (
          // biome-ignore lint/performance/noImgElement: tenant files behind auth, not static assets
          <img src={i.url} alt={i.prompt} />
        )
      ) : i.status === "running" ? (
        <div className="screen" style={{ aspectRatio: (i.size ?? "16:9").replace(":", "/") }}>
          {i.kind === "video" ? "Making the clip (a few minutes)…" : "Making…"}
        </div>
      ) : (
        <div className="screen" style={{ aspectRatio: (i.size ?? "16:9").replace(":", "/") }}>
          <span className="rd">{i.error ?? "Failed"}</span>
        </div>
      )}
      <figcaption>
        <button
          type="button"
          className={`mc-prompt ${open ? "open" : ""}`}
          title={i.prompt}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {i.prompt}
        </button>
        <div className="mc-foot">
          <span className="mc-meta">{mediaMeta(i)}</span>
          <span className="mc-actions">
            {i.url && (
              <a className="icon-btn" href={`${i.url}?download=1`} aria-label="Download" title="Download">
                <Download size={16} aria-hidden />
              </a>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label={copied ? "Prompt copied" : "Copy prompt"}
              title={copied ? "Copied" : "Copy prompt"}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(i.prompt);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                } catch {}
              }}
            >
              <Copy size={16} aria-hidden />
            </button>
            {p.onUseAgain && (
              <button
                type="button"
                className="icon-btn"
                aria-label="Use again"
                title="Use this prompt again"
                onClick={() => p.onUseAgain?.(i.prompt)}
              >
                <RotateCcw size={16} aria-hidden />
              </button>
            )}
            {p.extra}
            {p.onDelete && i.status !== "running" && (
              <button type="button" className="icon-btn" aria-label="Delete" title="Delete" onClick={p.onDelete}>
                <Trash2 size={16} aria-hidden />
              </button>
            )}
          </span>
        </div>
      </figcaption>
    </figure>
  );
}

/** The one place the tab says how trial pictures are made and kept (kie.ai's retention), instead of on every card. */
export function AboutTrialPictures(p: { labels: (string | null | undefined)[]; warning?: string }) {
  const labels = [...new Set(p.labels.filter((x): x is string => !!x))];
  if (!labels.length && !p.warning) return null;
  return (
    <details className="about-trial">
      <summary>About these pictures</summary>
      {p.warning && <p className="note am">{p.warning}</p>}
      {labels.map((l) => (
        <p key={l} className="note">
          {l}
        </p>
      ))}
    </details>
  );
}

/** Under the Images tab's latest few: the way to everything else. */
export function SeeAllInLibrary() {
  return (
    <p className="note">
      <Link href="/ask/library?type=image">See all in Library</Link>
    </p>
  );
}
