"""Disabled Linux writer witness client. Only the independent parent owns the channel.

This protocol neither creates a writer lease nor authorizes any effect. The
root guardian supplies one already connected private seqpacket and the read
end of a dedicated anonymous withdrawal pipe. A closed channel cannot resume.
"""
import fcntl
import os
import re
import select
import socket
import stat
import threading
import time

from sealed_admin_transport import CREDENTIALS
from vm1_authority import compact, document, require
from vm1_membership import LIVE_MS, exact
from vm1_reader_units import ReaderUnits

_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_HEX = re.compile(r"[0-9a-f]{64}")
_BOOT = re.compile(r"[0-9a-f]{32}")
REQUEST = "vm1-writer-probe-v1"
REPLY = "vm1-writer-guard-v1"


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
