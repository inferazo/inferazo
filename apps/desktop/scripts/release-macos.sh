#!/usr/bin/env bash
# Build, sign, notarize and staple Inferazo for macOS, and wrap it in a signed, notarized, stapled DMG.
# Runs on a Mac with the Developer ID certificate in the login keychain; no Apple credentials go to CI.
#
#   apps/desktop/scripts/release-macos.sh [arm64|x86_64]        (default: this Mac's architecture)
#
# Env:
#   CODESIGN_IDENTITY  "Developer ID Application: <name> (<TEAM>)" (see `security find-identity -v -p codesigning`).
#                      Unset: ad-hoc signature, runs on this Mac only, no notarization.
#   NOTARY_PROFILE     a `xcrun notarytool store-credentials` keychain profile. Unset: signed but not notarized.
#   SKIP_BUILD=1       sign what is already in src-tauri/target (re-sign without a rebuild).
#   CONNECT=0          skip signing/notarizing the standalone inferazo-connect macOS binaries (release/).
# Needs Go (apps/connect/go.mod) for the Inferazo Connect sidecar, Rust, pnpm.
#
# The same steps as the Cliptude desktop release (standalone_app/packaging/sign_notarize_macos.sh and
# make_dmg_macos.sh), which learned them the hard way:
#   - sign every Mach-O inside-out, found by its magic number (not the exec bit), including the Inferazo Connect
#     sidecar, with Hardened Runtime and a secure timestamp; then check each one carries our Team ID and a
#     timestamp before uploading (a binary still signed by someone else passes `codesign --verify` but Apple rejects
#     it after a long wait);
#   - clear extended attributes first (com.apple.provenance turned into __MACOSX/ entries Apple cannot notarize);
#   - submit with `notarytool submit` and poll `notarytool info` (not --wait, which timed out while Apple went on to
#     accept the upload);
#   - the DMG is APFS (HFS+ rewrites file names to NFD and breaks the seal), and the app inside the mounted DMG is
#     checked with `codesign --verify --deep --strict` before the DMG is notarized.
set -euo pipefail

ARCH="${1:-$(uname -m)}"
case "$ARCH" in
  arm64 | aarch64) ARCH=arm64; TRIPLE=aarch64-apple-darwin ;;
  x86_64 | x64) ARCH=x86_64; TRIPLE=x86_64-apple-darwin ;;
  *) echo "usage: release-macos.sh [arm64|x86_64]" >&2; exit 2 ;;
esac
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TAURI="$HERE/src-tauri"
VERSION="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$TAURI/tauri.conf.json")"
OUT="$HERE/release"
mkdir -p "$OUT"
export PATH="$HOME/.cargo/bin:$PATH"

if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  echo "==> Building Inferazo $VERSION for $TRIPLE (with the Inferazo Connect sidecar)"
  rustup target add "$TRIPLE" >/dev/null 2>&1 || true
  bash "$HERE/scripts/build-sidecar.sh" "$TRIPLE"
  # Signing is done below, not by Tauri, so the same steps run for the app, the sidecar and the DMG.
  (cd "$HERE" && pnpm tauri build --target "$TRIPLE" --bundles app \
    --config '{"bundle":{"externalBin":["binaries/inferazo-connect"]}}')
fi
BUILT="$TAURI/target/$TRIPLE/release/bundle/macos/Inferazo.app"
[[ -d "$BUILT" ]] || { echo "ERROR: $BUILT not found" >&2; exit 1; }

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/inferazo-release.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/Inferazo.app"
ditto --norsrc --noextattr --noqtn "$BUILT" "$APP"

list_macho() {
  # Every Mach-O under $1, NUL-separated, by magic number.
  python3 -I - "$1" <<'PY'
import os, stat, sys
MAGIC = {b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xfe\xed\xfa\xce", b"\xca\xfe\xba\xbe"}
for d, _, files in os.walk(sys.argv[1]):
    for n in files:
        p = os.path.join(d, n)
        try:
            st = os.lstat(p)
            if not stat.S_ISREG(st.st_mode) or st.st_size < 32:
                continue
            with open(p, "rb") as f:
                if f.read(4) in MAGIC:
                    sys.stdout.buffer.write(p.encode() + b"\0")
        except OSError:
            pass
PY
}

SIGN_ID="${CODESIGN_IDENTITY:--}"
echo "==> Signing (identity: ${SIGN_ID}, hardened runtime)"
if [[ "$SIGN_ID" == "-" ]]; then
  ARGS=(--force --timestamp=none --sign -)
else
  ARGS=(--force --timestamp --options runtime --entitlements "$TAURI/Entitlements.plist" --sign "$SIGN_ID")
fi
xattr -cr "$APP" 2>/dev/null || true
NON_ASCII="$(cd "$APP" && LC_ALL=C find . -name '*[! -~]*' | head -5)"
[[ -z "$NON_ASCII" ]] || { echo "ERROR: non-ASCII file names in the bundle: $NON_ASCII" >&2; exit 1; }
MAIN="$APP/Contents/MacOS/inferazo-desktop"
while IFS= read -r -d '' bin; do
  [[ "$bin" == "$MAIN" ]] && continue
  codesign "${ARGS[@]}" "$bin" >/dev/null
done < <(list_macho "$APP/Contents")
codesign "${ARGS[@]}" "$APP"
codesign --verify --deep --strict "$APP" && echo "    signature OK"

if [[ "$SIGN_ID" != "-" ]]; then
  TEAM_ID="$(codesign -dv "$APP" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  echo "==> Checking every binary is signed by team ${TEAM_ID} with a timestamp"
  BAD=0
  COUNT=0
  while IFS= read -r -d '' bin; do
    COUNT=$((COUNT + 1))
    info="$(codesign -dvv "$bin" 2>&1 || true)"
    if ! codesign --verify --strict "$bin" >/dev/null 2>&1 || ! grep -q "^TeamIdentifier=${TEAM_ID}\$" <<<"$info" ||
      ! grep -q '^Timestamp=' <<<"$info"; then
      echo "ERROR: not signed by ${TEAM_ID} with a timestamp: $bin" >&2
      BAD=1
    fi
  done < <(list_macho "$APP/Contents")
  [[ "$BAD" == "0" ]] || exit 1
  echo "    ${COUNT} binaries OK"
fi

# Submit, then poll (up to 2 h). Prints the final status; fails on anything but Accepted.
notarize() {
  local file="$1" json="$STAGE/notary.json" id="" status=""
  xcrun notarytool submit "$file" --keychain-profile "$NOTARY_PROFILE" --output-format json >"$json" || true
  id="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("id",""))' "$json" 2>/dev/null || true)"
  [[ -n "$id" ]] || { echo "ERROR: notarytool submit gave no id: $(cat "$json")" >&2; return 1; }
  echo "    submission $id"
  for _ in $(seq 1 240); do
    status="$(xcrun notarytool info "$id" --keychain-profile "$NOTARY_PROFILE" --output-format json 2>/dev/null |
      python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("status",""))' 2>/dev/null || true)"
    [[ "$status" == "Accepted" || "$status" == "Invalid" || "$status" == "Rejected" ]] && break
    sleep 20
  done
  echo "    notarization: ${status:-no answer}"
  if [[ "$status" != "Accepted" ]]; then
    xcrun notarytool log "$id" --keychain-profile "$NOTARY_PROFILE" >&2 || true
    return 1
  fi
}

NOTARIZE=0
[[ "$SIGN_ID" != "-" && -n "${NOTARY_PROFILE:-}" ]] && NOTARIZE=1
if [[ "$NOTARIZE" == "1" ]]; then
  echo "==> Notarizing the app (profile: $NOTARY_PROFILE)"
  ZIP="$STAGE/Inferazo-$ARCH.zip"
  ditto -c -k --norsrc --noextattr --noqtn --noacl --keepParent "$APP" "$ZIP"
  if unzip -l "$ZIP" | grep -q '__MACOSX/'; then
    echo "ERROR: the zip has __MACOSX/ entries" >&2
    exit 1
  fi
  notarize "$ZIP"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
fi

# The standalone Inferazo Connect download (docs/guides/own-connection.md) for both Macs, signed and notarized the
# same way so it stops warning too. A bare binary cannot be stapled: Gatekeeper checks its ticket online.
if [[ "${CONNECT:-1}" == "1" && "$SIGN_ID" != "-" ]]; then
  echo "==> Signing the standalone inferazo-connect binaries"
  for t in aarch64-apple-darwin x86_64-apple-darwin; do
    [[ -f "$TAURI/binaries/inferazo-connect-$t" ]] || bash "$HERE/scripts/build-sidecar.sh" "$t"
  done
  cp "$TAURI/binaries/inferazo-connect-aarch64-apple-darwin" "$OUT/inferazo-connect-macos-arm64"
  cp "$TAURI/binaries/inferazo-connect-x86_64-apple-darwin" "$OUT/inferazo-connect-macos-x64"
  for b in "$OUT/inferazo-connect-macos-arm64" "$OUT/inferazo-connect-macos-x64"; do
    xattr -c "$b" 2>/dev/null || true
    codesign --force --timestamp --options runtime --identifier com.inferazo.connect --sign "$SIGN_ID" "$b"
    codesign --verify --strict "$b"
    binfo="$(codesign -dvv "$b" 2>&1)"
    grep -q '^Timestamp=' <<<"$binfo" || { echo "ERROR: no timestamp on $b" >&2; exit 1; }
  done
  if [[ "$NOTARIZE" == "1" ]]; then
    echo "==> Notarizing inferazo-connect"
    CZIP="$OUT/inferazo-connect-macos.zip"
    rm -f "$CZIP"
    (cd "$OUT" && ditto -c -k --norsrc --noextattr --noqtn --noacl inferazo-connect-macos-arm64 inferazo-connect-macos-x64 "$CZIP") 2>/dev/null ||
      (cd "$OUT" && zip -q -X "$CZIP" inferazo-connect-macos-arm64 inferazo-connect-macos-x64)
    notarize "$CZIP"
  fi
fi

DMG="$OUT/Inferazo_${VERSION}_${ARCH}.dmg"
echo "==> Making $(basename "$DMG")"
mkdir -p "$STAGE/dmg"
ditto "$APP" "$STAGE/dmg/Inferazo.app"
ln -s /Applications "$STAGE/dmg/Applications"
rm -f "$DMG"
hdiutil create -quiet -srcfolder "$STAGE/dmg" -volname "Inferazo" -fs APFS -format UDRW \
  -size "$(($(du -sm "$STAGE/dmg" | cut -f1) * 130 / 100 + 20))m" "$STAGE/rw.dmg"
hdiutil convert -quiet "$STAGE/rw.dmg" -format ULFO -o "$DMG"
ATTACH="$(hdiutil attach -readonly -nobrowse -noautoopen -mountrandom "$STAGE" "$DMG")"
MNT="$(printf '%s\n' "$ATTACH" | awk -F'\t' '/^\/dev\// && $NF ~ /\// {print $NF}' | head -1)"
if ! codesign --verify --deep --strict "$MNT/Inferazo.app"; then
  hdiutil detach "$MNT" -force -quiet || true
  echo "ERROR: the app inside the DMG fails codesign --verify" >&2
  exit 1
fi
hdiutil detach "$MNT" -quiet
if [[ "$SIGN_ID" != "-" ]]; then
  codesign --force --timestamp --sign "$SIGN_ID" "$DMG"
  codesign --verify --strict "$DMG"
fi
if [[ "$NOTARIZE" == "1" ]]; then
  echo "==> Notarizing the DMG"
  notarize "$DMG"
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
  spctl -a -vv -t install "$DMG" || true
  spctl -a -vv "$APP" || true
fi
hdiutil verify -quiet "$DMG"
echo "DMG ready: $DMG ($(du -h "$DMG" | cut -f1))"
