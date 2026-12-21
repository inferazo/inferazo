#!/usr/bin/env node
/**
 * Ask quality on the 12-document, 24-question company set (the same set, questions and regex scoring that gave
 * AnythingLLM 19/20 answerable correct, 4/4 refused, 20/20 citing a right document; FACTS.md "Private chat apps
 * with RAG on one local model", 16 Dec 2026). Fixtures are copied unchanged from that run.
 *
 * Drives a running web app through its real API: magic-link sign-in from the outbox, onboarding (onprem: the
 * first user owns the workspace), upload of the 12 documents, then each question through POST /api/ask in a
 * new chat. Writes answers + cited file names to OUT; score with `python3 tests/ask-eval/score.py OUT`.
 *
 *   BASE=http://localhost:3010 OUTBOX=/abs/outbox OUT=results.json node tests/ask-eval/run.mjs
 *
 * The app needs MAIL_TRANSPORT=outbox, MAIL_OUTBOX_DIR=$OUTBOX and an empty database (first sign-in = owner).
 * Questions are sent as asked, without the "say exactly: not in the documents" suffix the other apps got:
 * Ask's own system prompt carries that rule.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const BASE = process.env.BASE ?? "http://localhost:3010";
const OUTBOX = process.env.OUTBOX;
const OUT = process.env.OUT ?? path.join(here, "results.json");
const EMAIL = process.env.EVAL_EMAIL ?? "eval@norvale.example";
if (!OUTBOX) throw new Error("set OUTBOX to the app's MAIL_OUTBOX_DIR");

const cookies = new Map();
async function req(method, p, body) {
  const headers = { origin: BASE, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + p, { method, headers, body: payload, redirect: "manual" });
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    if (i > 0) cookies.set(pair.slice(0, i), pair.slice(i + 1));
  }
  return res;
}

async function signIn() {
  const r = await req("POST", "/api/auth/sign-in/magic-link", { email: EMAIL, callbackURL: "/" });
  if (r.status !== 200) throw new Error(`magic link: ${r.status} ${await r.text()}`);
  const files = readdirSync(OUTBOX).sort().reverse();
  for (const f of files) {
    const m = JSON.parse(readFileSync(path.join(OUTBOX, f), "utf8"));
    const link = m.to === EMAIL && /https?:\/\/\S+magic-link\/verify\S+/.exec(m.text)?.[0];
    if (link) {
      await req("GET", link.replace(BASE, ""));
      return;
    }
  }
  throw new Error("no magic link in the outbox");
}

const qs = JSON.parse(readFileSync(path.join(here, "fixtures/questions.json"), "utf8"));
const docsDir = path.join(here, "fixtures/docs");

await signIn();
const me = await (await req("GET", "/api/me")).json().catch(() => ({}));
if (!me?.tenant) {
  const o = await req("POST", "/api/onboarding", { name: "Norvale" });
  if (o.status !== 201) throw new Error(`onboarding: ${o.status} ${await o.text()}`);
}
const existing = (await (await req("GET", "/api/documents")).json()).documents ?? [];
const have = new Set(existing.filter((d) => d.status === "ready").map((d) => d.filename));
const t0 = Date.now();
for (const f of readdirSync(docsDir).sort()) {
  if (have.has(f)) continue;
  const fd = new FormData();
  fd.append("file", new Blob([readFileSync(path.join(docsDir, f))], { type: "text/markdown" }), f);
  const r = await req("POST", "/api/documents", fd);
  const j = await r.json();
  if (r.status !== 201 || j.document?.status !== "ready")
    throw new Error(`upload ${f}: ${r.status} ${JSON.stringify(j)}`);
}
const ingestS = (Date.now() - t0) / 1000;

const out = { base: BASE, ingest_s: ingestS, questions: [] };
for (const q of qs.questions) {
  const s = Date.now();
  const r = await req("POST", "/api/ask", { question: q.q });
  const j = await r.json();
  const row = {
    id: q.id,
    status: r.status,
    answer: j.answer ?? j.message?.content ?? j.error ?? "",
    cited: (j.citations ?? j.message?.citations ?? []).map((c) => c.filename),
    answer_s: (Date.now() - s) / 1000,
  };
  out.questions.push(row);
  console.log(
    `${q.id} ${row.answer_s.toFixed(1)}s [${row.cited.join(",")}] ${row.answer.replace(/\s+/g, " ").slice(0, 110)}`,
  );
}
writeFileSync(OUT, JSON.stringify(out, null, 1));
console.log(`wrote ${OUT}`);
