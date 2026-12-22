#!/bin/bash
# Step 2 of installing (or updating) the desk host on this server: KVM microVM desktops outside Docker
# (docs/security/desk-isolation.md). Idempotent: run it again after every stage.sh to update.
#
#   sudo bash infra/desk-host/install.sh --stage ~/inferazo-desk-stage \
#        --app-env /var/www/inferazo-stack/infra/.env.saas [--slots 8] [--vcpus 2] [--memory-mib 2560]
#   sudo bash infra/desk-host/install.sh --check        (what is installed and running; changes nothing)
#
# What it does, and what it never does:
#   - installs Firecracker + jailer (pinned release, sha256 checked), the guest kernel (sha256 checked) and Node
#     (sha256 checked) under /usr/local/bin and /opt/inferazo-desk;
#   - builds the microVMs' read-only root filesystem from the staged desk image (mkfs.ext4 -d, no loop mount);
#   - creates the system users izdesk (the desk host) and izdesk-egress (its egress proxy) and the group izdesk-api.
#     Neither user is in the docker, sudo or kvm group. The VMs run as uids 900000-900015 with no account: the
#     jailer gives each its own /dev/kvm node inside its chroot, so no user needs the kvm group;
#   - writes /etc/inferazo-desk/*.env (new random secrets the first time) and adds the web app's matching keys to
#     --app-env (only keys that are missing; mode and owner kept);
#   - installs and starts our own systemd units: inferazo-desk-net (bridge izdesk0 + our two nftables tables),
#     inferazo-desk-vmctl.socket (root helper), inferazo-desk-egress, inferazo-desk-host.
#   - NEVER restarts, reloads or reconfigures the Docker daemon, never runs a docker command (stage.sh did, as
#     you), never touches any container, Docker network or Docker firewall rule (Cliptude's included), never
#     flushes the nftables ruleset, never enables or restarts nftables.service, never upgrades a package
#     (apt-get install --no-upgrade of missing tools only, with needrestart suspended so it cannot restart
#     docker.service or containerd), and never touches nginx (the nginx change is a separate, printed step).
set -euo pipefail
umask 022

FC_VERSION=v1.19.0
FC_URL="https://github.com/firecracker-microvm/firecracker/releases/download/$FC_VERSION/firecracker-$FC_VERSION-x86_64.tgz"
FC_SHA256=400ed33374acad0ab938d0462bfcc4b86a972ea0ae36c8caaab2cf9dc9df5d4a
KERNEL_URL="https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.15/x86_64/vmlinux-6.1.155"
KERNEL_SHA256=e20e46d0c36c55c0d1014eb20576171b3f3d922260d9f792017aeff53af3d4f2
NODE_VERSION=v24.24.0
NODE_URL="https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz"
NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPT=/opt/inferazo-desk
VAR=/var/lib/inferazo-desk
ETC=/etc/inferazo-desk
UNITS=/etc/systemd/system
STAGE=""
APP_ENV=""
SLOTS=8
VCPUS=2
MEM=2560
CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --stage) STAGE="$2"; shift 2 ;;
    --app-env) APP_ENV="$2"; shift 2 ;;
    --slots) SLOTS="$2"; shift 2 ;;
    --vcpus) VCPUS="$2"; shift 2 ;;
    --memory-mib) MEM="$2"; shift 2 ;;
    --check) CHECK=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
say() { printf '\n== %s\n' "$*"; }
die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

if [ "$CHECK" = 1 ]; then
  for u in inferazo-desk-net.service inferazo-desk-vmctl.socket inferazo-desk-egress.service inferazo-desk-host.service; do
    printf '%-32s %s\n' "$u" "$(systemctl is-active "$u" 2>/dev/null || true)"
  done
  ls -la "$VAR/images" 2>/dev/null || true
  cat "$VAR/images/release.txt" 2>/dev/null || true
  nft list table inet inferazo_desk >/dev/null 2>&1 && echo "nftables: inet inferazo_desk loaded" || echo "nftables: inet inferazo_desk MISSING"
  nft list table bridge inferazo_desk >/dev/null 2>&1 && echo "nftables: bridge inferazo_desk loaded" || echo "nftables: bridge inferazo_desk MISSING"
  id izdesk 2>/dev/null || true
  exit 0
fi

# ---------------------------------------------------------------------------------------------------------------
say "Checks"
[ "$(id -u)" = 0 ] || die "run with sudo"
[ -n "$STAGE" ] || die "--stage <dir> is required (run stage.sh first, as yourself)"
for f in desk-host.mjs desk-egress.mjs rootfs.tar release.txt; do [ -s "$STAGE/$f" ] || die "$STAGE/$f is missing: run stage.sh"; done
[ -c /dev/kvm ] || die "/dev/kvm is missing: this server cannot run microVMs"
grep -qE 'vmx|svm' /proc/cpuinfo || die "the CPU has no virtualisation extensions"
[ "$(uname -m)" = x86_64 ] || die "x86_64 only"
[[ "$SLOTS" =~ ^[0-9]+$ ]] && [ "$SLOTS" -ge 1 ] && [ "$SLOTS" -le 16 ] || die "--slots must be 1-16"
[[ "$VCPUS" =~ ^[1-4]$ ]] || die "--vcpus must be 1-4"
[[ "$MEM" =~ ^[0-9]+$ ]] && [ "$MEM" -ge 1024 ] && [ "$MEM" -le 4096 ] || die "--memory-mib must be 1024-4096"
if ip -4 route | grep -q '10\.213\.0\.' && ! ip link show izdesk0 >/dev/null 2>&1; then
  die "10.213.0.0/24 is already routed on this server; pick another desk network before installing"
fi
for uid in $(seq 900000 900015); do
  if getent passwd "$uid" >/dev/null; then die "uid $uid is taken by $(getent passwd "$uid" | cut -d: -f1); the VMs need 900000-900015"; fi
done
if systemctl is-enabled nftables.service >/dev/null 2>&1; then
  echo "NOTE: nftables.service is enabled on this server. Its /etc/nftables.conf normally starts with 'flush ruleset',"
  echo "      which would also wipe Docker's rules if it ever restarted. This script does not touch it."
fi
echo "ok: KVM present, $(nproc) CPUs, $(awk '/MemTotal/ {printf "%d GB", $2/1048576}' /proc/meminfo) RAM"

# ---------------------------------------------------------------------------------------------------------------
say "Tools (only missing ones; no upgrades; needrestart suspended so no service is restarted)"
need=()
command -v nft >/dev/null || need+=(nftables)
command -v mkfs.ext4 >/dev/null || need+=(e2fsprogs)
command -v bridge >/dev/null || need+=(iproute2)
command -v python3 >/dev/null || need+=(python3)
command -v curl >/dev/null || need+=(curl)
command -v openssl >/dev/null || need+=(openssl)
command -v xz >/dev/null || need+=(xz-utils)
if [ ${#need[@]} -gt 0 ]; then
  # Installing the nftables package does not enable or start nftables.service on Ubuntu; we never do either.
  NEEDRESTART_SUSPEND=1 NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive \
    apt-get install -y --no-install-recommends --no-upgrade "${need[@]}"
fi
echo "ok"

# ---------------------------------------------------------------------------------------------------------------
say "Users and folders"
getent group izdesk-api >/dev/null || groupadd --system izdesk-api
id izdesk >/dev/null 2>&1 || useradd --system --user-group --home-dir "$VAR" --no-create-home --shell /usr/sbin/nologin izdesk
id izdesk-egress >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin izdesk-egress
for g in docker sudo kvm adm lxd disk; do
  for u in izdesk izdesk-egress; do
    if id -nG "$u" | tr ' ' '\n' | grep -qx "$g"; then gpasswd -d "$u" "$g" >/dev/null; echo "removed $u from $g"; fi
  done
done
install -d -o root -g izdesk -m 0750 "$VAR"
install -d -o root -g root -m 0755 "$VAR/images"
install -d -o izdesk -g izdesk -m 0750 "$VAR/homes" "$VAR/dl" "$VAR/log"
# setgid: the API socket the desk host makes here belongs to izdesk-api, the web container's group (apps/desk-host main.ts
# also sets it). Without it the socket kept izdesk and the web app got EACCES (21 Dec 2026).
install -d -o izdesk -g izdesk-api -m 2750 "$VAR/api"
chmod 2750 "$VAR/api"
install -d -o root -g root -m 0711 "$VAR/jail" "$VAR/jail/firecracker"
install -d -o root -g root -m 0700 "$VAR/run"
install -d -o root -g root -m 0755 "$OPT" "$ETC"
# The VMs' jails, the images and the homes must be on one filesystem (vmctl hard-links into the jail).
echo "ok: $(df --output=source,avail -h "$VAR" | tail -1)"

# ---------------------------------------------------------------------------------------------------------------
say "Firecracker $FC_VERSION, guest kernel, Node $NODE_VERSION"
dl="$OPT/downloads"
install -d -m 0700 "$dl"
fetch() { # url sha256 out
  if [ -s "$3" ] && echo "$2  $3" | sha256sum -c --status; then return; fi
  curl -fsSL --retry 3 -o "$3.part" "$1"
  echo "$2  $3.part" | sha256sum -c --status || { rm -f "$3.part"; die "checksum mismatch for $1"; }
  mv "$3.part" "$3"
}
fetch "$FC_URL" "$FC_SHA256" "$dl/firecracker.tgz"
fetch "$KERNEL_URL" "$KERNEL_SHA256" "$dl/vmlinux"
fetch "$NODE_URL" "$NODE_SHA256" "$dl/node.tar.xz"
x="$(mktemp -d)"
tar -xzf "$dl/firecracker.tgz" -C "$x"
install -o root -g root -m 0755 "$x/release-$FC_VERSION-x86_64/firecracker-$FC_VERSION-x86_64" /usr/local/bin/firecracker
install -o root -g root -m 0755 "$x/release-$FC_VERSION-x86_64/jailer-$FC_VERSION-x86_64" /usr/local/bin/jailer
rm -rf "$x"
install -o root -g root -m 0644 "$dl/vmlinux" "$VAR/images/vmlinux.new" && mv -f "$VAR/images/vmlinux.new" "$VAR/images/vmlinux"
if [ ! -x "$OPT/node/bin/node" ] || [ "$("$OPT/node/bin/node" --version)" != "$NODE_VERSION" ]; then
  rm -rf "$OPT/node.new" && mkdir "$OPT/node.new"
  tar -xJf "$dl/node.tar.xz" -C "$OPT/node.new" --strip-components=1 --no-same-owner
  rm -rf "$OPT/node" && mv "$OPT/node.new" "$OPT/node"
fi
echo "ok: $(/usr/local/bin/firecracker --version | head -1), node $("$OPT/node/bin/node" --version)"

# ---------------------------------------------------------------------------------------------------------------
say "MicroVM root filesystem from the staged desk image"
build="$VAR/images/build"
rm -rf "$build" && install -d -m 0700 "$build/root"
tar --numeric-owner -xpf "$STAGE/rootfs.tar" -C "$build/root"
[ -x "$build/root/sbin/izdesk-init" ] && [ -f "$build/root/usr/local/bin/desk-agent" ] || die "the staged desk image has no microVM init"
# Docker leaves these empty or as bind targets; give the guest real ones.
rm -f "$build/root/.dockerenv"
printf 'desk\n' > "$build/root/etc/hostname"
: > "$build/root/etc/resolv.conf"   # no DNS in the guest: Chromium resolves through the egress proxy
install -d -m 0755 "$build/root/home/desk" "$build/root/proc" "$build/root/sys" "$build/root/dev" "$build/root/run" "$build/root/tmp"
mb=$(( $(du -sm "$build/root" | cut -f1) * 5 / 4 + 256 ))
mkfs.ext4 -q -F -L rootfs -m 0 -O ^has_journal -d "$build/root" "$build/rootfs.ext4" "${mb}M"
e2fsck -fn "$build/rootfs.ext4" >/dev/null
chmod 0644 "$build/rootfs.ext4"
# Running VMs keep their hard link to the old image; new VMs get this one.
mv -f "$build/rootfs.ext4" "$VAR/images/rootfs.ext4"
rm -rf "$build"
{ cat "$STAGE/release.txt"; echo "firecracker=$FC_VERSION"; echo "kernel=$KERNEL_SHA256"; echo "installed=$(date -u +%FT%TZ)"; } > "$VAR/images/release.txt"
echo "ok: rootfs ${mb} MB"

# ---------------------------------------------------------------------------------------------------------------
say "Programs and units"
install -o root -g root -m 0755 "$HERE/vmctl.py" "$OPT/vmctl.py"
install -o root -g root -m 0755 "$HERE/desk-net.sh" "$OPT/desk-net.sh"
install -o root -g root -m 0644 "$HERE/inferazo-desk.nft" "$OPT/inferazo-desk.nft"
install -o root -g root -m 0644 "$STAGE/desk-host.mjs" "$OPT/desk-host.mjs"
install -o root -g root -m 0644 "$STAGE/desk-egress.mjs" "$OPT/desk-egress.mjs"
"$OPT/node/bin/node" --check "$OPT/desk-host.mjs"
python3 -I "$OPT/vmctl.py" --selftest
for u in inferazo-desk-net.service inferazo-desk-vmctl.socket inferazo-desk-vmctl@.service inferazo-desk-egress.service inferazo-desk-host.service; do
  install -o root -g root -m 0644 "$HERE/systemd/$u" "$UNITS/$u"
done

# This server's own addresses: the egress proxy may never connect to them (the kernel refuses, whatever the proxy
# decides), on top of the private ranges in the unit itself.
own=$(ip -o addr show scope global | awk '{print $4}' | cut -d/ -f1 | grep -v '^10\.213\.0\.1$' | sort -u | tr '\n' ' ')
install -d -m 0755 "$UNITS/inferazo-desk-egress.service.d"
printf '# Written by install.sh: this server'"'"'s own addresses.\n[Service]\nIPAddressDeny=%s\n' "$own" > "$UNITS/inferazo-desk-egress.service.d/host-addresses.conf"
printf 'nameserver 1.1.1.1\nnameserver 9.9.9.9\noptions timeout:2 attempts:2\n' > "$ETC/resolv.conf"
chmod 0644 "$ETC/resolv.conf"

# ---------------------------------------------------------------------------------------------------------------
say "Settings and secrets (new random secrets only the first time)"
getkey() { [ -f "$1" ] && sed -n "s/^$2=//p" "$1" | tail -1 || true; }
HOST_SECRET="$(getkey "$ETC/desk-host.env" DESK_HOST_SECRET)"; [ -n "$HOST_SECRET" ] || HOST_SECRET="$(openssl rand -hex 32)"
VIEW_SECRET="$(getkey "$ETC/desk-host.env" DESK_VIEW_SECRET)"; [ -n "$VIEW_SECRET" ] || VIEW_SECRET="$(openssl rand -hex 32)"
EGRESS_TOKEN="$(getkey "$ETC/egress.env" DESK_EGRESS_TOKEN)"; [ -n "$EGRESS_TOKEN" ] || EGRESS_TOKEN="$(openssl rand -hex 32)"
FRAME="$(getkey "$ETC/desk-host.env" DESK_FRAME_ANCESTORS)"
( umask 027
  cat > "$ETC/desk-host.env.new" <<EOF
DESK_HOST_SECRET=$HOST_SECRET
DESK_VIEW_SECRET=$VIEW_SECRET
DESK_HOST_STATE=$VAR
DESK_HOST_SOCKET=$VAR/api/api.sock
DESK_VIEW_LISTEN=/run/inferazo-desk-view/view.sock
DESK_VMCTL_SOCKET=/run/inferazo-desk-vmctl.sock
DESK_EGRESS_CONTROL_SOCKET=/run/inferazo-desk-egress/control.sock
DESK_HOST_SLOTS=$SLOTS
DESK_HOST_PER_TENANT=4
DESK_VM_VCPUS=$VCPUS
DESK_VM_MEMORY_MIB=$MEM
DESK_BRIDGE_IP=10.213.0.1
DESK_FRAME_ANCESTORS=$FRAME
EOF
  cat > "$ETC/egress.env.new" <<EOF
DESK_EGRESS_TOKEN=$EGRESS_TOKEN
DESK_EGRESS_LISTEN=10.213.0.1:3128
DESK_EGRESS_CONTROL_LISTEN=/run/inferazo-desk-egress/control.sock
DESK_EGRESS_CONNECT_LISTEN=/run/inferazo-desk-connect/connect.sock
DESK_EGRESS_DEFAULT_ALLOW=
DESK_EGRESS_ALLOW_PRIVATE=0
DESK_EGRESS_DENY_IPS=$(echo "$own" | xargs | tr ' ' ',')
CONNECT_MAX_STREAMS=64
CONNECT_MAX_NEW_PER_MINUTE=600
CONNECT_MAX_MBPS=64
EOF
)
chown root:izdesk "$ETC/desk-host.env.new" && chmod 0640 "$ETC/desk-host.env.new" && mv -f "$ETC/desk-host.env.new" "$ETC/desk-host.env"
chown root:izdesk-egress "$ETC/egress.env.new" && chmod 0640 "$ETC/egress.env.new" && mv -f "$ETC/egress.env.new" "$ETC/egress.env"
API_GID="$(getent group izdesk-api | cut -d: -f3)"

if [ -n "$APP_ENV" ]; then
  [ -f "$APP_ENV" ] || die "$APP_ENV not found"
  cp -p "$APP_ENV" "$APP_ENV.bak-desk-host-$(date +%Y%m%d%H%M%S)"
  add() { # key value: append only when the key is not set yet (keeps the file's mode and owner)
    if grep -qE "^$1=" "$APP_ENV"; then
      [ "$(sed -n "s/^$1=//p" "$APP_ENV" | tail -1)" = "$2" ] || echo "NOTE: $APP_ENV already sets $1 to something else; left as is. It must equal the desk host's."
    else printf '%s=%s\n' "$1" "$2" >> "$APP_ENV"; echo "added $1"; fi
  }
  [ -z "$(tail -c1 "$APP_ENV")" ] || printf '\n' >> "$APP_ENV"
  add DESK_HOST_SOCKET /run/inferazo-desk-api/api.sock
  add DESK_HOST_SECRET "$HOST_SECRET"
  add DESK_VIEW_SECRET "$VIEW_SECRET"
  add DESK_EGRESS_TOKEN "$EGRESS_TOKEN"
  add DESK_HOST_API_GID "$API_GID"
fi

# ---------------------------------------------------------------------------------------------------------------
say "Start (our units only)"
systemctl daemon-reload   # re-reads unit files; restarts nothing (Docker included)
systemctl enable --now inferazo-desk-net.service
# ufw (on this server, default input policy DROP) filters separately from our nftables table, and a packet must pass
# both: without this rule every VM's connection to the egress proxy timed out (escape test, 20 Dec 2026). The rule is
# as narrow as ours: TCP 3128, arriving on the VM bridge, to the proxy's address only. ufw keeps it across reboots.
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "^Status: active"; then
  ufw allow in on izdesk0 to 10.213.0.1 port 3128 proto tcp comment "inferazo desktop VMs to their egress proxy" >/dev/null
  echo "ufw: VMs may reach the egress proxy (in on izdesk0 to 10.213.0.1 port 3128/tcp)"
fi
systemctl enable --now inferazo-desk-vmctl.socket
systemctl enable inferazo-desk-egress.service inferazo-desk-host.service
systemctl restart inferazo-desk-egress.service
systemctl restart inferazo-desk-host.service   # stops this host's microVMs (no one else's) and starts fresh
sleep 2
for u in inferazo-desk-net.service inferazo-desk-vmctl.socket inferazo-desk-egress.service inferazo-desk-host.service; do
  systemctl is-active --quiet "$u" || die "$u is not running: journalctl -u $u -n 50"
done
[ -S "$VAR/api/api.sock" ] || die "the desk host's API socket did not appear: journalctl -u inferazo-desk-host -n 50"
echo "ok"

say "Done"
cat <<EOF
Desk host installed: $SLOTS slots x $VCPUS vCPU / $MEM MiB. API socket $VAR/api/api.sock (group izdesk-api, gid $API_GID).
Next (see docs/security/desk-isolation.md, "Install"):
  1. nginx: point /desk/ at unix:/run/inferazo-desk-view/view.sock and /connect/tunnel at
     unix:/run/inferazo-desk-connect/connect.sock (infra/nginx/app.inferazo.com.conf), then
     sudo nginx -t && sudo systemctl reload nginx      (reload, never restart)
  2. Deploy the app release that has the desk host (compose up -d of inferazo-stack only).
  3. sudo bash infra/desk-host/escape-test.sh
EOF
