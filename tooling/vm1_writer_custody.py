"""Disconnected Linux qualification of a previously authenticated administrator.

No service, listener, issuer, publication, automatic policy or execution grant.
The independent administrator chooses the task by pidfd before accepting any
supervisor messages. The sender may neither name its phase nor select a task.
The administrative peer must monitor revocation throughout any wait, including
while there is no connected supervisor. An interruption ends this identity.
"""
from copy import deepcopy
import os
from pathlib import Path
import secrets
import select
import socket
import stat
import threading
import time
from uuid import uuid4

from maintenance_with_sealed_slot import PRIVATE_LEDGER, TTL_MS, offline_ledger_stamp
from sealed_admin_transport import CREDENTIALS
from vm1_authority import compact, digest, document, require
from vm1_membership import BINDING, LIVE_MS, PROJECT, REPOSITORY, continuity, exact
from vm1_reader_units import ReaderUnits
from vm1_writer_guard import REPLY, REQUEST, _pin, _BOOT, _HEX, _UUID, pipe_identity
from vm1_writer_kernel import LedgerBarrier, PinnedTask, boottime
from vm1_writer_terminal import TerminalWriterReview

_SO_PEERPIDFD = getattr(socket, "SO_PEERPIDFD", 77)  # Linux x86-64, kernel >=6.5
_ACTIONS = ("prepare", "activate", "revert")
_STOPS = select.POLLIN | select.POLLRDHUP


def _pidfd(fd, pid):
    require(type(fd) is int and fd > 2 and not os.get_inheritable(fd)
            and type(pid) is int and 1 < pid < 2**31)
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    require(not poll.poll(0))
    info = os.fstat(fd)
    data = Path("/proc/self/fdinfo", str(fd)).read_text("ascii").splitlines()
    seen, = (line.split()[1:] for line in data if line.startswith("Pid:"))
    namespace, = (line.split()[1:] for line in data if line.startswith("NSpid:"))
    require(namespace == seen == [str(pid)] and not poll.poll(0))
    return info.st_dev, info.st_ino


def _peer(peer, task):
    """Two live kernel references must agree. A PID number alone is insufficient."""
    require(os.uname().machine == "x86_64" and type(task) is PinnedTask and task.alive() and type(peer) is socket.socket
            and peer.family == socket.AF_UNIX and peer.fileno() > 2 and not peer.get_inheritable()
            and peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
            and peer.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1)
    credential = CREDENTIALS.pack(task.pid, 0, 0)
    require(peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size) == credential)
    fd = peer.getsockopt(socket.SOL_SOCKET, _SO_PEERPIDFD)
    try:
        stamp = _pidfd(task.fd, task.pid)
        require(stamp == _pidfd(fd, task.pid))
    finally:
        os.close(fd)
    return _subject(task, stamp)


def _subject(task, stamp=None):
    if stamp is None:
        stamp = _pidfd(task.fd, task.pid)
    exe = (task.path / "exe").stat()
    state = (task.path / "stat").read_bytes().rsplit(b") ", 1)[1].split()
    subject = {key: value.split() for key, value in
               (line.split(":", 1) for line in (task.path / "status").read_text("ascii").splitlines())}
    require(task.alive() and subject["Uid"] == subject["Gid"] == ["0"] * 4
            and subject["NoNewPrivs"] == ["1"] and subject["Threads"] == ["1"] and int(state[19]) > 0
            and (task.path / "ns/pid").samefile("/proc/1/ns/pid")
            and (task.path / "ns/mnt").samefile("/proc/1/ns/mnt"))
    return dict(pid=task.pid, startTicks=int(state[19]), pidfdDevice=stamp[0], pidfdInode=stamp[1],
                executable=[exe.st_dev, exe.st_ino, exe.st_ctime_ns],
                cgroupSha256=digest((task.path / "cgroup").read_bytes()))


def _regular_files(task, folder, inspect):
    # A supervisor performing kernel_lock opens and closes its /proc/self/fd
    # directory. A disappeared entry invalidates that pass, even if its
    # number has already been reused. Inspect any replacement immediately
    # before restarting. No denial or incomplete pass is accepted.
    for _ in range(3):
        require(task.alive())
        matches = []
        with os.scandir(folder) as rows:
            for row in rows:
                try:
                    info = row.stat()
                    if stat.S_ISREG(info.st_mode) and inspect(row, info):
                        require(not matches)
                        matches.append(int(row.name))
                except FileNotFoundError:
                    require(task.alive())
                    try:
                        replacement = os.stat(row.path)
                    except FileNotFoundError:
                        require(task.alive())
                    else:
                        if stat.S_ISREG(replacement.st_mode):
                            require(not inspect(row, replacement))
                    break
            else:
                require(task.alive())
                return matches
    raise ValueError("incomplete supervisor file observation")


def _sealed(task):
    """Point-in-time offline check on the same single-threaded supervisor.

    There must also be a prior full census and the authority must independently
    exclude descriptor transfers and inherited aliases. No FD is duplicated.
    """
    stamp = offline_ledger_stamp(PRIVATE_LEDGER)
    directory = os.fsencode(PRIVATE_LEDGER.parent) + b"/"
    path = task.path / "task" / str(task.pid)
    require(task.alive() and os.listdir(task.path / "task") == [str(task.pid)])
    def inspect(entry, meta):
        if meta.st_dev == stamp[0]:
            require(meta.st_ino != stamp[1] and meta.st_nlink > 0
                    and not os.fsencode(os.readlink(entry.path)).startswith(directory))
        return False
    _regular_files(task, path / "fd", inspect)
    with (path / "maps").open("rb") as lines:
        for line in lines:
            fields = line.split(None, 5)
            require(len(fields) >= 5)
            major, minor = fields[3].split(b":")
            if os.makedev(int(major, 16), int(minor, 16)) == stamp[0]:
                require(int(fields[4]) != stamp[1] and len(fields) == 6
                        and not fields[5].startswith(directory) and not fields[5].endswith(b" (deleted)\n"))
    require(task.alive() and os.listdir(task.path / "task") == [str(task.pid)]
            and offline_ledger_stamp(PRIVATE_LEDGER) == stamp)
    return stamp


def _check_approval(request, reply, start, now, started_ns, now_ns, limit):
    require(type(reply) is dict)
    issued, until = reply["issuedAt"], reply["expiresAt"]
    exact(reply, dict(kind="vm1-writer-custody-review-v1", challenge=request["challenge"],
                      requestSha256=digest(compact(request)), issuedAt=issued, expiresAt=until))
    require(type(issued) is int and type(until) is int and 0 < start <= issued <= now < until
            and until <= min(start + LIVE_MS, limit)
            and 0 <= now_ns - started_ns < (until - start) * 1_000_000)
    return until, started_ns + (until - start) * 1_000_000


def _phase(membership, scope, action, history, wall):
    """Check binding to the already independently verified complete membership."""
    row = document(membership)
    require(row.keys() == set(BINDING) | {"kind", "workspaceId", "issuer", "subject", "action", "bootId",
                                          "rolesSha256", "stageSha256", "rehearsalSha256", "issuedAt", "expiresAt"}
            and row["kind"] == "vm1-supervisor-membership-v1" and row["workspaceId"] == PROJECT
            and row["repositoryId"] == REPOSITORY and action in _ACTIONS and row["action"] == action
            and (action == "prepare" if not history else
                 history == ["prepare"] and action in ("activate", "revert"))
            and row["operationId"] == scope["operationId"] and row["bootId"] == scope["bootId"]
            and continuity(row, scope["writerLeaseId"]) == scope["continuitySha256"])
    start, end = row["issuedAt"], row["expiresAt"]
    require(type(start) is int and type(end) is int and 0 < start <= wall < end and 0 < end - start <= TTL_MS)
    return start, end


def _probe(data, sequence, seen):
    row = document(data)
    challenge = row["challenge"]
    require(_pin(_HEX, challenge) and challenge not in seen)
    exact(row, dict(kind=REQUEST, challenge=challenge, sequence=sequence))
    return challenge


class WriterCustody:
    """Administrative side only. Hold one instance through the sealed wait.

    'review' is a previously authenticated independent capability. Its exact
    request must be approved for the already pinned recipient, action, policy,
    supervisor and mapping. A matching hash is not proof of its provenance.
    'stop' is an anonymous pipe from that administration. Its loss is terminal.
    The trusted caller must never pass either endpoint to the controller.
    """
    terminal = None

    def __init__(self, *, barrier, operation, lease, policy, supervisor, continuity_pin, stop, review, terminal=None):
        require(type(barrier) is LedgerBarrier and barrier.ready and not barrier.broken
                and barrier.parent is None and barrier.api is None and barrier.launch is None
                and _pin(_UUID, operation) and _pin(_UUID, lease) and operation != lease
                and _pin(_BOOT, barrier.boot) and callable(review) and type(review) is not TerminalWriterReview
                and (terminal is None or type(terminal) is TerminalWriterReview)
                and all(_pin(_HEX, n) for n in (policy, supervisor, continuity_pin)))
        self.scope = dict(operationId=operation, bootId=barrier.boot, writerLeaseId=lease,
                          policySha256=policy, supervisorSha256=supervisor, continuitySha256=continuity_pin)
        self.barrier, self.review = barrier, review
        self.terminal = terminal
        self.stop, self.stop_pin = stop, pipe_identity(stop)
        self.owner = os.getpid(), threading.current_thread()
        self.closed = self.busy = False
        self.wall = self.clock = 0
        self.phase = self.task = self.peer = self.writer = None
        self.recipient = self.seal = None
        self.sealed_at = 0
        self.phases = []
        self.seen = set()
        self.sequence = 0
        self.first_limits = None
        self._status()

    def _register(self, pending):
        pending.register(self.stop, select.POLLIN)
        if self.terminal is not None:
            self.terminal.watch(pending)
        if self.task is not None:
            pending.register(self.task.fd, select.POLLIN)
            if self.peer is not None:
                pending.register(self.peer, _STOPS)
            if self.writer is not None:
                pending.register(self.writer, 0)  # A missing reader produces POLLERR.

    def _status(self, *, incoming=False):
        require(not self.closed and self.owner == (os.getpid(), threading.current_thread())
                and self.scope["bootId"] == ReaderUnits.boot_id() and self.stop_pin == pipe_identity(self.stop))
        pending = select.poll()
        self._register(pending)
        if self.task is not None:
            identity = _subject(self.task) if self.peer is None else _peer(self.peer, self.task)
            exact(identity, self.recipient)
            if self.seal is not None:
                require(_sealed(self.task) == self.seal and self.barrier.main == self.seal[:2])

        def quiet():
            events = pending.poll(0)
            return not events or (incoming and self.peer is not None
                                  and events == [(self.peer.fileno(), select.POLLIN)])
        require(quiet())
        self.barrier.retained()
        now, clk = time.time_ns() // 1_000_000, boottime()
        require(now >= self.wall and clk >= self.clock and not self.closed and quiet())
        if self.phase is not None:
            require(self.phase["issuedAt"] <= now < self.phase["expiresAt"] and clk < self.until_ns)
        if self.first_limits is not None:
            require(now < self.first_limits[0] and clk < self.first_limits[1])
        self.wall, self.clock = now, clk

    def _confirm(self, purpose, **binding):
        self._status()
        request = dict(self.scope, **self.phase, kind="vm1-writer-custody-v1",
                       purpose=purpose, challenge=secrets.token_hex(32), **binding)
        if self.seal is not None:
            request["offlineStamp"] = list(self.seal)
        start, clk = self.wall, self.clock
        reply = self.review(deepcopy(request))
        self._status()
        limits = _check_approval(request, reply, start, self.wall, clk, self.clock, self.phase["expiresAt"])
        if self.terminal is None:
            return limits
        consent = self.terminal(request)
        self._status()
        terminal_limits = _check_approval(request, consent, start, self.wall, clk, self.clock,
                                          self.phase["expiresAt"])
        return min(limits[0], terminal_limits[0]), min(limits[1], terminal_limits[1])

    def _fresh(self, limits):
        self._status()
        require(self.wall < limits[0] and self.clock < limits[1])

    def check(self, *, incoming=False):
        """Idle check only. It cannot be used as positive evidence of exclusion."""
        try:
            require(not self.busy and self.barrier.parent is (self.task if self.sequence else None))
            self._status(incoming=incoming)
        except BaseException:
            self.withdraw()
            raise

    def watch(self, pending):
        """Poll before servicing any open. Return the maximum idle time in ms.

        Rebuild this registration after every change to the link. A timeout,
        withdraw descriptor event or process exit always needs a fresh check.
        """
        try:
            self.check(incoming=True)
            self._register(pending)
            self.check(incoming=True)
            if self.phase is None:
                return 1000
            wall, clk = self.phase["expiresAt"], self.until_ns
            if self.first_limits is not None:
                wall = min(wall, self.first_limits[0])
                clk = min(clk, self.first_limits[1])
            return min(1000, wall - self.wall, (clk - self.clock) // 1_000_000)
        except BaseException:
            self.withdraw()
            raise

    def approve_terminal(self, *, task, peer, membership, action):
        """Review the already selected next phase before accepting its peer."""
        try:
            self.check()
            require(self.terminal is not None and self.phase is self.peer is self.writer is None
                    and type(task) is PinnedTask
                    and (self.task is task or (self.task is None and not self.phases))
                    and type(membership) is bytes and 0 < len(membership) <= 4096 and type(action) is str)
            start, end = _phase(membership, self.scope, action, self.phases, self.wall)
            require(start >= self.sealed_at)
            subject = _peer(peer, task)
            if self.recipient is not None:
                exact(subject, self.recipient)
            self.terminal.approve(dict(self.scope, action=action, membershipSha256=digest(membership),
                                       recipient=subject, issuedAt=start, expiresAt=end),
                                  interrupt=(self.stop, task.fd, peer.fileno(), self.barrier.fd))
            self.check()
            exact(_peer(peer, task), subject)
        except BaseException:
            self.withdraw()
            raise

    def attach(self, *, task, peer, membership, action):
        """Transfer one new anonymous reader FD to the trusted host out of band.

        The parent has already verified the complete membership and fixed this
        phase. It must securely deliver the FD only to this approved process.
        This method sends no data to a socket.
        """
        incoming = None
        try:
            self.check()
            self.busy = True
            require(self.phase is self.peer is self.writer is None
                    and ((self.task is None and not self.phases and self.seal is None)
                         or (self.task is task and self.phases == ["prepare"] and self.seal is not None))
                    and type(membership) is bytes and 0 < len(membership) <= 4096 and type(action) is str)
            start, end = _phase(membership, self.scope, action, self.phases, self.wall)
            require(start >= self.sealed_at)
            identity = _peer(peer, task)
            if self.recipient is not None:
                exact(identity, self.recipient)
            self.recipient = identity
            self.until_ns = self.clock + (end - self.wall) * 1_000_000
            self.phase = dict(action=action, bindingId=str(uuid4()), membershipSha256=digest(membership),
                              issuedAt=start, expiresAt=end, recipient=identity)
            self.task, self.peer = task, peer
            limits = self._confirm("attach")
            self.first_limits = limits
            incoming, self.writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
            self._fresh(limits)
            self.phases.append(action)
            self.busy = False
            return incoming
        except BaseException:
            if incoming is not None:
                os.close(incoming)
            self.withdraw()
            raise

    def answer(self):
        """Consume exactly one credentialled, ordered probe. Never grant an effect."""
        try:
            self.check(incoming=True)
            require(self.task is not None and self.phase is not None and self.writer is not None
                    and len(self.seen) < 65536)
            self.busy = True
            data, ancillary, flags, _ = self.peer.recvmsg(1024, socket.CMSG_LEN(CREDENTIALS.size),
                                                         socket.MSG_DONTWAIT)
            require(not flags and ancillary == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS,
                                                 CREDENTIALS.pack(self.task.pid, 0, 0))])
            sequence = self.sequence + 1
            challenge = _probe(data, sequence, self.seen)
            self.seen.add(challenge)
            started, clock = self.wall, self.clock
            limits = self._confirm("observe", probe=challenge, sequence=sequence)
            # The client enforces the earlier deadline measured from sending.
            # Leave transit slack and never extend a short administrative reply.
            limits = min(limits[0], started + LIVE_MS // 2), min(limits[1], clock + LIVE_MS * 500_000)
            self._fresh(limits)
            if self.sequence == 0:
                require(self.first_limits is not None)
                self.barrier.bind(self.task)
                self._fresh(limits)
            require(self.barrier.parent is self.task)
            identity = {k: self.scope[k] for k in ("operationId", "bootId", "writerLeaseId", "policySha256")}
            packet = compact(dict(identity, kind=REPLY, challenge=challenge, issuedAt=self.wall,
                                  expiresAt=limits[0]))
            require(self.peer.send(packet, socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL) == len(packet))
            self._fresh(limits)
            self.first_limits = None
            self.seal = None
            self.sequence = sequence
            self.busy = False
        except BaseException:
            self.withdraw()
            raise

    def detach(self):
        """End a prepared window, preserving the original supervisor and maintenance lock.

        Its caller independently verifies RetainedMaintenance and full offline
        controls. Never use this transition while the reader may be alive.
        """
        try:
            self.check()
            self.busy = True
            require(self.sequence > 0 and self.phases == ["prepare"] and self.task is self.barrier.parent
                    and self.writer is not None and self.barrier.launch is None)
            require(self.barrier.api is None or not self.barrier.api.alive())
            self.seal = _sealed(self.task)
            limits = self._confirm("offline-detach")
            self.barrier.release()
            self._fresh(limits)
            self.sealed_at = self.wall
            self._close_link(keep_task=True)
            if self.terminal is not None:
                self.terminal.finish_prepare()
            self.busy = False
            self.check()
        except BaseException:
            self.withdraw()
            raise

    def _close_link(self, *, keep_task=False):
        if self.writer is not None:
            os.close(self.writer)
            self.writer = None
        if self.peer is not None:
            self.peer.close()
        if self.task is not None and not keep_task:
            self.task.close()
            self.task = self.recipient = None
        self.peer = self.phase = self.first_limits = None
        self.sequence = 0

    def withdraw(self):
        if not self.closed:
            self.closed = True
            if self.terminal is not None:
                self.terminal.invalidate()
            try:
                self.barrier.withdraw()
            finally:
                self._close_link()
