"""Real Linux terminal I/O with an inert phase. No host or writer operations."""
from contextlib import contextmanager
import errno
import os
from pathlib import Path
import pty
import re
import select
import signal
import sys
import time
import unittest
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import compact, digest
from vm1_writer_terminal import TerminalWriterReview, _OPEN


def _scope():
    now = time.time_ns() // 1_000_000
    return dict(operationId=str(uuid4()), bootId="10" * 16, writerLeaseId=str(uuid4()),
                policySha256="21" * 32, supervisorSha256="32" * 32, continuitySha256="43" * 32,
                maintenanceSha256="54" * 32, action="prepare", membershipSha256="65" * 32,
                recipient={"pid": 100, "pidfdInode": 105}, issuedAt=now, expiresAt=now + 5000)


def _request(scope, **updates):
    return dict(dict(scope, kind="vm1-writer-custody-v1", bindingId=str(uuid4()),
                     purpose="attach", challenge="76" * 32), **updates)


def _child(scenario):
    fd = os.open("/dev/tty", os.O_RDWR | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC)
    review = TerminalWriterReview(_OPEN, fd)
    scope = _scope()
    stop, revoke = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        if scenario == "withdrawn":
            os.close(revoke)
            revoke = None
        review.approve(scope, interrupt=(stop,))
        request = _request(scope)
        approval = review(request)
        assert approval["requestSha256"] == digest(compact(request))
        if scenario == "handover":
            review(dict(request, purpose="offline-detach", challenge="87" * 32))
            review.finish_prepare()
            next_scope = dict(scope, action="activate", membershipSha256="98" * 32)
            review.approve(next_scope, interrupt=())
            assert review(_request(next_scope))["kind"] == "vm1-writer-custody-review-v1"
        elif scenario == "wrong-phase":
            review(dict(request, purpose="observe", action="revert", challenge="a9" * 32))
        print("PHASE_APPROVED", flush=True)
        pending = select.poll()
        review.watch(pending)
        assert pending.poll(2000)
        review(dict(request, purpose="observe", challenge="ba" * 32))
        raise AssertionError("revocation did not fence terminal review")
    except (ValueError, OSError):
        assert review.closed
        print("PHASE_REFUSED", flush=True)
    finally:
        review.invalidate()
        os.close(fd)
        os.close(stop)
        if revoke is not None:
            os.close(revoke)


@contextmanager
def _terminal(scenario):
    child, master = pty.fork()
    if child == 0:
        os.execv(sys.executable, [sys.executable, "-I", "-B", "-S", str(Path(__file__).resolve()), scenario])
    try:
        yield master
    finally:
        os.close(master)
        try:
            os.kill(child, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(child, 0)


def _output(master, pattern):
    deadline = time.monotonic() + 4
    current = b""
    while time.monotonic() < deadline:
        if select.select([master], [], [], max(0, deadline - time.monotonic()))[0]:
            try:
                current += os.read(master, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            found = re.search(pattern, current)
            if found:
                return found
    raise AssertionError(f"terminal result missing: {current!r}")


def _accept(master):
    prompt = _output(master, rb"Type (APPROVE [a-f0-9]{32}) then Enter")
    os.write(master, prompt[1] + b"\n")


class TerminalApprovalTests(unittest.TestCase):
    def test_exact_consent_then_terminal_input_ends_review(self):
        with _terminal("revoke") as master:
            _accept(master)
            _output(master, rb"PHASE_APPROVED")
            os.write(master, b"\n")
            _output(master, rb"PHASE_REFUSED")

    def test_wrong_confirmation_never_opens_review(self):
        with _terminal("revoke") as master:
            _output(master, rb"then Enter")
            os.write(master, b"yes\n")
            _output(master, rb"PHASE_REFUSED")

    def test_prepare_does_not_approve_the_next_phase(self):
        with _terminal("handover") as master:
            _accept(master)
            _accept(master)
            _output(master, rb"PHASE_APPROVED")
            os.write(master, b"\n")
            _output(master, rb"PHASE_REFUSED")

    def test_scope_cannot_be_changed_after_confirmation(self):
        with _terminal("wrong-phase") as master:
            _accept(master)
            _output(master, rb"PHASE_REFUSED")

    def test_lost_independent_control_prevents_a_prompt(self):
        with _terminal("withdrawn") as master:
            row = _output(master, rb"(Type APPROVE|PHASE_REFUSED)")
            self.assertEqual(row[1], b"PHASE_REFUSED")


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] in {"revoke", "handover", "wrong-phase", "withdrawn"}:
        _child(sys.argv[1])
    else:
        unittest.main()
