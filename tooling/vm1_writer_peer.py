"""Read-only Linux evidence about a previously authenticated supervisor.

Import only. The independent administrator owns all three descriptors, pins
the pidfd before accepting the connection and authenticates every packet.
No endpoint, FD transfer, kernel mark, lock acquisition or admission here.
A successful sample cannot prove uninterrupted possession between samples.
The supervisor must keep its original RetainedMaintenance and legacy checks.
"""
import os
import re
from pathlib import Path
import secrets
import select
import socket
import stat
import threading
import time

from maintenance_with_sealed_slot import STATE
from sealed_admin_transport import CREDENTIALS
from sealed_slot import fingerprint
from vm1_authority import compact, digest, protected_directory, require
from vm1_exclusion import verify_proc
from vm1_membership import exact
from vm1_provision import LEGACY_GROUP, QUIET
from vm1_writer_guard import (
    _DONE, _HELD, _RETURN, _deadline, _put, _reload, _reply, _success, _take, _ticket, pipe_identity,
)

_LOCK = STATE / "maintenance.lock"
_SO_PEERPIDFD = getattr(socket, "SO_PEERPIDFD", 77)  # Linux x86-64, kernel >= 6.5


# The parent supplies the protected installed custody units. They are only
# used in a read-only job check and never enter the manager's effect list.
_UNIT = re.compile(r"[a-z0-9][a-z0-9-]{0,74}\.service")


def _references(mark):
    """Count exact KCMP_FILE matches without opening or duplicating a PID 1 FD."""
    import ctypes
    require(os.uname().machine == "x86_64" and ctypes.sizeof(ctypes.c_void_p) == 8
            and Path("/proc/1/exe").samefile("/usr/lib/systemd/systemd")
            and type(mark) is int and mark > 2 and not os.get_inheritable(mark) and not os.get_blocking(mark))
    name = os.readlink(f"/proc/self/fd/{mark}")
    require(name == "anon_inode:[fanotify]")
    system = ctypes.CDLL(None, use_errno=True)
    count = 0
    for candidate in os.listdir("/proc/1/fd"):
        try:
            other = os.readlink("/proc/1/fd/" + candidate)
        except FileNotFoundError:
            continue
        if other == name:
            match = system.syscall(312, os.getpid(), 1, 0, mark, int(candidate))
            require(match >= 0)
            count += int(match == 0)
    return count


def _pidfd(fd, pid):
    require(type(fd) is int and fd > 2 and not os.get_inheritable(fd)
            and type(pid) is int and 1 < pid < 2**31 and pid != os.getpid())
    pending = select.poll()
    pending.register(fd, select.POLLIN)
    require(not pending.poll(0))
    info = os.fstat(fd)
    lines = Path("/proc/self/fdinfo", str(fd)).read_text("ascii").splitlines()
    for label in ("Pid:", "NSpid:"):
        require([row.split()[1:] for row in lines if row.startswith(label)] == [[str(pid)]])
    require(not pending.poll(0) and os.path.samestat(info, os.fstat(fd)))
    return info.st_dev, info.st_ino


def _link(peer, pidfd, pid):
    require(os.uname().machine == "x86_64" and type(peer) is socket.socket
            and peer.family == socket.AF_UNIX and peer.fileno() > 2 and not peer.get_inheritable()
            and peer.gettimeout() == 0.0 and not os.get_blocking(peer.fileno())
            and peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
            and peer.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1)
    pin = _pidfd(pidfd, pid)
    sender = peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size)
    require(CREDENTIALS.unpack(sender)[0] == pid)
    other = peer.getsockopt(socket.SOL_SOCKET, _SO_PEERPIDFD)
    try:
        require(pin == _pidfd(other, pid) == _pidfd(pidfd, pid))
    finally:
        os.close(other)
    info = os.fstat(peer.fileno())
    return sender, pin, (info.st_dev, info.st_ino)


def _watch(pending, peer, pidfd, withdrawal):
    pending.register(pidfd, select.POLLIN)
    pending.register(withdrawal, select.POLLIN)
    pending.register(peer, select.POLLIN | select.POLLRDHUP)


def _single_fd(proc, before):
    # A supervisor checking its lock may briefly open /proc/self/fd.
    # A disappearance discards the entire pass. Never ignore a competing
    # reference or follow a matching FD by opening it.
    for _ in range(3):
        found = None
        with os.scandir(proc / "fd") as rows:
            for entry in rows:
                try:
                    target = entry.stat()
                except FileNotFoundError:
                    try:
                        replacement = os.stat(entry.path)
                    except FileNotFoundError:
                        pass
                    else:
                        require(not os.path.samestat(replacement, before))
                    break
                if os.path.samestat(target, before):
                    require(found is None)
                    found = int(entry.name)
            else:
                require(found is not None and found > 2)
                return found
    raise ValueError("incomplete supervisor descriptor observation")


def _visible_lock(pid, path):
    """Match the format of the supervisor's local kernel_lock result."""
    proc = Path("/proc", str(pid))
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_size == 0
            and stat.S_IMODE(before.st_mode) == 0o600)
    fd = _single_fd(proc, before)
    target = proc / "fd" / str(fd)
    stamp = fingerprint(before)
    require(fingerprint(target.stat()) == stamp)
    rows = (proc / "fdinfo" / str(fd)).read_text("ascii").splitlines()
    flags, = (int(line.split()[1], 8) for line in rows if line.startswith("flags:"))
    locks = [line.split() for line in rows if line.startswith("lock:")]
    resource = f"{os.major(before.st_dev):02x}:{os.minor(before.st_dev):02x}:{before.st_ino}"
    require((flags & (os.O_ACCMODE | os.O_CLOEXEC)) == (os.O_RDWR | os.O_CLOEXEC)
            and locks == [["lock:", "1:", "FLOCK", "ADVISORY", "WRITE", str(pid), resource, "0", "EOF"]]
            and fingerprint(target.stat()) == fingerprint(path.lstat()) == stamp)
    return digest(compact(["vm1-retained-maintenance-v1", pid, fd, stamp]))


def _subject(proc):
    status = {key: value.split() for key, value in
              (line.split(":", 1) for line in (proc / "status").read_text("ascii").splitlines())}
    require(status["Uid"] == status["Gid"] == ["0"] * 4 and status["NoNewPrivs"] == ["1"]
            and status["Threads"] == ["1"] and (proc / "ns/pid").samefile("/proc/1/ns/pid")
            and (proc / "ns/mnt").samefile("/proc/1/ns/mnt"))
    exe = fingerprint((proc / "exe").stat())
    group = digest((proc / "cgroup").read_bytes())
    return exe, group


class MaintenancePeer:
    """One borrowed private channel. Any failure permanently ends observation."""

    def __init__(self, peer, *, pid, pidfd, withdrawal):
        self.peer, self.pid, self.pidfd, self.withdrawal = peer, pid, pidfd, withdrawal
        self.owner = os.getpid(), threading.current_thread()
        self.closed = self.holding = False
        self.reloads = set()
        try:
            self.pin = self._sample()
            self.sender = CREDENTIALS.pack(pid, 0, 0)
            self.check()
        except BaseException:
            self.closed = True
            raise

    def _sample(self):
        require(not self.closed and self.owner == (os.getpid(), threading.current_thread()))
        sender, task, channel = _link(self.peer, self.pidfd, self.pid)
        require(sender == CREDENTIALS.pack(self.pid, 0, 0))
        pipe = pipe_identity(self.withdrawal)
        pending = select.poll()
        _watch(pending, self.peer, self.pidfd, self.withdrawal)
        require(not pending.poll(0))
        # This observer can run inside a hardened service mount namespace.
        # The supervisor must still share the original host namespaces.
        verify_proc(same_mount=False)
        proc = Path("/proc", str(self.pid))
        subject = _subject(proc)
        protected_directory(STATE)
        root = fingerprint(STATE.lstat())
        visible = proc / "root" / STATE.relative_to("/")
        info = _LOCK.lstat()
        require(fingerprint(visible.lstat()) == root
                and fingerprint((visible / _LOCK.name).lstat()) == fingerprint(info))
        require(info.st_uid == 0 and info.st_gid == LEGACY_GROUP and not os.listxattr(_LOCK, follow_symlinks=False))
        lock = _visible_lock(self.pid, _LOCK)
        require(fingerprint(_LOCK.lstat()) == fingerprint((visible / _LOCK.name).lstat()) == fingerprint(info)
                and fingerprint(STATE.lstat()) == fingerprint(visible.lstat()) == root
                and _subject(proc) == subject and pipe_identity(self.withdrawal) == pipe and not pending.poll(0)
                and _link(self.peer, self.pidfd, self.pid) == (sender, task, channel)
                and not pending.poll(0) and not self.closed)
        descriptors = self.pidfd, self.peer.fileno(), self.withdrawal
        return descriptors, task, channel, pipe, subject, root, lock

    def check(self):
        """Return only the retained-lock commitment, never a permission."""
        try:
            require(not self.holding and self._sample() == self.pin)
            return self.pin[-1]
        except BaseException:
            self.closed = True
            raise

    def watch(self, pending):
        """Register idle loss sources. Consume expected traffic before checking again."""
        try:
            self.check()
            _watch(pending, self.peer, self.pidfd, self.withdrawal)
            self.check()
        except BaseException:
            self.closed = True
            raise

    def hold_reload(self, *, binding, scope, effect, expires_at, mark, watch, read_jobs, custody_units, withdraw):
        """Consume one request on the existing, idle custody channel.

        The trusted sole event loop supplies its live watch, pinned kernel
        mark, read-only job query and terminal withdrawal callback.
        No open or probe can be serviced until the final checks succeed.
        """
        try:
            require(not self.closed and not self.holding and self.owner == (os.getpid(), threading.current_thread()))
            require(callable(withdraw) and type(custody_units) is tuple and len(custody_units) == 3
                    and all(type(name) is str and _UNIT.fullmatch(name) and name not in QUIET[1]
                            for name in custody_units) and len(set(custody_units)) == 3)
            jobs = (*QUIET[1], *custody_units)
            self.holding = True
            request = _take(self.peer, self.sender)
            issued, end = request["issuedAt"], request["expiresAt"]
            challenge = request["challenge"]
            exact(request, _reload(scope, binding, self.pin[-1], effect, challenge, issued, end))
            require(type(expires_at) is int and end <= expires_at and challenge not in self.reloads
                    and len(self.reloads) < 65536)
            self.reloads.add(challenge)
            remaining = _deadline(issued, end)

            def quiet():
                require(self._sample() == self.pin)
                pending = select.poll()
                # Watch the independent stop source, phase and authority. Any
                # competing event, including a kernel open, ends this hold.
                start = time.time_ns() // 1_000_000
                limit = watch(pending)
                require(type(limit) is int and limit > 0)
                until = min(end, start + limit)
                remaining(until)
                _watch(pending, self.peer, self.pidfd, self.withdrawal)
                pending.register(mark, select.POLLIN)
                _success(read_jobs(*jobs))
                count = _references(mark)
                require(type(count) is int and count == 1 and self._sample() == self.pin and not pending.poll(0))
                remaining()
                return pending, until

            pending, until = quiet()
            ticket = _ticket(request, secrets.token_hex(32), until)
            _put(self.peer, dict(kind=_HELD, **ticket))
            exact(_reply(self.peer, self.sender, pending, remaining), dict(kind=_RETURN, **ticket))
            quiet()
            _put(self.peer, dict(kind=_DONE, **ticket))
            self.holding = False
        except BaseException:
            self.closed = True
            withdraw()
            raise
