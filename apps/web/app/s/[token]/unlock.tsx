"use client";
import { useState } from "react";

export function Unlock({ token }: { token: string }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  return (
    <main className="shared">
      <h1>This page needs a password</h1>
      <form
        className="row"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await fetch(`/api/s/${token}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ password: pw }),
          });
          if (r.ok) window.location.reload();
          else setErr((await r.json().catch(() => ({}))).error ?? "Wrong password");
        }}
      >
        <input type="password" aria-label="Password" value={pw} onChange={(e) => setPw(e.target.value)} />
        <button type="submit" className="btn">
          Open
        </button>
      </form>
      {err && <p className="err">{err}</p>}
    </main>
  );
}
