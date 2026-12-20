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
from contextlib import ExitStack, closing, contextmanager
import errno
import fcntl
import http.client
import json
import os
import re
import select
import socket
import struct
import stat
import subprocess
import sys
import tempfile
import time
import uuid


class Blocked(Exception):
    pass


DBUS_ERROR_CODES = {
    "org.freedesktop.DBus.Error.AccessDenied": "dbus_access_denied",
    "org.freedesktop.DBus.Error.AuthFailed": "dbus_auth_failed",
    "org.freedesktop.DBus.Error.Disconnected": "dbus_disconnected",
    "org.freedesktop.DBus.Error.InvalidArgs": "dbus_invalid_args",
    "org.freedesktop.DBus.Error.NameHasNoOwner": "dbus_name_has_no_owner",
    "org.freedesktop.DBus.Error.NoReply": "dbus_no_reply",
    "org.freedesktop.DBus.Error.NotSupported": "dbus_not_supported",
    "org.freedesktop.DBus.Error.ServiceUnknown": "dbus_service_unknown",
    "org.freedesktop.DBus.Error.UnknownInterface": "dbus_unknown_interface",
    "org.freedesktop.DBus.Error.UnknownMethod": "dbus_unknown_method",
    "org.freedesktop.DBus.Error.UnknownObject": "dbus_unknown_object",
    "org.freedesktop.DBus.Error.UnknownProperty": "dbus_unknown_property",
    "org.freedesktop.systemd1.NoSuchUnit": "systemd_no_such_unit",
    "org.freedesktop.systemd1.NoUnitForPID": "systemd_no_unit_for_pid",
    "org.freedesktop.systemd1.UnitExists": "systemd_unit_exists",
}
OS_ERROR_CODES = {
    errno.EACCES: "os_permission", errno.EPERM: "os_permission",
    errno.ENOENT: "os_not_found", errno.ESRCH: "os_process_gone",
    errno.EINVAL: "os_invalid_argument", errno.ENOSYS: "os_not_supported",
    errno.ETIMEDOUT: "os_timeout", errno.ECONNREFUSED: "os_connection_refused",
}


@contextmanager
def checked(phase):
    """Expose only reviewed codes, never exception strings or remote messages."""
    try:
        yield
    except Blocked:
        raise
    except OSError as error:
        raise Blocked(f"{phase}:{OS_ERROR_CODES.get(error.errno, 'os_error')}") from None
    except subprocess.TimeoutExpired:
        raise Blocked(f"{phase}:process_wait_timeout") from None
    except Exception as error:
        reported_name = getattr(error, "get_dbus_name", None)
        if callable(reported_name):
            kind = DBUS_ERROR_CODES.get(reported_name(), "dbus_other")
        elif isinstance(error, (AttributeError, ValueError, TypeError)):
            kind = {AttributeError: "python_attribute_error", ValueError: "python_value_error",
                    TypeError: "python_type_error"}.get(type(error), "python_binding_error")
        else:
            kind = "unexpected_error"
        raise Blocked(f"{phase}:{kind}") from None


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
        with checked("user_bus_socket"):
            directory, socket = runtime.lstat(), sock.lstat()
            if (directory.st_uid != uid or not stat.S_ISDIR(directory.st_mode)
                    or directory.st_mode & 0o077 or socket.st_uid != uid
                    or not stat.S_ISSOCK(socket.st_mode)):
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
        with checked("user_bus_connect"):
            self.bus = BusConnection(self.address)
        dbus_name = "org.freedesktop.DBus"
        dbus_path = "/org/freedesktop/DBus"
        def bus_identity(method, value):
            return self.bus.call_blocking(dbus_name, dbus_path, dbus_name, method, "s", (value,), timeout=2)
        with checked("user_manager_name"):
            self.owner = str(bus_identity("GetNameOwner", MANAGER))
        with checked("user_manager_uid"):
            if not self.owner.startswith(":") or bus_identity("GetConnectionUnixUser", self.owner) != uid:
                raise Blocked("unexpected_user_manager")
        # Require a compatible manager before materializing any fixture.
        with checked("user_manager_version"):
            self.manager = self.interface(OBJECT, MANAGER + ".Manager")
            version = self.interface(OBJECT, "org.freedesktop.DBus.Properties").Get(
                MANAGER + ".Manager", "Version", timeout=2)
        match = re.match(r"([0-9]+)(?:\b|~)", str(version))
        if not match or int(match.group(1)) < 253:
            raise Blocked("systemd_pidfd_interface_unavailable")

    def interface(self, path, name):
        return self.dbus.Interface(self.bus.get_object(self.owner, path, introspect=False), name)

    def scope(self, pid, fd, expected):
        with checked("fixture_process_uid"):
            if os.stat(f"/proc/{pid}").st_uid != self.uid:
                raise Blocked("unexpected_fixture_uid")
        with checked("scope_lookup"):
            path, unit, inv = self.manager.GetUnitByPIDFD(self.unix_fd(fd), signature="h", timeout=2)
        with checked("scope_cgroup"):
            prop = self.interface(path, "org.freedesktop.DBus.Properties")
            cgroup = str(prop.Get(MANAGER + ".Scope", "ControlGroup", timeout=2))
            scope = Scope(str(path), str(unit), bytes(inv), cgroup)
            if not scope_allowed(scope, expected, self.uid) or proc_cgroup(pid) != scope.cgroup:
                raise Blocked("unexpected_fixture_scope")
        with checked("scope_invocation"):
            invocation = prop.Get(MANAGER + ".Unit", "InvocationID", timeout=2)
            if bytes(invocation) != scope.invocation:
                raise Blocked("scope_identity_changed")
        return scope

    def stop_fixture(self, scope):
        if not scope_allowed(scope, scope.unit, self.uid):
            raise Blocked("unexpected_fixture_scope")
        with checked("scope_stop"):
            self.interface(scope.path, MANAGER + ".Unit").Stop("fail", signature="s", timeout=2)


def start_fixture(manager, role):
    unit = f"mcp-vm2-scope-probe-{role}-{uuid.uuid4().hex}.scope"
    # The child has its own expiry even if the caller loses the bus.
    with ExitStack() as pending:
        with checked(f"fixture_{role}_spawn"):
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
        with checked(f"fixture_{role}_pidfd"):
            fd = os.pidfd_open(pid)
        try:
            scope = manager.scope(pid, fd, unit)
            with checked(f"fixture_{role}_cgroup_open"):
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
    with checked("scope_exit_readback"):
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


# This owner-installed contract is not shipped with a fabricated Snap pin.
# This operation has no spawn/activate/reap request and never creates a lease.
OFF_SLOT = "--check-installed-slot-off"
OFF_ACK = "VM2_SNAP_SLOT_PREFLIGHT_OFF_OK"
DEPLOYMENT = Path("/etc/mcp-vm2/snap-browser.json")
SLOT_STATE = Path("/var/lib/mcp-vm2-snap-supervisor")
SNAP_SOCKET = Path("/run/snapd.socket")
SELECTOR = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,159}")
SNAP_JSON_LIMIT = 65_536


def trusted_root_parents(file):
    for parent in reversed(file.parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise Blocked("untrusted_host_directory")


def load_deployment(uid, owner):
    trusted_root_parents(DEPLOYMENT)
    with os.fdopen(os.open(DEPLOYMENT, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as config:
        info = os.fstat(config.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or info.st_mode & 0o022 or info.st_size > 4096):
            raise Blocked("untrusted_snap_deployment")
        deployment = json.loads(config.read(4097))
    if (not isinstance(deployment, dict)
            or set(deployment) != {"schemaVersion", "uid", "ownerScope", "slotId", "snap"}
            or type(deployment["schemaVersion"]) is not int or deployment["schemaVersion"] != 1
            or type(deployment["uid"]) is not int or deployment["uid"] != uid
            or deployment["ownerScope"] != owner or not isinstance(deployment["slotId"], str)
            or not SELECTOR.fullmatch(deployment["slotId"])):
        raise Blocked("wrong_snap_deployment_binding")
    pin = deployment["snap"]
    if (not isinstance(pin, dict) or set(pin) != {"id", "revision", "version"}
            or not all(isinstance(value, str) for value in pin.values())
            or not re.fullmatch(r"[A-Za-z0-9]{32}", pin["id"])
            or not re.fullmatch(r"[1-9][0-9]{0,8}", pin["revision"])
            or not re.fullmatch(r"[0-9]{1,5}(?:\.[0-9]{1,8}){3}", pin["version"])):
        raise Blocked("invalid_snap_deployment_pin")
    return pin


@contextmanager
def check_off_slot(directory, uid):
    # No mkdir, O_CREAT, reservation creation, reconciliation or cleanup here.
    # A prior uncertain attempt must stay blocked, even if its flock is gone.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o700:
            raise Blocked("untrusted_slot_state_directory")
        lock = os.open("slot.lock", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            info = os.fstat(lock)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1
                    or stat.S_IMODE(info.st_mode) != 0o600):
                raise Blocked("untrusted_slot_lock")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Blocked("slot_busy") from None
            try:
                os.stat("inflight.json", dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise Blocked("slot_reconciliation_required")
            yield
        finally:
            os.close(lock)
    finally:
        os.close(fd)


class SnapReadConnection(http.client.HTTPConnection):
    def connect(self):
        # Both the filesystem entry and the connected peer must be snapd's
        # privileged socket. A caller cannot select a different host or URI.
        trusted_root_parents(SNAP_SOCKET)
        info = SNAP_SOCKET.lstat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0:
            raise Blocked("untrusted_snapd_socket")
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            client.settimeout(2)
            client.connect(str(SNAP_SOCKET))
            pid, uid, _ = struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
            if pid <= 0 or uid != 0:
                raise Blocked("untrusted_snapd_peer")
        except BaseException:
            client.close()
            raise
        self.sock = client


def check_snap_reply(connection, pin):
    connection.request("GET", "/v2/snaps/chromium")
    response = connection.getresponse()
    if response.status != 200 or (response.getheader("Content-Type") or "").split(";")[0].strip() != "application/json":
        raise Blocked("snapd_metadata_unavailable")
    body = response.read(SNAP_JSON_LIMIT + 1)
    if not body or len(body) > SNAP_JSON_LIMIT:
        raise Blocked("snapd_metadata_size_invalid")
    envelope = json.loads(body)
    snap = envelope.get("result") if isinstance(envelope, dict) else None
    publisher = snap.get("publisher") if isinstance(snap, dict) else None
    if (not isinstance(publisher, dict) or envelope.get("type") != "sync" or envelope.get("status-code") != 200
            or snap.get("name") != "chromium" or snap.get("status") != "active"
            or snap.get("confinement") != "strict" or snap.get("devmode") is not False
            or snap.get("ignore-validation") is not False or snap.get("trymode", False) is not False
            or publisher.get("username") != "canonical" or publisher.get("validation") != "verified"
            or any(snap.get(key) != expected for key, expected in pin.items())):
        raise Blocked("installed_snap_not_pinned")


def inspect_installed_slot(uid):
    message = sys.stdin.buffer.read(162)
    if not re.fullmatch(rb"[A-Za-z0-9][A-Za-z0-9._:-]{0,159}\n", message):
        raise Blocked("invalid_inherited_owner")
    owner = message[:-1].decode("ascii")
    with checked("snap_deployment"):
        pin = load_deployment(uid, owner)
        trusted_root_parents(SLOT_STATE)
    with checked("off_slot"):
        with check_off_slot(SLOT_STATE, uid):
            with checked("snapd_metadata"):
                with closing(SnapReadConnection("localhost", timeout=2)) as connection:
                    check_snap_reply(connection, pin)
            # A reachable properly owned user manager is prerequisite. No
            # Stop or process lookup is invoked by this OFF operation.
            UserManager(uid)


def main(args):
    if args not in ([EXPLICIT], [OFF_SLOT]):
        print("VM2_SCOPE_PREFLIGHT_OFF", file=sys.stderr)
        return 2
    uid = os.geteuid() if sys.platform == "linux" else 0
    if uid <= 0:
        print("VM2_SCOPE_PREFLIGHT_BLOCKED: non_root_linux_required", file=sys.stderr)
        return 2
    try:
        with checked("local_qualification"):
            if args == [OFF_SLOT]:
                inspect_installed_slot(uid)
                print(OFF_ACK)
                return 0
            qualify(UserManager(uid))
    except Blocked as exc:
        print(f"VM2_SCOPE_PREFLIGHT_BLOCKED: {exc}", file=sys.stderr)
        return 2
    print("VM2_SCOPE_PREFLIGHT_PASS: disposable_scopes_only_no_chromium")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
