#!/bin/sh
# Inferazo Connect release binaries: static (CGO_ENABLED=0), one file each, built from any machine with Go 1.26+ (go.mod).
#   sh apps/connect/build.sh [version]     -> apps/connect/dist/inferazo-connect-<os>-<arch>[.exe] + SHA256SUMS
# One target only: CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" ./cmd/inferazo-connect
set -eu
cd "$(dirname "$0")"
version="${1:-$(sed -n 's/^var Version = "\(.*\)"/\1/p' connect/client.go)}"
mkdir -p dist
rm -f dist/inferazo-connect-* dist/SHA256SUMS
for target in darwin/arm64 darwin/amd64 linux/amd64 linux/arm64 windows/amd64; do
  os="${target%/*}"
  arch="${target#*/}"
  name="inferazo-connect-$( [ "$os" = darwin ] && echo macos || echo "$os" )-$( [ "$arch" = amd64 ] && echo x64 || echo "$arch" )"
  [ "$os" = windows ] && name="$name.exe"
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath \
    -ldflags "-s -w -X github.com/inferazo/inferazo/apps/connect/connect.Version=$version" \
    -o "dist/$name" ./cmd/inferazo-connect
done
cd dist
if command -v sha256sum >/dev/null; then sha256sum inferazo-connect-* > SHA256SUMS; else shasum -a 256 inferazo-connect-* > SHA256SUMS; fi
ls -l inferazo-connect-* | awk '{ printf "%-40s %6.1f MB\n", $NF, $5 / 1048576 }'
