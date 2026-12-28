"""One-use Linux transport for the disabled first-VM1 owner observation.

Import only. The independent supervisor pins the connector process before
the offer, provides a protected delivery channel to the owner, and retains
custody. A successful rendezvous cannot approve an operation.
"""
from contextlib import contextmanager
import fcntl
import io
import os
from pathlib import Path
import select
import socket
import stat
import termios
import threading
import time

from maintenance_with_sealed_slot import DIGEST, REPOSITORY, SHA, TTL_MS, UUID, matches
from vm1_authority import compact, digest, protected_directory, require
from vm1_first_channel import LocalOwnerStream
from vm1_membership import LIVE_MS
from vm1_package import plain_access, publish_directory
from vm1_provision import LEGACY_RELEASE

ROOT = Path("/run/mcp-vm1-owner-transport")
# Linux asm-generic/socket.h. Python 3.12 does not export this constant.
SO_PEERPIDFD = 77
PILOT = "6c163088-33eb-4f0a-bc73-38c0bd6e2e53"


def _proposal(scope):
    # Keep the private owner identifier and the fixed repository on this side.
    kind, repo, owner, op, action, origin, head, intent, challenge, issued, until = scope.values()
    require(tuple(scope) == ("kind", "repositoryId", "ownerId", "operationId", "action", "originSha",
                             "mainSha", "intentSha256", "challengeSha256", "issuedAt", "expiresAt"))
    require(kind == "vm1-first-session-v2" and repo == REPOSITORY and type(owner) is str
            and owner.startswith("usr_") and matches(UUID, owner[4:]) and matches(UUID, op) and op != PILOT
            and action in ("prepare", "activate", "revert") and origin == LEGACY_RELEASE[0]
            and matches(SHA, head) and head not in (origin, "0"*40)
            and all(matches(DIGEST, h) and h != "0"*64 for h in (intent, challenge))
            and type(issued) is int and type(until) is int and 10**12 <= issued < until < 10**13
            and issued <= time.time_ns()//1_000_000 < until <= issued + TTL_MS)
    return ".".join(("first-v2", op, action, head, intent, challenge, str(issued), str(until)))


@contextmanager
def private_delivery(scope, *, authenticated_owner, writer):
    """Own the independent parent's private pipe through the observation.

    The parent authenticates its recipient and retains exclusive custody. Pipe
    properties constrain delivery only. A successful write is never evidence.
    """
    require(type(writer) is io.FileIO and writer.closefd)
    with writer:
        require(type(scope) is dict)
        prefix = _proposal(scope) + "."
        pin = digest(compact(list(scope.values())))
        require(type(authenticated_owner) is str and authenticated_owner == scope["ownerId"])
        owner = os.getpid(), threading.current_thread()
        fd = writer.fileno()
        info = os.fstat(fd)
        used = False

        def ready():
            require((os.getpid(), threading.current_thread()) == owner and writer.fileno() == fd
                    and fd > 2 and not os.get_inheritable(fd) and not os.get_blocking(fd)
                    and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_WRONLY
                    and stat.S_ISFIFO(info.st_mode) and os.path.samestat(info, os.fstat(fd))
                    and os.readlink(f"/proc/self/fd/{fd}") == f"pipe:[{info.st_ino}]"
                    and fcntl.ioctl(fd, termios.FIONREAD, bytes(4)) == bytes(4))

        def deliver(proposal, scope_pin):
            nonlocal used
            try:
                require(not used)
                used = True
                ready()
                require(type(proposal) is str and proposal.startswith(prefix)
                        and matches(UUID, proposal[len(prefix):]) and type(scope_pin) is str and scope_pin == pin
                        and _proposal(scope) + "." == prefix and digest(compact(list(scope.values()))) == pin)
                wire = compact([proposal, pin]) + b"\n"
                require(len(wire) <= select.PIPE_BUF and os.write(fd, wire) == len(wire))
            except BaseException as error:
                writer.close()
                if not isinstance(error, Exception):
                    raise
                raise ValueError("private delivery unavailable") from None

        ready()
        yield deliver


def _same_process(channel, pinned, pid):
    # Check the actual task, not simply its recycled numeric PID. A caller
    # must retain the independently opened pidfd through the observation.
    require(type(pinned) is int and pinned >= 0 and not os.get_inheritable(pinned))
    # Older kernels can give unrelated anonymous inodes the same stat.
    # Match the live pidfd in the supervisor's own PID namespace as well.
    with open(f"/proc/self/fdinfo/{pinned}", "rb") as status:
        require([line for line in status if line.startswith(b"Pid:")] == [f"Pid:\t{pid}\n".encode()])
    peer = channel.peer.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD)
    try:
        info = os.fstat(pinned)
        require(not os.get_inheritable(peer) and os.path.samestat(info, os.fstat(peer))
                and os.path.samestat(info, os.fstat(channel.handle)) and not channel.pending.poll(0))
    finally:
        os.close(peer)


def join(scope, peer, *, pid, uid, gid, pidfd, deliver, deadline_ns, lifetime=None, selection=None):
    """Accept exactly one authenticated peer and await the remote wait acknowledgement."""
    channel = None
    try:
        channel = LocalOwnerStream(scope, peer, pid=pid, uid=uid, gid=gid)
        _same_process(channel, pidfd, pid)
        if lifetime is not None:
            lifetime("arm", scope, channel.pending)
        prefix = _proposal(scope)
        until = scope["expiresAt"]
        deadline_ns = min(deadline_ns, time.monotonic_ns() + LIVE_MS * 1_000_000)
        if selection is not None:
            # The supervisor supplies this pinned roster and invocation.
            # A response only confirms delivery of a digest to the local port.
            roster, instance, generation, revision = selection
            require(lifetime is not None and matches(UUID, instance)
                    and type(generation) is int and 0 < generation <= 2**53-1
                    and all(matches(DIGEST, x) and x != "0"*64 for x in (roster, revision)))
            pin = digest(compact(["vm1-selection-v1", roster, scope["operationId"], scope["action"],
                                  scope["mainSha"], channel.pin, until, instance, generation, revision]))
            ack = channel._exchange(dict(kind="vm1-present-v1", pin=pin), deadline_ns)
            require(compact(ack) == compact(dict(kind="vm1-presented-v1", authorizes=False)))
            _same_process(channel, pidfd, pid)
            require(time.monotonic_ns() < deadline_ns and time.time_ns()//1_000_000 < until)
        reply = channel._exchange(dict(kind="vm1-first-arm-v1", scopeSha256=channel.pin, expiresAt=until),
                                  deadline_ns)
        attempt = reply["attemptId"]
        require(matches(UUID, attempt) and compact(reply) == compact(dict(
            kind="vm1-first-waiting-v1", scopeSha256=channel.pin, expiresAt=until,
            attemptId=attempt, authorizes=False)))
        _same_process(channel, pidfd, pid)
        require(time.monotonic_ns() < deadline_ns and time.time_ns()//1_000_000 < until)
        # A one-way private handoff to a client already waiting. Never ask a
        # human to copy this string, and never accept a response as evidence.
        if lifetime is not None:
            lifetime("deliver", scope)
        require(deliver(prefix + "." + attempt, channel.pin) is None)
        if lifetime is not None:
            lifetime("sent", scope)
        _same_process(channel, pidfd, pid)
        require(time.monotonic_ns() < deadline_ns and time.time_ns()//1_000_000 < until)
        return channel
    except BaseException:
        try:
            if channel is not None:
                channel.close()
        finally:
            if lifetime is not None:
                lifetime("abort", scope)
        raise


def _directory(gid):
    require(os.geteuid() == 0 and os.getegid() == 0 and type(gid) is int and gid > 0)
    protected_directory(ROOT)
    info = ROOT.lstat()
    require(info.st_gid == gid and stat.S_IMODE(info.st_mode) == 0o750 and info.st_nlink == 2
            and "system.posix_acl_default" not in os.listxattr(ROOT, follow_symlinks=False))
    plain_access(ROOT)
    return info


@contextmanager
def _offer(gid):
    # Only the administrator can create a name in this pre-existing directory.
    # A crash leaves a blocking entry. No retry, unlink of a stale socket,
    # replace, permission change on an existing file or service installation.
    with open("/proc/self/status", "rb") as status:
        require([line for line in status if line.startswith(b"Umask:")] == [b"Umask:\t0077\n"])
    before = _directory(gid)
    require(not any(ROOT.iterdir()))
    pending = ROOT / "pending.sock"
    active = ROOT / "active.sock"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(os.fspath(pending))
        info = pending.lstat()
        require(stat.S_ISSOCK(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                and not info.st_mode & 0o077)
        current = pending
        try:
            plain_access(pending)
            os.chown(pending, 0, gid, follow_symlinks=False)
            os.chmod(pending, 0o620)
            server.listen(1)
            require(os.path.samestat(_directory(gid), before))
            publish_directory(pending, active)
            current = active
            now = current.lstat()
            require(os.path.samestat(info, now) and stat.S_IMODE(now.st_mode) == 0o620
                    and now.st_nlink == 1 and now.st_uid == 0 and now.st_gid == gid)
            yield server
        finally:
            require(os.path.samestat(_directory(gid), before) and os.path.samestat(info, current.lstat())
                    and current.lstat().st_nlink == 1)
            current.unlink()


def connect_owner(scope, *, pid, uid, gid, pidfd, deliver, lifetime=None, selection=None):
    """Supervisor callback. No persistent listener or fallback on another transport."""
    deadline = time.monotonic_ns() + LIVE_MS * 1_000_000
    peer = None
    joining = False
    try:
        _proposal(scope)
        with _offer(gid) as server:
            poll = select.poll()
            poll.register(pidfd, select.POLLIN)
            poll.register(server, select.POLLIN)
            if lifetime is not None:
                lifetime("offer", scope, poll)
            remaining = deadline - time.monotonic_ns()
            require(remaining > 0 and poll.poll((remaining+999_999)//1_000_000)
                    == [(server.fileno(), select.POLLIN)])
            server.setblocking(False)
            peer, _ = server.accept()
            require(not poll.poll(0))
        joining = True
        return join(scope, peer, pid=pid, uid=uid, gid=gid, pidfd=pidfd,
                    deliver=deliver, deadline_ns=deadline, lifetime=lifetime, selection=selection)
    except BaseException as error:
        if not joining:
            try:
                if peer is not None:
                    peer.close()
            finally:
                if lifetime is not None:
                    lifetime("abort", scope)
        if not isinstance(error, Exception):
            raise
        raise ValueError("connector observation unavailable") from None
