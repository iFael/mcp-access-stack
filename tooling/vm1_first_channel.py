"""Linux laboratory endpoint for one already authenticated local relay.

The trusted parent retains custody of its unreaped child and passes an
accepted socket. This verifies the local sender only. No listener, gateway
authentication, authority, deployment hook or ability to fence an effect.
"""
import os
import select
import socket
import time

from sealed_admin_transport import CREDENTIALS
from vm1_authority import compact, digest, document, require


class LocalOwnerChannel:
    def __init__(self, scope, peer, *, pid, uid, gid):
        self.peer = peer
        self.handle = None
        try:
            require(type(peer) is socket.socket and peer.family == socket.AF_UNIX
                    and peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
                    and not peer.get_inheritable() and all(type(n) is int and n > 0 for n in (pid, uid, gid))
                    and pid not in (1, os.getpid()))
            self.sender = CREDENTIALS.pack(pid, uid, gid)
            require(peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size) == self.sender)
            self.handle = os.pidfd_open(pid)
            peer.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            peer.setblocking(False)
            self.pending = select.poll()
            self.pending.register(self.handle, select.POLLIN)
            self.pending.register(peer, select.POLLIN | select.POLLRDHUP)
            self.pin = digest(compact(list(scope.values())))
            require(not self.pending.poll(0))
        except BaseException:
            self.close()
            raise

    def check(self, *, challenge, sequence, deadline_ns):
        try:
            packet = compact(dict(kind="vm1-first-probe-v2", scopeSha256=self.pin,
                                  challenge=challenge, sequence=sequence))
            require(self.handle is not None and not self.pending.poll(0) and time.monotonic_ns() < deadline_ns)
            require(self.peer.send(packet) == len(packet))
            remaining = deadline_ns - time.monotonic_ns()
            require(remaining > 0 and self.pending.poll((remaining + 999_999) // 1_000_000)
                    == [(self.peer.fileno(), select.POLLIN)])
            # Accept only kernel credentials, no passed handles. A fork can
            # inherit the socket but cannot answer as the pinned child.
            raw, ancillary, flags, _ = self.peer.recvmsg(1024, socket.CMSG_SPACE(CREDENTIALS.size))
            require(not flags and ancillary == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, self.sender)])
            reply = document(raw)
            require(not self.pending.poll(0) and time.monotonic_ns() < deadline_ns)
            return reply  # OwnerSession checks every field and both clocks.
        except BaseException:
            self.close()
            raise

    def close(self):
        try:
            self.peer.close()
        finally:
            if self.handle is not None:
                handle, self.handle = self.handle, None
                os.close(handle)
