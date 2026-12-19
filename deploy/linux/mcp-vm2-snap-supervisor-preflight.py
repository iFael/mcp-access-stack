"""Local qualification of VM2's future Linux Snap scope supervisor (not activation).

Run only as an approved disposable, non-root Linux user with its own systemd
user manager. It uses the OS python3-dbus package, Linux pidfds and cgroup v2.
It creates and stops its own bounded, randomly named fixture scopes. It cannot
stop a caller-specified scope or start Chromium, MCP, a listener or a service.
On the approved isolated runner only:
  /usr/bin/python3 -I -B deploy/linux/mcp-vm2-snap-supervisor-preflight.py --probe-isolated-user-manager
A PASS qualifies the scope-control adapter, never the Snap, renderer or any B route.
"""
from dataclasses import dataclass
from pathlib import Path
from contextlib import ExitStack
import fcntl
import os
import re
import select
import stat
import subprocess
import sys
import tempfile
import time
import uuid


class Blocked(Exception):
    pass


MANAGER = "org.freedesktop.systemd1"
OBJECT = "/org/freedesktop/systemd1"
ROOT = Path("/sys/fs/cgroup")
NAME = re.compile(r"mcp-vm2-scope-probe-[ab]-[0-9a-f]{32}\.scope")
EXPLICIT = "--probe-isolated-user-manager"
FIXTURE = "import os,time; print(os.getpid(),flush=True); time.sleep(18)"


@dataclass(frozen=True)
class Scope:
    path: str
    unit: str
    invocation: bytes
    cgroup: str


def scope_allowed(scope, expected, uid):
    prefix = f"/user.slice/user-{uid}.slice/user@{uid}.service/"
    cgroup = Path(scope.cgroup)
    return (uid > 0 and NAME.fullmatch(expected) is not None and scope.unit == expected
            and scope.path.startswith(OBJECT + "/unit/") and len(scope.invocation) == 16
            and scope.invocation != bytes(16) and scope.cgroup.startswith(prefix)
            and cgroup.as_posix() == scope.cgroup and ".." not in cgroup.parts
            and cgroup.name == expected)


def stop_proven(scope, reread, stop, exited, empty, wait_for):
    # Stop is not CAS. Only our own unique, never-reused unit is eligible.
    if reread() != scope:
        raise Blocked("scope_identity_changed")
    stop(scope)
    # No D-Bus job reply, process exit, or empty cgroup alone is sufficient.
    if not wait_for(lambda: exited() and empty()):
        raise Blocked("scope_exit_unconfirmed")


def proc_cgroup(pid):
    lines = Path(f"/proc/{pid}/cgroup").read_text(encoding="ascii").splitlines()
    matches = [line[3:] for line in lines if line.startswith("0::")]
    if len(matches) != 1:
        raise Blocked("cgroup_unavailable")
    return matches[0]


def deadline(predicate, seconds=4):
    end = time.monotonic() + seconds
    while True:
        if predicate():
            return True
        if time.monotonic() >= end:
            return False
        time.sleep(0.05)


class UserManager:
    """OS-backed adapter. Called only by the local qualification below."""
    def __init__(self, uid):
        runtime = Path(f"/run/user/{uid}")
        sock = runtime / "bus"
        if (runtime.lstat().st_uid != uid or not stat.S_ISDIR(runtime.lstat().st_mode)
                or runtime.lstat().st_mode & 0o077 or sock.lstat().st_uid != uid
                or not stat.S_ISSOCK(sock.lstat().st_mode)):
            raise Blocked("user_bus_unavailable")
        if not hasattr(os, "pidfd_open") or not (ROOT / "cgroup.controllers").is_file():
            raise Blocked("linux_pidfd_or_cgroup_unavailable")
        try:
            import dbus
            from dbus.bus import BusConnection
            from dbus.types import UnixFd
        except ImportError:
            raise Blocked("python3_dbus_unavailable") from None
        self.uid = uid
        self.dbus = dbus
        self.unix_fd = UnixFd
        self.address = f"unix:path={sock}"
        self.bus = BusConnection(self.address)
        dbus_name = "org.freedesktop.DBus"
        dbus_path = "/org/freedesktop/DBus"
        def bus_identity(method, value):
            return self.bus.call_blocking(dbus_name, dbus_path, dbus_name, method, "s", (value,), timeout=2)
        self.owner = str(bus_identity("GetNameOwner", MANAGER))
        if not self.owner.startswith(":") or bus_identity("GetConnectionUnixUser", self.owner) != uid:
            raise Blocked("unexpected_user_manager")
        self.manager = self.interface(OBJECT, MANAGER + ".Manager")
        # Require the FD interface before materializing any fixture.
        version = self.interface(OBJECT, "org.freedesktop.DBus.Properties").Get(
            MANAGER + ".Manager", "Version", timeout=2)
        match = re.match(r"([0-9]+)(?:\b|~)", str(version))
        if not match or int(match.group(1)) < 253:
            raise Blocked("systemd_pidfd_interface_unavailable")

    def interface(self, path, name):
        return self.dbus.Interface(self.bus.get_object(self.owner, path, introspect=False), name)

    def scope(self, pid, fd, expected):
        if os.stat(f"/proc/{pid}").st_uid != self.uid:
            raise Blocked("unexpected_fixture_uid")
        path, unit, inv = self.manager.GetUnitByPIDFD(self.unix_fd(fd), signature="h", timeout=2)
        prop = self.interface(path, "org.freedesktop.DBus.Properties")
        cgroup = str(prop.Get(MANAGER + ".Scope", "ControlGroup", timeout=2))
        scope = Scope(str(path), str(unit), bytes(inv), cgroup)
        if not scope_allowed(scope, expected, self.uid) or proc_cgroup(pid) != scope.cgroup:
            raise Blocked("unexpected_fixture_scope")
        invocation = prop.Get(MANAGER + ".Unit", "InvocationID", timeout=2)
        if bytes(invocation) != scope.invocation:
            raise Blocked("scope_identity_changed")
        return scope

    def stop_fixture(self, scope):
        if not scope_allowed(scope, scope.unit, self.uid):
            raise Blocked("unexpected_fixture_scope")
        self.interface(scope.path, MANAGER + ".Unit").Stop("fail", signature="s", timeout=2)


def start_fixture(manager, role):
    unit = f"mcp-vm2-scope-probe-{role}-{uuid.uuid4().hex}.scope"
    # The child has its own expiry even if the caller loses the bus.
    with ExitStack() as pending:
        process = subprocess.Popen(
            ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", f"--unit={unit}",
             "--property=RuntimeMaxSec=20s", "--property=TimeoutStopSec=2s",
             "/usr/bin/python3", "-I", "-B", "-c", FIXTURE],
            env={"PATH": "/usr/bin:/bin", "DBUS_SESSION_BUS_ADDRESS": manager.address,
                 "XDG_RUNTIME_DIR": f"/run/user/{manager.uid}"},
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        pending.callback(process.stdout.close)
        if not select.select([process.stdout], [], [], 4)[0]:
            raise Blocked("fixture_start_unconfirmed")
        record = os.read(process.stdout.fileno(), 32)
        if not re.fullmatch(rb"[1-9][0-9]{0,9}\n", record):
            raise Blocked("fixture_start_unconfirmed")
        pid = int(record)
        fd = os.pidfd_open(pid)
        try:
            scope = manager.scope(pid, fd, unit)
            directory = os.open(ROOT / scope.cgroup.lstrip("/"), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except BaseException:
            os.close(fd)
            raise
        return process, pid, fd, scope, directory


def pid_exited(fd):
    return bool(select.select([fd], [], [], 0)[0])


def group_empty(directory, cgroup):
    location = ROOT / cgroup.lstrip("/")
    try:
        current = location.lstat()
    except FileNotFoundError:
        # The kernel does not allow deleting a populated cgroup. Do not treat
        # access errors or a replacement at the old path as removal.
        return True
    original = os.fstat(directory)
    if (current.st_dev, current.st_ino) != (original.st_dev, original.st_ino):
        return False
    with os.fdopen(os.open("cgroup.events", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory), "rb") as events:
        return b"populated 0" in events.read(4096).splitlines()


def reap_fixture(manager, fixture):
    process, pid, fd, scope, directory = fixture
    empty = lambda: group_empty(directory, scope.cgroup)
    exited = lambda: pid_exited(fd)
    stop_proven(scope, lambda: manager.scope(pid, fd, scope.unit), manager.stop_fixture, exited, empty, deadline)
    process.wait(timeout=3)


def require_contended_lock(path):
    with path.open("rb") as second:
        try:
            fcntl.flock(second, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        raise Blocked("fixture_lease_not_held")


def qualify(manager):
    # Disposable fixture lock, not a reservation for a real browser/profile.
    with tempfile.TemporaryDirectory(prefix="mcp-vm2-scope-probe-") as tmp, ExitStack() as handles:
        path = Path(tmp) / "lease"
        lease = handles.enter_context(path.open("xb"))
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require_contended_lock(path)
        def start(role):
            fixture = start_fixture(manager, role)
            handles.callback(os.close, fixture[2])
            handles.callback(os.close, fixture[4])
            return fixture
        tested = start("a")
        witness = start("b")
        a, b = tested[3], witness[3]
        if a.cgroup == b.cgroup or a.invocation == b.invocation:
            raise Blocked("fixture_scope_not_exclusive")
        if any(pid_exited(f[2]) or group_empty(f[4], f[3].cgroup) for f in (tested, witness)):
            raise Blocked("fixture_not_running")
        reap_fixture(manager, tested)
        require_contended_lock(path)
        if pid_exited(witness[2]) or manager.scope(witness[1], witness[2], b.unit) != b:
            raise Blocked("neighbor_scope_not_preserved")
        reap_fixture(manager, witness)


def main(args):
    if args != [EXPLICIT]:
        print("VM2_SCOPE_PREFLIGHT_OFF", file=sys.stderr)
        return 2
    uid = os.geteuid() if sys.platform == "linux" else 0
    if uid <= 0:
        print("VM2_SCOPE_PREFLIGHT_BLOCKED: non_root_linux_required", file=sys.stderr)
        return 2
    try:
        qualify(UserManager(uid))
    except Blocked as exc:
        print(f"VM2_SCOPE_PREFLIGHT_BLOCKED: {exc}", file=sys.stderr)
        return 2
    except Exception:
        print("VM2_SCOPE_PREFLIGHT_BLOCKED: os_or_user_bus_unavailable_or_inconclusive", file=sys.stderr)
        return 2
    print("VM2_SCOPE_PREFLIGHT_PASS: disposable_scopes_only_no_chromium")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
