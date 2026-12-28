"""Parser and OS refusal tests. No listener, service, live approval or writer."""
import errno
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import unittest
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import compact, digest
from vm1_membership import LIVE_MS, PROJECT, REPOSITORY, continuity
from vm1_writer_guard import REQUEST
from vm1_writer_custody import WriterCustody, _SO_PEERPIDFD, _check_approval, _peer, _phase, _pidfd, _probe
from vm1_writer_kernel import PinnedTask


class Bindings(unittest.TestCase):
    def test_kernel_process_reference_matches_private_peer(self):
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with a, b:
            try:
                received = a.getsockopt(socket.SOL_SOCKET, _SO_PEERPIDFD)
            except OSError as error:
                if error.errno == errno.ENOPROTOOPT:
                    self.skipTest("SO_PEERPIDFD unavailable, cannot qualify this kernel")
                raise
            self.addCleanup(os.close, received)
            own = os.pidfd_open(os.getpid())
            self.addCleanup(os.close, own)
            self.assertEqual(_pidfd(own, os.getpid()), _pidfd(received, os.getpid()))
            for invalid in (True, 1, os.getpid() + 1):
                with self.assertRaises(ValueError):
                    _pidfd(received, invalid)
            with self.assertRaises(ValueError):
                _pidfd(a.fileno(), os.getpid())

    def test_kernel_rejects_another_preselected_task_and_dead_pidfd(self):
        with subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", "import sys;sys.stdin.read()"],
                              stdin=subprocess.PIPE, close_fds=True) as process:
            task = PinnedTask(process.pid)
            self.addCleanup(task.close)
            try:
                a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                with a, b:
                    a.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                    with self.assertRaises(ValueError):
                        _peer(a, task)
            finally:
                process.stdin.close()
                process.wait(timeout=5)
            with self.assertRaises(ValueError):
                _pidfd(task.fd, process.pid)

    def test_disconnected_wait_observes_process_and_administrator_deaths(self):
        # Only the poll registration is exercised. There is deliberately no
        # barrier descriptor, receipt or opportunity to admit an open.
        wait = object.__new__(WriterCustody)
        wait.peer = wait.writer = None
        wait.stop, admin = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        self.addCleanup(os.close, wait.stop)
        with subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", "import sys;sys.stdin.read()"],
                              stdin=subprocess.PIPE, close_fds=True) as process:
            wait.task = PinnedTask(process.pid)
            self.addCleanup(wait.task.close)
            pending = select.poll()
            wait._register(pending)
            try:
                self.assertFalse(pending.poll(0))
            finally:
                process.stdin.close()
                process.wait(timeout=5)
                os.close(admin)
            events = dict(pending.poll(100))
            self.assertTrue(events[wait.stop] & select.POLLHUP)
            self.assertTrue(events[wait.task.fd] & select.POLLIN)

    def test_no_selector_or_duplicate_challenge_in_probe(self):
        challenge = "1" * 64
        row = dict(kind=REQUEST, challenge=challenge, sequence=1)
        self.assertEqual(_probe(compact(row), 1, set()), challenge)
        for changes in [dict(sequence=True), dict(sequence=1.0), dict(sequence=2), dict(kind="other"),
                        dict(challenge="0" * 64), dict(action="activate"), dict(pid=10), dict(expiresAt=2)]:
            with self.assertRaises(ValueError):
                _probe(compact(dict(row, **changes)), 1, set())
        with self.assertRaises(ValueError):
            _probe(compact(row), 1, {challenge})

    def test_receipt_parser_cannot_rebind_or_extend_either_clock(self):
        request = dict(challenge="b" * 64, action="prepare", purpose="attach", recipient=dict(pidfdInode=101))
        reply = dict(kind="vm1-writer-custody-review-v1", challenge=request["challenge"],
                     requestSha256=digest(compact(request)), issuedAt=101, expiresAt=150)
        def parse(variant=reply, payload=request, clock=1_000_001, limit=200):
            return _check_approval(payload, variant, 100, 102, 1, clock, limit)
        self.assertEqual(parse(), (150, 50_000_001))
        for changes in [dict(issuedAt=True), dict(expiresAt=150.0), dict(issuedAt=99), dict(issuedAt=103),
                        dict(expiresAt=102), dict(expiresAt=101 + LIVE_MS), dict(challenge="a"*64),
                        dict(allow=True), dict(kind="other"), dict(requestSha256="f"*64)]:
            with self.assertRaises(ValueError):
                parse(dict(reply, **changes), limit=100_000)
        for changes in [dict(action="activate"), dict(recipient=dict(pidfdInode=102)),
                        dict(purpose="offline-detach"), dict(challenge="c" * 64)]:
            with self.assertRaises(ValueError):
                parse(payload=dict(request, **changes))
        for changes in [dict(clock=0), dict(clock=50_000_001), dict(limit=149)]:
            with self.assertRaises(ValueError):
                parse(**changes)

    def test_phase_uses_same_membership_mapping_and_only_planned_handoff(self):
        operation, lease = str(uuid4()), str(uuid4())
        row = dict(kind="vm1-supervisor-membership-v1", workspaceId=PROJECT, repositoryId=REPOSITORY,
                   issuer="https://example.invalid", subject="usr_" + str(uuid4()), ownerId="usr_" + str(uuid4()),
                   bootId="a" * 32, sourceCommitSha="b" * 40, expectedCurrentSha="c" * 40, operationId=operation,
                   action="prepare", issuedAt=150, expiresAt=250)
        for key in ("plan", "artifact", "manifest", "previousManifest", "pins", "stage", "roles", "rehearsal"):
            row[key + "Sha256"] = "d" * 64
        scope = dict(operationId=operation, bootId=row["bootId"], writerLeaseId=lease,
                     continuitySha256=continuity(row, lease))
        def parse(action="prepare", history=None, now=200, **changes):
            candidate = dict(row, action=action)
            candidate.update(changes)
            return _phase(compact(candidate), scope, action, history or [], now)
        self.assertEqual(parse(), (150, 250))
        for action in ("activate", "revert"):
            self.assertEqual(parse(action, ["prepare"], 280, issuedAt=260, expiresAt=300), (260, 300))
            with self.assertRaises(ValueError):
                parse(action)
        for changes in [dict(issuedAt=True), dict(now=250), dict(now=149), dict(ownerId="different"),
                        dict(bootId="b" * 32), dict(operationId=str(uuid4())), dict(other=True),
                        dict(rehearsalSha256="e" * 64), dict(history=["prepare"]),
                        dict(action="revert", history=["prepare", "activate"])]:
            with self.assertRaises(ValueError):
                parse(**changes)


if __name__ == "__main__":
    unittest.main()
