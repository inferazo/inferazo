#!/bin/bash
# Desktop entrypoint: Xvfb :99 (1280x800, X clients need the cookie in /tmp/run/xauth), openbox, Chromium, x11vnc on
# 127.0.0.1:5900 (no password: it is reachable only from inside the container, and not from terminal commands, which
# desk-run confines to the egress proxy's port) and websockify/noVNC on 127.0.0.1:6080, and (DESK_RECORD=1) ffmpeg
# recording the screen to /tmp/rec/screen.mkv. Settings come from the container's environment (desk.ts):
#   DESK_PROXY      http://desk-egress:3128   every page goes through the egress proxy (its allow-list decides)
#   DESK_ALLOW      comma list of Chromium URL patterns; when set, everything else is blocked in the browser too
#   DESK_HOME_URL   the first page
#   DESK_RECORD     1 = record the screen;  DESK_RECORD_FPS (default 4);  DESK_MAX_SECONDS caps the recording
#   DESK_DENY       comma list of hosts the browser blocks (the egress proxy decides; this is defence in depth)
#   DESK_PROFILE    home = keep the browser profile in /home/desk/.config/chromium (a bot computer's home volume,
#                   kept between tasks, so sign-ins stay); tmp (default) = /tmp/chrome, gone with the desktop
#   DESK_MAINTENANCE 1 = no screen or browser: only deskctl's home tools are used (Reset / Update computer)
set -u
# /home/desk/Downloads is not made here: downloads go only to the session's disk volume mounted there (desk.ts).
mkdir -p /tmp/run /tmp/rec /tmp/policy /tmp/chrome
export DISPLAY=:99

if [ "${DESK_MAINTENANCE:-0}" = "1" ]; then
  touch /tmp/run/ready
  exec sleep infinity
fi

PROFILE=/tmp/chrome
if [ "${DESK_PROFILE:-tmp}" = "home" ] && [ -w /home/desk ]; then
  PROFILE=/home/desk/.config/chromium
  mkdir -p "$PROFILE"
  # a profile left by a desktop that was stopped hard: its lock would stop this browser from starting
  rm -f "$PROFILE/SingletonLock" "$PROFILE/SingletonSocket" "$PROFILE/SingletonCookie"
fi

# Browser allow-list (defence in depth; the egress proxy is what really decides in the trial).
python3 - <<'PY'
import json, os
allow = [a.strip() for a in os.environ.get("DESK_ALLOW", "").split(",") if a.strip()]
deny = [d.strip() for d in os.environ.get("DESK_DENY", "").split(",") if d.strip()]
pol = {"URLBlocklist": ["file://*", "view-source:*", "chrome://settings", "chrome://downloads"] + deny}
if allow:
    pol = {"URLBlocklist": ["*"], "URLAllowlist": allow + ["about:blank"]}
# Downloads: on only with the session's disk volume mounted at ~/Downloads (deskctl watch enforces type and size).
dl = os.path.ismount("/home/desk/Downloads") and bool(os.environ.get("DESK_DL_MAX_BYTES"))
pol["DownloadRestrictions"] = 1 if dl else 3
json.dump(pol, open("/tmp/policy/allow.json", "w"))
PY

# An X cookie, so only our own programs drive the screen: terminal commands (desk-run) cannot read /tmp/run.
export XAUTHORITY=/tmp/run/xauth
( umask 077; xauth -q -f "$XAUTHORITY" add :99 MIT-MAGIC-COOKIE-1 "$(python3 -c 'import secrets;print(secrets.token_hex(16))')" )
mkdir -p /tmp/term && chmod 0700 /tmp/term
Xvfb :99 -screen 0 1280x800x24 -auth "$XAUTHORITY" -nolisten tcp -dpi 96 > /tmp/run/xvfb.log 2>&1 &
for i in $(seq 100); do xdpyinfo -display :99 > /dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"
openbox > /tmp/run/openbox.log 2>&1 &
x11vnc -display :99 -auth "$XAUTHORITY" -localhost -rfbport 5900 -forever -shared -nopw -quiet -noxdamage > /tmp/run/x11vnc.log 2>&1 &
websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 > /tmp/run/websockify.log 2>&1 &

if [ "${DESK_RECORD:-0}" = "1" ]; then
  ffmpeg -nostdin -loglevel error -f x11grab -draw_mouse 1 -framerate "${DESK_RECORD_FPS:-4}" -video_size 1280x800 \
    -i :99 -t "${DESK_MAX_SECONDS:-900}" -c:v libx264 -preset ultrafast -crf 30 -pix_fmt yuv420p -g 20 \
    /tmp/rec/screen.mkv > /tmp/rec/ffmpeg.log 2>&1 &
  echo $! > /tmp/rec/ffmpeg.pid
fi

PROXY_ARGS=()
if [ -n "${DESK_PROXY:-}" ]; then PROXY_ARGS=(--proxy-server="$DESK_PROXY" --proxy-bypass-list="<-loopback>"); fi
# Chromium's own sandbox needs user namespaces, which a container (no capabilities, no new privileges, default
# seccomp) does not give; there the container is the sandbox. In a microVM (DESK_VM=1) the guest kernel gives them,
# so Chromium's sandbox is one more wall inside the VM; it is used only when a user namespace really can be made.
SANDBOX_ARGS=(--no-sandbox)
if [ "${DESK_VM:-0}" = "1" ] && unshare -Ur true 2>/dev/null; then SANDBOX_ARGS=(); fi
browser() {
  # --test-type hides the "unsupported flag" bar.
  chromium "${SANDBOX_ARGS[@]}" --test-type --no-first-run --no-default-browser-check --disable-gpu \
    --user-data-dir="$PROFILE" --disk-cache-dir=/tmp/chrome/cache --password-store=basic \
    --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --remote-allow-origins=http://127.0.0.1:9222 \
    --window-position=0,0 --window-size=1280,800 --start-maximized --force-device-scale-factor=1 \
    --disable-background-networking --disable-component-update --disable-sync --disable-domain-reliability \
    --disable-client-side-phishing-detection --disable-default-apps --no-pings --safebrowsing-disable-auto-update \
    --disable-features=Translate,MediaRouter,OptimizationHints,OptimizationGuideModelDownloading,OptimizationHintsFetching,AutofillServerCommunication,InterestFeedContentSuggestions,CertificateTransparencyComponentUpdater,ComponentUpdater \
    --hide-crash-restore-bubble --noerrdialogs --disable-session-crashed-bubble --lang=en-GB \
    "${PROXY_ARGS[@]}" "${DESK_HOME_URL:-about:blank}" >> /tmp/run/chromium.log 2>&1
}
# If a person closes the browser while they have control, it opens again.
( while true; do browser; sleep 1; done ) &
for i in $(seq 100); do python3 -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:9222/json/version',timeout=1)" 2>/dev/null && break; sleep 0.2; done
# Downloads and request log (deskctl watch): one DevTools connection to the browser; it reconnects by itself.
deskctl watch > /tmp/run/watch.log 2>&1 &
touch /tmp/run/ready
exec sleep infinity
