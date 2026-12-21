"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";
import { useMode } from "@/lib/mode-context";
import { ModelsTable } from "../media/shared";
import { OnYourServer } from "../on-your-server";
import { OnServerImages } from "./images-server";
import { AboutTrialPictures, latestItems, MediaCard, SeeAllInLibrary } from "./media-card";
import { OpenModelSamples } from "./samples";

interface Item {
  id: string;
  kind: "image" | "video";
  prompt: string;
  model: string;
  modelName: string;
  label: string | null;
  size: string;
  status: "running" | "ready" | "failed";
  mime: string | null;
  error: string | null;
  createdAt: string;
  url: string | null;
}

/** Images tab of Ask (/ask/images): pictures and short clips. */
export function ImagesTab() {
  const { mode } = useMode();
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => setD(await api("/api/media")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  if (!d) return <p className="note">{err || "Loading…"}</p>;
  if (d.runsHere) return <OnServerImages />;
  if (d.trial) return <TrialImages d={d} />;
  return (
    <>
      <OnYourServer
        what="Describe a picture or a 5-second clip, pick a model, and the server's GPU makes it; the gallery keeps the workspace's pictures."
        why={mode === "saas" ? "Pictures aren't switched on on Inferazo Cloud." : "No picture service is set up yet."}
      />
      <OpenModelSamples />
      <h3>Models on an install</h3>
      <ModelsTable offered={d.catalog.offered} notOffered={d.catalog.notOffered} />
    </>
  );
}

const SIZES = ["16:9", "1:1", "9:16"];

function TrialImages({ d }: { d: any }) {
  const t = d.trial;
  const [kind, setKind] = useState<"image" | "video">("image");
  const [prompt, setPrompt] = useState("");
  const [size, setSize] = useState("16:9");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [items, setItems] = useState<Item[]>(d.items);
  const [used, setUsed] = useState<{ images: number; videos: number }>(t.used);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const running = items.filter((i) => i.status === "running").map((i) => i.id);
    if (timer.current) clearTimeout(timer.current);
    if (!running.length) return;
    timer.current = setTimeout(async () => {
      try {
        const r = await api(`/api/media/items?ids=${running.join(",")}`);
        const byId = new Map((r.items as Item[]).map((i) => [i.id, i]));
        setItems((cur) => cur.map((i) => byId.get(i.id) ?? i));
      } catch {}
    }, 3000);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [items]);

  async function make() {
    setErr("");
    setBusy(true);
    try {
      const r = await api("/api/media", { method: "POST", json: { kind, prompt, size } });
      const fresh = await api(`/api/media/items?ids=${r.ids.join(",")}`);
      setItems((cur) => [...fresh.items, ...cur]);
      setUsed((u) => (kind === "video" ? { ...u, videos: u.videos + 1 } : { ...u, images: u.images + 1 }));
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  const m = kind === "video" ? t.video : t.image;
  const max = kind === "video" ? t.limits.videosPerDay : t.limits.imagesPerDay;
  const left = Math.max(0, max - (kind === "video" ? used.videos : used.images));
  return (
    <>
      <AboutTrialPictures warning={t.warning} labels={[t.image.label, t.video.label, ...items.map((i) => i.label)]} />
      <div className="steps" role="tablist" aria-label="Picture or clip">
        {(
          [
            ["image", "Picture"],
            ["video", "Short video"],
          ] as const
        ).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={kind === k} onClick={() => setKind(k)}>
            {l}
          </button>
        ))}
      </div>
      <div className="card">
        <label htmlFor="trial-prompt">Describe it</label>
        <textarea
          id="trial-prompt"
          name="prompt"
          rows={3}
          maxLength={2000}
          value={prompt}
          placeholder={
            kind === "video"
              ? "Steam rising from a cup of tea on a wooden desk by a window, morning light, slow push in"
              : "Bright reception area of a small office, plants, wooden desk, morning light, no people"
          }
          onChange={(e) => setPrompt(e.target.value)}
        />
        <span className="lbl">Size</span>
        <div className="opts">
          {SIZES.map((s) => (
            <button key={s} type="button" className="opt" aria-pressed={size === s} onClick={() => setSize(s)}>
              {s}
            </button>
          ))}
        </div>
        <div className="row" style={{ marginTop: 14, flexWrap: "wrap" }}>
          <button type="button" className="btn" disabled={busy || !prompt.trim() || left === 0} onClick={make}>
            {busy ? "Starting…" : kind === "video" ? `Make a ${t.limits.videoSeconds}-second clip` : "Make a picture"}
          </button>
          <span className="note">
            {left} of {max} left today · about ${m.estimateUsd.toFixed(2)} of the trial's budget each ·{" "}
            {kind === "video" ? "takes a few minutes" : "takes a few seconds"}
          </span>
        </div>
        {err && <p className="err">{err}</p>}
      </div>

      <h3>Made in this workspace</h3>
      {items.length === 0 ? (
        <p className="note">Nothing made yet. Describe a picture above and press Make a picture.</p>
      ) : (
        <>
          <div className="gallery">
            {latestItems(items).map((i) => (
              <MediaCard
                key={i.id}
                item={i}
                onUseAgain={(text) => {
                  setPrompt(text);
                  setKind(i.kind);
                }}
                onDelete={async () => {
                  try {
                    await api(`/api/media/${i.id}`, { method: "DELETE" });
                    setItems((cur) => cur.filter((x) => x.id !== i.id));
                  } catch (e) {
                    setErr((e as Error).message);
                  }
                }}
              />
            ))}
          </div>
          <SeeAllInLibrary />
        </>
      )}
      <OpenModelSamples
        onPick={(x) => {
          setPrompt(x.prompt);
          setKind(x.video ? "video" : "image");
        }}
      />
      <h3>Models on an install</h3>
      <ModelsTable offered={d.catalog.offered} notOffered={d.catalog.notOffered} />
    </>
  );
}
