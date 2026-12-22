# Use your own internet connection

For anyone whose bot uses its computer on websites that block or question datacenter traffic (Reddit, X, Google,
banks), and for admins who run Inferazo on their own server.

A bot's computer normally browses from the server it runs on. Many sites treat a datacenter address with suspicion:
more sign-in checks, CAPTCHAs, "new device" emails, or a block. **Inferazo Connect** is a small program you run on
your own computer. While it runs, your bots' browsing goes out through your internet connection, so websites see
the same address your own logins come from. This is what Grok Bot's desktop app does with "Route Bot's traffic
through this computer".

## Switching it on

**With the Inferazo desktop app** there is nothing to run: sign in in the app and it connects itself (Settings →
Permissions → Network shows **This desktop app**, with **Connect this desktop app** if it has not). It routes while
the app is open, also from the tray with the window closed. See [the desktop app](../desktop.md).

Without the app:

1. Open **Settings → Permissions** and scroll to **Network**.
2. Click **Connect this computer**. A command appears, with a one-time code (it works once, for 15 minutes).
3. On your computer, get Inferazo Connect (below) and run the command, for example
   `inferazo-connect pair izp1.eyJh…`. It says **Online now** and keeps running. Leave it open.
4. Back in Settings, the computer shows **Online now** and **Route Bot's traffic through this computer** is on. The
   line under the switch counts the connections routed this session.

Connecting your first computer switches routing on. You can switch it off at any time; the computer stays in your
Devices list.

### Getting Inferazo Connect

It is one small program file (about 7 MB) for your system; nothing to install around it. Your admin gives you the
file for your computer:

| Your computer                               | File                                          |
| ------------------------------------------- | --------------------------------------------- |
| Mac with Apple silicon (M1 and later)       | `inferazo-connect-macos-arm64`                |
| Mac with an Intel processor                 | `inferazo-connect-macos-x64`                  |
| Windows                                     | `inferazo-connect-windows-x64.exe`            |
| Linux (x86-64 / ARM, e.g. a Raspberry Pi 4) | `inferazo-connect-linux-x64` / `-linux-arm64` |

1. Put the file where you keep programs and open a terminal there. On a Mac or Linux, make it runnable once:
   `chmod +x inferazo-connect-macos-arm64`.
2. Run the command Settings showed you, with the file's name: `./inferazo-connect-macos-arm64 pair izp1.…` (on
   Windows: `.\inferazo-connect-windows-x64.exe pair izp1.…`).
3. The file is not signed with a publisher certificate yet, so the computer warns the first time. On a Mac, if it
   says it cannot check the developer: open System Settings → Privacy & Security and click **Open Anyway** (or run
   `xattr -d com.apple.quarantine inferazo-connect-macos-arm64` once). On Windows, SmartScreen: **More info → Run
   anyway**. Your admin can check the file against the `SHA256SUMS` list that comes with it.

Admins build the files with `sh apps/connect/build.sh` (needs Go, see apps/connect/go.mod; one machine builds all
five) or with the `connect-client` workflow in the repository.

| Command                        | What it does                                                         |
| ------------------------------ | -------------------------------------------------------------------- |
| `inferazo-connect pair <code>` | Connects this computer (`--name "Studio Mac"` to name it), then runs |
| `inferazo-connect`             | Connects again with the saved token and stays connected (Ctrl-C)     |
| `inferazo-connect status`      | Says which workspace it is connected to                              |
| `inferazo-connect forget`      | Deletes the saved token on this computer                             |
| `--no-local`, `--verbose`      | Never open your allowed local addresses; print each site opened      |
| `--events`                     | One JSON line per event (online, opened, refused, closed) on stdout  |

The token is saved only on that computer, readable only by you (`~/Library/Application Support/inferazo-connect/`
on a Mac, `~/.config/inferazo-connect/` on Linux, `%APPDATA%\inferazo-connect\` on Windows).

## When your computer isn't connected

The bot browses from the server, as before. The first time in a chat (at most once every 12 hours) it says:

> Your computer isn't connected, so I'm browsing from our server — some sites may block or ask for checks.

If your computer drops off in the middle of a task, the rest of the task continues from the server.

## Devices

The list shows each computer's name, **Online now** (with its count) or when it was last seen. **Rename** changes
its name. **Remove** stops it at once: its token no longer works, its connection is closed, and it has to be
connected again with a new code. An admin can remove anyone's computer.

## Allowed local addresses

Some tasks need something on your own network: the NAS page, a printer, a router. Under **Allowed local addresses**
list exactly what the bot may open, one per line:

| Entry                 | Means                                                           |
| --------------------- | --------------------------------------------------------------- |
| `nas.local`           | that name, ports 80 and 443                                     |
| `192.168.1.20:8080`   | that address and port                                           |
| `192.168.1.0/24:8080` | any address in the range, on that port (a range needs its port) |

- These addresses open **only through your connected computer**, never from the server.
- **The bot asks you every time** it opens one, whatever your review mode (even Never ask): an approval card names
  the address. Nothing else on your network is reachable.
- Never allowed: `localhost` and `127.x` (the bot's computer has its own), link-local addresses (`169.254.x`, cloud
  metadata), multicast.
- The list is checked twice: by the server, and by Inferazo Connect on your computer, which keeps its own copy signed
  for that one computer (a change reaches it within a minute; the server applies it at once).
- On app.inferazo.com this works too, because the traffic goes through your own computer. The hosted server still
  never opens a private address itself.

Reaching machines on a Tailscale network is not part of this yet. A `.local` name that only multicast DNS (Bonjour,
Avahi) answers may not be found by the program, notably on Linux, where it uses its own DNS client (`/etc/hosts`
and `/etc/resolv.conf`): list the device's address instead (`192.168.1.20:5000`).

## What is safe, and what to know

**What your computer does.** It opens one outgoing, encrypted connection (WebSocket over TLS) to the Inferazo
server. Nothing listens on your computer and no port is opened on your router. Through that connection the server
asks it to open connections to websites, and it pipes the bytes.

**What it can see.** Public websites are opened only on port 443 (https), so what passes through your computer is
the encrypted conversation between the bot's browser and the website: it cannot read the pages, and neither can
anyone on your network. Plain-http pages of public sites are fetched from the server, not through your computer.
Your own allowed local addresses are the exception: a plain-http NAS page passes through your computer as is, as it
would if you opened it yourself.

**What it refuses on its side**, whatever the server asks: any port other than 443 for public sites, and any name
that resolves on your network to a private, loopback or link-local address (so a website cannot trick it into
reaching your router or other devices), except the addresses you listed.

**Whose traffic.** Only tasks you started, or that a bot does for you, go through your computers. Other people's
bots never use your connection; the server checks the person and the workspace on every connection.

**Your address is now the one sites see.** That is the point, and it means a bot's actions are tied to your
connection. Every rule still applies before anything leaves through your computer: the sites the computer may open,
the hosted limits, send caps and approvals, the transfer budget per task, and per-computer caps (64 connections at
once, 600 new a minute, about 64 Mbit/s by default). If a bot misbehaved on a site, the site would see your address,
so keep approvals on for posting and sending.

**What is recorded.** For each task, which sites went through which of your computers and how many connections (host
names only, never pages, paths or content), in the activity log as "A bot's computer browsed through a person's own
internet connection". Connecting, removing, settings changes and each opened local address are logged too.

**Tokens.** The one-time code and the computer's token are random; the server stores only their SHA-256. The
token is good for one computer of one person in one workspace. The tunnel itself uses short tickets (60 seconds)
the app signs; a removed computer, or a person who left the workspace, cannot get a new one.

## On your own server

- It works the same on an install, and is off until someone connects a computer. It is most useful when the server
  sits in a datacenter or the office and people work from home.
- Start the stack with the `computers` profile and route `/connect/tunnel` (WebSocket) to the egress proxy, like
  `/desk/`: see [reverse proxy](../self-hosting/reverse-proxy.md). People's computers also call
  `/api/connect/pair` and `/api/connect/ticket`, so these three paths must be reachable from where people work.
- Caps per connected computer: `CONNECT_MAX_STREAMS` (64), `CONNECT_MAX_NEW_PER_MINUTE` (600), `CONNECT_MAX_MBPS`
  (64, megabits a second into the bot's computer). The host port is `CONNECT_PORT` (3130 on an install, 5042 for
  app.inferazo.com).

Related pages: [Computers](computers.md), [Permissions](../admin/approvals.md).
