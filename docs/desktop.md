# The Inferazo desktop app (apps/desktop)

A Mac, Windows and Linux app that is a **window onto an Inferazo server**, the way Grok Bot's Mac app is a window
onto Grok's cloud. Bots, chats, files and routines live on the server, so a team works exactly as in the browser
(same workspace, same bots, same approvals), and the browser keeps working: the app adds nothing the server depends
on. What the app adds is what only a program on the person's own computer can do:

- **Inferazo Connect, built in**: "Route Bot's traffic through this computer" works while the app is open, with no
  terminal (it runs the Go client from `apps/connect` as a sidecar).
- **This computer**: a bot may ask to read a file the person picks or to run one command on their computer, and
  every request waits for the person's **Allow** in the app's own window ("Open files and run tasks here — Ask every
  time"). Off until switched on.
- A tray (menu bar) icon with the Connect state and what needs the person, notifications, Open at Login, updates.

Stack: Tauri 2 (Rust + the system WebView), no bundled browser. The app's own pages (server chooser, Desktop
Settings, the approval card) are plain TypeScript built by esbuild (`ui/`); the server's UI is loaded from the server.

## Choosing a server

First run: **Welcome to Inferazo — Choose where Inferazo runs** (copied from Rakazo's first run):

| Choice          | What happens                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inferazo Cloud   | `https://app.inferazo.com`; the first time it opens `/cloud/start` (sign up or sign in, workspace, plan). Nothing to install.                                                                                                                                                                                                                                                                                                          |
| This computer   | v1 finds an Inferazo install (a folder with `infra/docker-compose.onprem.yml`, looked for in `~/inferazo`, `~/inferazo-stack`, `~/Documents/...`, or typed) and starts it with Docker, showing **Starting Inferazo… → Waiting for Inferazo to answer… → Inferazo is ready.** and a **>\_ Technical details** log. It also asks where the bots' desktops run (below). Without Docker it says so and links Docker and the install guide. |
| Existing server | **Server address** (`https://inferazo.example.com`; plain http only for this computer or an office network address such as `http://192.168.1.20:3000`, `*.local` or a one-word name, shown as "Office network, not encrypted"; custom headers need https), optional **Headers** (`Name: value` per line, e.g. Cloudflare Access service-token headers), **Check connection** (reads `GET /api/health`, which now answers `{ok, service: "inferazo", version, mode}`), **Continue**.                                                                                                                           |

Also: **Add server from pairing link** (paste what Settings → Permissions → Network → Connect this computer shows,
`izp1.…` or the whole `inferazo-connect pair …` command: the link names the server and pairs this computer with it),
and the `inferazo://pair?code=izp1…` deep link, which opens that form filled in (adding a server is always the
person's click).

Several servers can be saved. The window title names the current one ("Inferazo — Team"); the **Server** menu (app
menu and tray) lists them with a check mark to switch, **Change Server / Add a Server…**, **Add Server from Pairing
Link…**, **Forget This Server…** (Desktop Settings has Forget per server, with an in-page second click instead of a
dialog). Forgetting removes the server, its headers and its device token from this computer. A native title-bar
switcher widget is a follow-up; Tauri windows that show a remote page cannot draw our own controls into the title
bar without an overlay webview.

### Where things are kept

| What                                          | Where                                                                                                                                                                               |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Servers (name, address, kind), switches       | `servers.json` in the app's config folder (`~/Library/Application Support/com.inferazo.desktop/` on a Mac). No secrets.                                                             |
| Custom headers, Inferazo Connect device token | The OS keychain (macOS Keychain, Windows Credential Manager, Secret Service on Linux), service `com.inferazo.desktop`, keys `<server id>/headers` and `<server id>/connect-device`. |
| The Connect client's device file              | Written (0600) only while the sidecar runs, removed when it stops (the Go client reads its token from a file; TODO: pass it by environment).                                        |
| This computer's log                           | `this-computer.log` in the app's log folder (`~/Library/Logs/com.inferazo.desktop/`): every request, answer, command, exit code and chosen file name; never output or file text.    |

Headers go on the app's own calls (Check connection, pairing, This computer). The window's pages do not carry them:
WebView navigation cannot add headers, so a proxy such as Cloudflare Access shows its own sign-in in the window, as
in a browser. The Connect sidecar does not send them yet either (TODO in `src-tauri/src/sidecar.rs`).
`Authorization`, `Cookie`, `Host` and similar headers cannot be set.

## Sign-in

The web app signs in inside the window, as in a browser (email and password, magic link, SSO/OIDC through Dex or the
company's provider). The app is not a separate login. **Not done yet:** providers that refuse embedded WebViews
(Google may answer `disallowed_useragent`) need a browser hand-off: open sign-in in the system browser and come back
through `inferazo://signin?code=…`. The app registers the `inferazo://` scheme; the server side (a one-time code
that creates a session for the WebView) is a follow-up.

## The desktop flag (for the web app)

The app injects `window.__INFERAZO_DESKTOP__` into the **selected server's pages only** (an initialization script
that checks `location.origin`), with `version`, `platform`, `server` and four calls: `info()`, `status()`,
`pair(code)`, `openSettings()` (`apps/web/lib/desktop.ts`). The IPC behind them is allowed for that server's origin
only (a capability added at run time for the chosen server) and each command checks the calling page's origin again.
Nothing else the app can do is reachable from a server page; in particular the approval commands are refused
("not allowed by ACL", checked in a live test with a stub server, 18 Dec).

The web app uses it to:

- pair the desktop by itself once the person is signed in (`apps/web/app/(app)/desktop-bridge.tsx`): the page makes
  a pairing code (`POST /api/settings/network/devices`) and hands it to `pair()`; the app checks the code names the
  same server, pairs (`POST /api/connect/pair`) and keeps the token in the keychain. Not again after the person
  removed the desktop in Settings (the app remembers), and not when bots' computers are not set up on the server;
- show a **This desktop app** card in Settings → Permissions → Network (version, Connect state, **Connect this
  desktop app**, and This computer's state with a **Desktop Settings…** button). The This computer switch itself
  lives only in the app's own Desktop Settings, so no web page can switch it on.

## Inferazo Connect in the app

The selected server's Connect runs as `inferazo-connect run --events` with `INFERAZO_CONNECT_CONFIG` pointing at the
device file (`src-tauri/src/sidecar.rs`): JSON event lines (online, opened with the routed count, unreachable,
closed) become the tray line ("Routing bots' traffic · 25 connections") and the Desktop Settings row; it is restarted
with backoff (1 s doubling to 60 s, reset after it was online); exit code 2 (removed in Settings, or the token no
longer valid) stops it, forgets the token and does not pair again on its own. Switching server stops it and starts
the new server's. The binary is bundled (Tauri `externalBin`, built by `scripts/build-sidecar.sh`, about 7 MB); an
`inferazo-connect` on PATH is used when a build has none.

## This computer

Grok Bot's "Open files and run tasks here — Ask every time".

- **Bot side** (`packages/bots/src/this-computer-tool.ts`, wired in `apps/worker/src/deps.ts`): tools
  `this_computer.open_file` (reason) and `this_computer.run` (command, optional cwd, reason), connector
  `this_computer`, off for every bot until its maker ticks "This computer" in the bot editor's "Can reach" list. They are listed
  only while someone in the workspace has the app open with the switch on. The call goes to the web app's internal
  API (bearer token derived from APP_SECRET), waits up to 200 s for the answer, and gives the bot the output or the
  file text fenced as data.
- **Whose computer:** the person who approved the call, else the person who wrote to the bot (`botRuns.createdBy`).
  Never the bot's maker by default; a routine with nobody asking is refused.
- **Server side** (`apps/web/lib/server/this-computer.ts`): requests wait in memory (3 minutes at most; a restart
  loses only unanswered ones and the bot is told nobody answered); the app long-polls
  `POST /api/desktop/this-computer/poll` (25 s, its Inferazo Connect device token, `enabled` in the body) and answers
  `POST /api/desktop/this-computer/<id>`. Only that person's device in that workspace gets or answers a request.
  Activity log: `this_computer.requested`, `.approved` (exit code or file name and size), `.denied`, `.expired`, with
  the command; never output or file text.
- **The card** (`approve.html`, `src-tauri/src/approval.rs`): the bot, the exact command and folder (or "You choose
  one file; only that file's text is sent"), the bot's reason, who asked, which server. Default No: Deny has the
  focus, keys never allow (Enter and Space reach only Deny), Allow takes a real mouse click and only after the card
  has been on screen 1.5 s, the window appears in front without taking the keyboard, a card left alone is a No
  after 120 s, closing the window answers nothing (the card still expires), a second answer changes nothing, at most
  5 wait at once, switching This computer off answers every waiting card No, and Quit answers them No too.
- **What runs:** `run` uses `/bin/sh -c` (`cmd /C` on Windows) as the signed-in person, in their home folder or the
  given folder, 60 s limit (then killed), 64 KB of output kept. `open_file` opens the native file picker; a text file
  up to 256 KB is sent (binary files are refused for now; no file chosen is a No).
- **Nothing runs when the app is closed or the switch is off**: the app does not poll then, and the server refuses
  the request at once ("Their desktop app is not open with This computer switched on").
- Pairing is shared with Inferazo Connect, so This computer needs a server with bots' computers set up
  (`connectAvailable()`); decoupling the device from Connect is a follow-up.

## Tray, menus, quitting

- Tray: the Connect line, "This computer: asks every time / off", **Needs you (n)…** when cards wait, **Open
  Inferazo**, the Server menu, **Desktop Settings…**, **Quit (bots keep running on the server)**.
- App menu: the standard Edit and Window menus, **Server**, and **Desktop** (Desktop Settings… ⌘,, Requests for This
  Computer…, Check for Updates…, **Close Window, Keep Routing** ⌘W, **Quit (bots keep running on the server)** ⌘Q).
- Closing the server's window keeps the app in the tray, so routing and This computer go on. Quitting stops only
  Connect and This computer (and answers waiting cards No): bots, chats and routines run on the server anyway.
- **Open at Login** (Desktop Settings) starts the app hidden in the tray (`--hidden`).
- Notifications: a new This computer request ("Inferazo needs you").

## Updates

The Tauri updater is configured (`plugins.updater` in `src-tauri/tauri.conf.json`: GitHub releases'
`latest.json`) but **off until the owner makes an update signing key**: `pubkey` is empty, so Check for Updates says
"Updates are not set up in this build". To switch on:

1. `pnpm --filter @inferazo/desktop tauri signer generate -w ~/.tauri/inferazo-updater.key` (keep the private key
   and its password out of the repo);
2. put the public key in `plugins.updater.pubkey`, set `bundle.createUpdaterArtifacts` to `true`;
3. build with `TAURI_SIGNING_PRIVATE_KEY` (and `_PASSWORD`) in the environment, and publish the `.tar.gz`/`.sig`
   files and a `latest.json` with each release.

Desktop Settings then shows **Install update**, which downloads, installs and restarts.

## Building, signing and sizes

| Command                                                 | What                                                                                                                                                                                    |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @inferazo/desktop dev`                   | Run it from source (needs Rust, `rustup` toolchain)                                                                                                                                     |
| `cargo test` in `apps/desktop/src-tauri`                | Rust unit tests (server config, keychain, headers, pairing links, approvals, sidecar supervision, command runner, local install, bridge)                                                |
| `pnpm test`                                             | Includes `apps/desktop/test` (the pages' logic), `apps/web/test/this-computer.test.ts`, `desktop.test.ts`, `network-settings.test.tsx`, `packages/bots/test/this-computer-tool.test.ts` |
| `apps/desktop/scripts/release-macos.sh [arm64\|x86_64]` | Build with the sidecar, sign, notarize and staple the app, the DMG, and the standalone `inferazo-connect` macOS binaries (below)                                                        |
| `.github/workflows/desktop.yml`                         | `test` on pushes touching apps/desktop; `bundle` (by hand or a `desktop-v*` tag): unsigned DMG (arm64, x64), NSIS (Windows x64), deb + AppImage (Linux x64), sizes in the run summary   |

**macOS signing (done like the Cliptude desktop app):** `release-macos.sh` runs on the owner's Mac with the Developer
ID certificate in the login keychain (`CODESIGN_IDENTITY`) and a `notarytool store-credentials` profile
(`NOTARY_PROFILE`); no Apple credentials are in CI. It signs every Mach-O inside-out (found by magic number, the
sidecar included) with Hardened Runtime and a secure timestamp (`src-tauri/Entitlements.plist` is empty on purpose:
WebKit's JIT runs in Apple's own processes and the Go sidecar needs none), checks each binary carries the Team ID and
a timestamp, clears extended attributes, notarizes with `notarytool submit` + polling `notarytool info`, staples the
app, builds an APFS DMG, checks the app inside the mounted DMG with `codesign --verify --deep --strict`, signs,
notarizes and staples the DMG. It also signs and notarizes `release/inferazo-connect-macos-arm64` and `-x64` (the
standalone Connect download; a bare binary cannot be stapled, so Gatekeeper checks its ticket online). For now it
uses the Cliptude Developer ID (team 826TRZFDY9) and the `cliptude-notary` profile on the owner's Mac (owner's
decision, 18 Dec); an Inferazo-named certificate replaces it later.

**Windows:** not signed yet (no certificate). SmartScreen warns ("More info → Run anyway") until the installer is
signed with an OV/EV code-signing certificate (or Azure Trusted Signing): set `bundle.windows.certificateThumbprint`
(or a `signCommand`) and `timestampUrl` in `tauri.conf.json` on the signing machine, and sign the sidecar too.

**Linux:** AppImage and deb are not signed; publish SHA256 sums.

Sizes (18 Dec 2026, release profile with LTO, `opt-level = "s"`): see the table under "Measured" below.

### Measured

| Build                                      | Size                            |
| ------------------------------------------ | ------------------------------- |
| Inferazo.app, macOS arm64, without sidecar | 6.5 MB                          |
| Inferazo.app, macOS arm64, with sidecar    | 13 MB on disk                   |
| Signed, notarized DMG, macOS arm64         | 5.8 MB (6,080,591 bytes)        |
| inferazo-connect-macos-arm64 / -x64        | 6.6 MB / 7.2 MB, both notarized |

Other platforms: the `bundle` job's summary.

## This computer as the server: Docker Desktop on a Mac (tested 18 Dec 2026)

The local-install path runs the normal on-prem compose under Docker Desktop. The bots' desktops were checked there
with the real desk image and exactly the settings `deskContainerSpec` gives them (uid 65534, read-only root, tmpfs,
no capabilities, no-new-privileges, 1.5 GB memory = swap, 1 CPU, pids 512, init, private IPC, an internal network):

| Protection                                  | Docker Desktop 29.7 (LinuxKit kernel 7.0.12, arm64)                                                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read-only root                              | Holds (`touch /usr/x`: Read-only file system)                                                                                                                   |
| Capabilities, no-new-privileges, seccomp    | Hold (CapEff 0, NoNewPrivs 1, Seccomp 2 with Docker's default profile)                                                                                          |
| Landlock for the bot terminal (`desk-run`)  | Holds: ABI 8 (TCP rules need 4+). Direct connects to the internet and to Chromium's DevTools port refused, `/home/desk` and other processes' `/proc` unreadable |
| No internet except through the egress proxy | Holds: on the internal network nothing outside answers, and `host.docker.internal` does not even resolve                                                        |
| Private-address blocks                      | Done by the egress proxy (Node), the same code as on Linux; not specific to Docker Desktop                                                                      |
| Memory per desktop                          | About 690 MB in use once Chromium is up (limit 1.5 GB). The Docker Desktop VM had 8 GB, so 3–4 desktops at once, beside the rest of the stack                   |

What degrades: everything runs inside Docker Desktop's VM, so the VM's memory setting caps how many desktops run at
once, and the first start pulls about 1.8 GB for the desk image. Docker Desktop's licence needs a paid subscription
for larger companies (more than 250 people or USD 10 million revenue); OrbStack or Colima are alternatives to test.

**Where the bots' desktops run** (asked when starting a local install): **Run desktops on this computer** (the
default; recorded as `DESKTOPS_PROVIDER=local` in `infra/.env.onprem`) or **Use hosted desktops**
(`DESKTOPS_PROVIDER=cloud`). The cloud side is built (docs/cloud-desktops.md): with `DESKTOPS_PROVIDER=cloud` the
server's Settings → Bot's computer → Desktops opens the app.inferazo.com set-up by itself, and linking takes a pair code
from the cloud account.

**app.inferazo.com sign-up:** the stable entry is `https://app.inferazo.com/cloud/start` (sign up or sign in, create
the workspace, then the plan page). The "Inferazo Cloud" choice opens it when the server is added; later starts open the root.

## Mobile

The server-config, keychain, approval and sidecar-policy modules (`config.rs`, `keychain.rs`, `approval.rs`,
`server_api.rs`, `bridge.rs`) have no Tauri dependency, so a Tauri 2 mobile target can reuse them as they are (or
after a move to a small shared crate); the sidecar, local-install and command-runner parts are desktop-only.

## Not done yet

- Sign-in hand-off through the system browser for providers that refuse WebViews (server side).
- Headers in the window's own page loads and in the Connect sidecar; the token by environment instead of a file.
- A bundled database for "This computer" without Docker.
- This computer: binary files, several files, a "remember for this command" rule, a run log page in the web app.
- Windows signing; auto-update signing key; Inferazo-named Apple certificate.
