"""Disabled Linux handoff to a separately authenticated recipient.

The trusted parent pins the sender process before the offer. The sender
authenticates its recipient out of band and reports only the existing
assignment and the pipe it holds. No controller, listener or approval.
"""
from contextlib import contextmanager
import os
import select
import socket
import threading

from sealed_admin_transport import CREDENTIALS
from vm1_authority import compact, digest, document, require
from vm1_connector_peer import private_delivery


@contextmanager
def supervised_recipient(scope, *, writer, status, pid, uid, gid, pidfd, sessionfd=None, selection=False):
    """Consume one already queued assignment. Any further event withdraws it."""
    with writer, status:
        require(type(selection) is bool and (not selection or sessionfd is not None))
        require(type(status) is socket.socket and status.family == socket.AF_UNIX
                and status.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
                and status.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1
                and not status.get_inheritable() and not status.getblocking()
                and all(type(i) is int and i > 0 for i in (pid, uid, gid, pidfd))
                and pid not in (1, os.getpid()) and pidfd > 2 and not os.get_inheritable(pidfd))
        def pinned():
            with open(f"/proc/self/fdinfo/{pidfd}", "rb") as info:
                return [r for r in info if r.startswith(b"Pid:")] == [f"Pid:\t{pid}\n".encode()]

        require(pinned())
        sender = os.fstat(pidfd)
        if sessionfd is not None:
            require(type(sessionfd) is int and sessionfd > 2 and not os.get_inheritable(sessionfd))
            session = os.fstat(sessionfd)
            require(not os.path.samestat(sender, session))
        endpoint = os.fstat(status.fileno())
        pipe = os.fstat(writer.fileno())
        original = os.getpid(), threading.current_thread()

        def watch(pending):
            if sessionfd is not None:
                pending.register(sessionfd, select.POLLIN)
            pending.register(pidfd, select.POLLIN)
            pending.register(status, select.POLLIN | select.POLLRDHUP)
            pending.register(writer, 0)  # POLLERR, HUP and NVAL even when idle

        pending = select.poll()
        watch(pending)
        require(pending.poll(0) == [(status.fileno(), select.POLLIN)])
        raw, ancillary, flags, _ = status.recvmsg(384, socket.CMSG_LEN(CREDENTIALS.size))
        require(not flags and ancillary == [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, CREDENTIALS.pack(pid, uid, gid))])
        require(raw == compact(dict(kind="vm1-selector-v1" if selection else "vm1-recipient-v1", ownerId=scope["ownerId"],
                                    operationId=scope["operationId"], action=scope["action"], mainSha=scope["mainSha"],
                                    pipe=[pipe.st_dev, pipe.st_ino])))
        closed = used = False
        channel = None

        def stop():
            nonlocal closed, channel
            closed = True
            try:
                writer.close()
            finally:
                if channel is not None:
                    current, channel = channel, None
                    current.close()

        def live():
            try:
                require(not closed and original == (os.getpid(), threading.current_thread())
                        and (sessionfd is None or os.path.samestat(session, os.fstat(sessionfd)))
                        and os.path.samestat(sender, os.fstat(pidfd)) and pinned()
                        and os.path.samestat(endpoint, os.fstat(status.fileno()))
                        and os.path.samestat(pipe, os.fstat(writer.fileno())) and not pending.poll(0)
                        and (channel is None or not channel.pending.poll(0)))
                return True
            except BaseException:
                stop()
                raise

        live()
        with private_delivery(scope, authenticated_owner=document(raw)["ownerId"], writer=writer) as deliver:
            if selection:
                # Separate fixed SSH output, no intent, challenge or approval.
                packet = compact(["vm1-seen-v1", scope["operationId"], scope["action"], scope["mainSha"],
                                  digest(compact(list(scope.values()))), scope["expiresAt"]]) + b"\n"
                live()
                require(len(packet) <= select.PIPE_BUF and os.write(writer.fileno(), packet) == len(packet))
                try:
                    live()
                    yield watch, live
                finally:
                    stop()
                return

            def connect(join):
                nonlocal channel, used
                sent = False

                def send(proposal, pin):
                    nonlocal sent
                    live()
                    deliver(proposal, pin)
                    live()
                    sent = True

                try:
                    require(not used)
                    used = True
                    live()
                    channel = join(send)
                    require(sent)
                    watch(channel.pending)
                    live()
                    return channel
                except BaseException:
                    stop()
                    raise
            try:
                yield connect, live
            finally:
                stop()
