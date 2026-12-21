import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, newTenant, signIn } from "./helpers";

/**
 * Agent computers' settings, downloads, uploads and the Library (fake desktops: COMPUTERS_RUNNER=fake, whose
 * open_url of /files/<name>?size=N stands for a download under the same rules as deskctl's watcher):
 * Inferazo Cloud's admin sets an unlimited list of public sites and nothing else; on an install, internal sites,
 * files up to 20 GB; a task downloads a PDF (kept), an .exe (refused), reads the PDF, uploads a workspace document
 * only after a person approves; an admin saves the PDF to the Library (members cannot); the Library quota holds.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("fakeLlm") as string;

async function until(c: Client, id: string, ok: (s: any) => boolean, tries = 160) {
  let s: any;
  for (let i = 0; i < tries; i++) {
    s = await c.json("GET", `/api/computer-sessions/${id}`);
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `session never got there: ${JSON.stringify({ status: s?.status, steps: s?.steps?.map((x: any) => x.summary) })}`,
  );
}

describe("saas: computer settings on Inferazo Cloud", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let M: Client;

  beforeAll(async () => {
    ({ c: A } = await newTenant(base, outbox, "ida@files-saas.example", "Files SaaS"));
    await A.json("POST", "/api/admin/invitations", { email: "max@files-saas.example", role: "member" }, 201);
    M = await signIn(base, outbox, "max@files-saas.example");
    const { invitations } = await A.json("GET", "/api/admin/members");
    await M.json("POST", "/api/invitations/accept", {
      id: invitations.find((i: any) => i.email === "max@files-saas.example").id,
    });
  });

  it("an admin sets the sites (as many as they like, wildcards); public hosts only", async () => {
    const first = await A.json("GET", "/api/computers/settings");
    // the trial opens public websites (no list); the deny list and private-address blocking still apply
    expect(first.settings).toMatchObject({ sites: "open", allow: [], deny: [], maxFileMb: 100 });
    expect((await A.req("PUT", "/api/computers/settings", { sites: "list" })).status).toBe(403);
    expect(
      (await A.json("PUT", "/api/computers/settings", { deny: "facebook.com\n*.tiktok.com" })).settings.deny,
    ).toEqual(["facebook.com", "*.tiktok.com"]);
    for (const bad of ["*.com", "bad_host!"])
      expect((await A.req("PUT", "/api/computers/settings", { deny: bad })).status, bad).toBe(400);
    await A.json("PUT", "/api/computers/settings", { deny: "" });
    expect(first.limits).toMatchObject({ mode: "saas", maxFileMbCap: 500, internalAllowed: false });
    const many = Array.from({ length: 600 }, (_, i) => `site${i}.example.org`);
    const r = await A.json("PUT", "/api/computers/settings", { allow: ["*.example.com", ...many].join("\n") });
    expect(r.settings.allow).toHaveLength(601);
    expect((await A.json("GET", "/api/computer-sessions")).allow).toHaveLength(601);
    for (const bad of ["hr.corp", "10.0.0.5", "intranet", "app.inferazo.com", "*.inferazo.com", "169.254.169.254"]) {
      const x = await A.req("PUT", "/api/computers/settings", { allow: `example.com\n${bad}` });
      expect(x.status, bad).toBe(400);
    }
    // the old route takes the list too, now in the trial as well
    expect((await A.json("PUT", "/api/computers/allow", { allow: "example.com docs.example.org" })).allow).toEqual([
      "example.com",
      "docs.example.org",
    ]);
  });

  it("refuses internal sites, files over 500 MB and a Library limit in the trial; members cannot change anything", async () => {
    expect((await A.req("PUT", "/api/computers/settings", { allowInternal: true })).status).toBe(403);
    expect((await A.req("PUT", "/api/computers/settings", { maxFileMb: 501 })).status).toBe(400);
    expect((await A.json("PUT", "/api/computers/settings", { maxFileMb: 500 })).settings.maxFileMb).toBe(500);
    expect((await A.req("PUT", "/api/computers/settings", { libraryQuotaGb: 50 })).status).toBe(403);
    expect((await A.req("PUT", "/api/computers/settings", { types: ["pdf", "exe"] })).status).toBe(400);
    expect((await M.req("PUT", "/api/computers/settings", { allow: "example.com" })).status).toBe(403);
    expect((await M.req("PUT", "/api/computers/allow", { allow: "example.com" })).status).toBe(403);
    const acts = (await A.json("GET", "/api/activity")).activity.map((x: any) => x.action);
    expect(acts).toEqual(expect.arrayContaining(["computer.settings", "computer.allow_list"]));
  });

  it("the trial's Library holds 1 GB and files up to the largest-file setting", async () => {
    const start = (filename: string, mb: number) =>
      A.req("POST", "/api/uploads", { kind: "file", filename, mime: "application/zip", size: mb * 1024 ** 2 });
    expect((await start("a.zip", 450)).status).toBe(201);
    expect((await start("b.zip", 450)).status).toBe(201);
    // 900 MB reserved by the open uploads; another 450 MB does not fit
    const full = await start("c.zip", 450);
    expect(full.status).toBe(413);
    expect((await full.json()).error).toMatch(/Library is full/);
    expect((await start("d.zip", 600)).status).toBe(413);
    const exe = await A.req("POST", "/api/uploads", { kind: "file", filename: "x.exe", mime: "", size: 10 });
    expect(exe.status).toBe(400);
  });
});

describe("onprem: downloads, uploads and the Library", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let sessionId = "";

  beforeAll(async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
  });

  it("an install allows internal sites once ticked, and files up to 20 GB", async () => {
    expect((await A.req("PUT", "/api/computers/settings", { allow: "hr.corp" })).status).toBe(400);
    const r = await A.json("PUT", "/api/computers/settings", {
      allowInternal: true,
      allow: "hr.corp\nintranet\n10.0.0.5\n*.example.com",
      maxFileMb: 20 * 1024,
    });
    expect(r.settings).toMatchObject({ allowInternal: true, maxFileMb: 20480 });
    expect((await A.req("PUT", "/api/computers/settings", { maxFileMb: 20 * 1024 + 1 })).status).toBe(400);
    // still never our own services or link-local
    expect((await A.req("PUT", "/api/computers/settings", { allow: "169.254.169.254" })).status).toBe(400);
    expect((await A.req("PUT", "/api/computers/settings", { allow: "web" })).status).toBe(400);
    // unticking takes the internal entries off
    const off = await A.json("PUT", "/api/computers/settings", { allowInternal: false });
    expect(off.settings.allow).toEqual(["*.example.com"]);
    await A.json("PUT", "/api/computers/settings", { maxFileMb: 100, allow: "" });
  });

  it("downloads a PDF (kept), refuses an .exe, reads the PDF, and uploads a document only after a person approves", async () => {
    const fd = new FormData();
    fd.append("file", new Blob(["Meeting notes: the invoice is due on 15 January."]), "notes.txt");
    await A.json("POST", "/api/documents", fd, 201);
    const { id } = await A.json("POST", "/api/computer-sessions", { task: "FILES-TEST: get the report" }, 201);
    sessionId = id;
    // the desktop's files are polled every few seconds
    let s = await until(A, id, (x) => x.status === "waiting_approval" && x.downloads.length >= 2);
    expect(s.approval.tool).toBe("upload_file");
    expect(s.downloads.map((d: any) => [d.name, d.state])).toEqual([
      ["report.pdf", "completed"],
      ["tool.exe", "blocked"],
    ]);
    expect(s.steps.some((x: any) => x.kind === "download" && /Downloaded report.pdf/.test(x.summary))).toBe(true);
    expect(s.steps.some((x: any) => x.kind === "download" && x.isError && /tool.exe/.test(x.summary))).toBe(true);
    // the model read the PDF's text in full on the next turn
    const asked = JSON.stringify(await fakeRequests(fake));
    expect(asked).toContain("Fake text of report.pdf");
    await A.json("POST", `/api/gateway/approvals/${s.approval.id}`, { decision: "approve" });
    s = await until(A, id, (x) => !x.active);
    expect(s.status, JSON.stringify(s.steps.map((x: any) => x.summary))).toBe("done");
    // an unsaved download keeps the desktop for a while, so it can be saved
    expect(s.filesUntil).toBeTruthy();
    expect(s.canSave).toBe(true);
    const acts = (await A.json("GET", "/api/activity?limit=200")).activity.map((x: any) => x.action);
    expect(acts).toEqual(expect.arrayContaining(["computer.download", "computer.download_blocked", "computer.upload"]));
  });

  it("an admin saves the download to the Library (streamed in parts); members cannot", async () => {
    await A.json("POST", "/api/admin/invitations", { email: "rey@harbor.example", role: "member" }, 201).catch(
      () => null,
    );
    const M = await signIn(base, outbox, "rey@harbor.example");
    const inv = (await A.json("GET", "/api/admin/members")).invitations.find(
      (i: any) => i.email === "rey@harbor.example",
    );
    if (inv) await M.json("POST", "/api/invitations/accept", { id: inv.id });
    expect((await M.req("POST", `/api/computer-sessions/${sessionId}/downloads`, { name: "report.pdf" })).status).toBe(
      403,
    );
    expect((await A.req("POST", `/api/computer-sessions/${sessionId}/downloads`, { name: "tool.exe" })).status).toBe(
      404,
    );
    const r = await A.json("POST", `/api/computer-sessions/${sessionId}/downloads`, { name: "report.pdf" });
    expect(r.saved).toMatchObject({ name: "report.pdf", bytes: 3000 });
    const lib = await A.json("GET", "/api/library?type=file");
    const item = lib.items.find((i: any) => i.id === r.saved.id);
    expect(item).toMatchObject({ type: "file", title: "report.pdf", bytes: 3000 });
    const file = await A.req("GET", `/api/library/files/${r.saved.id}`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toMatch(/attachment/);
    expect((await file.arrayBuffer()).byteLength).toBe(3000);
    const s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
    expect(s.downloads.find((d: any) => d.name === "report.pdf").savedId).toBe(r.saved.id);
    // saving twice gives the same file
    expect(
      (await A.json("POST", `/api/computer-sessions/${sessionId}/downloads`, { name: "report.pdf" })).saved.id,
    ).toBe(r.saved.id);
    const acts = (await A.json("GET", "/api/activity?limit=200")).activity.map((x: any) => x.action);
    expect(acts).toContain("computer.saved_to_library");
    await A.json("DELETE", `/api/library/files/${r.saved.id}`);
    expect((await A.req("GET", `/api/library/files/${r.saved.id}`)).status).toBe(404);
  });

  it("the Library quota on an install is the admin's, and multi-GB files are accepted", async () => {
    await A.json("PUT", "/api/computers/settings", { libraryQuotaGb: 50 });
    const big = await A.req("POST", "/api/uploads", {
      kind: "file",
      filename: "study.nii.gz",
      mime: "application/gzip",
      size: 8 * 1024 ** 3,
    });
    expect(big.status).toBe(201);
    const { upload } = await big.json();
    expect(upload.partsTotal).toBe(1024);
    await A.json("DELETE", `/api/uploads/${upload.id}`);
    await A.json("PUT", "/api/computers/settings", { libraryQuotaGb: 1 });
    expect(
      (
        await A.req("POST", "/api/uploads", {
          kind: "file",
          filename: "study.nii.gz",
          mime: "application/gzip",
          size: 2 * 1024 ** 3,
        })
      ).status,
    ).toBe(413);
    await A.json("PUT", "/api/computers/settings", { libraryQuotaGb: 100 });
  });

  it("discarding the kept files removes the desktop", async () => {
    const r = await A.json("POST", `/api/computer-sessions/${sessionId}/discard-files`);
    expect(r.ok).toBe(true);
    const s = await A.json("GET", `/api/computer-sessions/${sessionId}`);
    expect(s.filesUntil).toBeNull();
    expect(s.canSave).toBe(false);
    expect((await A.req("POST", `/api/computer-sessions/${sessionId}/downloads`, { name: "report.pdf" })).status).toBe(
      409,
    );
  });
});
