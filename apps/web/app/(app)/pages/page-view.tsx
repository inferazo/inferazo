"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { LiveBlocksView, type ViewBlock } from "@/lib/live-blocks-view";
import { ReportView } from "@/lib/report-view";
import { LiveEditor } from "./live-editor";

interface Data {
  page: {
    id: string;
    kind: "report" | "app" | "live";
    title: string;
    workspace: boolean;
    canChange: boolean;
    currentVersion: number;
    views: number;
    botId: string | null;
  };
  content: string | null;
  blocks: (ViewBlock & Record<string, unknown>)[] | null;
  liveAllowed: boolean;
  versions: { version: number; note: string | null; createdAt: string }[];
  links: { id: string; expiresAt: string | null; revokedAt: string | null; views: number; password: boolean }[];
  linksAllowed: boolean;
}

/** One page: the report or the sandboxed built page, versions, Edit by asking, sharing. */
export function PageView({ id }: { id: string }) {
  const router = useRouter();
  const [d, setD] = useState<Data | null>(null);
  const [shown, setShown] = useState<number | null>(null);
  const [old, setOld] = useState<string | null>(null);
  const [ask, setAsk] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [newLink, setNewLink] = useState<string | null>(null);
  const [days, setDays] = useState("14");
  const [pw, setPw] = useState("");
  const load = useCallback(async () => {
    try {
      setD(await api(`/api/pages/${id}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);
  async function run(f: () => Promise<unknown>) {
    setErr("");
    setBusy(true);
    try {
      await f();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function view(n: number) {
    if (!d) return;
    if (n === d.page.currentVersion) {
      setShown(null);
      setOld(null);
      return;
    }
    setShown(n);
    if (d.page.kind !== "app") setOld((await api(`/api/pages/${id}/v/${n}`)).content);
  }
  if (!d) return err ? <p className="err">{err}</p> : <p className="note">Loading…</p>;
  const p = d.page;
  const v = shown ?? p.currentVersion;
  return (
    <>
      <p className="note no-print">
        <Link href="/pages">Pages</Link> ·{" "}
        {p.kind === "app" ? "Built page" : p.kind === "live" ? "Live page" : "Report"} · version {v} of{" "}
        {p.currentVersion} · {p.views} link views
      </p>
      {p.kind === "report" ? (
        <ReportView title={p.title} content={(shown ? old : d.content) ?? ""} />
      ) : p.kind === "live" ? (
        <>
          <h1>{p.title}</h1>
          {shown ? (
            <>
              <p className="note">An older version's blocks (Restore to use them again):</p>
              <pre className="live-json">{old}</pre>
            </>
          ) : (
            <LiveBlocksView blocks={d.blocks ?? []} base={`/api/pages/${id}`} via="member" off={!d.liveAllowed} />
          )}
        </>
      ) : (
        <>
          <h1>{p.title}</h1>
          <iframe
            key={v}
            className="page-frame"
            title={p.title}
            src={`/pf/${p.id}${shown ? `?v=${shown}` : ""}`}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        </>
      )}
      {err && <p className="err">{err}</p>}
      {p.canChange && (
        <div className="no-print">
          {p.kind === "app" && (
            <form
              className="card row"
              onSubmit={(e) => {
                e.preventDefault();
                const r = ask;
                run(async () => {
                  await api(`/api/pages/${id}/edit`, { method: "POST", json: { request: r } });
                  setAsk("");
                  setShown(null);
                });
              }}
            >
              <input
                aria-label="Edit by asking"
                placeholder="Edit by asking: add a total row, make it darker…"
                value={ask}
                onChange={(e) => setAsk(e.target.value)}
                style={{ flex: 1 }}
              />
              <button type="submit" className="btn" disabled={busy || !ask.trim()}>
                {busy ? "Working…" : "Change"}
              </button>
            </form>
          )}
          {p.kind === "live" && d.blocks && (
            <>
              <LiveEditor
                key={p.currentVersion}
                initial={JSON.stringify({ blocks: d.blocks }, null, 2)}
                title={p.title}
                saveLabel="Save the blocks"
                busy={busy}
                onSave={(title, blocks) =>
                  run(() => api(`/api/pages/${id}/blocks`, { method: "PUT", json: { title, blocks } }))
                }
              />
              <div className="card">
                <h3>People with a link</h3>
                <p className="note">
                  A block runs for someone who opens a share link only if you tick it here: it then runs as you, with
                  your access, and any approval comes to you. Unticked blocks ask them to sign in.
                </p>
                <ul className="memlist">
                  {d.blocks
                    .filter((b) => b.type !== "text")
                    .map((b) => (
                      <li key={b.id}>
                        <label className="row" style={{ margin: 0 }}>
                          <input
                            type="checkbox"
                            style={{ width: 18, minHeight: 18 }}
                            checked={b.runAsOwner === true}
                            onChange={(e) => {
                              const on = d
                                .blocks!.filter(
                                  (x) => x.type !== "text" && (x.id === b.id ? e.target.checked : x.runAsOwner),
                                )
                                .map((x) => x.id);
                              run(() => api(`/api/pages/${id}/blocks`, { method: "PATCH", json: { runAsOwner: on } }));
                            }}
                          />
                          Run “{b.title ?? b.label ?? b.id}” ({b.type}) as me for people with a link
                        </label>
                      </li>
                    ))}
                </ul>
              </div>
            </>
          )}
          <div className="card">
            <h3>Versions</h3>
            <ul className="memlist">
              {d.versions.map((x) => (
                <li key={x.version}>
                  <button type="button" className="linkb" onClick={() => view(x.version)}>
                    Version {x.version}
                  </button>{" "}
                  <span className="note">
                    {x.note ?? ""} · {fmtDate(x.createdAt)}
                  </span>
                  {x.version !== p.currentVersion && (
                    <>
                      {" · "}
                      <button
                        type="button"
                        className="linkb"
                        onClick={() =>
                          run(async () => {
                            await api(`/api/pages/${id}/restore`, { method: "POST", json: { version: x.version } });
                            setShown(null);
                          })
                        }
                      >
                        Restore
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <div className="card">
            <h3>Share</h3>
            <label className="row" style={{ margin: 0 }}>
              <input
                type="checkbox"
                style={{ width: 18, minHeight: 18 }}
                checked={p.workspace}
                onChange={(e) =>
                  run(() => api(`/api/pages/${id}`, { method: "PATCH", json: { workspace: e.target.checked } }))
                }
              />
              Everyone in the workspace can open it
            </label>
            {d.linksAllowed ? (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  run(async () => {
                    const r = await api(`/api/pages/${id}/links`, {
                      method: "POST",
                      json: { days: days ? Number(days) : null, password: pw || null },
                    });
                    setNewLink(r.url);
                    setPw("");
                  });
                }}
              >
                <span className="note">Link for people outside:</span>
                <label className="note">
                  expires in{" "}
                  <input
                    aria-label="Days until it expires"
                    value={days}
                    onChange={(e) => setDays(e.target.value.replace(/\D/g, ""))}
                    style={{ width: 56 }}
                  />{" "}
                  days
                </label>
                <input
                  type="password"
                  aria-label="Password (optional)"
                  placeholder="Password (optional)"
                  value={pw}
                  onChange={(e) => setPw(e.target.value)}
                />
                <button type="submit" className="btn g" disabled={busy}>
                  Make link
                </button>
              </form>
            ) : (
              <p className="note">Your admin has turned off sharing by link.</p>
            )}
            {newLink && (
              <p className="note">
                New link (copy it now; it isn't shown again): <code>{newLink}</code>
              </p>
            )}
            {d.links.length > 0 && (
              <ul className="memlist">
                {d.links.map((l) => (
                  <li key={l.id} className="note">
                    {l.revokedAt
                      ? "Revoked"
                      : l.expiresAt && new Date(l.expiresAt) < new Date()
                        ? "Expired"
                        : `Open${l.expiresAt ? ` until ${fmtDate(l.expiresAt)}` : ""}`}
                    {l.password ? " · password" : ""} · {l.views} views
                    {!l.revokedAt && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className="linkb"
                          onClick={() => run(() => api(`/api/pages/${id}/links/${l.id}`, { method: "DELETE" }))}
                        >
                          Revoke
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            type="button"
            className="btn g"
            onClick={async () => {
              if (
                await askConfirm({
                  message: "Delete this page, its versions and its links?",
                  confirmLabel: "Delete",
                  danger: true,
                })
              )
                run(async () => {
                  await api(`/api/pages/${id}`, { method: "DELETE" });
                  router.push("/pages");
                });
            }}
          >
            Delete page
          </button>
        </div>
      )}
    </>
  );
}
