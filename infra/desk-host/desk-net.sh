#!/bin/bash
# The desktop microVMs' bridge and firewall (docs/security/desk-isolation.md). Run by inferazo-desk-net.service:
#   desk-net.sh up     make izdesk0 (10.213.0.1/24, no IPv6), load inferazo-desk.nft (its own tables only)
#   desk-net.sh down   remove our tables and the bridge (the VMs must be stopped first)
# Idempotent. Never touches Docker's bridges, Docker's firewall rules or the rest of the ruleset.
set -euo pipefail
BR=izdesk0
DIR=/opt/inferazo-desk
case "${1:-up}" in
  up)
    ip link show "$BR" >/dev/null 2>&1 || ip link add "$BR" type bridge
    sysctl -q -w "net.ipv6.conf.$BR.disable_ipv6=1"
    ip addr replace 10.213.0.1/24 dev "$BR"
    ip link set "$BR" up
    nft -f "$DIR/inferazo-desk.nft"
    ;;
  down)
    nft delete table inet inferazo_desk 2>/dev/null || true
    nft delete table bridge inferazo_desk 2>/dev/null || true
    ip link del "$BR" 2>/dev/null || true
    ;;
  *) echo "usage: $0 up|down" >&2; exit 2 ;;
esac
