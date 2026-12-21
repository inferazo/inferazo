#!/usr/bin/env bash
# Build the Inferazo Connect client (apps/connect, Go) as the desktop app's sidecar:
# src-tauri/binaries/inferazo-connect-<target triple>[.exe], the name Tauri's externalBin expects.
#
#   apps/desktop/scripts/build-sidecar.sh <target triple>
# Same flags as apps/connect/build.sh (static, stripped, the version stamped in).
set -euo pipefail
TRIPLE="${1:?usage: build-sidecar.sh <target triple>}"
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT="$ROOT/apps/desktop/src-tauri/binaries"
case "$TRIPLE" in
  aarch64-apple-darwin) GOOS=darwin GOARCH=arm64 ;;
  x86_64-apple-darwin) GOOS=darwin GOARCH=amd64 ;;
  x86_64-pc-windows-msvc) GOOS=windows GOARCH=amd64 ;;
  x86_64-unknown-linux-gnu) GOOS=linux GOARCH=amd64 ;;
  aarch64-unknown-linux-gnu) GOOS=linux GOARCH=arm64 ;;
  *) echo "unknown target $TRIPLE" >&2; exit 2 ;;
esac
EXT=""
[[ "$GOOS" == "windows" ]] && EXT=".exe"
mkdir -p "$OUT"
VERSION="$(sed -n 's/^var Version = "\(.*\)"/\1/p' "$ROOT/apps/connect/connect/client.go")"
(cd "$ROOT/apps/connect" && CGO_ENABLED=0 GOOS=$GOOS GOARCH=$GOARCH go build -trimpath \
  -ldflags "-s -w -X github.com/inferazo/inferazo/apps/connect/connect.Version=$VERSION" \
  -o "$OUT/inferazo-connect-$TRIPLE$EXT" ./cmd/inferazo-connect)
echo "sidecar: $OUT/inferazo-connect-$TRIPLE$EXT ($(du -h "$OUT/inferazo-connect-$TRIPLE$EXT" | cut -f1))"
