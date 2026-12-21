#!/usr/bin/env python3
"""
Inferazo meeting bot: joins a meeting as a visible, named guest through the meeting's own web client, announces
itself in the meeting chat, records the meeting's sound (Chromium -> PulseAudio null sink -> ffmpeg), keeps the
participant list, and leaves when the meeting ends, when it is removed, when it is alone, or at the time limit.

Environment:
  MEET_URL            meeting link (Teams, Zoom, Jitsi)             required
  MEET_NAME           shown name, default "Inferazo notes (recording)"
  MEET_ANNOUNCE       chat message on joining
  MEET_MAX_MINUTES    hard stop, default 120
  MEET_ALONE_SECONDS  leave after this long with nobody else there, default 60
  MEET_LOBBY_SECONDS  give up if not admitted within this, default 300
  MEET_OUT            output folder, default /out (meeting.ogg, meta.json, screen.mp4)
  MEET_SPEAKER_FILE   test only: join unmuted and "speak" this WAV (a second, speaking participant)
  MEET_RECORD_SCREEN  1 = also record the bot's screen to screen.mp4 (tests and demos)
  MEET_IGNORE_CERT    1 = accept a self-signed certificate (local test server only)
  MEET_ZOOM_SIGNATURE Zoom only: join through Zoom's Meeting SDK for web instead of as a web guest. A Meeting SDK JWT
                      for this one meeting, with MEET_ZOOM_SDK_KEY, MEET_ZOOM_NUMBER, MEET_ZOOM_PASSCODE,
                      MEET_ZOOM_SDK_VERSION and MEET_ZOOM_SDK_ORIGIN (https://source.zoom.us). The SDK is Zoom's
                      software under Zoom's terms: it is not in this image, the browser loads it from Zoom at run time
  MEET_PROXY          http://host:port: all web traffic through this proxy (the on-prem egress proxy, which lets
                      through only the meeting's hosts); WebRTC media then goes over TURN/TCP through it, never UDP

Progress goes to stdout as JSON lines: {"event": "joined" | "announced" | "participants" | "waiting" | "left" |
"error", ...}. The exit code is 0 when it joined and recorded, 2 when it could not join.
"""
import json
import os
import re
import functools
import http.server
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

import websocket

URL = os.environ.get("MEET_URL", "")
NAME = os.environ.get("MEET_NAME", "Inferazo notes (recording)")
ANNOUNCE = os.environ.get(
    "MEET_ANNOUNCE",
    "Hello, I am Inferazo notes. I am recording this meeting's sound to write notes for the organiser. "
    "Remove me from the meeting if you do not want that.",
)
MAX_SECONDS = int(float(os.environ.get("MEET_MAX_MINUTES", "120")) * 60)
ALONE_SECONDS = int(os.environ.get("MEET_ALONE_SECONDS", "60"))
LOBBY_SECONDS = int(os.environ.get("MEET_LOBBY_SECONDS", "300"))
OUT = os.environ.get("MEET_OUT", "/out")
SPEAKER = os.environ.get("MEET_SPEAKER_FILE", "")
RECORD_SCREEN = os.environ.get("MEET_RECORD_SCREEN") == "1"
IGNORE_CERT = os.environ.get("MEET_IGNORE_CERT") == "1"
PROXY = os.environ.get("MEET_PROXY", "")
PORT = 9222
WEB_PORT = 8377
WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
ZOOM_SDK = bool(os.environ.get("MEET_ZOOM_SIGNATURE"))
procs = []


def emit(event, **kw):
    print(json.dumps({"event": event, "t": round(time.time(), 1), **kw}), flush=True)


def platform_of(url):
    host = urllib.parse.urlparse(url).hostname or ""
    if host.endswith("teams.microsoft.com") or host.endswith("teams.live.com"):
        return "teams"
    if host.endswith("zoom.us") or host.endswith("zoom.com"):
        return "zoom"
    return "jitsi"


def start(cmd, **kw):
    p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw)
    procs.append(p)
    return p


def stop_all():
    for p in reversed(procs):
        if p.poll() is None:
            p.send_signal(signal.SIGINT if p.args and "ffmpeg" in str(p.args[0]) else signal.SIGTERM)
    for p in reversed(procs):
        try:
            p.wait(timeout=10)
        except Exception:
            p.kill()


class Cdp:
    """A minimal Chrome DevTools Protocol client over Chromium's local port."""

    def __init__(self):
        targets = []
        for _ in range(100):
            try:
                targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json", timeout=2))
                if any(t.get("type") == "page" for t in targets):
                    break
            except Exception:
                pass
            time.sleep(0.2)
        page = next(t for t in targets if t.get("type") == "page")
        self.ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=30, suppress_origin=True)
        self.n = 0

    def call(self, method, **params):
        self.n += 1
        mid = self.n
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params}))
        while True:
            m = json.loads(self.ws.recv())
            if m.get("id") == mid:
                if "error" in m:
                    raise RuntimeError(m["error"].get("message"))
                return m.get("result", {})

    def js(self, expr):
        r = self.call("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in r:
            return None
        return r.get("result", {}).get("value")

    def wait(self, expr, seconds, every=0.5):
        end = time.time() + seconds
        while time.time() < end:
            v = self.js(expr)
            if v:
                return v
            time.sleep(every)
        return None


# ---------------------------------------------------------------------------------------------------------------
# Meeting clients. Each knows how to join as a named guest with camera and microphone off, post a chat message,
# list participants and tell whether it is still in the meeting.

JS_CLICK_TEXT = """(t => { const b = [...document.querySelectorAll('button, a, [role=button]')]
  .find(e => (e.innerText || e.getAttribute('aria-label') || '').trim().toLowerCase().includes(t)); if (b) { b.click(); return true } return false })"""

JS_TYPE = """((sel, v) => { const e = document.querySelector(sel); if (!e) return false; e.focus();
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set; set.call(e, v);
  e.dispatchEvent(new Event('input', {bubbles: true})); e.dispatchEvent(new Event('change', {bubbles: true})); return true })"""


class Jitsi:
    name = "jitsi"

    def url(self, u):
        base = u.split("#")[0]
        cfg = {
            "config.prejoinConfig.enabled": "false",
            "config.prejoinPageEnabled": "false",
            "config.startWithAudioMuted": "false" if SPEAKER else "true",
            "config.startWithVideoMuted": "true",
            "config.disableDeepLinking": "true",
            # Newer Jitsi skips the microphone when the pre-join screen is off; the test speaker needs it.
            "config.disableInitialGUM": "false" if SPEAKER else "true",
            "userInfo.displayName": json.dumps(NAME),
        }
        return base + "#" + "&".join(f"{k}={urllib.parse.quote(v)}" for k, v in cfg.items())

    # The conference object lives in the Redux store in current Jitsi Meet (APP.conference._room in older ones).
    CONF = "(window.APP && APP.store && (APP.store.getState()['features/base/conference'] || {}).conference) || (window.APP && APP.conference && APP.conference._room)"

    def join(self, c):
        return c.wait(f"!!({self.CONF}) && !!(({self.CONF}).isJoined ? ({self.CONF}).isJoined() : true)", LOBBY_SECONDS)

    def in_meeting(self, c):
        return bool(c.js(f"!!({self.CONF})"))

    def participants(self, c):
        return c.js(
            "(() => { const s = APP.store.getState()['features/base/participants'] || {}; const r = s.remote;"
            " const list = r instanceof Map ? [...r.values()] : Object.values(r || {});"
            " return list.filter(p => !p.local && !p.fakeParticipant).map(p => p.name || 'Guest') })()"
        ) or []

    def announce(self, c, text):
        return bool(c.js(f"(({self.CONF}).sendTextMessage({json.dumps(text)}), true)"))

    def title(self, c):
        return c.js(f"(({self.CONF}).getName ? ({self.CONF}).getName() : document.title)") or ""

    def leave(self, c):
        c.js("APP.conference.hangup(false)")


class Teams:
    """Teams web client, anonymous guest join ("Continue on this browser"). Needs a meeting that admits guests."""

    name = "teams"

    def url(self, u):
        return u

    def join(self, c):
        c.wait(JS_CLICK_TEXT + "('continue on this browser')", 30)
        if not c.wait("!!document.querySelector('input[data-tid=prejoin-display-name-input], input[placeholder*=name i]')", 60):
            if c.js("/sign in/i.test(document.body.innerText)"):
                raise RuntimeError("teams_sign_in_required")
            raise RuntimeError("teams_prejoin_not_found")
        c.js(JS_TYPE + f"('input[data-tid=prejoin-display-name-input], input[placeholder*=name i]', {json.dumps(NAME)})")
        # Camera and microphone off before joining.
        c.js("[...document.querySelectorAll('[data-tid=toggle-video][aria-checked=true],[data-tid=toggle-mute][aria-checked=true]')].forEach(e=>e.click())")
        c.wait(JS_CLICK_TEXT + "('join now')", 20)
        emit("waiting", where="lobby")
        return c.wait("!!document.querySelector('#hangup-button, [data-tid=hangup-main-btn], button[aria-label*=Leave i]')", LOBBY_SECONDS)

    def in_meeting(self, c):
        return bool(c.js("!!document.querySelector('#hangup-button, [data-tid=hangup-main-btn], button[aria-label*=Leave i]')"))

    def participants(self, c):
        c.js("(document.querySelector('#roster-button, [data-tid=roster-button]')||{click(){}}).click()")
        return c.js("[...document.querySelectorAll('[data-tid^=participantsInCall] [title], li[role=treeitem] span[title]')].map(e=>e.title).filter(Boolean)") or []

    def announce(self, c, text):
        c.js("(document.querySelector('#chat-button, [data-tid=chat-button]')||{click(){}}).click()")
        ok = c.wait("!!document.querySelector('[data-tid=ckeditor] , div[role=textbox][contenteditable=true]')", 15)
        if not ok:
            return False
        c.js("document.querySelector('[data-tid=ckeditor], div[role=textbox][contenteditable=true]').focus()")
        c.call("Input.insertText", text=text)
        c.call("Input.dispatchKeyEvent", type="keyDown", key="Enter", code="Enter", windowsVirtualKeyCode=13)
        c.call("Input.dispatchKeyEvent", type="keyUp", key="Enter", code="Enter", windowsVirtualKeyCode=13)
        return True

    def title(self, c):
        return c.js("document.title") or ""

    def leave(self, c):
        c.js("(document.querySelector('#hangup-button, [data-tid=hangup-main-btn], button[aria-label*=Leave i]')||{click(){}}).click()")


class Zoom:
    """Zoom web client (app.zoom.us/wc/join). Zoom may ask guests to sign in or solve a CAPTCHA; then it stops."""

    name = "zoom"

    def url(self, u):
        p = urllib.parse.urlparse(u)
        m = re.search(r"/(?:j|wc/join|wc)/(\d+)", p.path)
        if not m:
            return u
        q = urllib.parse.parse_qs(p.query)
        pwd = q.get("pwd", [""])[0]
        return f"https://app.zoom.us/wc/join/{m.group(1)}" + (f"?pwd={urllib.parse.quote(pwd)}" if pwd else "")

    def join(self, c):
        if not c.wait("!!document.querySelector('#input-for-name, input[name=inputname]')", 60):
            if c.js("/sign in|captcha|verify you are human/i.test(document.body.innerText)"):
                raise RuntimeError("zoom_sign_in_or_captcha")
            raise RuntimeError("zoom_name_field_not_found")
        c.js(JS_TYPE + f"('#input-for-name, input[name=inputname]', {json.dumps(NAME)})")
        c.wait(JS_CLICK_TEXT + "('join')", 20)
        if c.wait("/captcha|verify you are human|sign in to join/i.test(document.body.innerText)", 8):
            raise RuntimeError("zoom_sign_in_or_captcha")
        c.wait(JS_CLICK_TEXT + "('join audio by computer')", 30)
        emit("waiting", where="waiting room")
        return c.wait("!!document.querySelector('.footer-button__leave-btn, button[aria-label*=Leave i]')", LOBBY_SECONDS)

    def in_meeting(self, c):
        return bool(c.js("!!document.querySelector('.footer-button__leave-btn, button[aria-label*=Leave i]')"))

    def participants(self, c):
        return c.js("[...document.querySelectorAll('.participants-item__display-name')].map(e=>e.innerText)") or []

    def announce(self, c, text):
        c.js(JS_CLICK_TEXT + "('chat')")
        if not c.wait("!!document.querySelector('.chat-box__chat-textarea, [contenteditable=true]')", 15):
            return False
        c.js("document.querySelector('.chat-box__chat-textarea, [contenteditable=true]').focus()")
        c.call("Input.insertText", text=text)
        c.call("Input.dispatchKeyEvent", type="keyDown", key="Enter", code="Enter", windowsVirtualKeyCode=13)
        return True

    def title(self, c):
        return c.js("document.title") or ""

    def leave(self, c):
        c.js(JS_CLICK_TEXT + "('leave')")
        c.wait(JS_CLICK_TEXT + "('leave meeting')", 5)


class ZoomSdk(Zoom):
    """
    Zoom through the Meeting SDK for web (Zoom's official route for bots). Our own page (web/zoom-sdk.html, served to
    the browser from this container on 127.0.0.1) loads Zoom's SDK from Zoom's servers and joins with the one-meeting
    JWT; it reports through window.__iz. After joining, the page is Zoom's own client view, so the chat and Leave
    steps are the web client's.
    """

    name = "zoom"

    def url(self, u):
        class Quiet(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *a):
                pass

        handler = functools.partial(Quiet, directory=WEB_DIR)
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", WEB_PORT), handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        cfg = {
            "origin": os.environ.get("MEET_ZOOM_SDK_ORIGIN", "https://source.zoom.us").rstrip("/"),
            "version": os.environ.get("MEET_ZOOM_SDK_VERSION", ""),
            "sdkKey": os.environ.get("MEET_ZOOM_SDK_KEY", ""),
            "signature": os.environ.get("MEET_ZOOM_SIGNATURE", ""),
            "meetingNumber": os.environ.get("MEET_ZOOM_NUMBER", ""),
            "passcode": os.environ.get("MEET_ZOOM_PASSCODE", ""),
            "name": NAME,
        }
        return f"http://127.0.0.1:{WEB_PORT}/zoom-sdk.html#" + urllib.parse.quote(json.dumps(cfg))

    def state(self, c):
        return c.js("window.__iz ? window.__iz.state : ''") or ""

    def join(self, c):
        if not c.wait("window.__iz && ['in','waiting','error','ended'].includes(window.__iz.state)", 120):
            raise RuntimeError("zoom_sdk_load_failed")
        if self.state(c) == "error":
            raise RuntimeError(c.js("window.__iz.error") or "zoom_sdk:unknown error")
        if self.state(c) == "waiting":
            emit("waiting", where="waiting room")
            c.wait("window.__iz && window.__iz.state !== 'waiting'", LOBBY_SECONDS)
            if self.state(c) == "error":
                raise RuntimeError(c.js("window.__iz.error") or "zoom_sdk:unknown error")
        if self.state(c) != "in":
            return False
        c.wait(JS_CLICK_TEXT + "('join audio by computer')", 8)
        return True

    def in_meeting(self, c):
        return self.state(c) == "in"

    def participants(self, c):
        return c.js("window.__iz ? window.__iz.participants : []") or []

    def leave(self, c):
        c.js("window.izZoomLeave && window.izZoomLeave()")


CLIENTS = {"jitsi": Jitsi, "teams": Teams, "zoom": Zoom}


def main():
    if not URL.startswith("https://") and not URL.startswith("http://"):
        emit("error", code="bad_url")
        return 2
    os.makedirs(OUT, exist_ok=True)
    for d in (os.environ["HOME"], os.environ["XDG_RUNTIME_DIR"]):
        os.makedirs(d, exist_ok=True)
    meeting = CLIENTS[platform_of(URL)]()
    if meeting.name == "zoom" and ZOOM_SDK:
        meeting = ZoomSdk()
    # Sound: a virtual speaker ("meet") that Chromium plays the meeting into; ffmpeg records its monitor.
    subprocess.run(["pulseaudio", "-D", "--exit-idle-time=-1", "--disallow-exit", "--log-target=stderr",
                    "-n", "--load=module-native-protocol-unix", "--load=module-null-sink sink_name=meet",
                    "--load=module-null-sink sink_name=mic", "--load=module-always-sink"], check=False)
    for _ in range(50):
        if subprocess.run(["pactl", "info"], capture_output=True).returncode == 0:
            break
        time.sleep(0.2)
    subprocess.run(["pactl", "set-default-sink", "meet"], check=False)
    subprocess.run(["pactl", "set-default-source", "mic.monitor"], check=False)
    start(["Xvfb", ":99", "-screen", "0", "1280x720x24", "-nolisten", "tcp"])
    time.sleep(1)
    flags = [
        shutil.which("chromium") or "chromium",
        f"--remote-debugging-port={PORT}", "--remote-debugging-address=127.0.0.1",
        "--user-data-dir=/tmp/home/chrome", "--no-first-run", "--no-default-browser-check", "--disable-sync",
        "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream",
        "--window-size=1280,720", "--window-position=0,0", "--start-fullscreen", "--disable-features=Translate",
        "--no-sandbox",  # the container is the sandbox: uid 65534, no capabilities, read-only root
        "--metrics-recording-only", "--test-type", "--disable-breakpad", "--password-store=basic",
    ]
    if SPEAKER:
        flags += ["--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={SPEAKER}"]
    if IGNORE_CERT:
        flags += ["--ignore-certificate-errors"]
    if PROXY:
        # Only our own page for the Zoom SDK route is read from this container; everything else goes to the proxy.
        flags += [f"--proxy-server={PROXY}",
                  "--proxy-bypass-list=<-loopback>" + (f";127.0.0.1:{WEB_PORT}" if ZOOM_SDK else ""),
                  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]
    start(flags + ["about:blank"])
    if RECORD_SCREEN:
        start(["ffmpeg", "-loglevel", "error", "-y", "-f", "x11grab", "-video_size", "1280x720", "-framerate", "15",
               "-i", ":99", "-f", "pulse", "-i", "meet.monitor", "-c:v", "libx264", "-preset", "veryfast",
               "-pix_fmt", "yuv420p", "-c:a", "aac", os.path.join(OUT, "screen.mp4")])
    c = Cdp()
    c.call("Page.enable")
    c.call("Page.navigate", url=meeting.url(URL))
    started = time.time()
    meta = {"platform": meeting.name, "name": NAME, "participants": [], "joinedAt": None, "leftAt": None,
            "reason": None, "title": ""}
    try:
        if not meeting.join(c):
            raise RuntimeError("not_admitted")
    except Exception as e:  # noqa: BLE001
        meta["reason"] = str(e)
        emit("error", code=str(e))
        json.dump(meta, open(os.path.join(OUT, "meta.json"), "w"))
        stop_all()
        return 2
    meta["joinedAt"] = time.time()
    meta["title"] = meeting.title(c)
    emit("joined", platform=meeting.name, title=meta["title"])
    rec = None
    if SPEAKER and meeting.name == "jitsi":  # test speaker: make sure the microphone (the clip) is on
        time.sleep(2)
        c.js("APP.conference.muteAudio(false)")
        time.sleep(3)
        emit("speaker", tracks=c.js("JSON.stringify(APP.store.getState()['features/base/tracks'].map(t=>[t.mediaType,t.local,t.muted]))"),
             muted=c.js("String(APP.conference.isLocalAudioMuted())"),
             gum=c.js("navigator.mediaDevices.getUserMedia({audio:true}).then(s=>'ok '+s.getAudioTracks()[0].label).catch(e=>e.name)"))
    rec = None
    if not SPEAKER:
        rec = start(["ffmpeg", "-loglevel", "error", "-y", "-f", "pulse", "-i", "meet.monitor", "-ac", "1",
                     "-ar", "16000", "-c:a", "libopus", "-b:a", "32k", os.path.join(OUT, "meeting.ogg")])
        time.sleep(1)
        if meeting.announce(c, ANNOUNCE):
            emit("announced")
    seen, alone_since, reason = set(), None, "max_time"
    while time.time() - started < MAX_SECONDS:
        time.sleep(2)
        if not meeting.in_meeting(c):
            reason = "removed_or_ended"
            break
        names = [n for n in meeting.participants(c) if n and n != NAME]
        new = set(names) - seen
        if new:
            seen |= new
            emit("participants", names=sorted(seen))
        if names:
            alone_since = None
        elif alone_since is None:
            alone_since = time.time()
        elif time.time() - alone_since > ALONE_SECONDS:
            reason = "alone"
            meeting.leave(c)
            break
    else:
        meeting.leave(c)
    meta.update(participants=sorted(seen), leftAt=time.time(), reason=reason)
    emit("left", reason=reason, participants=sorted(seen))
    time.sleep(1)
    stop_all()
    if rec is not None:
        meta["audioBytes"] = os.path.getsize(os.path.join(OUT, "meeting.ogg")) if os.path.exists(os.path.join(OUT, "meeting.ogg")) else 0
    json.dump(meta, open(os.path.join(OUT, "meta.json"), "w"))
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: (stop_all(), sys.exit(3)))
    sys.exit(main())
