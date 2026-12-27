"""Kernel-level interruption in a disposable, unprivileged subprocess."""
from contextlib import contextmanager
import os
from pathlib import Path
import select
import socket
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import vm1_first_stage as trial
import vm1_stage_test as verification
import vm1_first_update_test as first


class StageInterruption(unittest.TestCase):
    def setUp(self):
        self.assertTrue(os.getuid() and os.getgid())
        self.base = verification.StageTests()
        self.addCleanup(self.base.doCleanups)
        self.base.setUp()
        self.read, self.write = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        self.addCleanup(os.close, self.read)
        self.addCleanup(os.close, self.write)
        self.child = None

    def run_lab(self, interrupt=None, *, budget=4, pause=False):
        # Same isolated interpreter and program as the real lab, under the
        # test account. Never request a privilege or change groups in CI.
        real = subprocess.Popen
        def launch(argv, **keywords):
            self.assertEqual(keywords.pop("user"), os.getuid())
            self.assertEqual(keywords.pop("group"), os.getgid())
            self.assertEqual(keywords.pop("extra_groups"), ())
            self.child = p = real([sys.executable, *argv[1:]], **keywords)
            if pause:
                p.send_signal(signal.SIGSTOP)
                self.assertEqual(os.waitid(os.P_PID, p.pid, os.WSTOPPED).si_code, os.CLD_STOPPED)
            if interrupt:
                interrupt()
            return p
        proof = self.base.stage
        def exercise(data):
            deadline = time.monotonic_ns() + int(budget*10**9)
            return trial._run(proof, data, (self.read,), deadline)
        with patch.object(proof, "launch", side_effect=exercise), patch.object(trial.subprocess, "Popen", launch):
            return self.base.invoke()

    def test_same_program_archive_and_cleanup(self):
        self.assertEqual(self.run_lab()["status"], "passed")
        self.assertEqual(self.child.returncode, 0)
        self.assertEqual(self.base.checks, 2)
        self.assertFalse(list(self.base.scratch.iterdir()))

    def test_signal_after_launch_reaps_stopped_job_before_completion(self):
        start = time.monotonic()
        with self.assertRaises(ValueError):
            self.run_lab(lambda: os.write(self.write, b"x"), pause=True)
        self.assertLess(time.monotonic()-start, 2)
        self.assertEqual(self.child.returncode, -signal.SIGKILL)
        self.assertEqual(self.base.checks, 1)

    def test_no_launch_after_early_revocation(self):
        os.write(self.write, b"x")
        with self.assertRaises(ValueError):
            self.run_lab()
        self.assertIsNone(self.child)

    def test_no_second_chance_on_timeout(self):
        with self.assertRaises(ValueError):
            self.run_lab(budget=.18, pause=True)
        self.assertEqual(self.child.returncode, -signal.SIGKILL)


_PEER = """
import json, os, socket, sys, uuid
address, start, current = sys.argv[1:]
peer = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
peer.settimeout(8)
peer.connect(address)
identifier = str(uuid.uuid4())
for packet in peer.makefile("rb"):
    p = json.loads(packet)
    p.update(kind="vm1-first-session-check-v2", observationId=identifier,
             issuedAt=int(start if p["sequence"] == 1 else current),
             sessionExpiresAt=int(current)+60000, active=True, authorizes=False)
    peer.sendall(json.dumps(p, separators=(",", ":")).encode() + bytes([10]))
"""


class FirstStageWindow(unittest.TestCase):
    @contextmanager
    def window(self, *, advance=True):
        attempted = first.FirstAttempt()
        with attempted.ready() as c, tempfile.TemporaryDirectory() as tmp:
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            address = str(Path(tmp) / "trial")
            with server:
                server.bind(address)
                server.settimeout(5)
                server.listen()
                read_fd, write_fd = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
                self.addCleanup(os.close, read_fd)
                self.addCleanup(os.close, write_fd)
                with subprocess.Popen((sys.executable, "-I", "-B", "-S", "-c", _PEER,
                                       address, str(c.w.now), str(c.approved_at))) as remote:
                    with server.accept()[0] as peer:
                        def start(scope):
                            return trial.LocalOwnerStream(scope, peer, pid=remote.pid,
                                                          uid=os.getuid(), gid=os.getgid())
                        with attempted.begin(c, owner_session=start) as phase:
                            c.history.update(consumed=frozenset((c.op, c.intent.decision_id, c.approval)),
                                             operationIds=(c.op,), recordedAt=c.w.now)
                            for item in first.preparing(c, first.prepared(c)):
                                c.history["record"] = item
                                phase.check_claimed(item)
                                if not advance or "sealedInvocationId" in item:
                                    break
                            host = trial.LinuxHost(c.auth, None, c.w.roles, c.w.stage, None)
                            host._bound = object.__new__(trial.Coordinator)
                            host._bound.host, host._bound.record, host._request = host, item, ("prepare",)
                            def exercise():
                                return trial.qualify_disposable(phase, host, withdrawal=read_fd)
                            yield c, phase, exercise, remote, write_fd, peer, host
                    self.assertEqual(remote.wait(timeout=4), 0)

    def test_live_scope_and_shortest_deadline(self):
        events = []
        def confirm(stage, intent, manifest):
            self.assertEqual(intent["operationId"], case.op)
            self.assertEqual(manifest, case.w.record["manifestSha256"])
            with patch.object(trial, "_run", return_value="verified") as launch:
                start = time.monotonic_ns()
                result = stage.launch(b"trial")
                _, _, stops, deadline = launch.call_args.args
                self.assertEqual(len(set(stops)), 4)
                self.assertLessEqual(deadline-start, 5_050_000_000)
                events.append(result)
                return result
        with self.window() as (case, phase, run, *_), patch.object(trial._Trial, "qualify_stage", confirm):
            self.assertEqual(run(), "verified")
            self.assertFalse(phase.report()["authorizes"])
        self.assertEqual(events, ["verified"])

    def test_ignores_ineligible_authority_or_changed_claim(self):
        checked = []
        def swap(stage, *_):
            host._bound.record["status"] = "failed"
            return stage.launch(b"trial")
        for cause in ("roles", "hash", "scope", "receipt"):
            with self.subTest(cause=cause), self.assertRaises(ValueError), self.window() as args:
                c, phase, run, *_, host = args
                if cause == "roles":
                    host.roles["stage_uid"] += 1
                elif cause == "hash":
                    host.stage_hash = "a"*64
                elif cause == "scope":
                    host._request = ("activate", c.op, c.w.record["planSha256"])
                with patch.object(trial._Trial, "qualify_stage", swap), patch.object(trial, "_run") as execute:
                    with self.assertRaisesRegex(ValueError, trial.UNAVAILABLE):
                        run()
                    execute.assert_not_called()
                self.assertTrue(phase._closed and phase._window.session.closed)
                checked.append(cause)
        self.assertEqual(len(checked), 4)

    def test_no_launch_before_cleanup_or_on_reuse(self):
        checked = []
        for early in (True, False):
            with self.subTest(early=early), self.assertRaises(ValueError), self.window(advance=not early) as args:
                case, phase, run, *_ = args
                with patch.object(trial._Trial, "qualify_stage", return_value="verified") as restricted:
                    if not early:
                        self.assertEqual(run(), "verified")
                    with self.assertRaisesRegex(ValueError, trial.UNAVAILABLE):
                        run()
                    self.assertEqual(restricted.call_count, int(not early))
                    self.assertTrue(phase._closed and phase._window.session.closed)
                    checked.append(early)
        self.assertEqual(checked, [True, False])

    def test_death_disconnect_approval_replacement_and_policy_loss_end_the_trial(self):
        checked = []
        for cause in ("peer", "disconnect", "admin", "withdraw"):
            with self.subTest(cause=cause), self.assertRaises(ValueError), self.window() as args:
                case, phase, run, remote, writer, peer, _ = args
                seen = []
                def interrupt(stage, *_):
                    # Exercise the real stop descriptors after the pre-check.
                    def observe(proof, data, stops, deadline):
                        ready = select.poll()
                        for fd in stops:
                            ready.register(fd, select.POLLIN | select.POLLRDHUP)
                        self.assertFalse(ready.poll(0))
                        if cause == "peer":
                            remote.kill()
                            self.assertEqual(remote.wait(timeout=2), -signal.SIGKILL)
                        elif cause == "disconnect":
                            peer.shutdown(socket.SHUT_RDWR)
                        elif cause == "admin":
                            active = case.targets[-1]
                            saved = active.read_bytes()
                            active.unlink()
                            active.write_bytes(saved)
                            active.chmod(0o600)
                        else:
                            os.write(writer, b"x")
                        seen.extend(fd for fd, _ in ready.poll(250))
                        self.assertIn(stops[("disconnect", "peer", "admin", "withdraw").index(cause)], seen)
                        return "stale"
                    with patch.object(trial, "_run", side_effect=observe):
                        return stage.launch(b"trial")
                with patch.object(trial._Trial, "qualify_stage", interrupt):
                    with self.assertRaisesRegex(ValueError, trial.UNAVAILABLE):
                        run()
                self.assertTrue(seen)
                self.assertTrue(phase._closed and phase._window.session.closed)
                with self.assertRaisesRegex(ValueError, trial.UNAVAILABLE):
                    run()
                checked.append(cause)
        self.assertEqual(len(checked), 4)


if __name__ == "__main__":
    unittest.main()
