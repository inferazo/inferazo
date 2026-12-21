#!/bin/bash
# Step 1 of installing (or updating) the desk host: run as yourself (a docker-group user), NOT with sudo.
#   bash infra/desk-host/stage.sh <tag> [stage-dir]       e.g. bash infra/desk-host/stage.sh 1a2b3c4 ~/inferazo-desk-stage
# Pulls the release's web and desk images (your GHCR login), copies the desk host's two bundles out of the web image
# and exports the desk image's files as a tar for the microVMs' root filesystem. Step 2 is
# `sudo bash infra/desk-host/install.sh --stage <stage-dir> ...` (docs/security/desk-isolation.md).
#
# Docker use here: `docker pull`, `docker create` (a stopped container, never started), `docker cp`, `docker export`
# and `docker rm` of that one container. Nothing restarts the Docker daemon, and no other container (Cliptude's
# or Inferazo's) is touched.
set -euo pipefail
TAG="${1:?usage: stage.sh <tag> [stage-dir]}"
STAGE="${2:-$HOME/inferazo-desk-stage}"
REG="${INFERAZO_REGISTRY:-ghcr.io/mwitiderrick}"
WEB="$REG/inferazo-stack-web:$TAG"
DESK="$REG/inferazo-stack-desk:$TAG"
if [ "$(id -u)" = 0 ]; then
  echo "Run stage.sh as your own user (in the docker group), not as root: root has no GHCR login." >&2
  exit 1
fi
mkdir -p "$STAGE"
STAGE="$(cd "$STAGE" && pwd)"
docker pull -q "$WEB" >/dev/null
docker pull -q "$DESK" >/dev/null
tmp="izdesk-stage-$$"
cleanup() { docker rm -f "$tmp-web" "$tmp-desk" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker create --name "$tmp-web" --network none "$WEB" >/dev/null
docker cp "$tmp-web:/app/desk-host/desk-host.mjs" "$STAGE/desk-host.mjs"
docker cp "$tmp-web:/app/desk-host/desk-egress.mjs" "$STAGE/desk-egress.mjs"
docker create --name "$tmp-desk" --network none "$DESK" >/dev/null
docker export "$tmp-desk" > "$STAGE/rootfs.tar.part"
mv "$STAGE/rootfs.tar.part" "$STAGE/rootfs.tar"
# The image digests, so install.sh records exactly what it installed.
{
  echo "tag=$TAG"
  echo "web=$(docker image inspect --format '{{index .RepoDigests 0}}' "$WEB")"
  echo "desk=$(docker image inspect --format '{{index .RepoDigests 0}}' "$DESK")"
} > "$STAGE/release.txt"
# Debian trixie has merged /usr: /sbin is a link to usr/sbin, so the init is stored as usr/sbin/izdesk-init.
{ tar -tf "$STAGE/rootfs.tar" usr/sbin/izdesk-init >/dev/null 2>&1 || tar -tf "$STAGE/rootfs.tar" sbin/izdesk-init >/dev/null 2>&1; } \
  && tar -tf "$STAGE/rootfs.tar" usr/local/bin/desk-agent >/dev/null 2>&1 || {
  echo "The desk image $DESK has no microVM init (izdesk-init/desk-agent): it is older than the desk host." >&2
  exit 1
}
ls -la "$STAGE"
echo "Staged in $STAGE. Next: sudo bash infra/desk-host/install.sh --stage $STAGE --app-env /var/www/inferazo-stack/infra/.env.saas"
