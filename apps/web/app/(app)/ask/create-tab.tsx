"use client";
import { ArrowLeft, Download, Link2, Paperclip, RotateCcw, Trash2, Upload, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { cancelUpload, chunkedUpload, type UploadError } from "@/lib/chunked-upload";
import { api, fmtDate, plural, usd } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

/** GET /api/create (lib/server/create/service.ts createOverview). */
interface Tpl {
  id: string;
  kind: "carousel" | "video" | "clips" | "captions";
  name: string;
  description: string;
  needs: "nothing" | "images" | "video";
  takesDocuments: boolean;
  defaults: Record<string, any>;
  sizes: { id: string; label: string }[];
  preview: string | null;
  pack: string | null;
}
interface Overview {
  runsHere: boolean;
  mode: "saas" | "onprem";
  admin: boolean;
  privacy: string;
  templates: Tpl[];
  brand: { colors: [string, string]; font: string; logoAssetId: string | null; logoUrl: string | null };
  fonts: string[];
  styles: string[];
  limits: {
    concurrency: number;
    maxConcurrency: number;
    perDay: number;
    usedToday: number;
    uploadMb: number;
    narration: boolean;
    pictures: boolean;
  };
  narration: { voices: { id: string; name: string }[] } | null;
  pictures: boolean;
  items: Item[];
}
interface Item {
  id: string;
  title: string;
  kind: Tpl["kind"];
  template: string;
  createdAt: string;
  updatedAt: string;
  versions: number;
  currentVersion: number;
  status: Status;
  stage: string | null;
  cover: string | null;
  costUsd: number;
  shared: boolean;
}
type Status = "queued" | "drafting" | "rendering" | "ready" | "failed";
interface VFile {
  name: string;
  mime: string;
  bytes: number;
  role: string;
  width: number | null;
  height: number | null;
  seconds: number | null;
  title: string | null;
  url: string;
}
interface Version {
  n: number;
  ask: string;
  status: Status;
  stage: string | null;
  error: string | null;
  costUsd: number;
  tookS: number | null;
  model: string | null;
  createdAt: string;
  files: VFile[];
}
interface Detail {
  id: string;
  title: string;
  kind: Tpl["kind"];
  template: string;
  inputs: { id: string; kind: string; name: string; source: string }[];
  currentVersion: number;
  share: string | null;
  canChange: boolean;
  versions: Version[];
}
interface Attached {
  source: "asset" | "document";
  id: string;
  kind: "image" | "video" | "audio" | "text";
  name: string;
}

const STYLE_LABEL: Record<string, string> = { bold: "Bold", clean: "Clean", editorial: "Editorial" };
const busy = (s: Status) => s === "queued" || s === "drafting" || s === "rendering";
const mb = (b: number) =>
  b > 1_000_000 ? `${(b / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1000))} kB`;

/** Ask → Create (/ask/create): carousels and short videos from a sentence, your files and the workspace brand. */
export function CreateTab(p: { open?: string; template?: string; fromChat?: boolean }) {
  const [d, setD] = useState<Overview | null>(null);
  const [err, setErr] = useState("");
  const [pick, setPick] = useState<Tpl | null>(null);
  const [open, setOpen] = useState<string | null>(p.open ?? null);
  const [brandOpen, setBrandOpen] = useState(false);

  const [prefill, setPrefill] = useState("");
  const load = useCallback(async () => setD(await api<Overview>("/api/create")), []);
  // "Make a carousel from this" in Ask chat: that template, with the answer as the material.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the overview first arrives
  useEffect(() => {
    if (!d || !p.template || pick || open) return;
    const t = d.templates.find((x) => x.id === p.template);
    if (!t) return;
    if (p.fromChat) {
      try {
        const text = sessionStorage.getItem("iz-create-from-chat");
        sessionStorage.removeItem("iz-create-from-chat");
        if (text) setPrefill(`Make this from the answer below.\n\n${text}`);
      } catch {}
    }
    setPick(t);
  }, [d]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  // Refresh the list while something is being made.
  useEffect(() => {
    if (!d?.items.some((i) => busy(i.status)) || open) return;
    const t = setInterval(() => load().catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [d, open, load]);

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  if (!d.runsHere)
    return (
      <div className="card">
        <h2>Create</h2>
        <p className="note">
          {d.mode === "saas"
            ? "Making carousels and videos is not switched on on Inferazo Cloud."
            : "Making carousels and videos is not set up on this server yet. Your administrator turns it on during installation (see the Create section of the install guide)."}
        </p>
      </div>
    );
  if (open)
    return (
      <CreationView
        id={open}
        overview={d}
        onBack={() => {
          setOpen(null);
          load().catch(() => {});
        }}
      />
    );
  if (pick)
    return (
      <NewCreation
        tpl={pick}
        overview={d}
        prefill={prefill}
        onCancel={() => setPick(null)}
        onStarted={(id) => {
          setPick(null);
          setOpen(id);
        }}
      />
    );
  return (
    <>
      <p className="note">{d.privacy}</p>
      {d.limits.perDay > 0 && (
        <p className="note">
          Trial: {d.limits.usedToday} of {d.limits.perDay} drafts and changes used today.
        </p>
      )}
      <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline" }}>
        <h2 style={{ margin: "8px 0" }}>What do you want to make?</h2>
        <button type="button" className="btn g small" onClick={() => setBrandOpen((v) => !v)}>
          <span className="swatch" style={{ background: d.brand.colors[0] }} />
          <span className="swatch" style={{ background: d.brand.colors[1] }} /> Brand
        </button>
      </div>
      {brandOpen && <BrandForm d={d} onSaved={() => load().catch(() => {})} />}
      <div className="tplgrid" data-testid="create-templates">
        {d.templates.map((t) => (
          <button key={t.id} type="button" className="tplcard" onClick={() => setPick(t)}>
            <TplPreview t={t} />
            <strong>{t.name}</strong>
            <span className="note">{t.description}</span>
            {t.pack && <span className="pill">From a pack</span>}
          </button>
        ))}
      </div>
      {d.items.length > 0 && (
        <>
          <h2>Made here</h2>
          <div className="gallery" data-testid="create-items">
            {d.items.map((i) => (
              <button key={i.id} type="button" className="tplcard" onClick={() => setOpen(i.id)}>
                <div className="tplthumb">
                  {i.cover ? (
                    // biome-ignore lint/performance/noImgElement: tenant files behind auth
                    <img src={i.cover} alt="" />
                  ) : (
                    <span className="note">{i.status === "failed" ? "Didn't work" : (i.stage ?? "Waiting…")}</span>
                  )}
                </div>
                <strong>{i.title}</strong>
                <span className="mc-meta">
                  {[plural(i.versions, "version"), fmtDate(i.updatedAt), i.shared ? "shared" : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </button>
            ))}
          </div>
          <p className="note">
            Everything made here is also in the <Link href="/ask/library?type=creation">Library</Link>.
          </p>
        </>
      )}
      {err && <p className="err">{err}</p>}
    </>
  );
}

/** The card's preview: the template's sample in the workspace brand, drawn in a sandboxed frame and scaled down. */
function TplPreview(p: { t: Tpl }) {
  const size = p.t.defaults.size as string | undefined;
  const [w, h] = (size ?? "1080x1080").split("x").map(Number) as [number, number];
  const box = 220;
  const scale = box / Math.max(w, h);
  return (
    <div className="tplthumb" style={{ height: box }} aria-hidden>
      {p.t.preview ? (
        <iframe
          title={`${p.t.name} preview`}
          tabIndex={-1}
          sandbox=""
          srcDoc={p.t.preview}
          style={{
            width: w,
            height: h,
            transform: `scale(${scale})`,
            transformOrigin: "top left",
            border: 0,
            pointerEvents: "none",
            position: "absolute",
            left: (box - w * scale) / 2,
            top: 0,
          }}
        />
      ) : (
        <span className="note">
          {p.t.kind === "clips" ? "Your recording, cut into short clips" : "Your video, with captions"}
        </span>
      )}
    </div>
  );
}

function NewCreation(p: {
  tpl: Tpl;
  overview: Overview;
  prefill?: string;
  onCancel: () => void;
  onStarted: (id: string) => void;
}) {
  const t = p.tpl;
  const d = p.overview;
  const [request, setRequest] = useState(p.prefill ?? "");
  const [size, setSize] = useState<string>(t.defaults.size ?? t.sizes[0]?.id ?? "");
  const [style, setStyle] = useState<string>(t.defaults.style ?? "bold");
  const [platform, setPlatform] = useState<string>(t.defaults.platform ?? "linkedin");
  const [captions, setCaptions] = useState<boolean>(t.defaults.captions ?? true);
  const [narration, setNarration] = useState<boolean>(!!d.narration && (t.defaults.narration ?? false));
  const [voice, setVoice] = useState<string>(d.narration?.voices[0]?.id ?? "");
  const [sound, setSound] = useState<string>("");
  const [att, setAtt] = useState<Attached[]>([]);
  const [docs, setDocs] = useState<{ id: string; filename: string }[] | null>(null);
  const [up, setUp] = useState<{
    name: string;
    sent: number;
    total: number;
    id?: string;
    ctrl: AbortController;
  } | null>(null);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (t.takesDocuments)
      api<{ documents: { id: string; filename: string; status: string }[] }>("/api/documents")
        .then((r) => setDocs(r.documents.filter((x) => x.status === "ready")))
        .catch(() => setDocs([]));
  }, [t.takesDocuments]);

  async function addFiles(files: FileList | null) {
    if (!files) return;
    setErr("");
    for (const f of Array.from(files)) {
      if (f.size > d.limits.uploadMb * 1024 * 1024) {
        setErr(`${f.name} is over ${d.limits.uploadMb} MB`);
        continue;
      }
      const s = { name: f.name, sent: 0, total: f.size, ctrl: new AbortController() } as NonNullable<typeof up>;
      setUp(s);
      try {
        const r = await chunkedUpload<{ asset: { id: string; kind: Attached["kind"]; name: string } }>({
          kind: "create",
          file: f,
          signal: s.ctrl.signal,
          onSession: (id) => {
            s.id = id;
          },
          onProgress: (sent, total) => setUp((cur) => (cur ? { ...cur, sent, total } : cur)),
        });
        setAtt((a) => [...a, { source: "asset", id: r.asset.id, kind: r.asset.kind, name: r.asset.name }]);
      } catch (x) {
        const ue = x as UploadError;
        if (ue.code !== "cancelled") setErr(ue.message);
        if (s.id) cancelUpload(s.id).catch(() => {});
      } finally {
        setUp(null);
      }
    }
  }

  async function start() {
    setErr("");
    setSending(true);
    try {
      const r = await api<{ id: string }>("/api/create", {
        method: "POST",
        json: {
          template: t.id,
          request,
          size,
          style,
          ...(t.kind === "carousel" ? { platform } : {}),
          ...(t.kind === "video" || t.kind === "clips" ? { captions } : {}),
          ...(t.kind === "video" ? { narration, voice: narration ? voice : undefined } : {}),
          ...(t.kind === "video" && sound ? { sound: `in${att.findIndex((a) => a.id === sound) + 1}` } : {}),
          inputs: att.map((a) => ({ source: a.source, id: a.id })),
        },
      });
      p.onStarted(r.id);
    } catch (e) {
      setErr((e as Error).message);
      setSending(false);
    }
  }

  const accept =
    t.needs === "video"
      ? "video/mp4,video/quicktime,video/webm"
      : t.kind === "video"
        ? "image/*,audio/*,video/*"
        : "image/*";
  const needsMissing =
    (t.needs === "images" && !att.some((a) => a.kind === "image")) ||
    (t.needs === "video" && !att.some((a) => a.kind === "video"));
  return (
    <div className="card" data-testid="create-new">
      <button type="button" className="btn g small" onClick={p.onCancel}>
        <ArrowLeft size={14} aria-hidden /> All templates
      </button>
      <h2>{t.name}</h2>
      <p className="note">{t.description}</p>
      {t.kind !== "captions" && (
        <>
          <label htmlFor="cr-req">What should it say or show?</label>
          <textarea
            id="cr-req"
            rows={4}
            maxLength={4000}
            value={request}
            onChange={(e) => setRequest(e.target.value)}
            placeholder={
              t.kind === "carousel"
                ? "e.g. 7 slides for LinkedIn on what we learned from last quarter's report, for small business owners"
                : t.kind === "clips"
                  ? "e.g. the three most useful tips, each under 45 seconds"
                  : "e.g. a 30-second walkthrough of the new booking page for existing customers"
            }
          />
        </>
      )}
      {t.sizes.length > 1 && (
        <fieldset className="opts" aria-label="Size" style={{ border: 0, padding: 0, margin: "8px 0" }}>
          {t.sizes.map((s) => (
            <button key={s.id} type="button" className="opt" aria-pressed={size === s.id} onClick={() => setSize(s.id)}>
              {s.label}
            </button>
          ))}
        </fieldset>
      )}
      {t.kind === "carousel" && (
        <fieldset className="opts" aria-label="Where it goes" style={{ border: 0, padding: 0, margin: "8px 0" }}>
          {[
            ["linkedin", "LinkedIn (with a PDF)"],
            ["instagram", "Instagram"],
            ["x", "X"],
          ].map(([k, l]) => (
            <button
              key={k}
              type="button"
              className="opt"
              aria-pressed={platform === k}
              onClick={() => setPlatform(k as string)}
            >
              {l}
            </button>
          ))}
        </fieldset>
      )}
      <fieldset className="opts" aria-label="Style" style={{ border: 0, padding: 0, margin: "8px 0" }}>
        {(t.kind === "captions" ? ["bold", "clean", "boxed"] : d.styles).map((s) => (
          <button key={s} type="button" className="opt" aria-pressed={style === s} onClick={() => setStyle(s)}>
            {STYLE_LABEL[s] ?? "Boxed"}
          </button>
        ))}
      </fieldset>
      {(t.kind === "video" || t.kind === "clips") && (
        <label className="row">
          <input type="checkbox" checked={captions} onChange={(e) => setCaptions(e.target.checked)} /> Captions
        </label>
      )}
      {t.kind === "video" &&
        (d.narration ? (
          <div className="row" style={{ flexWrap: "wrap" }}>
            <label className="row">
              <input type="checkbox" checked={narration} onChange={(e) => setNarration(e.target.checked)} /> A voice
              reads it
            </label>
            {narration && (
              <select aria-label="Voice" value={voice} onChange={(e) => setVoice(e.target.value)}>
                {d.narration.voices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        ) : (
          <p className="note">Narration isn't available on this server; the video has text and an optional sound.</p>
        ))}
      <h3>Files</h3>
      <p className="note">
        {t.needs === "images"
          ? "Add the screenshots or photos to use (in the order you want them)."
          : t.needs === "video"
            ? "Add the recording (MP4, MOV or WebM)."
            : "Optional: pictures to use, or a document for the facts."}
        {t.kind === "video" ? " A sound file you add can play under the video." : ""}
        {d.pictures && (t.kind === "carousel" || t.kind === "video")
          ? " Without pictures, it may make up to 3 (labelled as made)."
          : ""}
      </p>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <label className="btn g small">
          <Upload size={14} aria-hidden /> Add files
          <input
            type="file"
            multiple={t.needs !== "video"}
            accept={accept}
            hidden
            disabled={!!up}
            onChange={(e) => {
              void addFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </label>
        {t.takesDocuments && docs && docs.length > 0 && (
          <select
            aria-label="Add a workspace document"
            value=""
            onChange={(e) => {
              const doc = docs.find((x) => x.id === e.target.value);
              if (doc && !att.some((a) => a.id === doc.id))
                setAtt((a) => [...a, { source: "document", id: doc.id, kind: "text", name: doc.filename }]);
            }}
          >
            <option value="">Add a workspace document…</option>
            {docs.map((x) => (
              <option key={x.id} value={x.id}>
                {x.filename}
              </option>
            ))}
          </select>
        )}
      </div>
      {up && (
        <p className="note">
          Uploading {up.name}: {Math.round((100 * up.sent) / Math.max(1, up.total))}%{" "}
          <button type="button" className="btn g small" onClick={() => up.ctrl.abort()}>
            Cancel
          </button>
        </p>
      )}
      {att.length > 0 && (
        <ul className="attlist">
          {att.map((a) => (
            <li key={a.id}>
              <Paperclip size={14} aria-hidden /> {a.name}{" "}
              <span className="note">({a.kind === "text" ? "document" : a.kind === "audio" ? "sound" : a.kind})</span>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove ${a.name}`}
                onClick={() => {
                  setAtt((x) => x.filter((y) => y.id !== a.id));
                  if (sound === a.id) setSound("");
                }}
              >
                <X size={14} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      {t.kind === "video" && att.some((a) => a.kind === "audio") && (
        <label>
          Sound under the video{" "}
          <select value={sound} onChange={(e) => setSound(e.target.value)}>
            <option value="">No sound</option>
            {att
              .filter((a) => a.kind === "audio")
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </select>
        </label>
      )}
      {err && <p className="err">{err}</p>}
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn"
          disabled={sending || !!up || needsMissing || (t.kind !== "captions" && !request.trim())}
          onClick={start}
        >
          {sending ? "Starting…" : "Make a draft"}
        </button>
        <span className="note">It takes a minute or two. You can leave this page.</span>
      </div>
    </div>
  );
}

function CreationView(p: { id: string; overview: Overview; onBack: () => void }) {
  const [c, setC] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const [ask, setAsk] = useState("");
  const [shown, setShown] = useState<number | null>(null);
  const [working, setWorking] = useState(false);
  const load = useCallback(async () => setC(await api<Detail>(`/api/create/${p.id}`)), [p.id]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  const pending = c?.versions.find((v) => busy(v.status));
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => load().catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [pending, load]);

  if (!c) return <p className="note">{err || "Loading…"}</p>;
  const latest = c.versions[0];
  const v =
    c.versions.find((x) => x.n === (shown ?? c.currentVersion)) ??
    c.versions.find((x) => x.status === "ready") ??
    latest;

  async function act(f: () => Promise<unknown>) {
    setErr("");
    setWorking(true);
    try {
      await f();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setWorking(false);
    }
  }
  const pdf = v?.files.find((f) => f.mime === "application/pdf");
  const slides = v?.files.filter((f) => f.role === "slide") ?? [];
  const videos = v?.files.filter((f) => f.role === "video" || f.role === "clip") ?? [];
  return (
    <div data-testid="create-view">
      <button type="button" className="btn g small" onClick={p.onBack}>
        <ArrowLeft size={14} aria-hidden /> Create
      </button>
      <h2>{c.title}</h2>
      {pending && (
        <p className="note" role="status">
          {pending.n > 1 ? `Making version ${pending.n}: ` : ""}
          {pending.stage ?? "Waiting for a free slot"}…
        </p>
      )}
      {latest?.status === "failed" && <p className="err">{latest.error ?? "That didn't work."}</p>}
      {v && v.status === "ready" && (
        <>
          {slides.length > 0 && (
            <div className="slidegrid">
              {slides.map((f) => (
                <a key={f.name} href={f.url} target="_blank" rel="noreferrer">
                  {/* biome-ignore lint/performance/noImgElement: tenant files behind auth */}
                  <img src={f.url} alt={f.title ?? f.name} />
                </a>
              ))}
            </div>
          )}
          {videos.map((f) => (
            <figure key={f.name} className="vidfig">
              {/* biome-ignore lint/a11y/useMediaCaption: captions are burned in */}
              <video src={f.url} controls playsInline preload="metadata" style={{ maxHeight: 560, maxWidth: "100%" }} />
              <figcaption className="note">
                {[f.title, f.seconds ? `${Math.round(f.seconds)} s` : null, mb(f.bytes)].filter(Boolean).join(" · ")}{" "}
                <a href={`${f.url}?download=1`}>Download</a>
              </figcaption>
            </figure>
          ))}
          <div className="row" style={{ flexWrap: "wrap", margin: "8px 0" }}>
            {pdf && (
              <a className="btn g small" href={`${pdf.url}?download=1`}>
                <Download size={14} aria-hidden /> PDF for LinkedIn
              </a>
            )}
            {slides.length > 0 && (
              <span className="note">
                {plural(slides.length, "slide")} · {slides[0]?.width}×{slides[0]?.height} · open a slide to save it
              </span>
            )}
          </div>
          <p className="note">
            Version {v.n}
            {v.n !== c.currentVersion ? " (not the one shown in the Library)" : ""} ·{" "}
            {v.tookS ? `made in ${Math.round(v.tookS)} s` : ""}
            {v.costUsd ? ` · ${usd(v.costUsd)}` : ""}
          </p>
        </>
      )}
      {c.canChange && (
        <div className="card">
          <label htmlFor="cr-ask">Change by asking</label>
          <textarea
            id="cr-ask"
            rows={2}
            maxLength={4000}
            value={ask}
            onChange={(e) => setAsk(e.target.value)}
            placeholder="e.g. shorter headings, swap slides 3 and 4, make the last slide ask people to book a call"
          />
          <div className="row">
            <button
              type="button"
              className="btn"
              disabled={working || !!pending || !ask.trim()}
              onClick={() =>
                act(async () => {
                  await api(`/api/create/${c.id}/change`, { method: "POST", json: { ask } });
                  setAsk("");
                  setShown(null);
                })
              }
            >
              Make the change
            </button>
            <span className="note">A new version is made; earlier ones stay below.</span>
          </div>
        </div>
      )}
      <h3>Versions</h3>
      <ol className="verlist" reversed>
        {c.versions.map((x) => (
          <li key={x.n}>
            <button type="button" className="lib-open" disabled={x.status !== "ready"} onClick={() => setShown(x.n)}>
              <strong>
                {x.n === v?.n ? "▶ " : ""}Version {x.n}
              </strong>{" "}
              — {x.ask.slice(0, 140)}
              <span className="mc-meta">
                {" "}
                · {x.status === "ready" ? fmtDate(x.createdAt) : x.status === "failed" ? "didn't work" : "being made"}
                {x.n === c.currentVersion ? " · shown" : ""}
              </span>
            </button>
            {c.canChange && x.status === "ready" && x.n !== c.currentVersion && (
              <button
                type="button"
                className="btn g small"
                disabled={working}
                onClick={() => act(() => api(`/api/create/${c.id}/restore`, { method: "POST", json: { n: x.n } }))}
              >
                <RotateCcw size={14} aria-hidden /> Restore
              </button>
            )}
          </li>
        ))}
      </ol>
      {c.canChange && (
        <div className="row" style={{ flexWrap: "wrap", marginTop: 12 }}>
          <button
            type="button"
            className="btn g small"
            disabled={working}
            onClick={() => act(() => api(`/api/create/${c.id}/share`, { method: "POST", json: { on: !c.share } }))}
          >
            <Link2 size={14} aria-hidden /> {c.share ? "Stop sharing" : "Share by link"}
          </button>
          {c.share && (
            <input
              readOnly
              aria-label="Share link"
              value={`${typeof window === "undefined" ? "" : window.location.origin}${c.share}`}
              onFocus={(e) => e.currentTarget.select()}
              style={{ minWidth: 320 }}
            />
          )}
          <button
            type="button"
            className="btn g small"
            disabled={working}
            onClick={async () => {
              if (
                !(await askConfirm({
                  message: `Delete "${c.title.slice(0, 60)}" and all its versions?`,
                  confirmLabel: "Delete",
                  danger: true,
                }))
              )
                return;
              void act(async () => {
                await api(`/api/create/${c.id}`, { method: "DELETE" });
                p.onBack();
              });
            }}
          >
            <Trash2 size={14} aria-hidden /> Delete
          </button>
        </div>
      )}
      {c.share && (
        <p className="note">Anyone with the link can see and download the version shown here, without signing in.</p>
      )}
      {err && <p className="err">{err}</p>}
    </div>
  );
}

function BrandForm(p: { d: Overview; onSaved: () => void }) {
  const [colors, setColors] = useState<[string, string]>(p.d.brand.colors);
  const [font, setFont] = useState(p.d.brand.font);
  const [logo, setLogo] = useState<string | null>(p.d.brand.logoAssetId);
  const [logoUrl, setLogoUrl] = useState<string | null>(p.d.brand.logoUrl);
  const [conc, setConc] = useState(p.d.limits.concurrency);
  const [msg, setMsg] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const admin = p.d.admin;

  async function uploadLogo(f: File) {
    const fd = new FormData();
    fd.append("file", f);
    const r = await api<{ id: string }>("/api/create/assets", { method: "POST", body: fd });
    setLogo(r.id);
    setLogoUrl(`/api/create/assets/${r.id}`);
  }
  async function save() {
    setMsg("");
    try {
      await api("/api/create/brand", { method: "PUT", json: { colors, font, logoAssetId: logo } });
      if (p.d.mode === "onprem" && conc !== p.d.limits.concurrency)
        await api("/api/create/settings", { method: "PUT", json: { concurrency: conc } });
      setMsg("Saved.");
      p.onSaved();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }
  return (
    <div className="card" data-testid="create-brand">
      <h3>Workspace brand</h3>
      <p className="note">Used on every carousel and video. {admin ? "" : "Only admins can change it."}</p>
      <div className="row" style={{ flexWrap: "wrap", gap: 16 }}>
        <label>
          Main colour{" "}
          <input
            type="color"
            disabled={!admin}
            value={colors[0]}
            onChange={(e) => setColors([e.target.value, colors[1]])}
          />
        </label>
        <label>
          Accent colour{" "}
          <input
            type="color"
            disabled={!admin}
            value={colors[1]}
            onChange={(e) => setColors([colors[0], e.target.value])}
          />
        </label>
        <label>
          Font{" "}
          <select disabled={!admin} value={font} onChange={(e) => setFont(e.target.value)}>
            {p.d.fonts.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <span className="row">
          Logo{" "}
          {logoUrl && (
            // biome-ignore lint/performance/noImgElement: tenant file behind auth
            <img src={logoUrl} alt="Logo" style={{ height: 32 }} />
          )}
          {admin && (
            <>
              <button type="button" className="btn g small" onClick={() => file.current?.click()}>
                {logo ? "Change" : "Add"}
              </button>
              {logo && (
                <button
                  type="button"
                  className="btn g small"
                  onClick={() => {
                    setLogo(null);
                    setLogoUrl(null);
                  }}
                >
                  Remove
                </button>
              )}
              <input
                ref={file}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) uploadLogo(f).catch((x) => setMsg((x as Error).message));
                  e.target.value = "";
                }}
              />
            </>
          )}
        </span>
      </div>
      {admin && p.d.mode === "onprem" && (
        <label>
          Renders at once for this workspace{" "}
          <input
            type="number"
            min={1}
            max={p.d.limits.maxConcurrency}
            value={conc}
            onChange={(e) => setConc(Number(e.target.value))}
            style={{ width: 64 }}
          />{" "}
          <span className="note">Each uses up to 2 CPU cores and 4 GB of memory while it runs.</span>
        </label>
      )}
      {admin && (
        <div className="row" style={{ marginTop: 8 }}>
          <button type="button" className="btn" onClick={save}>
            Save brand
          </button>
          {msg && <span className="note">{msg}</span>}
        </div>
      )}
    </div>
  );
}
