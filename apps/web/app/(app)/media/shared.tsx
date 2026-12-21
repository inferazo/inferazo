"use client";
import { useState } from "react";

export interface CatModel {
  id: string;
  name: string;
  label: string;
  licence: string;
  goodFor: string;
  measured: string;
  hf: string;
}
export interface NotOffered {
  name: string;
  reason: string;
}

/** The models table: what is offered with its licence and measured speed, then what is not offered and why. */
export function ModelsTable(p: { offered: CatModel[]; notOffered: NotOffered[]; installed?: string[] }) {
  return (
    <div style={{ overflowX: "auto" }}>
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th>Good for</th>
            <th>Measured on one P40</th>
            <th>Licence</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {p.offered.map((m) => (
            <tr key={m.id}>
              <td>
                {m.name}
                <div className="note">{m.label}</div>
              </td>
              <td>{m.goodFor}</td>
              <td>{m.measured}</td>
              <td>{m.licence}</td>
              <td>
                {p.installed === undefined ? (
                  <span className="note">Offered</span>
                ) : p.installed.includes(m.id) ? (
                  <span className="ok">Installed</span>
                ) : (
                  <span className="note">Available</span>
                )}
              </td>
            </tr>
          ))}
          {p.notOffered.map((m) => (
            <tr key={m.name}>
              <td>{m.name}</td>
              <td>—</td>
              <td>—</td>
              <td>{m.reason}</td>
              <td>
                <span className="rd">Not offered</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="note" style={{ marginTop: 8 }}>
        Licences read on each model card on 17 Dec 2026; speeds from our own tests on one Tesla P40 (one run each), much
        faster on newer GPUs. Only open-licence (OSI) models are offered.
      </p>
    </div>
  );
}

export interface PublicService {
  kind: string;
  url: string;
  cloning: boolean;
  workflows: string[];
  hasKey: boolean;
}

/** Admin form for one service: kind, address, optional key; Save, then Test. */
export function ServiceForm(p: {
  title: string;
  hint: string;
  kinds: { value: string; label: string }[];
  current: PublicService | null;
  cloning?: boolean;
  save: (v: Record<string, unknown> | null) => Promise<void>;
  test: () => Promise<any>;
}) {
  const [kind, setKind] = useState(p.current?.kind ?? p.kinds[0]?.value ?? "");
  const [url, setUrl] = useState(p.current?.url ?? "");
  const [key, setKey] = useState("");
  const [cloning, setCloning] = useState(p.current?.cloning ?? false);
  const [msg, setMsg] = useState("");
  const run = async (fn: () => Promise<void>) => {
    setMsg("");
    try {
      await fn();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <div className="card">
      <h3>{p.title}</h3>
      <p className="note">{p.hint}</p>
      <label htmlFor={`${p.title}-kind`}>Service</label>
      <select id={`${p.title}-kind`} value={kind} onChange={(e) => setKind(e.target.value)}>
        {p.kinds.map((k) => (
          <option key={k.value} value={k.value}>
            {k.label}
          </option>
        ))}
      </select>
      <label htmlFor={`${p.title}-url`}>Address on the office network</label>
      <input
        id={`${p.title}-url`}
        value={url}
        placeholder="http://192.168.10.52:8188"
        onChange={(e) => setUrl(e.target.value)}
      />
      <label htmlFor={`${p.title}-key`}>
        Key (if the service needs one){p.current?.hasKey ? " · one is stored" : ""}
      </label>
      <input
        id={`${p.title}-key`}
        type="password"
        value={key}
        placeholder={p.current?.hasKey ? "leave empty to keep it" : ""}
        onChange={(e) => setKey(e.target.value)}
      />
      {p.cloning && (
        <label className="check">
          <input type="checkbox" checked={cloning} onChange={(e) => setCloning(e.target.checked)} /> This service can
          clone a voice from a sample (Qwen3-TTS, Chatterbox or CosyVoice)
        </label>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn"
          disabled={!url}
          onClick={() =>
            run(async () => {
              await p.save({ kind, url, ...(key ? { apiKey: key } : {}), ...(p.cloning ? { cloning } : {}) });
              setKey("");
              setMsg("Saved.");
            })
          }
        >
          Save
        </button>
        <button
          type="button"
          className="btn g"
          disabled={!p.current}
          onClick={() =>
            run(async () => {
              setMsg("Checking…");
              const r = await p.test();
              setMsg(
                r.ok
                  ? `Answered in ${r.ms} ms · offered here: ${r.offered.map((o: any) => o.name).join(", ") || "none of our models"}${
                      r.notOffered.length ? ` · not offered: ${r.notOffered.join(", ")}` : ""
                    }`
                  : `Did not answer: ${r.error}`,
              );
            })
          }
        >
          Test
        </button>
        {p.current && (
          <button
            type="button"
            className="btn g"
            onClick={() => run(async () => p.save(null).then(() => setMsg("Removed.")))}
          >
            Remove
          </button>
        )}
      </div>
      {msg && (
        <p className="note" style={{ marginTop: 8 }}>
          {msg}
        </p>
      )}
    </div>
  );
}

export const isAdmin = (me: any) => me?.role === "owner" || me?.role === "admin";
