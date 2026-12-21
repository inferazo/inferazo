// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImagesTab } from "../app/(app)/ask/images-tab";
import { applyLibFilter, type LibItem, LibraryView } from "../app/(app)/ask/library-view";
import { latestItems, MediaCard, mediaMeta } from "../app/(app)/ask/media-card";
import { SAMPLES, sampleCaption } from "../app/(app)/ask/samples";
import { click, flush, render, type } from "./dom";

const calls: { path: string; opts?: any }[] = [];
let answer: (path: string, opts?: any) => any = () => ({});
vi.mock("@/lib/client", async (orig) => ({
  ...(await orig<typeof import("../lib/client")>()),
  api: async (path: string, opts?: any) => {
    calls.push({ path, opts });
    return answer(path, opts);
  },
}));
vi.mock("@/lib/mode-context", () => ({
  useMode: () => ({ mode: "saas" }),
  WhereItRuns: () => null,
}));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

const KIE =
  "Trial preview: made by Z-Image-Turbo (open weights, Apache-2.0) through kie.ai, which keeps results for 14 days.";
const now = new Date();
const at = (minAgo: number) => new Date(now.getTime() - minAgo * 60_000).toISOString();

function item(n: number, over: Record<string, unknown> = {}) {
  return {
    id: `m${n}`,
    kind: "image",
    prompt: `Picture number ${n}: a long prompt about a bright reception area with plants and a wooden desk in morning light`,
    model: "z-image-turbo",
    modelName: "Z-Image-Turbo",
    label: KIE,
    size: "16:9",
    status: "ready",
    mime: "image/png",
    error: null,
    createdAt: at(n),
    url: `/api/media/m${n}/file`,
    ...over,
  };
}

function trialOverview(items = [item(1)]) {
  const model = { id: "z", name: "Z-Image-Turbo", open: true, licence: "Apache-2.0", zdr: false, label: KIE };
  return {
    runsHere: false,
    mode: "saas",
    catalog: { offered: [], notOffered: [] },
    items,
    trial: {
      warning: "Trial only: don't use real client data here.",
      limits: { imagesPerDay: 20, videosPerDay: 2, videoSeconds: 5 },
      image: { ...model, estimateUsd: 0.01 },
      video: { ...model, name: "LTX 2.5", label: KIE.replace("Z-Image-Turbo", "LTX 2.5"), estimateUsd: 0.2 },
      used: { images: 0, videos: 0 },
    },
  };
}

beforeEach(() => {
  calls.length = 0;
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("Images tab: samples put only the prompt in the box", () => {
  it("clicking a sample picture fills the prompt box with its prompt, never the model/licence/timing caption", async () => {
    answer = () => trialOverview();
    const { el } = await render(<ImagesTab />);
    await flush();
    const box = el.querySelector<HTMLTextAreaElement>("#trial-prompt")!;
    await type(box, "something typed before");
    const pick = el.querySelectorAll<HTMLButtonElement>(".sample-pick")[0]!;
    await click(pick);
    expect(box.value).toBe(SAMPLES[0]!.prompt);
    expect(box.value).not.toMatch(/FLUX|Apache|P40|GPU/);
    // The caption is still shown under the sample, just not copied.
    expect(el.textContent).toContain(sampleCaption(SAMPLES[0]!));
  });

  it("Try this prompt on a clip sample switches to Short video and fills only the prompt", async () => {
    answer = () => trialOverview();
    const { el } = await render(<ImagesTab />);
    await flush();
    const i = SAMPLES.findIndex((s) => s.video);
    const tries = [...el.querySelectorAll<HTMLButtonElement>(".sample button.btn")];
    await click(tries[i]!);
    const box = el.querySelector<HTMLTextAreaElement>("#trial-prompt")!;
    expect(box.value).toBe(SAMPLES[i]!.prompt);
    expect(box.value).not.toMatch(/Wan 2\.2|Apache|min/);
    const tab = [...el.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Short video")!;
    expect(tab.getAttribute("aria-selected")).toBe("true");
  });

  it("every sample keeps its prompt and caption apart", () => {
    for (const s of SAMPLES) {
      expect(s.prompt).not.toContain(s.model);
      expect(s.prompt).not.toContain(s.licence);
      expect(sampleCaption(s)).toContain(s.model);
    }
  });
});

describe("result cards", () => {
  it("prompt clamped with the full text in title, one meta line, icon actions, no retention text", async () => {
    const used: string[] = [];
    const del = vi.fn();
    const i = item(3, { createdAt: now.toISOString() });
    const { el } = await render(<MediaCard item={i as any} onUseAgain={(p) => used.push(p)} onDelete={del} />);
    const prompt = el.querySelector(".mc-prompt")!;
    expect(prompt.getAttribute("title")).toBe(i.prompt);
    expect(prompt.textContent).toBe(i.prompt);
    expect(prompt.getAttribute("aria-expanded")).toBe("false");
    await click(prompt);
    expect(el.querySelector(".mc-prompt")!.classList.contains("open")).toBe(true);

    const meta = el.querySelector(".mc-meta")!.textContent!;
    expect(meta).toMatch(/^Z-Image · 16:9 · \d\d:\d\d$/);
    expect(el.querySelectorAll(".mc-meta")).toHaveLength(1);

    const labels = [...el.querySelectorAll(".mc-actions [aria-label]")].map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["Download", "Copy prompt", "Use again", "Delete"]);
    expect(el.querySelector('[aria-label="Download"]')!.getAttribute("href")).toBe(`${i.url}?download=1`);
    // Icon buttons: no visible words, an svg each.
    for (const b of el.querySelectorAll(".mc-actions .icon-btn")) {
      expect(b.textContent).toBe("");
      expect(b.querySelector("svg")).not.toBeNull();
    }
    await click(el.querySelector('[aria-label="Use again"]')!);
    expect(used).toEqual([i.prompt]);
    await click(el.querySelector('[aria-label="Delete"]')!);
    expect(del).toHaveBeenCalledTimes(1);
    expect(el.textContent).not.toMatch(/kie|keeps results|Trial preview/i);
  });

  it("a card for another day shows the date, and a running item has no Delete", async () => {
    expect(mediaMeta({ modelName: "FLUX.2 klein 4B", size: "1:1", createdAt: "2026-12-01T09:00:00Z" }, now)).toBe(
      "FLUX.2 klein 4B · 1:1 · 1 Dec",
    );
    const { el } = await render(
      <MediaCard item={item(1, { status: "running", url: null }) as any} onDelete={vi.fn()} />,
    );
    expect(el.querySelector('[aria-label="Delete"]')).toBeNull();
    expect(el.querySelector('[aria-label="Download"]')).toBeNull();
  });

  it("the trial tab says what kie.ai keeps once, in the About trial pictures toggle, and shows only the latest 6", async () => {
    const items = Array.from({ length: 9 }, (_, n) => item(n + 1));
    answer = () => trialOverview(items);
    const { el } = await render(<ImagesTab />);
    await flush();
    const about = el.querySelector("details.about-trial")!;
    expect(about.querySelector("summary")!.textContent).toBe("About trial pictures");
    expect(about.textContent).toContain(KIE);
    // Once in the whole tab (image and stored item labels are the same text), and in no card.
    expect(el.textContent!.split(KIE).length - 1).toBe(1);
    const cards = el.querySelectorAll("figure.mcard");
    expect(cards).toHaveLength(6);
    for (const c of cards) expect(c.textContent).not.toMatch(/kie/i);
    expect([...cards].map((c) => c.querySelector(".mc-prompt")!.textContent)).toEqual(
      latestItems(items).map((i) => i.prompt),
    );
    const all = [...el.querySelectorAll("a")].find((a) => a.textContent === "See all in Library")!;
    expect(all.getAttribute("href")).toBe("/ask/library?type=image");
  });

  it("Use again on a card puts its prompt back in the box", async () => {
    answer = () => trialOverview([item(1)]);
    const { el } = await render(<ImagesTab />);
    await flush();
    await click(el.querySelector('figure.mcard [aria-label="Use again"]')!);
    expect(el.querySelector<HTMLTextAreaElement>("#trial-prompt")!.value).toBe(item(1).prompt);
  });
});

function lib(over: Partial<LibItem> & Pick<LibItem, "id" | "type">): LibItem {
  return {
    title: over.id,
    text: over.id,
    model: "m",
    modelName: "Model",
    detail: "16:9",
    status: "ready",
    bytes: 1000,
    createdAt: at(1),
    createdBy: "u1",
    createdByEmail: "ann@firm.example",
    costUsd: 0.01,
    url: `/api/x/${over.id}`,
    openHref: "/ask/images",
    deleteUrl: `/api/x/${over.id}`,
    ...over,
  };
}

const LIB: LibItem[] = [
  lib({ id: "p1", type: "image", text: "red bicycle by a wall", createdAt: at(5) }),
  lib({
    id: "p2",
    type: "image",
    text: "blue boat",
    createdBy: "u2",
    createdByEmail: "bo@firm.example",
    createdAt: at(1),
    deleteUrl: null,
  }),
  lib({ id: "v1", type: "video", text: "coffee pour", createdAt: at(3) }),
  lib({
    id: "a1",
    type: "audio",
    title: "Welcome message",
    text: "Welcome to the clinic",
    createdAt: at(2),
    detail: "af_heart",
  }),
  lib({
    id: "s1",
    type: "scribe",
    title: "Consultation 12 Dec",
    text: "Consultation 12 Dec",
    createdAt: at(4),
    detail: "ready",
  }),
];

describe("Library", () => {
  it("filters by type, person and search, newest first", () => {
    const all = { type: "all", person: "all", q: "" };
    expect(applyLibFilter(LIB, all).map((i) => i.id)).toEqual(["p2", "a1", "v1", "s1", "p1"]);
    expect(applyLibFilter(LIB, { ...all, type: "image" }).map((i) => i.id)).toEqual(["p2", "p1"]);
    expect(applyLibFilter(LIB, { ...all, person: "u2" }).map((i) => i.id)).toEqual(["p2"]);
    expect(applyLibFilter(LIB, { ...all, q: "BICYCLE" }).map((i) => i.id)).toEqual(["p1"]);
    expect(applyLibFilter(LIB, { ...all, q: "clinic" }).map((i) => i.id)).toEqual(["a1"]);
    expect(applyLibFilter(LIB, { ...all, type: "audio", person: "u2" })).toEqual([]);
  });

  it("grid for pictures and clips, list for speech and notes; filters change what is shown", async () => {
    answer = () => ({
      items: LIB,
      people: [
        { id: "u1", email: "ann@firm.example" },
        { id: "u2", email: "bo@firm.example" },
      ],
      me: { id: "u1", admin: false },
    });
    const { el } = await render(<LibraryView />);
    await flush();
    const ids = () => ({
      grid: [...el.querySelectorAll('[data-testid="lib-grid"] .mc-prompt')].map((x) => x.textContent),
      list: [...el.querySelectorAll('[data-testid="lib-list"] .lib-title')].map((x) => x.textContent),
    });
    expect(ids()).toEqual({
      grid: ["blue boat", "coffee pour", "red bicycle by a wall"],
      list: ["Welcome message", "Consultation 12 Dec"],
    });
    // Bo's picture has no Delete for this member; Ann's has.
    const cards = el.querySelectorAll('[data-testid="lib-grid"] figure');
    expect(cards[0]!.querySelector('[aria-label="Delete"]')).toBeNull();
    expect(cards[2]!.querySelector('[aria-label="Delete"]')).not.toBeNull();

    await click([...el.querySelectorAll("button.opt")].find((b) => b.textContent === "Speech")!);
    expect(ids()).toEqual({ grid: [], list: ["Welcome message"] });
    await click([...el.querySelectorAll("button.opt")].find((b) => b.textContent === "Everything")!);

    const sel = el.querySelector<HTMLSelectElement>("#lib-person")!;
    await act(async () => {
      sel.value = "u2";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(ids()).toEqual({ grid: ["blue boat"], list: [] });
    await act(async () => {
      sel.value = "all";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(el.querySelector<HTMLInputElement>("#lib-q")!, "coffee");
    expect(ids()).toEqual({ grid: ["coffee pour"], list: [] });
  });

  it("opening an item shows the viewer with details, and Delete asks first then calls the item's own delete", async () => {
    answer = (path) =>
      path === "/api/library" ? { items: LIB, people: [], me: { id: "u1", admin: false } } : { ok: true };
    const { el } = await render(<LibraryView initialType="audio" />);
    await flush();
    await click(el.querySelector(".lib-open")!);
    const view = el.querySelector('[role="dialog"]')!;
    expect(view.querySelector("audio")!.getAttribute("src")).toBe("/api/x/a1");
    expect(view.textContent).toContain("Made by");
    expect(view.textContent).toContain("You");
    expect(view.textContent).toContain("af_heart");
    expect(view.textContent).toContain("Cost");
    const del = [...view.querySelectorAll("button")].find((b) => b.textContent?.includes("Delete"))!;
    // Delete asks in the page (not window.confirm): Cancel keeps it, Delete removes it.
    const ask = (label: string) =>
      [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === label)!;
    await click(del);
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain("can't be undone");
    await click(ask("Cancel"));
    await flush();
    expect(calls.some((c) => c.opts?.method === "DELETE")).toBe(false);
    await click(del);
    await click(ask("Delete"));
    await flush();
    expect(calls.filter((c) => c.opts?.method === "DELETE").map((c) => c.path)).toEqual(["/api/x/a1"]);
    expect(el.querySelector('[role="dialog"]')).toBeNull();
    expect(el.querySelector('[data-testid="lib-list"]')).toBeNull();
  });
});
