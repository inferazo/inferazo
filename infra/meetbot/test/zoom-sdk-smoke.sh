#!/usr/bin/env bash
# Smoke test of the meeting bot's Zoom Meeting SDK route without Zoom: builds the image, serves a stand-in SDK
# (fake-zoom-meeting.js) where the real one would be on source.zoom.us, runs the real container against it and checks
# that it joined, saw the other attendee, recorded sound and left when the meeting ended; then that a refusal is
# reported in Zoom's words. Needs Docker and python3. Usage: infra/meetbot/test/zoom-sdk-smoke.sh [port]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
port="${1:-64877}"
ver=3.13.2
tmp="$(mktemp -d)"
trap 'kill "${srv:-0}" 2>/dev/null || true; rm -rf "$tmp"' EXIT
mkdir -p "$tmp/cdn/$ver/css" "$tmp/cdn/$ver/lib/vendor" "$tmp/ok" "$tmp/refused"
chmod 777 "$tmp/ok" "$tmp/refused"
: >"$tmp/cdn/$ver/css/bootstrap.css"
: >"$tmp/cdn/$ver/css/react-select.css"
for f in react react-dom redux redux-thunk lodash; do : >"$tmp/cdn/$ver/lib/vendor/$f.min.js"; done
cp "$here/fake-zoom-meeting.js" "$tmp/cdn/zoom-meeting-$ver.min.js"
(cd "$tmp/cdn" && exec python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1) &
srv=$!
docker build -q -t inferazo/meetbot:zoom-sdk-smoke "$here/.." >/dev/null
run() { # <meeting number> <out dir>
  docker run --rm --network host --user 65534:65534 --shm-size 256m -v "$2:/out" \
    -e MEET_URL="https://zoom.us/j/$1" -e MEET_MAX_MINUTES=2 -e MEET_ALONE_SECONDS=600 \
    -e MEET_ZOOM_SDK_ORIGIN="http://127.0.0.1:$port" -e MEET_ZOOM_SDK_VERSION="$ver" -e MEET_ZOOM_SDK_KEY=smokeKey12345 \
    -e MEET_ZOOM_SIGNATURE=aaa.bbb.ccc -e MEET_ZOOM_NUMBER="$1" -e MEET_ZOOM_PASSCODE=pw \
    inferazo/meetbot:zoom-sdk-smoke || true
}
echo "== a meeting the app may join"
run 81234567890 "$tmp/ok" | tee "$tmp/ok.log"
grep -q '"event": "joined"' "$tmp/ok.log"
grep -q 'Ann Organiser' "$tmp/ok.log"
grep -q '"reason": "removed_or_ended"' "$tmp/ok.log"
size=$(wc -c <"$tmp/ok/meeting.ogg")
echo "meeting.ogg: $size bytes"
[ "$size" -gt 5000 ]
echo "== a meeting Zoom refuses"
run 99912345678 "$tmp/refused" | tee "$tmp/refused.log"
grep -q '"code": "zoom_sdk:This app is not approved to join meetings outside its account (3000)"' "$tmp/refused.log"
echo "OK"
