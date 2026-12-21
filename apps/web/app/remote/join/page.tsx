"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";

/**
 * The page a device link (or QR code) opens. Nothing happens until the person taps the button, so a link preview in
 * a chat app cannot use the one-time code up.
 */
export default function JoinDevice() {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    setCode(new URLSearchParams(window.location.search).get("code") ?? "");
  }, []);

  async function add() {
    setErr("");
    try {
      const r = await api("/api/remote/join", { method: "POST", json: { code } });
      setName(r.name);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <main className="center">
      <div className="box">
        <div className="logo">
          <s />
          Inferazo
        </div>
        <h1>Add this device</h1>
        {name ? (
          <>
            <p className="note">
              This device is added as “{name}”. Sign in next. To keep Inferazo on your phone's home screen, use Add to
              Home Screen (iPhone: the Share button in Safari; Android: the browser menu, Install app).
            </p>
            <a className="btn" href="/sign-in">
              Sign in
            </a>
          </>
        ) : (
          <>
            <p className="note">
              Your administrator made this link so you can use Inferazo on this device. It works once.
            </p>
            <button type="button" className="btn" onClick={add} disabled={!code}>
              Add this device
            </button>
          </>
        )}
        {err && <p className="err">{err}</p>}
      </div>
    </main>
  );
}
