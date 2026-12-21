/**
 * The approval card (approve.html): one request from a bot to this computer, with the exact command or what the
 * file is for. Deny has the focus; only a mouse click on Allow allows (after the card was on screen 1.5 s); the card counts down
 * and turns into a No when time runs out. The decision goes to the app (approval_decide), never through the
 * server's page.
 */
import { errText, h, invoke, listen } from "./dom";
import { type Card, cardLines, secondsLeft } from "./logic";

const root = document.getElementById("app")!;
const ARM_MS = 1500;
let cards: Card[] = [];

async function load() {
  cards = await invoke<Card[]>("approval_list");
  draw();
}

function draw() {
  const c = cards[0];
  if (!c) {
    root.replaceChildren(h("main", { class: "wrap" }, h("p", { class: "note" }, "Nothing is waiting for you.")));
    return;
  }
  const left = h("span", { class: "count", "aria-live": "off" }, `${secondsLeft(c, Date.now())} s`);
  const msg = h("p", { class: "status", role: "status" });
  const decide = async (allow: boolean) => {
    for (const b of root.querySelectorAll("button")) (b as HTMLButtonElement).disabled = true;
    msg.textContent = allow ? (c.request.kind === "open_file" ? "Choose the file…" : "Running…") : "Denied.";
    try {
      await invoke("approval_decide", { id: c.request.id, allow });
    } catch (e) {
      msg.textContent = errText(e);
    }
    await load();
  };
  const deny = h("button", { type: "button", class: "btn g", onclick: () => decide(false) }, "Deny");
  // Allow takes a real mouse click (a keyboard "click" has detail 0) and only after the card has been on screen for
  // ARM_MS, so keys typed for another app or a double click that opened the window cannot allow anything.
  const allow = h(
    "button",
    {
      type: "button",
      class: "btn",
      disabled: true,
      onclick: (e: Event) => {
        if ((e as MouseEvent).detail >= 1) void decide(true);
      },
    },
    c.request.kind === "open_file" ? "Allow and choose file…" : "Allow once",
  ) as HTMLButtonElement;
  setTimeout(() => {
    if (cards[0]?.request.id === c.request.id) allow.disabled = false;
  }, ARM_MS);
  root.replaceChildren(
    h(
      "main",
      { class: "wrap card-wrap" },
      h("p", { class: "eyebrow" }, `This computer · ${cards.length > 1 ? `1 of ${cards.length}` : "needs you"}`),
      h("h1", {}, c.title),
      h(
        "dl",
        { class: "lines" },
        ...cardLines(c).flatMap((l) => [h("dt", {}, l.label), h("dd", {}, l.code ? h("code", {}, l.value) : l.value)]),
      ),
      h(
        "p",
        { class: "note" },
        "Runs as you, with your files and network. Allow only what you understand. Ignoring this is a No after ",
        left,
        ".",
      ),
      h("div", { class: "row end" }, deny, allow),
      msg,
    ),
  );
  deny.focus();
}

// Keys never allow: Enter and Space only ever reach Deny (which has the focus).
document.addEventListener(
  "keydown",
  (e) => {
    if (
      (e.key === "Enter" || e.key === " ") &&
      !(document.activeElement as HTMLElement | null)?.textContent?.startsWith("Deny")
    )
      e.preventDefault();
  },
  true,
);
setInterval(() => {
  const el = document.querySelector(".count");
  if (el && cards[0]) el.textContent = `${secondsLeft(cards[0], Date.now())} s`;
}, 500);
void listen("approvals-changed", () => void load());
void load();
