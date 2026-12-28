"""Disabled Linux writer witness client. Only the independent parent owns the channel.

This protocol neither creates a writer lease nor authorizes any effect. The
root guardian supplies one already connected private seqpacket and the read
end of a dedicated anonymous withdrawal pipe. A closed channel cannot resume.
"""
import array
import fcntl
import os
import re
import secrets
import select
import socket
import stat
import threading
import time

from sealed_admin_transport import CREDENTIALS
from vm1_authority import compact, digest, document, require
from vm1_membership import LIVE_MS, exact
from vm1_reader_units import ReaderUnits

_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_HEX = re.compile(r"[0-9a-f]{64}")
_BOOT = re.compile(r"[0-9a-f]{32}")
REQUEST = "vm1-writer-probe-v1"
REPLY = "vm1-writer-guard-v1"
RELOAD = "vm1-writer-reload-v1"
_HELD = "vm1-writer-reload-held-v1"
_RETURN = "vm1-writer-reload-return-v1"
_DONE = "vm1-writer-reload-checked-v1"


def _pin(pattern, value):
    return type(value) is str and pattern.fullmatch(value) is not None and value != "0" * len(value)


def pipe_identity(fd):
    require(type(fd) is int and fd > 2 and not os.get_inheritable(fd))
    st = os.fstat(fd)
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    require(stat.S_ISFIFO(st.st_mode) and st.st_nlink == 1
            and (flags & (os.O_ACCMODE | os.O_NONBLOCK)) == (os.O_RDONLY | os.O_NONBLOCK)
            and os.readlink("/proc/self/fd/" + str(fd)) == f"pipe:[{st.st_ino}]")
    return st.st_dev, st.st_ino


def _reload(scope, binding, maintenance, effect, challenge, issued, end):
    require(type(scope) is dict and scope.keys() == {"operationId", "bootId", "writerLeaseId", "policySha256"}
            and _pin(_UUID, scope["operationId"]) and _pin(_UUID, scope["writerLeaseId"])
            and scope["operationId"] != scope["writerLeaseId"] and _pin(_HEX, scope["policySha256"])
            and scope["bootId"] == ReaderUnits.boot_id()
            and _pin(_UUID, binding) and _pin(_HEX, maintenance) and _pin(_HEX, challenge)
            and type(effect) is str and effect in ("fence", "unfence", "release_api", "release_channel", "protect_reversal")
            and type(issued) is type(end) is int and 0 < issued < end <= issued + LIVE_MS)
    return dict(kind=RELOAD, **scope, bindingId=binding, maintenanceSha256=maintenance,
                effect=effect, challenge=challenge, issuedAt=issued, expiresAt=end)


def _ticket(request, nonce, until):
    require(_pin(_HEX, nonce) and nonce != request["challenge"]
            and type(until) is int and request["issuedAt"] < until <= request["expiresAt"])
    return dict(requestSha256=digest(compact(request)), nonce=nonce, expiresAt=until)


def _put(peer, packet):
    raw = compact(packet)
    require(0 < len(raw) <= 1024 and peer.send(raw, socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL) == len(raw))


def _take(peer, sender):
    size = socket.CMSG_SPACE(CREDENTIALS.size) + socket.CMSG_SPACE(4)
    raw, controls, flags, _ = peer.recvmsg(1024, size, socket.MSG_DONTWAIT | socket.MSG_CMSG_CLOEXEC)
    for level, kind, data in controls:
        if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS):
            for fd in array.array("i", data):
                os.close(fd)
    require(not flags & ~socket.MSG_CMSG_CLOEXEC
            and controls == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, sender)])
    return document(raw)


def _success(reply):
    require(type(reply) is tuple and len(reply) == 2 and type(reply[0]) is int
            and type(reply[1]) is str and reply == (0, ""))


def _deadline(issued, end):
    # Charge both clocks to the original request, including both round trips.
    previous = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
    last = time.time_ns() // 1_000_000
    require(issued <= last < end)
    limit = previous + (end - last) * 1_000_000

    def remaining(until=None):
        nonlocal last, previous, end, limit
        now = time.time_ns() // 1_000_000
        stamp = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
        if until is not None:
            end = min(end, until)
            limit = min(limit, stamp + (end - now) * 1_000_000)
        require(last <= now < end and previous <= stamp < limit)
        last, previous = now, stamp
        return min(end - now, (limit - stamp + 999_999) // 1_000_000)
    return remaining


def _reply(peer, sender, pending, remaining):
    require(pending.poll(remaining()) == [(peer.fileno(), select.POLLIN)])
    packet = _take(peer, sender)
    remaining()
    return packet


class WriterGuard:
    """One root peer chosen and pinned by the independent parent before use."""

    def __init__(self, peer, *, pid, withdrawal, operation, boot, lease, policy):
        self.peer, self.withdrawal, self.handle = peer, withdrawal, None
        self.closed = self.busy = False
        try:
            require(type(peer) is socket.socket and peer.family == socket.AF_UNIX
                    and peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
                    and peer.fileno() > 2 and not peer.get_inheritable() and peer.fileno() != withdrawal
                    and type(pid) is int and 1 < pid < 2**31 and pid != os.getpid()
                    and _pin(_UUID, operation) and _pin(_UUID, lease) and operation != lease
                    and _pin(_BOOT, boot) and _pin(_HEX, policy))
            self.scope = dict(operationId=operation, bootId=boot, writerLeaseId=lease, policySha256=policy)
            self.owner = os.getpid(), threading.current_thread()
            self.seen = set()
            self.reloads = set()
            self.last = time.time_ns() // 1_000_000
            self.sender = CREDENTIALS.pack(pid, 0, 0)
            require(peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size) == self.sender)
            self.pipe = pipe_identity(withdrawal)
            self.handle = os.pidfd_open(pid)
            peer.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            peer.setblocking(False)
            self.pending = select.poll()
            self.watch(self.pending)
        except BaseException:
            self.close()
            raise

    def _live(self):
        require(not self.closed and self.owner == (os.getpid(), threading.current_thread())
                and ReaderUnits.boot_id() == self.scope["bootId"] and pipe_identity(self.withdrawal) == self.pipe
                and not self.pending.poll(0))

    def check(self):
        """Check the idle channel. A positive observation requires a separate challenge."""
        try:
            require(not self.busy)
            self._live()
            return True
        except BaseException:
            self.close()
            raise

    def watch(self, pending):
        """Arm the three loss sources for an idle period. Any event ends the wait."""
        try:
            self.check()
            pending.register(self.handle, select.POLLIN)
            pending.register(self.withdrawal, select.POLLIN)
            pending.register(self.peer, select.POLLIN | select.POLLRDHUP)
            self.check()
        except BaseException:
            self.close()
            raise

    def observe(self, *, challenge):
        """Obtain one fresh short observation. Any failure permanently closes this client."""
        try:
            require(not self.busy and _pin(_HEX, challenge) and challenge not in self.seen)
            self.busy = True
            self.seen.add(challenge)
            start = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
            issued = time.time_ns() // 1_000_000
            self._live()
            packet = compact(dict(kind=REQUEST, challenge=challenge, sequence=len(self.seen)))
            require(self.peer.send(packet) == len(packet))
            left = start + LIVE_MS * 1_000_000 - time.clock_gettime_ns(time.CLOCK_BOOTTIME)
            require(left > 0 and self.pending.poll((left + 999_999) // 1_000_000)
                    == [(self.peer.fileno(), select.POLLIN)])
            raw, ancillary, flags, _ = self.peer.recvmsg(1024, socket.CMSG_LEN(CREDENTIALS.size))
            require(not flags and ancillary == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, self.sender)])
            row = document(raw)
            sent, until = row["issuedAt"], row["expiresAt"]
            exact(row, dict(self.scope, kind=REPLY, challenge=challenge, issuedAt=sent, expiresAt=until))
            self._live()
            now = time.time_ns() // 1_000_000
            require(type(sent) is int and type(until) is int
                    and 0 < self.last <= issued <= sent <= now < until <= issued + LIVE_MS
                    and 0 <= time.clock_gettime_ns(time.CLOCK_BOOTTIME) - start < (until - issued) * 1_000_000)
            self.last = now
            self.busy = False
            return row
        except BaseException:
            self.close()
            raise

    def serialized_reload(self, *, binding, maintenance, effect, expires_at, manager):
        """Dormant adapter. Only the trusted host supplies its fixed manager.

        The caller must already hold a live, effect-specific decision and
        recheck it after return. A missing acknowledgement is terminal.
        """
        try:
            self.check()
            self.busy = True
            require(type(expires_at) is int and callable(manager))
            issued = time.time_ns() // 1_000_000
            require(self.last <= issued)
            challenge = secrets.token_hex(32)
            require(challenge not in self.reloads and len(self.reloads) < 65536)
            self.reloads.add(challenge)
            end = min(expires_at, issued + LIVE_MS)
            request = _reload(self.scope, binding, maintenance, effect, challenge, issued, end)
            remaining = _deadline(issued, end)
            self._live()
            _put(self.peer, request)
            held = _reply(self.peer, self.sender, self.pending, remaining)
            ticket = _ticket(request, held["nonce"], held["expiresAt"])
            exact(held, dict(kind=_HELD, **ticket))
            self._live()
            remaining(ticket["expiresAt"])
            result = manager("daemon-reload")
            _success(result)
            self._live()
            remaining()
            _put(self.peer, dict(kind=_RETURN, **ticket))
            exact(_reply(self.peer, self.sender, self.pending, remaining), dict(kind=_DONE, **ticket))
            self._live()
            self.last = time.time_ns() // 1_000_000
            remaining()
            self.busy = False
            return result
        except BaseException:
            self.close()
            raise

    def close(self):
        if not self.closed:
            self.closed = True
            if type(self.peer) is socket.socket:
                self.peer.close()
            if self.handle is not None:
                os.close(self.handle)
                self.handle = None
            if type(self.withdrawal) is int and self.withdrawal > 2:
                os.close(self.withdrawal)
                self.withdrawal = -1
