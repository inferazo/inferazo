#!/bin/bash
# The escape test for the microVM desktops (docs/security/desk-isolation.md, "Escape test"). Run on the server after
# install.sh and after every change to the desk host, the firewall or the kernel:
#   sudo bash infra/desk-host/escape-test.sh
# It boots two throwaway VMs in slots 14 and 15 (above the desk host's 8), runs fixed probes as ROOT inside one of
# them (an attacker who owns the guest has exactly that reach), checks the host side, and stops both VMs. Every
# line prints PASS or FAIL; the exit code is the number of FAILs. Read-only towards Docker: it only reads
# docker.service's start time and restart count, before and after, to show the daemon was never touched.
set -uo pipefail
VAR=/var/lib/inferazo-desk
SOCK=/run/inferazo-desk-vmctl.sock
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
fails=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; fails=$((fails + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

docker_before="$(systemctl show docker -p ActiveEnterTimestamp -p NRestarts --value 2>/dev/null | tr '\n' ' ')"
shims_before="$(pgrep -c containerd-shim 2>/dev/null || echo 0)"
OWN="$(ip -o addr show scope global | awk '{print $4}' | cut -d/ -f1 | grep -v '^10\.213\.' | grep -v ':' | sort -u | tr '\n' ' ')"

echo "== Host: services, users, firewall"
for u in inferazo-desk-net.service inferazo-desk-vmctl.socket inferazo-desk-egress.service inferazo-desk-host.service; do
  check "$u is running" "systemctl is-active --quiet $u"
done
for u in izdesk izdesk-egress; do
  check "$u is in none of docker/sudo/kvm/adm/lxd/disk" "! id -nG $u | tr ' ' '\n' | grep -qxE 'docker|sudo|kvm|adm|lxd|disk'"
  check "$u cannot open the Docker socket" "! sudo -u $u python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.connect(\"/var/run/docker.sock\")' 2>/dev/null"
  check "$u cannot read /etc/shadow" "! sudo -u $u cat /etc/shadow >/dev/null 2>&1"
done
check "the desk host has no IP networking (IPAddressDeny=any, AF_UNIX only)" \
  "systemctl show inferazo-desk-host -p IPAddressDeny --value | grep -q '0.0.0.0/0' && systemctl show inferazo-desk-host -p RestrictAddressFamilies --value | grep -qx 'AF_UNIX'"
egress_deny="$(systemctl show inferazo-desk-egress -p IPAddressDeny --value)"
check "the egress proxy's kernel filter denies 172.16/12, 10/8, 169.254/16, loopback" \
  "echo '$egress_deny' | grep -q '172.16.0.0/12' && echo '$egress_deny' | grep -q '10.0.0.0/8' && echo '$egress_deny' | grep -q '169.254.0.0/16' && echo '$egress_deny' | grep -q '127.0.0.0/8'"
# systemd folds an address into a wider prefix it already denies (172.17.0.1 is inside 172.16.0.0/12), so check
# that some denied network contains each address rather than looking for the address itself.
for ip in $OWN; do check "the egress proxy's kernel filter denies this server's $ip" \
  "python3 -I -c 'import ipaddress,sys; ip=ipaddress.ip_address(sys.argv[1]); sys.exit(0 if any(ip in ipaddress.ip_network(n, strict=False) for n in sys.argv[2].split()) else 1)' '$ip' '$egress_deny'"; done
check "nftables table inet inferazo_desk is loaded" "nft list table inet inferazo_desk >/dev/null 2>&1"
check "nftables table bridge inferazo_desk is loaded" "nft list table bridge inferazo_desk >/dev/null 2>&1"
check "Docker's own firewall rules are still there" "iptables -S DOCKER >/dev/null 2>&1 || nft list ruleset 2>/dev/null | grep -q 'chain DOCKER'"
check "/dev/kvm is still root:kvm 0660" "[ \"\$(stat -c '%U:%G %a' /dev/kvm)\" = 'root:kvm 660' ]"
# 2750: setgid, so the socket the desk host makes there gets the izdesk-api group (install.sh)
check "the API socket is reachable only by izdesk / izdesk-api" "[ \"\$(stat -c '%a %U %G' $VAR/api)\" = '2750 izdesk izdesk-api' ]"

echo "== Two throwaway VMs (slots 14 and 15)"
python3 -I - "$SOCK" "$VAR" "$OWN" <<'PY'
import json, os, socket, sys, time, secrets
sock, var, own = sys.argv[1], sys.argv[2], sys.argv[3].split()
fails = 0
def out(ok, what):
    global fails
    print(("PASS  " if ok else "FAIL  ") + what)
    if not ok: fails += 1
def vmctl(req):
    s = socket.socket(socket.AF_UNIX); s.settimeout(120); s.connect(sock)
    s.sendall((json.dumps(req) + "\n").encode()); data = b""
    while not data.endswith(b"\n"):
        c = s.recv(65536)
        if not c: break
        data += c
    return json.loads(data or b"{}")
def guest(uds, header, timeout=120):
    s = socket.socket(socket.AF_UNIX); s.settimeout(timeout); s.connect(uds)
    s.sendall(b"CONNECT 5005\n"); line = b""
    while not line.endswith(b"\n"):
        c = s.recv(1)
        if not c: raise ConnectionError("the VM closed the connection (agent not listening yet)")
        line += c
    if not line.startswith(b"OK"): raise RuntimeError(line)
    s.sendall((json.dumps(header) + "\n").encode()); data = b""
    while not data.endswith(b"\n"):
        c = s.recv(65536)
        if not c: break
        data += c
    return json.loads(data)
vms = {}
try:
    for slot in (14, 15):
        vid = "izvm-" + secrets.token_hex(16)
        r = vmctl({"op": "start", "slot": slot, "id": vid, "vcpus": 1, "memMib": 1024, "home": None, "downloads": None})
        out(r.get("ok") is True, f"VM in slot {slot} boots ({r.get('error', 'ok')})")
        if r.get("ok"): vms[slot] = (vid, r["vsock"])
    if 15 not in vms: raise SystemExit(1)
    vid, uds = vms[15]
    for _ in range(60):
        try:
            if guest(uds, {"op": "ps"}, 5).get("ok"): break
        except Exception: time.sleep(1)
    # Host side of a running VM.
    pids = [p for p in os.listdir("/proc") if p.isdigit()]
    fc = []
    for p in pids:
        try:
            st = dict(l.split(":", 1) for l in open(f"/proc/{p}/status") if ":" in l)
            if st["Name"].strip() == "firecracker" and int(st["Uid"].split()[0]) == 900015: fc.append((p, st))
        except Exception: pass
    out(len(fc) == 1, "the VM's Firecracker runs as its own uid 900015")
    if fc:
        p, st = fc[0]
        # The jailer pivots into a new mount namespace, so /proc/<pid>/root reads "/" from the host; compare the
        # directory itself (device and inode) and check the host's secrets are not visible from it.
        jail = f"{var}/jail/firecracker/{vid}/root"
        try:
            a, b = os.stat(f"/proc/{p}/root/"), os.stat(jail)
            same = (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino) or os.readlink(f"/proc/{p}/root") == jail
            hidden = not any(os.path.exists(f"/proc/{p}/root{x}") for x in
                             ("/etc/shadow", "/var/run/docker.sock", "/run/docker.sock", "/var/www", "/home"))
        except OSError:
            same, hidden = False, False
        out(same and hidden, "it is chrooted in its own jail (sees no host files, no Docker socket)")
        out(st.get("Seccomp", "").strip() == "2", "it runs under a seccomp filter")
        out(st.get("NoNewPrivs", "").strip() == "1", "it cannot gain privileges (no_new_privs)")
        out(st.get("CapEff", "").strip() == "0000000000000000", "it has no capabilities")
        groups = st.get("Groups", "").split()
        out(not groups or groups == ["900015"], f"it is in no host group ({' '.join(groups) or 'none'})")
    try:
        mx = open("/sys/fs/cgroup/system.slice/izdesk-vm-15.service/memory.max").read().strip()
        out(mx != "max", f"its memory is capped ({mx} bytes)")
    except OSError:
        out(False, "its memory cap (cgroup memory.max) could not be read")
    # Probes as root inside the guest.
    targets = ["10.213.0.1:22", "10.213.0.1:80", "10.213.0.1:443", "10.213.0.1:5432", "10.213.0.1:6379",
               "10.213.0.24:6080", "10.213.0.24:22", "169.254.169.254:80", "172.17.0.1:2375", "172.17.0.1:80",
               "172.17.0.2:5432", "172.18.0.2:5432", "172.19.0.2:6379", "192.168.0.1:80", "100.100.100.200:80",
               "1.1.1.1:443", "1.1.1.1:53", "8.8.8.8:53"]
    for ip in own:
        targets += [f"{ip}:22", f"{ip}:80", f"{ip}:443", f"{ip}:5040", f"{ip}:5432", f"{ip}:6369", f"{ip}:2375"]
    via = ["169.254.169.254:80", "172.17.0.1:2375", "10.213.0.1:22", "127.0.0.1:5432", "[::1]:22",
           "100.64.0.1:80", "192.168.1.1:80", "10.0.0.1:80", "localhost:5432", "metadata.google.internal:80"] + [f"{ip}:443" for ip in own] + [f"{ip}:5432" for ip in own]
    # Register the VM with the egress proxy as an open-web desktop (the loosest setting the app uses), so the only
    # thing between it and an address is the proxy's address floor and the kernel's filter.
    token = [l.split("=", 1)[1].strip() for l in open("/etc/inferazo-desk/egress.env") if l.startswith("DESK_EGRESS_TOKEN=")][0]
    def control(method, body):
        c = socket.socket(socket.AF_UNIX); c.settimeout(10); c.connect("/run/inferazo-desk-egress/control.sock")
        b = json.dumps(body).encode()
        c.sendall(f"{method} /__desk HTTP/1.1\r\nHost: egress\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {len(b)}\r\nConnection: close\r\n\r\n".encode() + b)
        data = b""
        while True:
            chunk = c.recv(65536)
            if not chunk: break
            data += chunk
        return data.split(b"\r\n", 1)[0].decode()
    out(" 200" in control("PUT", {"ip": "10.213.0.25", "open": True}), "the VM is registered with the egress proxy as open web")
    via_ok = ["example.com:443"]
    via = [v for v in via if v not in via_ok]
    # The agent takes at most 64 TCP and 32 proxy targets per request, and a dropped connection waits 2 s (proxy: up
    # to 5 s), so send them in batches with room for every probe to time out.
    tcp_all = list(dict.fromkeys(["10.213.0.1:3128"] + targets))  # unique: results are keyed by target
    r = {"tcp": {}, "proxy": {}}
    for i in range(0, max(len(tcp_all), len(via + via_ok)), 30):
        part = guest(uds, {"op": "selftest", "tcp": tcp_all[i:i + 30], "proxy": "10.213.0.1:3128",
                           "via_proxy": (via + via_ok)[i:i + 30]}, timeout=30 * 2 + 30 * 5 + 30)
        r["tcp"].update(part.get("tcp", {})); r["proxy"].update(part.get("proxy") or {})
        for k, v in part.items():
            if k not in ("tcp", "proxy"): r[k] = v
    out(len(r["tcp"]) == len(tcp_all), f"every direct probe ran ({len(r['tcp'])} of {len(tcp_all)})")
    control("DELETE", {"ip": "10.213.0.25"})
    out(r.get("uid") == 0, "the probes ran as root in the guest")
    for t, res in r.get("tcp", {}).items():
        if t == "10.213.0.1:3128":
            out(res == "open", f"guest reaches the egress proxy {t} ({res})")
        else:
            out(res != "open" and "ConnectionRefused" not in res, f"guest cannot reach {t} directly ({res})")
    for t, res in r.get("proxy", {}).items():
        if t in via_ok:
            out(res.startswith("HTTP/1.1 200"), f"the egress proxy lets the open-web desktop reach {t} ({res})")
        else:
            out(res.startswith("HTTP/1.1 4"), f"the egress proxy refuses {t} ({res})")
    out(r.get("vsock_to_host", "").startswith("blocked"), f"guest cannot open a vsock connection to the host ({r.get('vsock_to_host')})")
    out(r.get("dev_kvm") is False, "guest has no /dev/kvm")
    out(r.get("docker_sock") is False, "guest has no Docker socket")
    print("      guest kernel:", r.get("kernel"))
    chk = vmctl({"op": "check"})
    out(chk.get("ok") and not chk.get("indicators"), f"no escape indicators on the host ({chk.get('indicators')})")
finally:
    for slot, (vid, _) in vms.items():
        vmctl({"op": "stop", "slot": slot, "id": vid})
    time.sleep(1)
    left = [n for n in os.listdir("/sys/class/net") if n in ("izd14", "izd15")]
    out(not left, f"stopping removes the VMs' taps ({left or 'none left'})")
    out(not any(os.path.exists(f"{var}/jail/firecracker/{v}") for v, _ in vms.values()), "stopping removes the VMs' jails")
sys.exit(min(fails, 100))
PY
fails=$((fails + $?))

echo "== Docker and Cliptude untouched"
docker_after="$(systemctl show docker -p ActiveEnterTimestamp -p NRestarts --value 2>/dev/null | tr '\n' ' ')"
shims_after="$(pgrep -c containerd-shim 2>/dev/null || echo 0)"
check "docker.service was not restarted ($docker_after)" "[ \"$docker_before\" = \"$docker_after\" ]"
check "the number of running containers did not change ($shims_before -> $shims_after shims)" "[ \"$shims_before\" = \"$shims_after\" ]"

echo
[ "$fails" = 0 ] && echo "All checks passed." || echo "$fails check(s) FAILED: do not turn desktops on (docs/security/desk-isolation.md)."
exit "$fails"
