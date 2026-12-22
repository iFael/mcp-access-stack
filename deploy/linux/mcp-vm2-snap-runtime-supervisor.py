"""Resident supervisor for the dedicated installed VM2 Chromium slot.

Only the packaged, private Worker may start this helper. Its two inherited
pipes accept one provisioned owner selector followed by fixed lifecycle verbs.
Never pass a PID, a cgroup, a command, a URL, or an arbitrary path to it.
An OFF metadata check is intentionally insufficient to operate this helper.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import select
import signal
import stat
import sys
import time
import uuid
from contextlib import ExitStack, closing, contextmanager

REL_ROOT = Path("/opt/mcp-vm2-browser-only/releases")
MAINTENANCE = REL_ROOT.parent / "maintenance.lock"
STATE = Path("/var/lib/mcp-vm2-snap-supervisor")
SERVICE = "/system.slice/mcp-vm2-browser-only.service"
CGROOT = Path("/sys/fs/cgroup")
RELEASE = re.compile(r"release-[0-9a-f]{40}-[0-9a-f]{64}")
SCOPE = re.compile(r"snap\.chromium\.chromium-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.scope")
OWNER = re.compile(rb"[A-Za-z0-9][A-Za-z0-9._:-]{0,159}\n")
OPEN = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
PROFILE_RELATIVE = "snap/chromium/common/mcp-vm2-profiles"
MAX_TREE = 192
MAX_THREADS = 384
STARTUP_SECONDS = 40
LIVE_SECONDS = 90
NATIVE_LEASE_MAX_SECONDS = 60
NATIVE_LEASE_LINE = re.compile(rb"renew ([1-9][0-9]{0,15}) ([1-9][0-9]{9,15})\n")
MAX_SAFE_INTEGER = 9007199254740991


class Refused(Exception):
    pass


def require(ok, code):
    if not ok:
        raise Refused(code)


def inode(st):
    return st.st_dev, st.st_ino


def named(fd, path, parent=None):
    return inode(os.fstat(fd)) == inode(os.stat(path, dir_fd=parent, follow_symlinks=False))


def read_bounded(path, limit):
    with path.open("rb", buffering=0) as file:
        data = file.read(limit + 1)
    require(len(data) <= limit, "oversize_host_record")
    return data


class SlotLease:
    """A crash releases flock, but cannot erase the durable uncertainty marker."""
    def __init__(self, path, uid, qualify=lambda: None):
        self.path, self.uid, self.qualify = path, uid, qualify
        self.handles = ExitStack()
        self.directory = self.lock = self.marker = None

    def __enter__(self):
        try:
            self.directory = self.handles.enter_context(closing_fd(
                os.open(self.path, OPEN | os.O_DIRECTORY)))
            info = os.fstat(self.directory)
            require(info.st_uid == self.uid and stat.S_IMODE(info.st_mode) == 0o700
                    and named(self.directory, self.path), "slot_directory")
            self.lock = self.handles.enter_context(closing_fd(os.open("slot.lock", OPEN, dir_fd=self.directory)))
            info = os.fstat(self.lock)
            require(stat.S_ISREG(info.st_mode) and info.st_uid == self.uid and info.st_nlink == 1
                    and stat.S_IMODE(info.st_mode) == 0o600, "slot_lock")
            try:
                fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Refused("slot_busy") from None
            require(named(self.lock, "slot.lock", self.directory), "slot_lock_changed")
            self.qualify()
            try:
                self.marker = self.handles.enter_context(closing_fd(os.open(
                    "inflight.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600, dir_fd=self.directory)))
            except FileExistsError:
                raise Refused("slot_reconciliation_required") from None
            record = ("{\"schemaVersion\":1,\"attempt\":\"" + uuid.uuid4().hex + "\"}\n").encode("ascii")
            require(os.write(self.marker, record) == len(record), "marker_write")
            os.fsync(self.marker)
            os.fsync(self.directory)
            require(self.current(), "slot_changed")
            return self
        except BaseException:
            self.handles.close()
            raise

    def __exit__(self, *exc):
        return self.handles.__exit__(*exc)

    def current(self):
        try:
            return (self.marker is not None and named(self.directory, self.path) and
                    named(self.lock, "slot.lock", self.directory) and
                    named(self.marker, "inflight.json", self.directory))
        except OSError:
            return False

    def confirm_reaped(self):
        require(self.current(), "slot_changed")
        os.unlink("inflight.json", dir_fd=self.directory)
        os.fsync(self.directory)
        self.marker = None


@contextmanager
def closing_fd(fd):
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def maintenance(official):
    official["trusted_root_parents"](MAINTENANCE)
    with closing_fd(os.open(MAINTENANCE, OPEN)) as fd:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_gid == os.getegid()
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o440, "maintenance_lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused("maintenance_busy") from None
        require(named(fd, MAINTENANCE), "maintenance_lock_changed")
        yield lambda: named(fd, MAINTENANCE)


def scope_selected(cgroup, unit, uid):
    prefix = f"/user.slice/user-{uid}.slice/user@{uid}.service/"
    path = Path(cgroup)
    return (uid > 0 and SCOPE.fullmatch(unit) is not None and cgroup.startswith(prefix)
            and path.as_posix() == cgroup and ".." not in path.parts and path.name == unit)


def browser_arguments(record, profile):
    argv = record.rstrip(b"\0").split(b"\0")
    values = [arg for arg in argv[1:] if arg.partition(b"=")[0] == b"--user-data-dir"]
    flags = {arg.partition(b"=")[0] for arg in argv[1:]}
    return (values == [b"--user-data-dir=" + os.fsencode(profile)] and
            flags.isdisjoint({b"--type", b"--no-sandbox", b"--disable-setuid-sandbox"}))


def confirm_attempt_reap(quiescent, signal_members, wait):
    # Give the Worker a chance to close its one Chromium context normally.
    # Neither a D-Bus Stop, pathname signal nor negative lookup is proof.
    if wait(quiescent, 0.7):
        return
    signal_members(signal.SIGTERM)
    if wait(quiescent, 1.5):
        return
    signal_members(signal.SIGKILL)
    require(wait(quiescent, 2), "attempt_exit_unconfirmed")


def proc(pid):
    return Path(f"/proc/{pid}")


def same_user(pid, uid):
    rows = read_bounded(proc(pid) / "status", 16384).splitlines()
    users = [line[4:].split() for line in rows if line.startswith(b"Uid:")]
    return users == [[str(uid).encode("ascii")] * 4]


def birth(pid):
    source = read_bounded(proc(pid) / "stat", 4096)
    fields = source.rsplit(b") ", 1)[-1].split()
    require(len(fields) > 19 and fields[19].isdigit(), "process_birth_readback")
    return fields[19]


def descendants(parent, uid):
    """Walk only this Worker's children, not the users or processes of the host."""
    found, queue, threads = set(), [parent], 0
    while queue:
        current = queue.pop()
        try:
            if not same_user(current, uid):
                continue
            for task in (proc(current) / "task").iterdir():
                threads += 1
                require(threads <= MAX_THREADS, "worker_tree_limit")
                try:
                    children = read_bounded(task / "children", 4096).split()
                except FileNotFoundError:
                    continue
                for child in children:
                    require(child.isdigit(), "worker_tree_readback")
                    pid = int(child)
                    if pid != parent and pid not in found:
                        found.add(pid)
                        require(len(found) <= MAX_TREE, "worker_tree_limit")
                        queue.append(pid)
        except FileNotFoundError:
            continue
    return found


def trusted_profile(uid, owner, slot):
    home = Path(pwd.getpwuid(uid).pw_dir)
    require(home.parent == Path("/home"), "dedicated_home")
    selector = json.dumps(["mcp-vm2-profile-slot-v1", owner, slot], separators=(",", ":"), ensure_ascii=True)
    key = hashlib.sha256(selector.encode("ascii")).hexdigest()
    base = home / PROFILE_RELATIVE
    profile = base / key / "chromium"
    for item in [*reversed(profile.parents), profile]:
        info = item.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, uid) and not info.st_mode & 0o022, "profile_path")
        if item in (base, profile.parent, profile):
            require(info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o700, "profile_slot")
    return profile


class SelectedScope:
    def __init__(self, official, manager, parent, uid, pin, profile, frame):
        self.os, self.manager, self.parent, self.uid = official, manager, parent, uid
        self.pin, self.profile, self.frame = pin, profile, frame
        self.uid_label = b"snap.chromium.chromium (enforce)"
        self.source_prefix = Path("/snap/chromium") / pin["revision"]
        self.handles = ExitStack()

    def candidate(self, pid):
        try:
            cgroup = self.os["proc_cgroup"](pid)
            unit = Path(cgroup).name
            if not scope_selected(cgroup, unit, self.uid) or not same_user(pid, self.uid):
                return None
            path = proc(pid)
            if read_bounded(path / "attr/current", 128).strip() != self.uid_label:
                return None
            exe = Path(os.readlink(path / "exe"))
            if not exe.is_relative_to(self.source_prefix) or exe.name != "chrome" or exe.resolve(strict=True) != exe:
                return None
            entry, running = exe.stat(), (path / "exe").stat()
            if (entry.st_uid != 0 or not stat.S_ISREG(entry.st_mode) or entry.st_mode & 0o022
                    or inode(entry) != inode(running) or not browser_arguments(read_bounded(path / "cmdline", 16384), self.profile)):
                return None
            return cgroup, unit, inode(entry)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            return None

    def read_unit(self, path, unit):
        source = self.manager.interface(path, "org.freedesktop.DBus.Properties")
        cgroup = str(source.Get(self.os["MANAGER"] + ".Scope", "ControlGroup", timeout=2))
        invocation = bytes(source.Get(self.os["MANAGER"] + ".Unit", "InvocationID", timeout=2))
        require(scope_selected(cgroup, unit, self.uid) and len(invocation) == 16 and any(invocation),
                "scope_readback")
        return str(path), unit, invocation, cgroup

    def attach(self):
        require(not self.os["pid_exited"](self.frame), "worker_ended")
        matches = [(pid, candidate) for pid in descendants(self.parent, self.uid)
                   if (candidate := self.candidate(pid))]
        if not matches:
            return None
        require(len(matches) == 1, "browser_process_ambiguous")
        pid, (cgroup, unit, exe) = matches[0]
        try:
            self.pid = pid
            self.fd = self.handles.enter_context(closing_fd(os.pidfd_open(pid)))
            require(self.candidate(pid) == (cgroup, unit, exe)
                    and pid in descendants(self.parent, self.uid) and not self.os["pid_exited"](self.fd),
                    "browser_process_changed")
            path, actual, invocation = self.manager.manager.GetUnitByPIDFD(
                self.manager.unix_fd(self.fd), signature="h", timeout=2)
            self.scope = self.read_unit(path, str(actual))
            require(self.scope == (str(path), unit, bytes(invocation), cgroup)
                    and str(path).startswith(self.os["OBJECT"] + "/unit/"), "scope_pid_mismatch")
            self.location = CGROOT / cgroup.lstrip("/")
            self.directory = self.handles.enter_context(closing_fd(os.open(self.location, OPEN | os.O_DIRECTORY)))
            require(pid in self.exclusive_members() and self.candidate(pid) == (cgroup, unit, exe)
                    and not self.os["pid_exited"](self.fd), "scope_membership_changed")
            self.os_live = lambda: (not self.os["pid_exited"](self.fd) and named(self.directory, self.location)
                                    and self.candidate(pid) == (cgroup, unit, exe))
            self.read_live = lambda: self.os_live() and self.reread() == self.scope
            return self
        except BaseException:
            self.close()
            raise

    def reread(self):
        path, unit, _, _ = self.scope
        require(named(self.directory, self.location) and str(self.manager.manager.GetUnit(unit, timeout=2)) == path,
                "scope_name_changed")
        return self.read_unit(path, unit)

    def current_parent(self):
        return (not self.os["pid_exited"](self.frame) and os.getppid() == self.parent
                and self.os["proc_cgroup"](self.parent) == SERVICE and same_user(self.parent, self.uid))

    def exclusive_members(self):
        require(self.current_parent() and self.reread() == self.scope, "attempt_identity_changed")
        with os.fdopen(os.open("cgroup.procs", OPEN, dir_fd=self.directory), "rb") as processes:
            raw = processes.read(8193)
        require(len(raw) <= 8192, "scope_membership_limit")
        members = {int(value) for value in raw.split()}
        family = descendants(self.parent, self.uid)
        require(os.getpid() in family and len(members) <= MAX_TREE and members == family - {os.getpid()}
                and self.current_parent() and named(self.directory, self.location), "attempt_not_exclusive")
        return members

    def quiescent(self):
        # Do not clear on parent loss, on selected-cgroup exit alone, or on a
        # fake ACK. The sole possible launcher is still pinned by its pidfd.
        if not self.current_parent():
            raise Refused("worker_ended_before_quiescence")
        return (self.os["pid_exited"](self.fd) and
                self.os["group_empty"](self.directory, self.scope[3]) and
                descendants(self.parent, self.uid) == {os.getpid()} and self.current_parent() and
                descendants(self.parent, self.uid) == {os.getpid()})

    def signal_members(self, action):
        current = self.exclusive_members()
        require(bool(current), "attempt_scope_disappeared")
        with ExitStack() as pins:
            exact = []
            for pid in current:
                expected = birth(pid)
                fd = pins.enter_context(closing_fd(os.pidfd_open(pid)))
                require(not self.os["pid_exited"](fd) and birth(pid) == expected and same_user(pid, self.uid)
                        and self.os["proc_cgroup"](pid) == self.scope[3], "attempt_member_changed")
                exact.append((pid, fd, expected))
            require(self.exclusive_members() == current, "attempt_members_changed_before_signal")
            # pidfd_send_signal addresses the exact kernel task, not a recycled
            # pid or systemd object. A late child can keep the marker, never
            # justify signalling a different cgroup or unknown process.
            for pid, fd, expected in exact:
                if self.os["pid_exited"](fd):
                    continue
                try:
                    require(self.current_parent() and named(self.directory, self.location) and birth(pid) == expected
                            and same_user(pid, self.uid) and self.os["proc_cgroup"](pid) == self.scope[3],
                            "attempt_member_changed_before_signal")
                    signal.pidfd_send_signal(fd, action)
                except (FileNotFoundError, ProcessLookupError):
                    require(self.os["pid_exited"](fd), "attempt_member_identity_unknown")

    def reap(self):
        confirm_attempt_reap(self.quiescent, self.signal_members, self.os["deadline"])

    def close(self):
        self.handles.close()


def native_lease_loop(receive, active, report, now=time.time, monotonic=time.monotonic):
    """A renewal is a bounded ACK from the sealed Gateway over its private
    parent pipe; first and subsequent deadlines cannot be resurrected.
    Scope/lock/pidfd checks remain independent of the peer lease."""
    until = monotonic() + NATIVE_LEASE_MAX_SECONDS
    revision = 0
    prior_expiry_ms = 0
    while active():
        remaining = until - monotonic()
        if remaining <= 0:
            return
        raw = receive(remaining)
        if raw is None or raw == b"retire\n":
            return
        match = NATIVE_LEASE_LINE.fullmatch(raw)
        # Invalid input terminates the attempt; never accept a second guess.
        if not match or not active() or monotonic() >= until:
            return
        next_revision, expires_ms = map(int, match.groups())
        duration = expires_ms - int(now() * 1000)
        if (next_revision != revision + 1 or next_revision > MAX_SAFE_INTEGER or expires_ms <= prior_expiry_ms or
                not 0 < duration <= NATIVE_LEASE_MAX_SECONDS * 1000):
            return
        revision = next_revision
        prior_expiry_ms = expires_ms
        until = monotonic() + duration / 1000
        if not active() or monotonic() >= until:
            return
        report(revision, expires_ms)


def supervise(lease, receive, report, observe, current, reap, native_lifetime=None):
    selected = None
    try:
        require(lease.current(), "slot_changed")
        report("leased")
        if receive(STARTUP_SECONDS) != b"observe\n" or not lease.current():
            return False
        selected = observe()
        if selected is None or not lease.current() or not current(selected):
            return False
        report("observed")
        # EOF, parent death, expiry, this fixed verb, or anything malformed
        # all retire this one attempt; none can reselect a different scope.
        if native_lifetime is None:
            receive(LIVE_SECONDS)
        else:
            native_lifetime(lambda: lease.current() and current(selected))
        return True
    finally:
        if selected is not None:
            try:
                reap(selected)
                if lease.current():
                    lease.confirm_reaped()
            finally:
                selected.close()


def read_pipe(seconds, parent_fd, limit, current=None):
    end = time.monotonic() + seconds
    record = bytearray()
    while len(record) <= limit:
        delay = end - time.monotonic()
        if delay <= 0 or (current is not None and not current()):
            return None
        ready = select.select([0, parent_fd], [], [], min(delay, 0.5) if current is not None else delay)[0]
        if parent_fd in ready:
            return None
        if not ready:
            continue
        item = os.read(0, 1)
        if not item:
            return None
        record.extend(item)
        if item == b"\n":
            return bytes(record)
    return None


def exact_parent(release, arguments):
    # Same dedicated service/slot/supervisor. Neither arbitrary scripts nor
    # a sibling daemon can launch another provider on the protected profile.
    allowed = (
        ("services/browser-worker/dist/server.js", b"--browser-only-supervised"),
        ("services/mcp-gateway/dist/browser-only-vm2-cli.js", b"--run-protected-installed"),
    )
    if arguments.split(b"\0")[1:] == [os.fsencode(release / allowed[0][0]), allowed[0][1], b""]:
        return "inherited-worker"
    if arguments.split(b"\0")[1:] == [os.fsencode(release / allowed[1][0]), allowed[1][1], b""]:
        return "native-gateway"
    return None


def main():
    require(sys.platform == "linux" and os.geteuid() > 0 and len(sys.argv) == 1
            and hasattr(signal, "pidfd_send_signal")
            and all(stat.S_ISFIFO(os.fstat(fd).st_mode) or stat.S_ISSOCK(os.fstat(fd).st_mode) for fd in (0, 1)),
            "private_inherited_pipes")
    self_path = Path(__file__)
    release = self_path.parents[2]
    require(self_path.is_absolute() and self_path.resolve(strict=True) == self_path
            and release.parent == REL_ROOT and RELEASE.fullmatch(release.name), "installed_immutable_release")
    # Validate the sibling implementation before loading its definitions.
    offline = self_path.with_name("mcp-vm2-snap-supervisor-preflight.py")
    for parent in offline.parents:
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, "protected_release")
    for material in (offline, self_path):
        info = material.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, "protected_helper")
    official = runpy.run_path(str(offline))
    parent, uid = os.getppid(), os.geteuid()
    node = Path("/usr/bin/node").resolve(strict=True)
    with closing_fd(os.pidfd_open(parent)) as parent_fd, maintenance(official) as still_installed:
        require(not official["pid_exited"](parent_fd) and same_user(parent, uid)
                and official["proc_cgroup"](parent) == official["proc_cgroup"](os.getpid()) == SERVICE
                and Path(os.readlink(proc(parent) / "exe")) == node,
                "private_worker_parent")
        placement = exact_parent(release, read_bounded(proc(parent) / "cmdline", 1024))
        require(placement is not None, "private_worker_parent")
        raw = read_pipe(5, parent_fd, 161)
        require(raw is not None and OWNER.fullmatch(raw), "owner_selector")
        owner = raw[:-1].decode("ascii")
        pin = official["load_deployment"](uid, owner)
        # The existing OFF parser couples the owner and UID to a root-owned snap
        # pin; read the slot name from that same protected deployment as well.
        deployment = official["DEPLOYMENT"]
        official["trusted_root_parents"](deployment)
        with os.fdopen(os.open(deployment, OPEN), "rb") as handle:
            info = os.fstat(handle.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                    and not info.st_mode & 0o022 and info.st_size <= 4096, "deployment_readback")
            cfg = json.loads(handle.read(4097))
            require(named(handle.fileno(), deployment) and cfg.get("ownerScope") == owner and cfg.get("uid") == uid
                    and cfg.get("snap") == pin and cfg.get("slotId") == "auxiliary", "deployment_changed")
            slot = cfg["slotId"]
        profile = trusted_profile(uid, owner, slot)
        manager = official["UserManager"](uid)
        official["trusted_root_parents"](STATE)

        def checked_installed():
            with closing(official["SnapReadConnection"]("localhost", timeout=2)) as connection:
                official["check_snap_reply"](connection, pin)
            require(still_installed() and trusted_profile(uid, owner, slot) == profile, "slot_installation_changed")

        with SlotLease(STATE, uid, checked_installed) as lease:
            scout = SelectedScope(official, manager, parent, uid, pin, profile, parent_fd)

            def observe():
                selected = scout.attach()
                if selected:
                    try:
                        checked_installed()
                    except BaseException:
                        try:
                            selected.reap()
                        finally:
                            selected.close()
                        raise
                return selected

            def report(state):
                require(scout.current_parent(), "worker_ended")
                if state == "leased":
                    require(descendants(parent, uid) == {os.getpid()}, "worker_launch_not_clean")
                message = {"state": state}
                if state == "leased":
                    message.update({"slotId": slot, "snapId": pin["id"], "revision": pin["revision"], "version": pin["version"]})
                print(json.dumps(message, separators=(",", ":")), flush=True)

            def receive(seconds):
                current = (lambda: lease.current() and still_installed() and scout.os_live()) if seconds == LIVE_SECONDS else None
                return read_pipe(seconds, parent_fd, 8, current)

            def native_lifetime(current):
                def receive_lease(seconds):
                    return read_pipe(seconds, parent_fd, 64,
                                     lambda: lease.current() and still_installed() and scout.os_live())

                def report_lease(revision, expires_ms):
                    require(scout.current_parent() and current(), "native_lease_scope_changed")
                    print(json.dumps(dict(state="renewed", leaseRevision=revision, leaseExpiresAtMs=expires_ms),
                                     separators=(",", ":")), flush=True)

                native_lease_loop(receive_lease, current, report_lease)

            complete = supervise(lease, receive, report, observe,
                                 lambda selected: still_installed() and selected.read_live(),
                                 lambda selected: selected.reap(),
                                 native_lifetime if placement == "native-gateway" else None)
            require(complete and lease.marker is None, "runtime_reconciliation_required")
        print('{"state":"reaped"}', flush=True)


if __name__ == "__main__":
    def terminated(*_):
        raise Refused("supervisor_terminated")
    signal.signal(signal.SIGTERM, terminated)
    try:
        main()
    except (Exception, KeyboardInterrupt):
        # No proc paths, deployment details, argument values or host evidence in logs.
        print("VM2_SNAP_RUNTIME_BLOCKED", file=sys.stderr)
        raise SystemExit(2) from None
