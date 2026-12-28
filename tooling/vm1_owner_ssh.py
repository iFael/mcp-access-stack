"""Disabled handoff from a trusted SSH session to the independent supervisor.

The supervisor authenticates and pins the existing SSH session independently.
Only the session's preselected, unprivileged output command can receive
the anonymous read end. Neither this transport nor SSH can issue a decision.
"""
from array import array
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import select
import socket
import stat
import time

from maintenance_with_sealed_slot import TTL_MS, DIGEST, matches
from sealed_admin_transport import CREDENTIALS
from vm1_authority import compact, document, protected_directory, require
from vm1_connector_peer import SO_PEERPIDFD
from vm1_membership import LIVE_MS
from vm1_owner_recipient import supervised_recipient
from vm1_package import plain_access


def _pin(handle, pid):
    require(type(handle) is int and handle > 2 and not os.get_inheritable(handle)
            and type(pid) is int and pid > 1 and pid != os.getpid())
    with open(f"/proc/self/fdinfo/{handle}", "rb") as f:
        require([r for r in f if r.startswith(b"Pid:")] == [f"Pid:\t{pid}\n".encode()])
    require(not select.select([handle], [], [], 0)[0])


def _lineage(session, sessionfd, child, childfd):
    _pin(sessionfd, session)
    _pin(childfd, child)
    with open(f"/proc/{child}/status", "rb") as f:
        require([r for r in f if r.startswith(b"PPid:")] == [f"PPid:\t{session}\n".encode()])
    _pin(sessionfd, session)
    _pin(childfd, child)
    return True


def _private(name, owner, uid, gid):
    require(type(name) is str)
    path = Path(name)
    require(path.is_absolute() and path.resolve(strict=True) == path)
    if owner == 0:
        protected_directory(path.parent)
    plain_access(path.parent)
    plain_access(path)
    require("system.posix_acl_default" not in os.listxattr(path.parent, follow_symlinks=False))
    folder, endpoint = path.parent.lstat(), path.lstat()
    require(stat.S_ISDIR(folder.st_mode) and stat.S_ISSOCK(endpoint.st_mode)
            and owner == folder.st_uid == endpoint.st_uid and endpoint.st_nlink == 1)
    access = stat.S_IMODE(folder.st_mode), stat.S_IMODE(endpoint.st_mode)
    if owner == uid:
        require(access == (0o700, 0o600))
    else:
        require(folder.st_gid == endpoint.st_gid == gid and access == (0o750, 0o620))


def _peer(status):
    require(type(status) is socket.socket and status.family == socket.AF_UNIX
            and status.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
            and not status.get_inheritable())
    return CREDENTIALS.unpack(status.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size))


def _expect(watch, fd, deadline):
    wait = deadline - time.monotonic_ns()
    require(wait > 0 and watch.poll((wait + 999_999) // 1_000_000) == [(fd, select.POLLIN)]
            and time.monotonic_ns() < deadline)


@contextmanager
def ssh_recipient(scope, *, listener, session, sessionfd, child, childfd, uid, gid, selection=False):
    """Consume the supervisor's existing, protected, single-use Unix listener."""
    deadline = time.monotonic_ns() + LIVE_MS * 1_000_000
    _lineage(session, sessionfd, child, childfd)
    watch = select.poll()
    watch.register(sessionfd, select.POLLIN)
    watch.register(childfd, select.POLLIN)
    with listener:
        require(listener.family == socket.AF_UNIX and not listener.getblocking()
                and not listener.get_inheritable() and listener.getsockname()
                and listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET)
        _private(listener.getsockname(), os.geteuid(), uid, gid)
        watch.register(listener, select.POLLIN)
        _expect(watch, listener.fileno(), deadline)
        watch.unregister(listener)
        status, _ = listener.accept()
    with status:
        status.setblocking(False)
        status.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        watch.register(status, select.POLLIN | select.POLLRDHUP)
        require(uid > 0 and gid > 0 and _peer(status) == (child, uid, gid))
        other = status.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD)
        try:
            _pin(other, child)
            require(os.path.samestat(os.fstat(childfd), os.fstat(other))
                    and _lineage(session, sessionfd, child, childfd) and not watch.poll(0))
        finally:
            os.close(other)
        metadata = compact({k: scope[k] for k in ("operationId", "action", "mainSha", "expiresAt")})
        raw, out = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        with os.fdopen(out, "wb", buffering=0) as writer:
            try:
                require(socket.send_fds(status, [metadata], [raw]) == len(metadata))
            finally:
                os.close(raw)
            _expect(watch, status.fileno(), deadline)
            require(_lineage(session, sessionfd, child, childfd))
            with supervised_recipient(scope, writer=writer, status=status, pid=child,
                                      uid=uid, gid=gid, pidfd=childfd, sessionfd=sessionfd, selection=selection) as (connect, live):
                if selection:
                    def attach(pending):
                        _pin(sessionfd, session)
                        connect(pending)
                        live()
                    yield attach, live
                    return
                def rendezvous(join):
                    _pin(sessionfd, session)
                    channel = connect(join)
                    live()
                    return channel
                yield rendezvous, live


def relay_ssh_output(status, *, owner, uid, gid, selection=False):
    """Run only in the fixed, authenticated SSH command. No shell or stdin."""
    with status:
        parent = os.getppid()
        require(parent > 1 and os.getuid() > 0 and os.getgid() > 0 and not os.isatty(1))
        require(os.geteuid() == os.getuid() and os.getegid() == os.getgid())
        if stat.S_ISSOCK(os.fstat(1).st_mode):
            with socket.socket(fileno=os.dup(1)) as output:
                require(output.family == socket.AF_UNIX and output.type == socket.SOCK_STREAM
                        and output.getpeername() in ("", b"") and output.getsockname() in ("", b"")
                        and CREDENTIALS.unpack(output.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                                                CREDENTIALS.size))[0] == parent)
                output.shutdown(socket.SHUT_RD)
        else:
            require(stat.S_ISFIFO(os.fstat(1).st_mode) and os.readlink("/proc/self/fd/1").startswith("pipe:["))
        pid, user, group = _peer(status)
        _private(status.getpeername(), uid, os.getuid(), os.getgid())
        require((user, group) == (uid, gid) and pid != parent)
        parentfd = os.pidfd_open(parent)
        try:
            hostfd = status.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD)
            try:
                _pin(parentfd, parent)
                _pin(hostfd, pid)
                require(os.getppid() == parent)
                _relay(status, owner, parentfd, hostfd, selection)
            finally:
                os.close(hostfd)
        finally:
            os.close(parentfd)


def _relay(status, owner, parentfd, hostfd, selection=False):
    watch = select.poll()
    for fd in (hostfd, parentfd, status):
        watch.register(fd, select.POLLIN | select.POLLRDHUP)
    watch.register(1, 0)
    status.setblocking(False)
    os.set_blocking(1, False)
    deadline = time.monotonic_ns() + LIVE_MS * 1_000_000
    _expect(watch, status.fileno(), deadline)
    # Some Python versions ignore the flags argument of recv_fds(). Require
    # kernel close-on-exec at receipt, not a later change to the descriptor.
    data, control, flags, _ = status.recvmsg(192, socket.CMSG_LEN(array("i").itemsize), socket.MSG_CMSG_CLOEXEC)
    fds = [fd for level, name, value in control if (level, name) == (socket.SOL_SOCKET, socket.SCM_RIGHTS)
           for fd in array("i", value)]
    try:
        require(flags == socket.MSG_CMSG_CLOEXEC and len(control) == len(fds) == 1)
        raw, = fds
        require(not os.get_inheritable(raw))
        info = os.fstat(raw)
        require(raw > 2 and stat.S_ISFIFO(info.st_mode) and not os.get_blocking(raw)
                and fcntl.fcntl(raw, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
                and os.readlink(f"/proc/self/fd/{raw}") == f"pipe:[{info.st_ino}]")
        target = document(data)
        require(tuple(target) == ("operationId", "action", "mainSha", "expiresAt"))
        expiry = target.pop("expiresAt")
        require(type(expiry) is int)
        budget = expiry - time.time_ns() // 1_000_000
        require(0 < budget <= TTL_MS)
        limit = time.monotonic_ns() + budget * 1_000_000
        watch.register(raw, select.POLLIN)
        require(not watch.poll(0))
        bound = compact(dict(kind="vm1-selector-v1" if selection else "vm1-recipient-v1", ownerId=owner, **target, pipe=[info.st_dev, info.st_ino]))
        require(status.send(bound) == len(bound))
        _expect(watch, raw, min(deadline, limit))
        record = os.read(raw, 393)
        prefix = b'["first-v2.' + ".".join(target.values()).encode("ascii") + b"."
        if selection:
            values = json.loads(record.decode("ascii"))
            require(type(values) is list and len(values) == 6)
            pin = values[4]
            require(matches(DIGEST, pin) and pin != "0"*64)
            prefix = compact(["vm1-seen-v1", *target.values(), pin, expiry]) + b"\n"
            require(record == prefix)
        require(0 < len(record) <= 392 and record.endswith(b"\n") and all(32 <= n <= 126 for n in record[:-1])
                and record.startswith(prefix) and not watch.poll(0))
        require(time.time_ns() // 1_000_000 < expiry and time.monotonic_ns() < limit
                and os.write(1, record) == len(record))
        # Either endpoint lost, withdrawal, extra data or expiry closes stdout.
        watch.poll(max(0, (limit - time.monotonic_ns()) // 1_000_000))
    finally:
        for fd in fds:
            os.close(fd)
