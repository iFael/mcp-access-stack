"""Interrupt the fixed data-only verifier in the isolated first-update trial.

Import only. No service or command registration. Losing a source is final.
An interrupted scratch directory requires independent inspection.
"""
from dataclasses import replace
import fcntl
import os
import select
import signal
import stat
import subprocess
import time

from maintenance_with_sealed_slot import pointer_intent, receipt_bytes
from vm1_authority import Authority, require
from vm1_coordinator import Coordinator
from vm1_first_channel import LocalOwnerStream
from vm1_first_files import interruption_fd
from vm1_first_session import OwnerSession
from vm1_first_update import UNAVAILABLE, _Phase
from vm1_host import LinuxHost
from vm1_membership import LIVE_MS
from vm1_stage import StageProof


# Executed after dropping groups and identities. Check the parent after
# arming the kernel signal so that losing it during exec cannot orphan work.
# The one-shot alarm survives the second exec. Never renew this window.
_BOOT = """
import ctypes, os, signal, sys, time
if not os.getuid() or not os.getgid():
    sys.exit(1)
if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != int(sys.argv[1]):
    sys.exit(1)
signal.signal(signal.SIGALRM, signal.SIG_DFL)
signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
left = int(sys.argv[2]) - time.monotonic_ns()
if left <= 0:
    sys.exit(1)
signal.setitimer(signal.ITIMER_REAL, left / 1_000_000_000)
os.execv(sys.executable, [sys.executable, "-I", "-B", "-S", sys.argv[3]])
"""


def _pump(child, handle, data, events, deadline):
    # Do not pass a single byte until every stop source is armed. Poll all
    # descriptors together. A withdrawal wins even over simultaneous exit.
    incoming = child.stdin.fileno()
    os.set_blocking(incoming, False)
    events.register(incoming, select.POLLOUT)
    events.register(handle, select.POLLIN)
    pending = memoryview(data)
    while True:
        left = deadline - time.monotonic_ns()
        require(left > 0)
        ready = events.poll((left + 999_999) // 1_000_000)
        require(ready and time.monotonic_ns() < deadline)
        if ready == [(handle, select.POLLIN)]:
            require(not pending)
            break
        require(pending and ready == [(incoming, select.POLLOUT)])
        n = os.write(incoming, pending[:select.PIPE_BUF])
        require(n > 0)
        pending = pending[n:]
        if not pending:
            events.unregister(incoming)
            child.stdin.close()
    events.unregister(handle)
    require(not events.poll(0) and child.wait(timeout=1) == 0)
    # The pinned program has no descendants. A short proof or a retained
    # pipe must fail rather than block the supervisor.
    for stream in (child.stdout, child.stderr):
        os.set_blocking(stream.fileno(), False)
    proof = child.stdout.read(65)
    require(proof is not None and len(proof) == 64 and child.stdout.read(1) == b""
            and child.stderr.read(1) == b"" and not events.poll(0) and time.monotonic_ns() < deadline)
    return subprocess.CompletedProcess(child.args, 0, proof, b"")


def _armed(stops):
    events = select.poll()
    require(stops and len(set(stops)) == len(stops))
    for fd in stops:
        require(type(fd) is int and fd > 2 and not os.get_inheritable(fd))
        events.register(fd, select.POLLIN | select.POLLRDHUP)
    require(not events.poll(0))
    return events


def _run(stage, data, stops, deadline):
    stage.protect()
    events = _armed(stops)
    require(time.monotonic_ns() < deadline)
    argv = ("/usr/bin/python3", "-I", "-B", "-S", "-c", _BOOT, str(os.getpid()), str(deadline),
            str(stage.program))
    with subprocess.Popen(argv, user=stage.uid, group=stage.gid, extra_groups=(), close_fds=True,
                          cwd=stage.scratch, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          start_new_session=True, umask=0o077) as child:
        handle = None
        try:
            handle = os.pidfd_open(child.pid)
            return _pump(child, handle, data, events, deadline)
        finally:
            try:
                if child.returncode is None:
                    if handle is None:
                        child.kill()
                    else:
                        try:
                            signal.pidfd_send_signal(handle, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    child.wait(timeout=2)
            finally:
                if handle is not None:
                    os.close(handle)


class _Trial(StageProof):
    def __init__(self, host, phase, withdrawal):
        window = phase._window
        _, _, roles, stage = phase._host
        require(type(host) is LinuxHost and type(host.authority) is Authority
                and replace(host.authority, read=window.authority.read) == window.authority
                and host.artifacts == LinuxHost.artifacts and host.roles == roles and host.stage_hash == stage
                and host._request == ("prepare",) and type(host._bound) is Coordinator and host._bound.host is host)
        super().__init__(host.artifacts, roles["stage_uid"], roles["stage_gid"], stage, host._stage_guard)
        self.phase, self.host, self.coordinator = phase, host, host._bound
        self.claim = receipt_bytes(self.coordinator.record)
        session = window.session
        require(type(session) is OwnerSession and session.waited
                and type(session.channel) is LocalOwnerStream and session.binding is not None)
        require(type(withdrawal) is int and withdrawal > 2 and stat.S_ISFIFO(os.fstat(withdrawal).st_mode)
                and fcntl.fcntl(withdrawal, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY)
        self.stops = (session.channel.peer.fileno(), session.channel.handle,
                      interruption_fd(window.authority), withdrawal)

    def boundary(self):
        window = self.phase._window
        require(self.host._bound is self.coordinator and receipt_bytes(self.coordinator.record) == self.claim)
        _armed(self.stops)
        self.phase.check_claimed(self.coordinator.record)
        require(window.action == "prepare" and window.stage_ready and not self.phase._closed
                and self.host._bound is self.coordinator and receipt_bytes(self.coordinator.record) == self.claim)
        _armed(self.stops)

    def launch(self, data):
        # Use the most conservative limit across the fresh owner, policy
        # and approval. A slow probe consumes its own budget. Do not renew.
        start = time.monotonic_ns()
        self.boundary()
        window = self.phase._window
        until = min(window.exclusion_until, window.until, window.session.binding[1])
        remaining = min(LIVE_MS, until - window._now())
        require(remaining > 0)
        deadline = min(start + remaining * 1_000_000, window.exclusion_deadline_ns)
        require(time.monotonic_ns() < deadline)
        result = _run(self, data, self.stops, deadline)
        require(window._now() < until)
        self.boundary()
        return result


def qualify_disposable(phase, host, *, withdrawal):
    """One lab qualification using the trusted parent's original stage guard.

    The independent lease holder must retain the sole writer of the
    withdrawal pipe. It is only a stop source, never evidence of exclusion.
    Nothing here writes the receipt or permits the next host operation.
    """
    require(type(phase) is _Phase)
    window = phase._window
    try:
        require(not phase._stage_used and not phase._closed and window.action == "prepare")
        phase._stage_used = True
        trial = _Trial(host, phase, withdrawal)
        trial.boundary()
        intent = pointer_intent(window.plan, window.row["planSha256"])
        result = trial.qualify_stage(intent, window.row["manifestSha256"])
        trial.boundary()
        return result
    except BaseException as error:
        phase._closed = True
        if window.session is not None:
            window.session.invalidate()
        if not isinstance(error, Exception):
            raise
        raise ValueError(UNAVAILABLE) from None
