#!/usr/bin/env bash
# Host-side updater for an on-prem install (run by cron or a systemd timer on the HOST, e.g. every 5 minutes):
#   */5 * * * * /opt/inferazo/scripts/apply-update.sh >> /var/log/inferazo-update.log 2>&1
# The web app never gets the Docker socket. It only writes an admin's approval to $UPDATES_DIR/approved/<v>.json;
# this script, once the approved time has passed:
#   1. re-checks the bundle's Ed25519 signature with openssl against infra/update-keys/<keyId>.pub,
#   2. pins every image by digest in infra/.env.images (INFERAZO_IMAGE_WEB=ref@sha256:...),
#   3. docker compose pull + up -d (the web container runs migrations on start),
#   4. writes $UPDATES_DIR/status/<v>.json ({bundleId, state: installed|failed, at, log}) for the Updates page.
# Needs: bash, python3, openssl 3, docker compose. Env: INFERAZO_DIR (repo checkout, default the script's parent),
# UPDATES_HOST_DIR (default $INFERAZO_DIR/infra/updates, the folder mounted at /updates in the web container).
set -euo pipefail
D="${INFERAZO_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
U="${UPDATES_HOST_DIR:-$D/infra/updates}"
OPENSSL="${OPENSSL:-openssl}"
COMPOSE="${DOCKER:-docker} compose -f $D/infra/docker-compose.onprem.yml --env-file $D/infra/.env.onprem --env-file $D/infra/.env.images"
mkdir -p "$U/approved" "$U/status" "$U/done"
touch "$D/infra/.env.images"
shopt -s nullglob
for f in "$U"/approved/*.json; do
  v="$(basename "$f" .json)"
  work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
  # Split the approval into: due?, bundle id, key id, canonical manifest, signature, image pins.
  python3 - "$f" "$work" <<'PY' || { echo "$v: not due yet or unreadable"; rm -rf "$work"; continue; }
import json, sys, datetime, base64, re
a = json.load(open(sys.argv[1])); w = sys.argv[2]
at = datetime.datetime.fromisoformat(a["installAt"].replace("Z", "+00:00"))
if at > datetime.datetime.now(datetime.timezone.utc): sys.exit(1)
b = a["bundle"]; m = b["manifest"]
if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", b["keyId"]): sys.exit(1)
def canon(v):
    if isinstance(v, list): return "[" + ",".join(canon(x) for x in v) + "]"
    if isinstance(v, dict): return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canon(v[k]) for k in sorted(v)) + "}"
    return json.dumps(v, ensure_ascii=False)
open(f"{w}/manifest", "w", encoding="utf-8").write(canon(m))
open(f"{w}/sig", "wb").write(base64.b64decode(b["signature"]))
open(f"{w}/meta", "w").write(f'{a["bundleId"]} {b["keyId"]}\n')
pins = []
for i in m["images"]:
    if not re.fullmatch(r"[a-z0-9-]{1,40}", i["name"]) or not re.fullmatch(r"sha256:[a-f0-9]{64}", i["digest"]) or not re.fullmatch(r"[a-z0-9./:-]{1,200}", i["ref"]): sys.exit(1)
    pins.append(f'INFERAZO_IMAGE_{i["name"].upper().replace("-", "_")}={i["ref"]}@{i["digest"]}')
open(f"{w}/pins", "w").write("\n".join(pins) + "\n")
PY
  read -r bundle key < "$work/meta"
  status() { printf '{"bundleId":"%s","state":"%s","at":"%s","log":%s}\n' "$bundle" "$1" "$(date -u +%FT%TZ)" \
    "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1][-2000:]))' "$2")" > "$U/status/$v.json"; }
  if ! "$OPENSSL" pkeyutl -verify -pubin -inkey "$D/infra/update-keys/$key.pub" -rawin -in "$work/manifest" -sigfile "$work/sig" >/dev/null 2>&1; then
    status failed "signature check failed on the host; nothing installed"; mv "$f" "$U/done/"; continue
  fi
  cp "$D/infra/.env.images" "$work/env.images.before"
  cp "$work/pins" "$D/infra/.env.images"
  if out="$($COMPOSE pull 2>&1 && $COMPOSE up -d 2>&1)"; then
    status installed "$out"
  else
    cp "$work/env.images.before" "$D/infra/.env.images"; $COMPOSE up -d >/dev/null 2>&1 || true
    status failed "$out"
  fi
  mv "$f" "$U/done/"
  rm -rf "$work"; trap - EXIT
done
