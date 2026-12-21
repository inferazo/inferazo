#!/usr/bin/env bash
# Real end-to-end check of remote access: a client that can only reach the relay gets the office's web app through
# the tunnel, with TLS ending on the office side and the "from outside" mark added by the remote entry.
#   scripts/remote-e2e.sh generate <dir>   write the config files with the app's own generators (needs pnpm install)
#   scripts/remote-e2e.sh run <dir>        start the five containers in <dir>, check, take them down (needs docker)
# Run both on one machine, or generate here, copy <dir> to a bigger machine and run there.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cmd="${1:?generate|run}"
dir="${2:?directory}"
SECRET="e2e-secret-0123456789abcdefghij"
if [ "$cmd" = generate ]; then
  mkdir -p "$dir/cfg"
  cp "$ROOT/infra/remote/e2e.compose.yml" "$dir/compose.yml"
  cd "$ROOT"
  pnpm exec tsx scripts/remote-e2e-config.ts "$dir/cfg"
  chmod -R a+rX "$dir"
  echo "generated in $dir"
  exit 0
fi
cd "$dir"
export E2E_SECRET="$SECRET" E2E_PROJECT="${E2E_PROJECT:-inferazo-remote-e2e}"
C="docker compose -f compose.yml"
trap '$C down -v >/dev/null 2>&1' EXIT
$C up -d >/dev/null
fail() {
  echo "FAIL: $1"
  $C logs --tail 30 remote-tunnel remote-ingress relay
  exit 1
}
out=""
for _ in $(seq 1 30); do
  out="$($C exec -T client curl -sk --max-time 5 --connect-to ai.office.test:443:relay:443 \
    -H 'X-Inferazo-Remote: forged' -H 'X-Forwarded-For: 1.2.3.4' https://ai.office.test/ 2>/dev/null || true)"
  [ -n "$out" ] && break
  sleep 2
done
[ -n "$out" ] || fail "no answer through the tunnel"
client_ip="$($C exec -T client sh -c "hostname -i | cut -d' ' -f1")"
echo "$out" | grep -q "\"x-inferazo-remote\":\"$SECRET\"" || fail "the entry did not mark the request, or let a forged mark through: $out"
echo "$out" | grep -q "\"x-forwarded-for\":\"$client_ip\"" || fail "the outside address ($client_ip) was not passed on: $out"
issuer="$($C exec -T client curl -skv --max-time 5 --connect-to ai.office.test:443:relay:443 https://ai.office.test/ 2>&1 | grep -i 'issuer:' || true)"
echo "$issuer" | grep -qi "Caddy Local Authority" || fail "TLS did not end at the office's remote entry: $issuer"
if $C exec -T client curl -s --max-time 3 http://web:3000/ >/dev/null 2>&1; then
  fail "the client reached the office network directly"
fi
echo "PASS: answered through the relay and tunnel; TLS ended at the office entry; marked as remote; outside address $client_ip passed on; forged headers replaced"
