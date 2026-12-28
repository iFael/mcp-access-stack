"""Independent consent on a controlling terminal for one VM1 writer lease."""
from contextlib import contextmanager
import os
import secrets
import select
import stat
import termios
import threading
import time

from vm1_authority import compact, digest, require
from vm1_membership import LIVE_MS
from vm1_writer_kernel import boottime


_OPEN = object()
_SCOPE = ("operationId", "bootId", "writerLeaseId", "policySha256", "supervisorSha256",
          "continuitySha256", "maintenanceSha256", "action", "membershipSha256",
          "recipient", "issuedAt", "expiresAt")
_PROMPT_MS = 30_000


def _tty_stamp(fd):
    info = os.fstat(fd)
    mode = termios.tcgetattr(fd)
    require(fd > 2 and stat.S_ISCHR(info.st_mode) and not os.get_inheritable(fd)
            and not os.get_blocking(fd) and os.tcgetpgrp(fd) == os.getpgrp()
            and bool(mode[3] & termios.ICANON))
    return info.st_dev, info.st_ino, info.st_rdev, mode


class TerminalWriterReview:
    """A typed approval for each preselected phase, with continuous withdrawal.

    Only the trusted administrator opens the terminal. The guardian supplies
    the selected task and membership before accepting any supervisor traffic.
    Any terminal input outside a prompt, or terminal loss, ends the lease.
    """
    def __init__(self, factory, fd):
        require(factory is _OPEN)
        self.fd, self.stamp = fd, _tty_stamp(fd)
        self.owner = os.getpid(), threading.current_thread()
        self.approval = self.binding = None
        self.detached = False
        self.closed = False

    def _check(self):
        require(not self.closed and self.owner == (os.getpid(), threading.current_thread())
                and self.stamp == _tty_stamp(self.fd))

    def watch(self, pending):
        self._check()
        pending.register(self.fd, select.POLLIN)

    def _quiet(self):
        pending = select.poll()
        self.watch(pending)
        require(not pending.poll(0))

    def approve(self, scope, *, interrupt):
        try:
            self._quiet()
            require(self.approval is None and self.binding is None and not self.detached
                    and type(scope) is dict and set(scope) == set(_SCOPE))
            raw = compact({key: scope[key] for key in _SCOPE})
            require(len(raw) <= 2048)
            challenge = secrets.token_hex(16)
            command = ("APPROVE " + challenge + "\n").encode("ascii")
            pending = select.poll()
            self.watch(pending)
            for fd in interrupt:
                require(fd != self.fd)
                pending.register(fd, select.POLLIN)
            start = time.time_ns() // 1_000_000
            deadline = min(scope["expiresAt"], start + _PROMPT_MS)
            started = boottime()
            require(start < deadline and not pending.poll(0))
            message = (b"\nVM1 phase awaiting independent approval\n" + raw
                       + b"\nType " + command.rstrip(b"\n") + b" then Enter. "
                         b"After approval, press Enter or disconnect to revoke.\n")
            require(os.write(self.fd, message) == len(message))
            require(pending.poll(deadline - start) == [(self.fd, select.POLLIN)])
            require(os.read(self.fd, 128) == command)
            now, ended = time.time_ns() // 1_000_000, boottime()
            require(start <= now < deadline and 0 <= ended - started < (deadline - start) * 1_000_000)
            self._quiet()
            require(not pending.poll(0))
            self.approval = raw
        except BaseException:
            self.invalidate()
            raise

    def __call__(self, request):
        try:
            self._quiet()
            require(self.approval is not None and self.approval == compact({key: request[key] for key in _SCOPE})
                    and request["kind"] == "vm1-writer-custody-v1" and not self.detached)
            purpose, binding = request["purpose"], request["bindingId"]
            if self.binding is None:
                require(purpose == "attach")
                self.binding = binding
            else:
                require(self.binding == binding and purpose in ("observe", "offline-detach"))
            if purpose == "offline-detach":
                require(request["action"] == "prepare")
                self.detached = True
            now = time.time_ns() // 1_000_000
            require(request["issuedAt"] <= now < request["expiresAt"])
            reply = dict(kind="vm1-writer-custody-review-v1", challenge=request["challenge"],
                         requestSha256=digest(compact(request)), issuedAt=now,
                         expiresAt=min(now + LIVE_MS // 2, request["expiresAt"]))
            self._quiet()
            return reply
        except BaseException:
            self.invalidate()
            raise

    def finish_prepare(self):
        self._quiet()
        require(self.detached and self.binding is not None)
        self.approval = self.binding = None
        self.detached = False

    def invalidate(self):
        self.approval = self.binding = None
        self.closed = True


@contextmanager
def open_terminal_review():
    """Open only from the independent root operator's foreground SSH session."""
    require(os.getresuid() == os.getresgid() == (0, 0, 0))
    fd = os.open("/dev/tty", os.O_RDWR | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        review = TerminalWriterReview(_OPEN, fd)
        try:
            yield review
        finally:
            review.invalidate()
    finally:
        os.close(fd)
