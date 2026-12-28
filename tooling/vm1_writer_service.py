"""Import-only bridge for one independently established guardian connection.

The administrator supplies both pinned process identities, the connected
SOCK_SEQPACKET with PASSCRED already enabled, the reviewed custody and its
live withdrawal source. No listener, setup, decision source or reader grant.
The two processes keep their own descriptors. Only the anonymous read end of
a new withdrawal pipe crosses the socket. The maintenance file never does.
"""
import array
from functools import wraps
import os
from pathlib import Path
import secrets
import select
import socket
import stat
import threading

from maintenance_with_sealed_slot import STATE
from sealed_admin_transport import CREDENTIALS
from sealed_slot import fingerprint
from vm1_authority import compact, digest, document, protected_directory, require
from vm1_exclusion import RetainedMaintenance, kernel_lock
from vm1_membership import LIVE_MS, continuity, exact
from vm1_writer_custody import WriterCustody, _SO_PEERPIDFD, _pidfd, _regular_files
from vm1_writer_guard import REQUEST, WriterGuard, _HEX, _UUID, _pin, pipe_identity
from vm1_writer_kernel import PinnedTask, boottime

_LOCK = STATE / "maintenance.lock"
_OPEN = "vm1-guard-open-v1"
_PAUSE = "vm1-guard-pause-v1"
_PAUSED = "vm1-guard-paused-v1"
_RECEIVED = "vm1-guard-pause-received-v1"
_PEER = select.POLLIN | select.POLLRDHUP
_NO_SIGNAL = socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL
_FD = array.array("i").itemsize


def _commit(pid, fd, stamp):
    return digest(compact(["vm1-retained-maintenance-v1", pid, fd, stamp]))


def _visible_lock(pid, fd, path):
    """Observe one selected FD via metadata. Do not open or duplicate the file."""
    require(type(pid) is int and 1 < pid < 2**31 and type(fd) is int and fd > 2)
    root = Path("/proc", str(pid))
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and stat.S_IMODE(before.st_mode) == 0o600)
    target = root / "fd" / str(fd)
    stamp = fingerprint(before)
    require(fingerprint(target.stat()) == stamp)
    rows = (root / "fdinfo" / str(fd)).read_text("ascii").splitlines()
    flags, = (int(line.split()[1], 8) for line in rows if line.startswith("flags:"))
    locks = [line.split() for line in rows if line.startswith("lock:")]
    resource = f"{os.major(before.st_dev):02x}:{os.minor(before.st_dev):02x}:{before.st_ino}"
    require((flags & (os.O_ACCMODE | os.O_CLOEXEC)) == (os.O_RDWR | os.O_CLOEXEC)
            and locks == [["lock:", "1:", "FLOCK", "ADVISORY", "WRITE", str(pid), resource, "0", "EOF"]]
            and fingerprint(target.stat()) == fingerprint(path.lstat()) == stamp)
    return _commit(pid, fd, stamp)


def _selected_fd(task, path):
    # This is exclusively the previously authenticated supervisor. Opening
    # its FD, even transiently, would change the lifetime of a flock.
    require(type(task) is PinnedTask and task.alive())
    before = path.lstat()
    fd, = _regular_files(task, task.path / "fd", lambda row, info: os.path.samestat(before, info))
    require(task.alive() and fingerprint(path.lstat()) == fingerprint(before))
    return fd


def _check_link(peer, task):
    require(type(task) is PinnedTask and task.alive() and os.uname().machine == "x86_64"
            and type(peer) is socket.socket and peer.family == socket.AF_UNIX and peer.fileno() > 2
            and not peer.get_inheritable() and peer.gettimeout() == 0.0
            and peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
            and peer.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1
            and peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size)
            == CREDENTIALS.pack(task.pid, 0, 0))
    other = peer.getsockopt(socket.SOL_SOCKET, _SO_PEERPIDFD)
    try:
        require(_pidfd(task.fd, task.pid) == _pidfd(other, task.pid))
    finally:
        os.close(other)


def _send(peer, row, reader=None):
    data = compact(row)
    attached = []
    if reader is not None:
        pipe_identity(reader)
        attached = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [reader]))]
    require(0 < len(data) <= 1024 and peer.sendmsg([data], attached, _NO_SIGNAL) == len(data))


def _receive(peer, credentials, with_reader):
    size = socket.CMSG_SPACE(CREDENTIALS.size) + socket.CMSG_SPACE(_FD)
    raw, controls, flags, _ = peer.recvmsg(1024, size, socket.MSG_DONTWAIT | socket.MSG_CMSG_CLOEXEC)
    received = array.array("i")
    try:
        for level, kind, value in controls:
            if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS):
                received.frombytes(value[:len(value) // _FD * _FD])
        expected = [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, credentials)]
        if with_reader:
            require(len(received) == 1)
            pipe_identity(received[0])
            expected.append((socket.SOL_SOCKET, socket.SCM_RIGHTS, received.tobytes()))
        require(not flags & ~socket.MSG_CMSG_CLOEXEC and controls == expected)
        row = document(raw)
        return row, received.pop() if with_reader else None
    finally:
        for fd in received:
            os.close(fd)


def _paused(reply, binding, challenge, withdrawal, started):
    exact(reply, dict(kind=_PAUSED, bindingId=binding, challenge=challenge))
    stop = select.poll()
    stop.register(withdrawal, select.POLLIN)
    require(stop.poll(0) == [(withdrawal, select.POLLHUP)]
            and 0 <= boottime() - started < LIVE_MS * 1_000_000)


def _terminal(call):
    @wraps(call)
    def checked(self, *args, **kwargs):
        try:
            require(not self.closed and self.owner == (os.getpid(), threading.current_thread()))
            return call(self, *args, **kwargs)
        except BaseException:
            self.close()
            raise
    return checked


class WriterService:
    """One-thread owner of a live mark. Only the administrator calls attach.

    The caller must keep driving step, including during the offline pause.
    The authenticated review must independently check the entire membership,
    consent, release state, actual reader gates and the offline receipt before
    accepting a pause. An inbound request never selects an action or reader.
    """
    def __init__(self, *, custody, peer, task):
        require(type(custody) is WriterCustody and not custody.phases and custody.task is None
                and "maintenanceSha256" not in custody.scope)
        self.ack = None
        self.owner = os.getpid(), threading.current_thread()
        self.custody, self.peer, self.task = custody, peer, task
        self.closed = False
        try:
            protected_directory(STATE)
            require(_LOCK.lstat().st_uid == 0 and os.geteuid() == os.getegid() == 0)
            _check_link(peer, task)
            self.fd = _selected_fd(task, _LOCK)
            self.lock = _visible_lock(task.pid, self.fd, _LOCK)
            custody.scope["maintenanceSha256"] = self.lock
            self.check()
        except BaseException:
            self.close()
            raise

    @_terminal
    def check(self, *, receiving=False):
        _check_link(self.peer, self.task)
        require(self.custody.scope["maintenanceSha256"] == self.lock
                and self.lock == _visible_lock(self.task.pid, self.fd, _LOCK))
        self.custody.check(incoming=receiving)
        pending = select.poll()
        pending.register(self.peer, _PEER)
        events = pending.poll(0)
        if self.ack is not None:
            require(boottime() < self.ack[2])
        require(not events or (receiving and (self.custody.peer is not None or self.ack is not None)
                               and events == [(self.peer.fileno(), select.POLLIN)]))

    @_terminal
    def attach(self, *, membership, action):
        self.check()
        require(self.ack is None)
        if self.custody.terminal is not None:
            self.custody.approve_terminal(task=self.task, peer=self.peer, membership=membership, action=action)
            self.check()
        phase_socket = self.peer.dup()
        incoming = None
        try:
            incoming = self.custody.attach(task=self.task, peer=phase_socket, membership=membership, action=action)
            self.check()
            phase = self.custody.phase
            frame = dict(kind=_OPEN, bindingId=phase["bindingId"], membershipSha256=digest(membership),
                         action=action, maintenanceSha256=self.lock)
            _send(self.peer, frame, incoming)
        except BaseException:
            phase_socket.close()
            raise
        finally:
            if incoming is not None:
                os.close(incoming)
        self.check(receiving=True)

    def _request(self):
        custody = self.custody
        if self.ack is not None:
            binding, challenge, deadline = self.ack
            row, _ = _receive(self.peer, CREDENTIALS.pack(self.task.pid, 0, 0), False)
            exact(row, dict(kind=_RECEIVED, bindingId=binding, challenge=challenge))
            self.check()
            require(boottime() < deadline)
            self.ack = None
            return
        incoming = document(self.peer.recv(1024, socket.MSG_PEEK | socket.MSG_DONTWAIT))
        if incoming["kind"] == REQUEST:
            custody.answer()
            return
        row, _ = _receive(self.peer, CREDENTIALS.pack(self.task.pid, 0, 0), False)
        challenge = row["challenge"]
        binding = custody.phase["bindingId"]
        exact(row, dict(kind=_PAUSE, bindingId=binding, challenge=challenge))
        require(_pin(_HEX, challenge) and challenge not in custody.seen)
        custody.seen.add(challenge)
        self.check()
        custody.detach()
        self.check()
        self.ack = binding, challenge, boottime() + LIVE_MS * 1_000_000
        _send(self.peer, dict(kind=_PAUSED, bindingId=binding, challenge=challenge))

    @_terminal
    def step(self, *, timeout_ms=1000):
        """Prioritize loss and the channel over any single pending kernel open."""
        require(type(timeout_ms) is int and 0 <= timeout_ms <= 1000)
        self.check(receiving=True)
        pending = select.poll()
        limit = self.custody.watch(pending)
        pending.register(self.task.fd, select.POLLIN)
        pending.register(self.peer, _PEER)
        mark = self.custody.barrier.fd
        pending.register(mark, select.POLLIN)
        if self.ack is not None:
            limit = min(limit, max(0, (self.ack[2] - boottime()) // 1_000_000))
        events = dict(pending.poll(min(timeout_ms, limit)))
        self.check(receiving=True)
        if self.peer.fileno() in events:
            self._request()
        elif mark in events:
            require(events[mark] == select.POLLIN)
            self.check()
            self.custody.barrier.mediate()
        self.check(receiving=True)

    def close(self):
        if not self.closed:
            self.closed = True
            self.custody.withdraw()
            self.peer.close()
            self.task.close()


class RetainedWriter:
    """Supervisor-side owner. Keep this and the same RetainedMaintenance across a pause."""

    def __init__(self, *, maintenance, peer, guardian, lease, policy, continuity_pin):
        require(type(maintenance) is RetainedMaintenance and _pin(_UUID, lease)
                and _pin(_HEX, policy) and _pin(_HEX, continuity_pin))
        self.owner = os.getpid(), threading.current_thread()
        self.peer, self.task, self.maintenance = peer, guardian, maintenance
        self.lease, self.policy, self.pin = lease, policy, continuity_pin
        self.closed, self.phase = False, None
        try:
            self.maintenance.check_legacy()
            self.lock = _commit(os.getpid(), *kernel_lock(_LOCK))
            self.check(reading=True)
        except BaseException:
            self.close()
            raise

    @_terminal
    def check(self, *, reading=False):
        _check_link(self.peer, self.task)
        self.maintenance.check(STATE, pin=self.pin)
        require(_commit(os.getpid(), *kernel_lock(_LOCK)) == self.lock)
        seen = select.poll()
        self._register(seen)
        events = seen.poll(0)
        require(not events or (reading and self.phase is None
                               and events == [(self.peer.fileno(), select.POLLIN)]))

    def _register(self, pending):
        pending.register(self.task.fd, select.POLLIN)
        pending.register(self.peer, _PEER)

    @_terminal
    def watch(self, pending):
        """The guardian and transport remain mandatory even with no open phase."""
        self.check(reading=True)
        self._register(pending)
        if self.phase is not None:
            self.phase.watch(pending)
        self.check(reading=True)

    def _read(self, started, *, with_reader):
        pending = select.poll()
        self._register(pending)
        end = started + LIVE_MS * 1_000_000
        left = end - boottime()
        require(left > 0 and pending.poll((left + 999_999) // 1_000_000)
                == [(self.peer.fileno(), select.POLLIN)] and boottime() < end)
        return _receive(self.peer, CREDENTIALS.pack(self.task.pid, 0, 0), with_reader)

    @_terminal
    def attach(self, *, membership, action):
        self.check(reading=True)
        require(self.phase is None and type(membership) is bytes and 0 < len(membership) <= 4096)
        row = document(membership)
        require(row["action"] == action and continuity(row, self.lease) == self.pin)
        self.maintenance.check_legacy()
        frame, incoming = self._read(boottime(), with_reader=True)
        try:
            binding = frame["bindingId"]
            require(_pin(_UUID, binding))
            exact(frame, dict(kind=_OPEN, bindingId=binding, membershipSha256=digest(membership),
                              action=action, maintenanceSha256=self.lock))
            self.check()
            phase_socket = self.peer.dup()
            reader, incoming = incoming, None
            guard = WriterGuard(phase_socket, pid=self.task.pid, withdrawal=reader, operation=row["operationId"],
                                boot=row["bootId"], lease=self.lease, policy=self.policy)
            self.phase = _Phase(self, guard, binding, action)
            self.phase.check()
            return self.phase
        finally:
            if incoming is not None:
                os.close(incoming)

    @_terminal
    def suspend(self):
        """Request a review, never presume success from EOF or pipe closure."""
        phase = self.phase
        require(phase is not None and phase.action == "prepare")
        phase.check()
        self.maintenance.check_legacy()
        phase.check()
        challenge = secrets.token_hex(32)
        start = boottime()
        _send(self.peer, dict(kind=_PAUSE, bindingId=phase.binding, challenge=challenge))
        reply, _ = self._read(start, with_reader=False)
        _paused(reply, phase.binding, challenge, phase.withdrawal, start)
        phase.guard.close()
        self.phase = None
        self.check()
        self.maintenance.check_legacy()
        self.check()
        require(boottime() - start < LIVE_MS * 1_000_000)
        _send(self.peer, dict(kind=_RECEIVED, bindingId=phase.binding, challenge=challenge))
        self.check(reading=True)

    def close(self):
        if not self.closed:
            self.closed = True
            if self.phase is not None:
                self.phase.guard.close()
            self.peer.close()
            self.task.close()


class _Phase:
    """WriterWindow-compatible, single use. An expired reference never moves to a new phase."""
    def __init__(self, session, guard, binding, action):
        self.session, self.guard, self.binding, self.action = session, guard, binding, action
        self.withdrawal = guard.withdrawal

    def check(self):
        require(self.session.phase is self and not self.session.closed)
        try:
            self.session.check()
            return self.guard.check()
        except BaseException:
            self.session.close()
            raise

    def watch(self, pending):
        self.check()
        try:
            self.guard.watch(pending)
            self.check()
        except BaseException:
            self.session.close()
            raise

    def observe(self, *, challenge):
        self.check()
        try:
            observed = self.guard.observe(challenge=challenge)
            self.check()
            return observed
        except BaseException:
            self.session.close()
            raise

    def close(self):
        if self.session.phase is self:
            self.session.close()
