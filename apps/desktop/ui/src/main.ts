/**
 * The app's own page (index.html): "Welcome to Inferazo — Choose where Inferazo runs" (Inferazo Cloud / This
 * computer / Existing server), Add Server from Pairing Link, and Desktop Settings (servers, This computer, Inferazo
 * Connect, Open at Login, updates). Everything it does goes through the app's commands (src-tauri/src/lib.rs).
 */
import { errText, h, invoke, listen } from "./dom";
import { CHOICES, type ConnectStatus, connectText, headersProblem, type Kind, route, type Server } from "./logic";

interface AppState {
  version: string;
  platform: string;
  servers: Server[];
  selected: string | null;
  settings: { this_computer: boolean; open_at_login: boolean };
  connect: ConnectStatus;
  connect_bundled: boolean;
  waiting: number;
  cloud_url: string;
  updates_configured: boolean;
}
interface Check {
  ok: boolean;
  message: string;
}
interface Detected {
  docker: "missing" | "not_running" | "ready";
  installs: string[];
}

const root = document.getElementById("app")!;
let state: AppState | null = null;

async function load() {
  state = await invoke<AppState>("app_state");
}

function shell(title: string, sub: string, ...body: (Node | null)[]) {
  root.replaceChildren(
    h(
      "main",
      { class: "wrap" },
      h("h1", {}, title),
      sub ? h("p", { class: "sub" }, sub) : null,
      ...body,
      h("p", { class: "foot" }, `Inferazo desktop ${state?.version ?? ""}`),
    ),
  );
}

function status(el: HTMLElement, text: string, kind: "ok" | "err" | "" = "") {
  el.textContent = text;
  el.className = `status ${kind}`;
}

// ---------------------------------------------------------------- chooser

function choose() {
  let kind: Kind = state?.servers.length ? "existing" : "cloud";
  const msg = h("p", { class: "status", role: "status", "aria-live": "polite" });
  const url = h("input", {
    id: "server-url",
    type: "url",
    placeholder: "https://inferazo.example.com",
    autocomplete: "off",
    spellcheck: "false",
  }) as HTMLInputElement;
  const headers = h("textarea", {
    id: "server-headers",
    rows: "3",
    placeholder: "CF-Access-Client-Id: …\nCF-Access-Client-Secret: …",
    spellcheck: "false",
  }) as HTMLTextAreaElement;
  const existing = h(
    "div",
    { class: "more" },
    h("label", { for: "server-url" }, "Server address"),
    url,
    h(
      "details",
      {},
      h("summary", {}, "Headers"),
      h(
        "p",
        { class: "note" },
        "For a proxy in front of the server (Cloudflare Access, a company gateway): one Name: value per line. Kept in this computer's keychain.",
      ),
      headers,
    ),
  );
  const cards = h("div", { class: "choices", role: "radiogroup", "aria-label": "Where Inferazo runs" });
  const draw = () => {
    cards.replaceChildren(
      ...CHOICES.map((c) =>
        h(
          "label",
          { class: `choice${c.kind === kind ? " on" : ""}` },
          h("input", {
            type: "radio",
            name: "where",
            value: c.kind,
            checked: c.kind === kind,
            onchange: () => {
              kind = c.kind;
              draw();
            },
          }),
          h("span", {}, h("strong", {}, c.title), h("span", { class: "note" }, c.says)),
        ),
      ),
    );
    existing.hidden = kind !== "existing";
    checkBtn.hidden = kind !== "existing";
    status(msg, "");
  };
  const checkBtn = h("button", {
    type: "button",
    class: "btn g",
    onclick: async () => {
      const p = headersProblem(headers.value);
      if (p) return status(msg, p, "err");
      status(msg, "Checking…");
      try {
        const r = await invoke<Check>("check_server", { url: url.value, headers: headers.value });
        status(msg, r.message, r.ok ? "ok" : "err");
      } catch (e) {
        status(msg, errText(e), "err");
      }
    },
  });
  checkBtn.textContent = "Check connection";
  const go = h(
    "button",
    {
      type: "button",
      class: "btn",
      onclick: async () => {
        if (kind === "local") return show("local");
        const p = headersProblem(headers.value);
        if (p) return status(msg, p, "err");
        status(msg, "Connecting…");
        try {
          await invoke("add_server", {
            name: kind === "cloud" ? "app.inferazo.com" : "",
            url: kind === "cloud" ? state!.cloud_url : url.value,
            kind,
            headers: kind === "cloud" ? "" : headers.value,
          });
          await load();
          status(msg, "Connected.", "ok");
        } catch (e) {
          status(msg, errText(e), "err");
        }
      },
    },
    "Continue",
  );
  shell(
    "Welcome to Inferazo",
    "Choose where Inferazo runs. Your bots, chats and files live on that server, so you and your team see the same things here and in the browser.",
    cards,
    existing,
    h("div", { class: "row" }, checkBtn, go),
    msg,
    h(
      "p",
      { class: "note" },
      "Have a pairing link from a server's Settings? ",
      h("a", { href: "#link" }, "Add server from pairing link"),
      state?.servers.length ? " · " : "",
      state?.servers.length ? h("a", { href: "#settings" }, "Desktop settings") : "",
    ),
  );
  draw();
}

// ---------------------------------------------------------------- pairing link

function link(code?: string) {
  const msg = h("p", { class: "status", role: "status", "aria-live": "polite" });
  const box = h("textarea", {
    id: "pair-link",
    rows: "3",
    placeholder: "izp1.…  (or the whole inferazo-connect pair … command)",
    spellcheck: "false",
  }) as HTMLTextAreaElement;
  if (code) box.value = code;
  const headers = h("textarea", { id: "pair-headers", rows: "2", spellcheck: "false" }) as HTMLTextAreaElement;
  shell(
    "Add server from pairing link",
    "In the server's Settings → Permissions → Network, choose Connect this computer and paste what it shows. The link names the server and connects this computer to it.",
    h("label", { for: "pair-link" }, "Pairing link"),
    box,
    h(
      "details",
      {},
      h("summary", {}, "Headers"),
      h("p", { class: "note" }, "Only when a proxy guards the server: one Name: value per line."),
      headers,
    ),
    h(
      "div",
      { class: "row" },
      h("button", { type: "button", class: "btn g", onclick: () => show("choose") }, "Back"),
      h(
        "button",
        {
          type: "button",
          class: "btn",
          onclick: async () => {
            status(msg, "Adding the server and connecting this computer…");
            try {
              await invoke("add_server_from_link", { link: box.value, headers: headers.value });
              await load();
              status(msg, "Done.", "ok");
            } catch (e) {
              status(msg, errText(e), "err");
            }
          },
        },
        "Add server",
      ),
    ),
    msg,
  );
}

// ---------------------------------------------------------------- this computer (local install)

async function local() {
  const msg = h("p", { class: "status", role: "status", "aria-live": "polite" });
  const log = h("pre", { class: "log", hidden: true, "aria-label": "Docker output" });
  shell("Run Inferazo on this computer", "Looking for Docker and an Inferazo install…", msg);
  let d: Detected;
  try {
    d = await invoke<Detected>("local_detect");
  } catch (e) {
    return status(msg, errText(e), "err");
  }
  const back = h("button", { type: "button", class: "btn g", onclick: () => show("choose") }, "Back");
  if (d.docker !== "ready") {
    shell(
      "Run Inferazo on this computer",
      d.docker === "missing"
        ? "Inferazo runs here with Docker (its database, search and the bots' desktops are containers). Docker is not installed on this computer yet."
        : "Docker is installed but not running. Open Docker Desktop, wait until it says it is running, then try again.",
      h(
        "div",
        { class: "row" },
        back,
        d.docker === "missing"
          ? h(
              "button",
              { type: "button", class: "btn g", onclick: () => invoke("open_docs", { which: "docker" }) },
              "Get Docker",
            )
          : null,
        h(
          "button",
          { type: "button", class: "btn g", onclick: () => invoke("open_docs", { which: "install" }) },
          "Install guide",
        ),
        h("button", { type: "button", class: "btn", onclick: () => local() }, "Try again"),
      ),
    );
    return;
  }
  const dir = h("input", {
    id: "install-dir",
    type: "text",
    value: d.installs[0] ?? "",
    placeholder: "/Users/you/inferazo-stack",
    spellcheck: "false",
  }) as HTMLInputElement;
  let desktops: "this_computer" | "cloud" = "this_computer";
  const desk = h(
    "div",
    { class: "choices", role: "radiogroup", "aria-label": "Where the bots' desktops run" },
    ...(
      [
        [
          "this_computer",
          "Run desktops on this computer",
          "Each bot's desktop is a container here (about 1.5 GB of memory each while it works).",
        ],
        ["cloud", "Use hosted desktops", "Rent the bots' desktops from app.inferazo.com; nothing heavy runs here."],
      ] as const
    ).map(([v, t, s]) =>
      h(
        "label",
        { class: "choice" },
        h("input", {
          type: "radio",
          name: "desktops",
          value: v,
          checked: v === desktops,
          onchange: () => {
            desktops = v;
          },
        }),
        h("span", {}, h("strong", {}, t), h("span", { class: "note" }, s)),
      ),
    ),
  );
  // Docker's raw output is for when something goes wrong: the link appears only once a start
  // begins, and the output opens by itself if the start fails.
  const details = h(
    "button",
    {
      type: "button",
      class: "linkish",
      hidden: true,
      onclick: () => {
        log.hidden = !log.hidden;
      },
    },
    "Show Docker output",
  );
  shell(
    "Run Inferazo on this computer",
    d.installs.length
      ? "Found an Inferazo install. Start it with Docker; your data stays on this computer."
      : "Give the folder of your Inferazo install (the one with infra/docker-compose.onprem.yml). New here? Follow the install guide first.",
    h("label", { for: "install-dir" }, "Install folder"),
    dir,
    h("p", { class: "label" }, "The bots' desktops"),
    desk,
    h(
      "div",
      { class: "row" },
      back,
      h(
        "button",
        { type: "button", class: "btn g", onclick: () => invoke("open_docs", { which: "install" }) },
        "Install guide",
      ),
      h(
        "button",
        {
          type: "button",
          class: "btn",
          onclick: async () => {
            status(msg, "Starting Inferazo…");
            details.hidden = false;
            try {
              await invoke("local_start", { dir: dir.value, desktops });
              await load();
              status(msg, "Inferazo is ready.", "ok");
            } catch (e) {
              status(msg, errText(e), "err");
              log.hidden = false;
            }
          },
        },
        "Start Inferazo",
      ),
    ),
    msg,
    details,
    log,
  );
  void listen<string>("local-progress", (p) => status(msg, p));
  void listen<string>("local-log", (line) => {
    log.textContent = `${log.textContent ?? ""}${line}\n`.slice(-60_000);
    log.scrollTop = log.scrollHeight;
  });
}

// ---------------------------------------------------------------- desktop settings

function settings() {
  const s = state!;
  const msg = h("p", { class: "status", role: "status", "aria-live": "polite" });
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      await load();
      settings();
      if (done) status(document.querySelector(".status") as HTMLElement, done, "ok");
    } catch (e) {
      status(msg, errText(e), "err");
    }
  };
  const forgetting = new Set<string>();
  const serverRows = s.servers.map((sv) => {
    const row = h(
      "li",
      { class: "srv" },
      h(
        "span",
        {},
        h("strong", {}, sv.name),
        h("span", { class: "note" }, ` ${sv.url}${sv.has_headers ? " · headers in keychain" : ""}`),
      ),
    );
    const btns = h("span", { class: "row" });
    if (sv.id !== s.selected)
      btns.append(
        h(
          "button",
          { type: "button", class: "btn g", onclick: () => run(() => invoke("select_server", { id: sv.id })) },
          "Open",
        ),
      );
    else btns.append(h("span", { class: "pill" }, "Current"));
    const forget = h("button", { type: "button", class: "btn g" }, "Forget");
    forget.addEventListener("click", () => {
      // In-page confirmation: a second click within the row, never a browser dialog.
      if (!forgetting.has(sv.id)) {
        forgetting.add(sv.id);
        forget.textContent = "Click again to forget";
        forget.classList.add("danger");
        return;
      }
      void run(() => invoke("forget_server", { id: sv.id }), "Server forgotten");
    });
    btns.append(forget);
    row.append(btns);
    return row;
  });
  const sw = (id: string, on: boolean, cb: (v: boolean) => void) =>
    h("input", {
      id,
      type: "checkbox",
      role: "switch",
      checked: on,
      onchange: (e: Event) => cb((e.target as HTMLInputElement).checked),
    });
  const upd = h("p", { class: "note" });
  shell(
    "Desktop settings",
    "",
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Servers"),
      h("ul", { class: "list" }, ...serverRows),
      h(
        "div",
        { class: "row" },
        h("a", { class: "btn g", href: "#choose" }, "Add a server…"),
        h("a", { class: "btn g", href: "#link" }, "Add server from pairing link…"),
      ),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "For this computer"),
      h(
        "label",
        { class: "toggle", for: "tc" },
        h(
          "span",
          {},
          h("strong", {}, "Open files and run tasks here — Ask every time"),
          h(
            "span",
            { class: "note" },
            "A bot may ask to read a file you choose or to run one command on this computer. Each request shows the exact command and waits for your Allow; nothing runs when the app is closed.",
          ),
        ),
        sw("tc", s.settings.this_computer, (v) => void run(() => invoke("set_this_computer", { on: v }))),
      ),
      h(
        "div",
        { class: "toggle" },
        h(
          "span",
          {},
          h("strong", {}, "Route Bot's traffic through this computer"),
          h("span", { class: "note" }, connectText(s.connect, s.connect_bundled)),
        ),
        h("button", { type: "button", class: "btn g", onclick: () => run(() => invoke("connect_retry")) }, "Reconnect"),
      ),
      h(
        "label",
        { class: "toggle", for: "login" },
        h(
          "span",
          {},
          h("strong", {}, "Open at Login"),
          h("span", { class: "note" }, "Starts in the tray, so routing works after a restart."),
        ),
        sw("login", s.settings.open_at_login, (v) => void run(() => invoke("set_open_at_login", { on: v }))),
      ),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Updates"),
      upd,
      h(
        "div",
        { class: "row" },
        h(
          "button",
          {
            type: "button",
            class: "btn g",
            onclick: async () => {
              upd.textContent = "Checking…";
              try {
                upd.textContent = await invoke<string>("check_updates", { install: false });
              } catch (e) {
                upd.textContent = errText(e);
              }
            },
          },
          "Check for updates",
        ),
        h(
          "button",
          {
            type: "button",
            class: "btn",
            hidden: !s.updates_configured,
            onclick: async () => {
              upd.textContent = "Installing… Inferazo restarts when it is done.";
              try {
                upd.textContent = await invoke<string>("check_updates", { install: true });
              } catch (e) {
                upd.textContent = errText(e);
              }
            },
          },
          "Install update",
        ),
      ),
    ),
    msg,
  );
}

async function show(view?: string) {
  if (view && location.hash !== `#${view}`) {
    location.hash = view;
    return;
  }
  await load();
  const r = route(location.hash);
  if (r.view === "settings") settings();
  else if (r.view === "link") link(r.code);
  else if (r.view === "local") void local();
  else if (r.view === "opening")
    shell(
      `Opening ${r.code || "your server"}…`,
      "Its window appears as soon as the first page has loaded. A busy server can take a minute.",
      h("p", { class: "status", role: "status", "aria-live": "polite" }, "Loading…"),
      h("div", { class: "row" }, h("a", { class: "btn g", href: "#choose" }, "Choose another server")),
    );
  else choose();
}

window.addEventListener("hashchange", () => void show());
void listen("state-changed", async () => {
  if (route(location.hash).view !== "settings") return;
  await load();
  settings();
});
void show();
