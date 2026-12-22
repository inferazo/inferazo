#!/usr/bin/python3 -I
"""vmctl: the desk host's root helper (docs/security/desk-isolation.md).

The desk host (apps/desk-host) runs as the unprivileged user izdesk with no Docker and no root. Booting a desktop
microVM needs root for a moment: the Firecracker jailer (chroot, device nodes, dropping to the VM's own uid), a tap
device on the desk bridge, and handing the VM's disk images to its uid. This helper does exactly that and nothing
else. systemd starts one copy per request (inferazo-desk-vmctl.socket, Accept=yes, socket mode 0660 root:izdesk):
one JSON line in, one JSON line out, on stdin/stdout.

  {"op":"start","slot":N,"id":"izvm-<32 hex>","vcpus":1-4,"memMib":1024-4096,"home":<volume>|null,"downloads":<volume>|null}
  {"op":"stop","slot":N,"id":...}   {"op":"status","slot":N,"id":...}   {"op":"reset"}   {"op":"check"}

Every field is checked again here and every path is computed here from fixed roots; nothing in a request is used
as a path. Disk images are opened with O_NOFOLLOW and linked into the jail through /proc/self/fd, so a swapped
symlink or file cannot make this helper touch anything outside /var/lib/inferazo-desk.

Each VM: systemd transient unit izdesk-vm-<slot> (memory, CPU and task caps, no IP sockets, NoNewPrivileges)
running `jailer` -> `firecracker --no-api --config-file vm.json` as uid/gid 900000+<slot> in
/var/lib/inferazo-desk/jail/firecracker/<id>/root, with Firecracker's own seccomp filters on. Its network card is the
tap izd<slot> on the bridge izdesk0 (port isolation on: VMs cannot reach each other), and nftables
(inferazo-desk.nft) lets it reach only the egress proxy at 10.213.0.1:3128.

Run `vmctl.py --selftest` to check the request validation without root (the unit tests do).
"""
import errno
import json
import os
import pwd
import grp
import re
import shutil
import stat
import subprocess
import sys
import time

BASE = "/var/lib/inferazo-desk"
JAIL = f"{BASE}/jail"
IMAGES = f"{BASE}/images"
HOMES = f"{BASE}/homes"
DL = f"{BASE}/dl"
RUN = f"{BASE}/run"
FIRECRACKER = "/usr/local/bin/firecracker"
JAILER = "/usr/local/bin/jailer"
DESK_USER = "izdesk"
UID_BASE = 900000
MAX_SLOTS = 16
BRIDGE = "izdesk0"
NET = "10.213.0"
ID_RE = re.compile(r"^izvm-[a-f0-9]{32}$")
HOME_RE = re.compile(r"^iz-desk-home-[a-f0-9]{16,64}$")
DL_RE = re.compile(r"^iz-desk-dl-[a-f0-9]{16,64}$")
# Each VM's network rate limits (bytes per second) and disk limits: abuse caps, not performance tuning.
NET_BYTES_PER_SEC = 6_250_000  # 50 Mbit/s each way
DISK_BYTES_PER_SEC = 100 * 1024 * 1024
DISK_OPS_PER_SEC = 2000


class Refused(Exception):
    pass


def check_request(r):
    """The request, checked: raises Refused on anything off. Pure (no root needed), so it can be tested."""
    if not isinstance(r, dict):
        raise Refused("not an object")
    op = r.get("op")
    if op not in ("start", "stop", "status", "reset", "check"):
        raise Refused("unknown op")
    out = {"op": op}
    if op in ("start", "stop", "status"):
        slot = r.get("slot")
        if not isinstance(slot, int) or isinstance(slot, bool) or not 0 <= slot < MAX_SLOTS:
            raise Refused("bad slot")
        vid = r.get("id")
        if not isinstance(vid, str) or not ID_RE.match(vid):
            raise Refused("bad id")
        out.update(slot=slot, id=vid)
    if op == "start":
        vcpus, mem = r.get("vcpus"), r.get("memMib")
        if not isinstance(vcpus, int) or not 1 <= vcpus <= 4:
            raise Refused("bad vcpus")
        if not isinstance(mem, int) or not 1024 <= mem <= 4096:
            raise Refused("bad memory")
        home, dl = r.get("home"), r.get("downloads")
        if home is not None and (not isinstance(home, str) or not HOME_RE.match(home)):
            raise Refused("bad home volume")
        if dl is not None and (not isinstance(dl, str) or not DL_RE.match(dl)):
            raise Refused("bad downloads volume")
        out.update(vcpus=vcpus, memMib=mem, home=home, downloads=dl)
    return out


def vm_config(slot, vcpus, mem, has_home, has_dl):
    """Firecracker's configuration for one VM (paths are inside its chroot)."""
    ip = f"{NET}.{10 + slot}"
    boot = (
        "8250.nr_uarts=0 reboot=k panic=1 pci=off ro root=/dev/vda rootfstype=ext4 init=/sbin/izdesk-init "
        "i8042.noaux i8042.nomux i8042.nopnp i8042.dumbkbd random.trust_cpu=on quiet "
        f"ip={ip}::{NET}.1:255.255.255.0:desk:eth0:off"
    )
    disk_limit = {
        "bandwidth": {"size": DISK_BYTES_PER_SEC, "refill_time": 1000},
        "ops": {"size": DISK_OPS_PER_SEC, "refill_time": 1000},
    }
    drives = [{"drive_id": "rootfs", "path_on_host": "rootfs.ext4", "is_root_device": True, "is_read_only": True}]
    if has_home:
        drives.append({"drive_id": "home", "path_on_host": "home.ext4", "is_root_device": False,
                       "is_read_only": False, "rate_limiter": disk_limit})
    if has_dl:
        drives.append({"drive_id": "downloads", "path_on_host": "dl.ext4", "is_root_device": False,
                       "is_read_only": False, "rate_limiter": disk_limit})
    net_limit = {"bandwidth": {"size": NET_BYTES_PER_SEC, "refill_time": 1000}}
    return {
        "boot-source": {"kernel_image_path": "vmlinux", "boot_args": boot},
        "drives": drives,
        "machine-config": {"vcpu_count": vcpus, "mem_size_mib": mem, "smt": False},
        "network-interfaces": [{
            "iface_id": "eth0", "guest_mac": f"02:fc:00:00:00:{slot:02x}", "host_dev_name": f"izd{slot}",
            "rx_rate_limiter": net_limit, "tx_rate_limiter": net_limit,
        }],
        "vsock": {"guest_cid": 3, "uds_path": "v.sock"},
    }


# ---------------------------------------------------------------------------------------------------------------
# Root operations

def sh(*args, check=True):
    return subprocess.run(list(args), check=check, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def desk_ids():
    pw = pwd.getpwnam(DESK_USER)
    return pw.pw_uid, pw.pw_gid


def jail_root(vid):
    return f"{JAIL}/firecracker/{vid}/root"


def state_file(slot):
    return f"{RUN}/slot-{slot}.json"


def read_state(slot):
    try:
        with open(state_file(slot)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def link_image(src_dir, name, dst, uid, gid):
    """Hand a disk image to the VM: open it without following links, check it, chown it to the VM's uid, and hard
    link that very inode into the jail."""
    fd = os.open(f"{src_dir}/{name}.ext4", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        st = os.fstat(fd)
        desk_uid, _ = desk_ids()
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid not in (desk_uid, uid):
            raise Refused(f"{name}: not a plain image file of the desk host")
        os.fchown(fd, uid, gid)
        os.fchmod(fd, 0o600)
        # linkat(AT_SYMLINK_FOLLOW) of that very inode. A dir fd is what makes Python use linkat: without one, Python
        # before 3.14 calls link(2), which links the /proc symlink itself and fails with EXDEV (every desktop with a
        # home or downloads drive failed with "OSError" on the server, Python 3.10, 21 Dec).
        top = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            os.link(f"/proc/self/fd/{fd}", dst, src_dir_fd=top, follow_symlinks=True)
        finally:
            os.close(top)
    finally:
        os.close(fd)


def give_back(src_dir, name):
    """After the VM: the image belongs to the desk host again (it may delete it)."""
    if not name:
        return
    try:
        fd = os.open(f"{src_dir}/{name}.ext4", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return
    try:
        st = os.fstat(fd)
        if stat.S_ISREG(st.st_mode):
            uid, gid = desk_ids()
            os.fchown(fd, uid, gid)
            os.fchmod(fd, 0o640)
    finally:
        os.close(fd)


def stop_slot(slot):
    sh("systemctl", "stop", f"izdesk-vm-{slot}.service", check=False)
    sh("systemctl", "reset-failed", f"izdesk-vm-{slot}.service", check=False)
    sh("ip", "link", "del", f"izd{slot}", check=False)
    st = read_state(slot)
    if st:
        give_back(HOMES, st.get("home"))
        give_back(DL, st.get("downloads"))
        vid = st.get("id", "")
        if ID_RE.match(vid):
            shutil.rmtree(f"{JAIL}/firecracker/{vid}", ignore_errors=True)
    try:
        os.unlink(state_file(slot))
    except OSError:
        pass


def start(r):
    slot, vid = r["slot"], r["id"]
    uid = gid = UID_BASE + slot
    stop_slot(slot)
    os.makedirs(RUN, mode=0o700, exist_ok=True)
    for d in (JAIL, f"{JAIL}/firecracker"):
        os.makedirs(d, mode=0o711, exist_ok=True)
        os.chmod(d, 0o711)
    if os.path.lexists(f"{JAIL}/firecracker/{vid}"):
        raise Refused("that VM id is in use")
    root = jail_root(vid)
    os.makedirs(root, mode=0o700)
    os.chmod(f"{JAIL}/firecracker/{vid}", 0o711)
    with open(state_file(slot), "w") as f:
        json.dump({"id": vid, "home": r["home"], "downloads": r["downloads"]}, f)
    # The kernel and the shared root filesystem: root-owned, read-only for the VM.
    os.link(f"{IMAGES}/vmlinux", f"{root}/vmlinux")
    os.link(f"{IMAGES}/rootfs.ext4", f"{root}/rootfs.ext4")
    if r["home"]:
        link_image(HOMES, r["home"], f"{root}/home.ext4", uid, gid)
    if r["downloads"]:
        link_image(DL, r["downloads"], f"{root}/dl.ext4", uid, gid)
    with open(f"{root}/vm.json", "w") as f:
        json.dump(vm_config(slot, r["vcpus"], r["memMib"], bool(r["home"]), bool(r["downloads"])), f)
    os.chmod(f"{root}/vm.json", 0o644)
    # The VMM makes its vsock socket in its jail root, so the root is its own (nobody else's: 0700).
    os.chown(root, uid, gid)
    # The VM's network card: a tap only its uid may open, on the bridge, isolated from the other VMs' ports.
    sh("ip", "tuntap", "add", "dev", f"izd{slot}", "mode", "tap", "user", str(uid), "group", str(gid))
    sh("ip", "link", "set", f"izd{slot}", "master", BRIDGE)
    sh("bridge", "link", "set", "dev", f"izd{slot}", "isolated", "on")
    sh("sysctl", "-q", "-w", f"net.ipv6.conf.izd{slot}.disable_ipv6=1", check=False)
    sh("ip", "link", "set", f"izd{slot}", "up")
    sh(
        "systemd-run", f"--unit=izdesk-vm-{slot}", "--collect", "--quiet",
        "--description=Inferazo desktop microVM",
        f"-pMemoryMax={r['memMib'] + 384}M", "-pMemorySwapMax=0", f"-pCPUQuota={r['vcpus'] * 100}%",
        "-pTasksMax=128", "-pNoNewPrivileges=yes", "-pProtectHome=yes", "-pProtectSystem=full",
        "-pIPAddressDeny=any", "-pRestrictAddressFamilies=AF_UNIX AF_NETLINK", "-pLimitCORE=0",
        "-pKillMode=control-group",
        JAILER, "--id", vid, "--exec-file", FIRECRACKER, "--uid", str(uid), "--gid", str(gid),
        "--chroot-base-dir", JAIL, "--", "--no-api", "--config-file", "vm.json", "--level", "Warning",
    )
    sock = f"{root}/v.sock"
    for _ in range(200):
        if os.path.exists(sock):
            break
        if sh("systemctl", "is-active", "--quiet", f"izdesk-vm-{slot}.service", check=False).returncode != 0:
            stop_slot(slot)
            raise Refused("the VM did not start (journalctl -u izdesk-vm-%d)" % slot)
        time.sleep(0.05)
    else:
        stop_slot(slot)
        raise Refused("the VM's vsock did not appear")
    # Only the desk host may open the VM's vsock: group izdesk, and the jail root reachable by that group only.
    _, desk_gid = desk_ids()
    os.chown(sock, uid, desk_gid, follow_symlinks=False)
    os.chmod(sock, 0o660)
    os.chown(root, uid, desk_gid)
    os.chmod(root, 0o710)
    return {"ok": True, "vsock": sock}


def status(r):
    st = read_state(r["slot"])
    active = sh("systemctl", "is-active", "--quiet", f"izdesk-vm-{r['slot']}.service", check=False).returncode == 0
    return {"ok": True, "running": bool(st and st.get("id") == r["id"] and active)}


def proc_info(pid):
    try:
        with open(f"/proc/{pid}/status") as f:
            st = dict(line.split(":", 1) for line in f if ":" in line)
        uid = int(st["Uid"].split()[0])
        comm = st["Name"].strip()
        try:
            root = os.readlink(f"/proc/{pid}/root")
        except OSError:
            root = "?"
        return uid, comm, root
    except (OSError, KeyError, ValueError):
        return None


def same_dir(a, b):
    """True when a and b are the same directory. The jailer pivots into its own mount namespace, so
    readlink(/proc/<pid>/root) reads "/" even for a jailed process; compare device and inode instead."""
    try:
        sa, sb = os.stat(a), os.stat(b)
    except OSError:
        return False
    return (sa.st_dev, sa.st_ino) == (sb.st_dev, sb.st_ino)


def check():
    """Host-side escape indicators. Each one is a reason to treat the desk host as compromised."""
    out = []
    vm_uids = range(UID_BASE, UID_BASE + MAX_SLOTS)
    active = {}
    for slot in range(MAX_SLOTS):
        st = read_state(slot)
        if st and ID_RE.match(st.get("id", "")):
            active[UID_BASE + slot] = jail_root(st["id"])
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        info = proc_info(d)
        if not info:
            continue
        uid, comm, root = info
        if uid in vm_uids:
            if comm != "firecracker" and not comm.startswith("fc_"):
                out.append(f"process {d} ({comm}) runs as VM uid {uid}")
            elif uid not in active or not same_dir(f"/proc/{d}/root", active[uid]):
                out.append(f"firecracker {d} of uid {uid} is outside its jail (root {root})")
        elif comm == "firecracker" and uid != 0:
            out.append(f"firecracker {d} runs as uid {uid}, not a VM uid")
    # Files a VM's uid made outside its jail.
    for top in ("/tmp", "/var/tmp", "/dev/shm", "/run", "/home", "/root", "/etc", "/opt", "/srv", "/var/www"):
        for dirpath, dirnames, filenames in os.walk(top):
            if dirpath.count("/") - top.count("/") >= 3:
                dirnames[:] = []
            for n in dirnames + filenames:
                try:
                    if os.lstat(os.path.join(dirpath, n)).st_uid in vm_uids:
                        out.append(f"{os.path.join(dirpath, n)} belongs to a VM uid")
                except OSError:
                    pass
            if len(out) > 50:
                break
    # Network: every tap is a running slot's, isolated, on our bridge; our firewall table is loaded.
    for name in os.listdir("/sys/class/net"):
        if not re.match(r"^izd\d+$", name):
            continue
        slot = int(name[3:])
        if UID_BASE + slot not in active:
            out.append(f"tap {name} exists but slot {slot} is not running")
        try:
            with open(f"/sys/class/net/{name}/brport/isolated") as f:
                if f.read().strip() != "1":
                    out.append(f"tap {name} is not isolated on the bridge")
        except OSError:
            out.append(f"tap {name} is not on the desk bridge")
    if sh("nft", "list", "table", "inet", "inferazo_desk", check=False).returncode != 0:
        out.append("the nftables table inet inferazo_desk is not loaded: desktops' network is not filtered")
    if sh("nft", "list", "table", "bridge", "inferazo_desk", check=False).returncode != 0:
        out.append("the nftables table bridge inferazo_desk is not loaded")
    # The desk host's own user must not have gained anything.
    try:
        groups = [g.gr_name for g in grp.getgrall() if DESK_USER in g.gr_mem]
        bad = [g for g in groups if g in ("docker", "sudo", "kvm", "adm", "lxd", "disk")]
        if bad:
            out.append(f"the desk host's user {DESK_USER} is in group(s) {', '.join(bad)}")
    except KeyError:
        pass
    return {"ok": True, "indicators": out[:50]}


def handle(line):
    r = check_request(json.loads(line))
    if r["op"] == "start":
        return start(r)
    if r["op"] == "stop":
        st = read_state(r["slot"])
        if st and st.get("id") == r["id"]:
            stop_slot(r["slot"])
        return {"ok": True}
    if r["op"] == "status":
        return status(r)
    if r["op"] == "reset":
        for slot in range(MAX_SLOTS):
            stop_slot(slot)
        # Jails left by a crash (no state file): no VM runs now, so none is in use.
        for name in os.listdir(f"{JAIL}/firecracker") if os.path.isdir(f"{JAIL}/firecracker") else []:
            if ID_RE.match(name):
                shutil.rmtree(f"{JAIL}/firecracker/{name}", ignore_errors=True)
        for d, base in ((HOMES, "iz-desk-home-"), (DL, "iz-desk-dl-")):
            for name in os.listdir(d) if os.path.isdir(d) else []:
                if name.startswith(base) and name.endswith(".ext4"):
                    give_back(d, name[:-5])
        return {"ok": True}
    return check()


def selftest():
    good = {"op": "start", "slot": 3, "id": "izvm-" + "a" * 32, "vcpus": 2, "memMib": 2560,
            "home": "iz-desk-home-" + "b" * 32, "downloads": None}
    assert check_request(good)["slot"] == 3
    bad = [
        {**good, "slot": 16}, {**good, "slot": -1}, {**good, "slot": True}, {**good, "slot": "1"},
        {**good, "id": "../../etc"}, {**good, "id": "izvm-" + "a" * 31},
        {**good, "vcpus": 8}, {**good, "memMib": 64 * 1024}, {**good, "memMib": 100},
        {**good, "home": "../../etc/shadow"}, {**good, "home": "iz-desk-home-" + "b" * 32 + "/x"},
        {**good, "downloads": "iz-desk-home-" + "b" * 32}, {"op": "exec", "cmd": "id"}, [],
    ]
    for b in bad:
        try:
            check_request(b)
        except Refused:
            continue
        raise AssertionError(f"accepted {b}")
    cfg = vm_config(3, 2, 2560, True, False)
    assert cfg["network-interfaces"][0]["host_dev_name"] == "izd3"
    assert "ip=10.213.0.13::10.213.0.1:" in cfg["boot-source"]["boot_args"]
    assert cfg["drives"][0]["is_read_only"] is True and len(cfg["drives"]) == 2
    assert cfg["machine-config"] == {"vcpu_count": 2, "mem_size_mib": 2560, "smt": False}
    print("vmctl selftest ok")


def main():
    if sys.argv[1:] == ["--selftest"]:
        return selftest()
    if os.geteuid() != 0:
        print(json.dumps({"ok": False, "error": "vmctl must run as root (systemd socket unit)"}))
        return 1
    line = sys.stdin.buffer.readline(64 * 1024)
    try:
        out = handle(line.decode("utf-8"))
    except Refused as e:
        out = {"ok": False, "error": str(e)}
    except Exception as e:  # noqa: BLE001 - the desk host gets a short reason; the journal gets the details
        print(f"vmctl: {type(e).__name__}: {e}", file=sys.stderr)
        # A failed command's own stderr is the useful part (e.g. why "ip tuntap" or systemd-run refused).
        if isinstance(e, subprocess.CalledProcessError) and e.stderr:
            print(f"vmctl: stderr: {str(e.stderr).strip()[-2000:]}", file=sys.stderr)
        code = errno.errorcode.get(getattr(e, "errno", None) or 0, "")
        out = {"ok": False, "error": f"{type(e).__name__} {code}".strip()}
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
