#!/usr/bin/env bash
# Deploys the hosted trial on the production server (/var/www/inferazo-stack) by pulling release
# images from GHCR and swapping containers. It never builds: release images come from the GPU box
# (infra/scripts/build-push.sh). Touches only the inferazo-stack compose project.
#
#   bash infra/scripts/deploy-pull.sh <tag>        # deploy ghcr.io/mwitiderrick/inferazo-stack-*:<tag> (git short sha)
#   bash infra/scripts/deploy-pull.sh --rollback   # one line back to the images that ran before the last deploy
#
# Steps: pg_dump into backups/<timestamp>/pg.dump and /data (files, key store) into data.tgz; tag the images running now as :rollback; pull <tag>; up -d;
# health checks (web /api/health, parser/embedder/stt healthy, worker and proxy running, the web image's GIT_SHA,
# only docker-proxy mounts the Docker socket). A failed check exits 1 and prints the rollback line.
# Migrations run forward on web start; a rollback does not undo them. If one damaged data, restore the dump the
# deploy took (docs/DEPLOY.md, Backups).
# Needs a read-only GHCR login on this server: docker login ghcr.io (docs/DEPLOY.md, "GHCR credential").
set -euo pipefail
cd "$(dirname "$0")/../.."

PROJECT=inferazo-stack
FILE=infra/docker-compose.saas.yml
ENV_FILE=infra/.env.saas
REGISTRY=ghcr.io/mwitiderrick
SERVICES=(web worker bot-sandbox parser embedder stt desk)
STATE=backups/.deploy   # current/previous tag and history; rsync from the Mac excludes /backups
COMPOSE=(docker compose -p "$PROJECT" -f "$FILE" --env-file "$ENV_FILE")

fail() { echo "FAILED: $*" >&2; echo "roll back with: bash infra/scripts/deploy-pull.sh --rollback" >&2; exit 1; }

arg="${1:?usage: deploy-pull.sh <tag> | --rollback}"
if [ "$arg" = --rollback ]; then mode=rollback; tag=rollback; else mode=deploy; tag="$arg"; fi
[[ "$tag" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad tag: $tag" >&2; exit 1; }
if grep -qE '^[[:space:]]+build:' "$FILE"; then
  echo "$FILE has a build: section; production never builds (docs/DEPLOY.md)" >&2
  exit 1
fi
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE" >&2; exit 1; }
mkdir -p "$STATE"
current=$(cat "$STATE/current" 2>/dev/null || echo legacy)

# 0. Bot computers run as microVMs under the desk host (docs/security/desk-isolation.md). If they are on and the
#    desk host is not installed, this release refuses to start them (503) rather than run containers: say so now.
if grep -qE '^(COMPUTERS_IN_SAAS=1|CLOUD_DESKS=1)' "$ENV_FILE" || ! grep -qE '^CLOUD_DESKS=0' "$ENV_FILE"; then
  if ! grep -qE '^DESK_HOST_SOCKET=.+' "$ENV_FILE" || ! systemctl is-active --quiet inferazo-desk-host 2>/dev/null; then
    echo "WARNING: bot computers are on, but the desk host is not running (or $ENV_FILE has no DESK_HOST_SOCKET)." >&2
    echo "         Desktops will answer 'desks_not_isolated' until you run infra/desk-host/stage.sh and install.sh." >&2
  fi
fi

# 1. Backup first.
ts=$(date +%F-%H%M%S)
backup="backups/$ts"
mkdir -p "$backup"
"${COMPOSE[@]}" exec -T postgres pg_dump -U inferazo -Fc inferazo >"$backup/pg.dump"
[ -s "$backup/pg.dump" ] || { echo "pg_dump produced nothing; not deploying" >&2; exit 1; }
echo "backup: $backup/pg.dump ($(du -h "$backup/pg.dump" | cut -f1))"
# Files and the content key store too: once content is encrypted, a database dump without the key store can't be
# read, and the files are encrypted with the same keys. The web container mounts both (/data/files, /data/keys);
# keys is absent before the first encrypted release, so tar whatever is there.
if [ -n "$("${COMPOSE[@]}" ps -q web 2>/dev/null)" ]; then
  "${COMPOSE[@]}" exec -T web sh -c 'cd /data && tar -czf - $(ls -d files keys 2>/dev/null)' >"$backup/data.tgz" ||
    { echo "backing up /data (files, keys) failed; not deploying" >&2; exit 1; }
  echo "backup: $backup/data.tgz ($(du -h "$backup/data.tgz" | cut -f1); files and key store)"
fi
if ! grep -q 'keys:/data/keys' "$FILE"; then
  echo "$FILE does not mount the key store (keys:/data/keys); sync infra/ from this release first" >&2
  exit 1
fi

# 2. Keep what runs now as :rollback (also covers the first move from the old locally built inferazo/* images).
#    Skipped when re-running the tag already deployed, so a retry does not overwrite the good rollback images.
if [ "$mode" = deploy ] && [ "$current" != "$tag" ]; then
  for svc in "${SERVICES[@]}"; do
    cid=$("${COMPOSE[@]}" ps -a -q "$svc" | head -n1)
    if [ -n "$cid" ]; then docker tag "$(docker inspect -f '{{.Image}}' "$cid")" "$REGISTRY/inferazo-stack-$svc:rollback"; fi
  done
  echo "$current" >"$STATE/previous"
fi

# 3. Pull (deploy only; :rollback exists only on this server) and swap.
export INFERAZO_TAG="$tag"
if [ "$mode" = deploy ]; then "${COMPOSE[@]}" pull --quiet "${SERVICES[@]}"; fi
"${COMPOSE[@]}" up -d --no-build
if [ "$mode" = deploy ]; then echo "$tag" >"$STATE/current"; else cp "$STATE/previous" "$STATE/current" 2>/dev/null || true; fi
echo "$ts $mode $current -> $(cat "$STATE/current")" >>"$STATE/history"

# 4. Health checks.
port=$(grep -E '^WEB_PORT=' "$ENV_FILE" | cut -d= -f2- || true)
port="${port:-5040}"
ok=""
for _ in $(seq 1 60); do
  if curl -fsS "127.0.0.1:$port/api/health" 2>/dev/null | grep -q '"ok":true'; then ok=1; break; fi
  sleep 3
done
[ -n "$ok" ] || fail "web /api/health did not answer ok within 3 minutes"
echo "web /api/health ok"

for svc in parser embedder stt; do
  state=""
  for _ in $(seq 1 60); do
    cid=$("${COMPOSE[@]}" ps -q "$svc")
    state=$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null || echo missing)
    [ "$state" = healthy ] && break
    sleep 3
  done
  [ "$state" = healthy ] || fail "$svc is $state"
done
echo "parser, embedder, stt healthy"

for svc in worker docker-proxy postgres qdrant; do
  cid=$("${COMPOSE[@]}" ps -q "$svc")
  [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = true ] || fail "$svc is not running"
done
echo "worker, docker-proxy, postgres, qdrant running"

if [ "$mode" = deploy ] && [[ "$tag" =~ ^[0-9a-f]{7,40}$ ]]; then
  sha=$(docker exec "$("${COMPOSE[@]}" ps -q web)" printenv GIT_SHA || true)
  [ "$sha" = "$tag" ] || fail "web reports GIT_SHA=$sha, expected $tag"
  echo "web GIT_SHA=$sha"
fi

sock=$(for c in $(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT"); do
  docker inspect --format '{{.Name}} {{.HostConfig.Binds}}' "$c"
done | grep docker.sock | awk '{print $1}' | sort -u)
[ "$sock" = "/$PROJECT-docker-proxy-1" ] || fail "containers mounting docker.sock: ${sock:-none}"
echo "only docker-proxy mounts the Docker socket"

echo "deployed $(cat "$STATE/current") (previous: $(cat "$STATE/previous" 2>/dev/null || echo none)); backup $backup"
