"use client";
import { Pencil } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";
import { useMode, WhereItRuns } from "@/lib/mode-context";
import { isAdmin, ModelsTable, ServiceForm } from "../media/shared";
import { latestItems, MediaCard, SeeAllInLibrary } from "./media-card";
import { OpenModelSamples } from "./samples";

interface Item {
  id: string;
  kind: "image" | "video";
  prompt: string;
  model: string;
  modelName: string;
  size: string;
  status: "running" | "ready" | "failed";
  mime: string | null;
  error: string | null;
  createdAt: string;
  url: string | null;
}
type Tab = "image" | "edit" | "video";
const SIZES = ["16:9", "1:1", "9:16"];

/**
 * Pictures and short clips made on the office's own server (onprem, or Inferazo Cloud when the operator set a
 * service): the gallery, the models and the admin settings. Moved here from the old /media page.
 */
export function OnServerImages() {
  const { mode } = useMode();
  const [d, setD] = useState<any>(null);
  const [me, setMe] = useState<any>(null);
  const [settings, setSettings] = useState<any>(null);
  const [err, setErr] = useState("");
  const [tab, setTab] = useState<Tab>("image");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [size, setSize] = useState("16:9");
  const [n, setN] = useState(4);
  const [sourceId, setSourceId] = useState("");
  const [upload, setUpload] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const [o, m] = await Promise.all([api("/api/media"), api("/api/me")]);
    setD(o);
    setMe(m);
    setItems(o.items);
    if (isAdmin(m)) setSettings(await api("/api/media/settings"));
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  // Poll the items still being made.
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

  const models: { id: string; label: string; name: string }[] =
    (tab === "video" ? d?.video?.models : d?.images?.models) ?? [];
  useEffect(() => {
    if (!models.some((m) => m.id === model)) setModel(models[0]?.id ?? "");
  }, [models, model]);

  async function generate() {
    setErr("");
    setBusy(true);
    try {
      let r: { ids: string[] };
      if (tab === "edit" && upload) {
        const fd = new FormData();
        for (const [k, v] of Object.entries({ kind: "edit", prompt, model, size, n: "1" })) fd.append(k, v);
        fd.append("file", upload);
        r = await api("/api/media", { method: "POST", body: fd });
      } else {
        r = await api("/api/media", {
          method: "POST",
          json: {
            kind: tab,
            prompt,
            model,
            size,
            n: tab === "image" ? n : 1,
            sourceId: tab === "edit" ? sourceId : undefined,
          },
        });
      }
      const fresh = await api(`/api/media/items?ids=${r.ids.join(",")}`);
      setItems((cur) => [...fresh.items, ...cur]);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  async function remove(id: string) {
    setErr("");
    try {
      await api(`/api/media/${id}`, { method: "DELETE" });
      setItems((cur) => cur.filter((i) => i.id !== id));
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const cat = d.catalog;

  const svc = tab === "video" ? d.video : d.images;
  const readyPictures = items.filter((i) => i.kind === "image" && i.status === "ready");
  const installed = [...(d.images?.models ?? []), ...(d.video?.models ?? [])].map((m: any) => m.id);

  return (
    <>
      {mode === "onprem" ? (
        <WhereItRuns work="images" />
      ) : (
        <p className="note">Made by Inferazo's own hosted picture and video service, with open models.</p>
      )}
      {err && <p className="err">{err}</p>}
      <div className="steps" role="tablist">
        {(
          [
            ["image", "Picture"],
            ["edit", "Edit a picture"],
            ["video", "Short video"],
          ] as [Tab, string][]
        ).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      {!svc?.configured ? (
        <div className="card">
          <p>No {tab === "video" ? "video" : "picture"} service is set up on this server yet.</p>
          <p className="note">
            {isAdmin(me)
              ? "Point it at the office's ComfyUI or an OpenAI-compatible images service below."
              : "Ask an admin to set one up."}
          </p>
        </div>
      ) : svc.error ? (
        <p className="err">The service did not answer: {svc.error}</p>
      ) : tab === "edit" && !svc.editing ? (
        <div className="card">
          <p>
            This picture service does not do edits. An OpenAI-compatible images service with edits, or a ComfyUI edit
            workflow, can.
          </p>
        </div>
      ) : (
        <div className="card">
          {tab === "edit" && (
            <>
              <span className="lbl">Picture to edit</span>
              <div className="opts">
                {readyPictures.slice(0, 12).map((i) => (
                  <button
                    key={i.id}
                    type="button"
                    className="opt"
                    aria-pressed={sourceId === i.id && !upload}
                    onClick={() => {
                      setSourceId(i.id);
                      setUpload(null);
                    }}
                  >
                    {i.prompt.slice(0, 30)}
                  </button>
                ))}
              </div>
              <label htmlFor="edit-upload">Or upload one (PNG, JPEG or WebP, up to 10 MB)</label>
              <input
                id="edit-upload"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(e) => setUpload(e.target.files?.[0] ?? null)}
              />
            </>
          )}
          <label htmlFor="media-prompt">{tab === "edit" ? "What to change" : "Describe it"}</label>
          <textarea
            id="media-prompt"
            name="prompt"
            rows={3}
            value={prompt}
            maxLength={2000}
            placeholder="Bright reception area of a small law office, plants, wooden desk, morning light, no people"
            onChange={(e) => setPrompt(e.target.value)}
          />
          <span className="lbl">Model</span>
          <div className="opts">
            {models.length === 0 && (
              <span className="note">None of our offered models is installed on the service.</span>
            )}
            {models.map((m) => (
              <button
                key={m.id}
                type="button"
                className="opt"
                aria-pressed={model === m.id}
                onClick={() => setModel(m.id)}
              >
                {m.label} <span className="note">({m.name})</span>
              </button>
            ))}
          </div>
          <span className="lbl">Size</span>
          <div className="opts">
            {SIZES.map((s) => (
              <button key={s} type="button" className="opt" aria-pressed={size === s} onClick={() => setSize(s)}>
                {s}
              </button>
            ))}
          </div>
          {tab === "image" && (
            <>
              <span className="lbl">How many</span>
              <div className="opts">
                {[1, 2, 3, 4].map((x) => (
                  <button key={x} type="button" className="opt" aria-pressed={n === x} onClick={() => setN(x)}>
                    {x}
                  </button>
                ))}
              </div>
            </>
          )}
          <div className="row" style={{ marginTop: 14 }}>
            <button
              type="button"
              className="btn"
              disabled={busy || !prompt.trim() || !model || (tab === "edit" && !sourceId && !upload)}
              onClick={generate}
            >
              {busy
                ? "Starting…"
                : tab === "video"
                  ? "Make a 5-second clip"
                  : tab === "edit"
                    ? "Edit"
                    : `Generate ${n}`}
            </button>
            <span className="note">
              {tab === "video"
                ? "Clips take about an hour on a P40-class card, minutes on newer GPUs."
                : "Pictures take 24–70 s each on a P40-class card."}
            </span>
          </div>
          {!d.realPeople && (
            <p className="note" style={{ marginTop: 8 }}>
              Pictures of named real people are off for this workspace{isAdmin(me) ? " (switch below)" : ""}.
            </p>
          )}
        </div>
      )}

      <h3>Gallery</h3>
      {items.length === 0 ? (
        <p className="note">Nothing made yet.</p>
      ) : (
        <>
          <div className="gallery">
            {latestItems(items).map((i) => (
              <MediaCard
                key={i.id}
                item={i}
                onUseAgain={(text) => {
                  setPrompt(text);
                  setTab(i.kind === "video" ? "video" : "image");
                }}
                onDelete={() => remove(i.id)}
                extra={
                  i.kind === "image" && i.status === "ready" && d.images?.editing ? (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="Edit"
                      title="Edit this picture"
                      onClick={() => {
                        setTab("edit");
                        setSourceId(i.id);
                        setUpload(null);
                      }}
                    >
                      <Pencil size={16} aria-hidden />
                    </button>
                  ) : null
                }
              />
            ))}
          </div>
          <SeeAllInLibrary />
        </>
      )}

      <OpenModelSamples
        onPick={(x) => {
          setPrompt(x.prompt);
          setTab(x.video ? "video" : "image");
        }}
      />

      <h3>Models on this server</h3>
      <ModelsTable offered={cat.offered} notOffered={cat.notOffered} installed={installed} />

      {isAdmin(me) && settings && (
        <>
          <h3>Settings (admins)</h3>
          {settings.editable ? (
            <>
              <ServiceForm
                title="Picture service"
                hint="ComfyUI (run unmodified as its own service) or any OpenAI-compatible images API, such as a diffusers server."
                kinds={[
                  { value: "comfyui", label: "ComfyUI" },
                  { value: "openai", label: "OpenAI-compatible images API" },
                ]}
                current={settings.images}
                save={async (v) => {
                  setSettings(await api("/api/media/settings", { method: "PUT", json: { images: v } }));
                  await load();
                }}
                test={() => api("/api/media/settings/test", { method: "POST", json: { area: "images" } })}
              />
              <ServiceForm
                title="Video service"
                hint="ComfyUI with the Wan 2.2 workflow, or a service with Inferazo's video endpoint (POST /videos/generations)."
                kinds={[
                  { value: "comfyui", label: "ComfyUI" },
                  { value: "openai", label: "OpenAI-style video endpoint" },
                ]}
                current={settings.video}
                save={async (v) => {
                  setSettings(await api("/api/media/settings", { method: "PUT", json: { video: v } }));
                  await load();
                }}
                test={() => api("/api/media/settings/test", { method: "POST", json: { area: "video" } })}
              />
            </>
          ) : (
            <p className="note">app.inferazo.com uses Inferazo's own media service.</p>
          )}
          <div className="card">
            <label className="check">
              <input
                type="checkbox"
                checked={settings.realPeople}
                onChange={async (e) => {
                  try {
                    setSettings(
                      await api("/api/media/settings", { method: "PUT", json: { realPeople: e.target.checked } }),
                    );
                    await load();
                  } catch (x) {
                    setErr((x as Error).message);
                  }
                }}
              />{" "}
              Allow pictures of named real people
            </label>
            <p className="note">
              Off by default. The check catches prompts that name a person; it is a guard, not a guarantee.
            </p>
          </div>
        </>
      )}
    </>
  );
}
