"""Synthetic host composition. No Linux service, socket, cloud, network or credential."""
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
import sys
import unittest

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import vm1_first_update_test as fixture
from vm1_first_files import watch_for
from vm1_first_host_session import FirstHostSession, first_host_session
from vm1_first_update import _Phase, UNAVAILABLE, open_attempt
from vm1_membership import Membership
from vm1_parent import LinuxObserver
from vm1_readback import Readback


class Factory(unittest.TestCase):
    @contextmanager
    def setup_case(self, action="prepare"):
        harness = fixture.FirstAttempt()
        with harness.ready(action) as c:
            def start(scope):
                c.session = fixture.TestSession(c, scope)
                return c.session

            c.admin_reads = 0
            def absent():
                c.admin_reads += 1
                raise ValueError("no Worker session")

            c.w.sources = replace(c.w.sources, administrator=absent)
            c.args = dict(approval_id=c.approval, decision_id=c.intent.decision_id,
                          lease_id=c.intent.lease_id, owner_session=start,
                          supervisor=c.intent.supervisor_sha256, handover=c.intent.handover,
                          authority=c.auth, witness=lambda review: harness.publish(c, review),
                          workflow=fixture.TEMPLATE.read_bytes(), sources=c.w.sources, roles=c.w.roles,
                          boot=c.w.boot, stage=c.w.stage, github_read=c.github,
                          github_get_commit_checks=c.obs.check)
            yield c
            self.assertEqual(c.admin_reads, 0)

    def observer(self, c, s):
        def forbidden(*args, **kwargs):
            raise AssertionError("readback unavailable")
        observer = LinuxObserver(s.authority, c.w.sources, Readback(forbidden, forbidden))
        self.assertIs(type(observer.membership), Membership)
        # Only the trusted lab host composes this first-use observer.
        observer.membership = s.membership
        def locked(root, *, pin):
            self.assertEqual((root, pin), ("synthetic", c.pin))
        request = ("prepare",) if c.action == "prepare" else (c.action, c.op, c.w.record["planSha256"])
        observer.host = SimpleNamespace(observer=observer, authority=s.authority, roles=c.w.roles,
            stage_hash=c.w.stage, boot_id=lambda: c.w.boot, _request=request, _bound=None,
            maintenance=SimpleNamespace(check=locked),lock_root="synthetic")
        return observer

    def bind(self, c, s):
        observer = self.observer(c, s)
        self.assertEqual(observer._live(), c.w.controls)
        host = observer.host
        fields = s.authority.resolve()[1] if c.action == "prepare" else c.history["record"]["authority"]
        host._bound = SimpleNamespace(host=host, binding=fields, intent=object(), lease=lambda intent: True)
        host._units = SimpleNamespace(scope=(c.op, c.w.record["planSha256"], c.w.boot))
        self.assertEqual(observer._live(), c.w.controls)
        return observer

    def claimed(self, c, s):
        phase = s.observe(snapshot=c.snapshot)
        # Existing synthetic receipt sequence; the real phase checks each boundary.
        with patch.object(c, "auth", s.authority), patch.object(c, "review", return_value=phase):
            _, record = fixture.claim(c)
        s.check_claimed(record)
        return phase, record

    def test_first_host_before_snapshot_then_same_phase_in_all_three_actions(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.setup_case(action) as c:
                with first_host_session(**c.args) as s:
                    self.assertIs(type(s), FirstHostSession)
                    self.assertIs(s.original, c.auth)
                    self.assertIsNot(s.original, s.authority)
                    self.assertEqual(replace(s.authority, read=s.original.read), s.original)
                    self.assertIs(s.authority, s.membership.authority)
                    self.assertIsInstance(s.membership, Membership)
                    watch_for(s.authority)()
                    self.assertIsNone(s.check())
                    observer = self.bind(c, s)
                    self.assertEqual(c.events, [])
                    phase, record = self.claimed(c, s)
                    self.assertIs(type(phase), _Phase)
                    self.assertIs(phase._window.authority, s.authority)
                    self.assertIs(phase._window.session.channel, c.session)
                    self.assertFalse(phase.report()["authorizes"])
                    self.assertEqual(observer._live(), c.w.controls)
                    self.assertEqual(len(c.requests), 1)
                    self.assertEqual(s.membership.lease, c.intent.lease_id)
                    self.assertFalse(c.session.closed)
                    self.assertGreater(len(c.session.probes), 2)
                self.assertTrue(c.session.closed)
                for call in (s.check, lambda: s.check_claimed(record), lambda: phase.check_claimed(record),
                             lambda: watch_for(s.authority), observer._live):
                    with self.assertRaises(ValueError):
                        call()

    def test_original_open_attempt_still_yields_only_the_once_observer(self):
        with self.setup_case() as c, open_attempt(**c.args) as observe:
            self.assertTrue(callable(observe))
            self.assertFalse(hasattr(observe, "authority"))
            self.assertIs(type(observe(snapshot=c.snapshot)), _Phase)

    def test_preliminary_checks_never_replace_locked_snapshot(self):
        for premature in ("exit", "receipt", "repeat", "no-snapshot"):
            with self.subTest(reason=premature), self.setup_case() as c:
                with self.assertRaises(ValueError), first_host_session(**c.args) as s:
                    self.bind(c, s)
                    if premature == "receipt":
                        with self.assertRaises(ValueError):
                            s.check_claimed({})
                    elif premature == "repeat":
                        s.observe(snapshot=c.snapshot)
                        with self.assertRaises(ValueError):
                            s.observe(snapshot=c.snapshot)
                    elif premature == "no-snapshot":
                        with self.assertRaises(ValueError):
                            s.observe(snapshot=lambda **kwargs: {})
                self.assertTrue(c.session.closed)

    def test_wrong_lease_without_coordinator_and_worker_overlap(self):
        for field in ("lease", "worker"):
            with self.subTest(field=field), self.setup_case() as c:
                if field == "lease":
                    c.w.policy["writerLeaseId"] = fixture.uid()
                else:
                    c.w.controls["workerReservation"] = "planned"
                with self.assertRaises(ValueError), first_host_session(**c.args):
                    self.fail("unexpected host access")
                self.assertTrue(c.session.closed)

    def test_revocation_cannot_resume_before_or_after_snapshot_or_after_claim(self):
        for point in ("preliminary", "observed", "claimed"):
            for loss in ("document", "owner", "lease", "worker", "role", "logout", "rebind", "expire", "close"):
                with self.subTest(point=point, loss=loss), self.setup_case() as c:
                    with self.assertRaises(ValueError), first_host_session(**c.args) as s:
                        observer = self.bind(c, s)
                        if point == "observed":
                            s.observe(snapshot=c.snapshot)
                        elif point == "claimed":
                            self.claimed(c, s)
                        if loss == "document":
                            p = c.targets[0]
                            p.chmod(0o400)
                            p.chmod(0o600)
                        elif loss == "owner":
                            c.w.user["id"] = "usr_" + fixture.uid()
                        elif loss == "lease":
                            c.w.policy["writerLeaseId"] = fixture.uid()
                        elif loss == "worker":
                            c.w.controls["workerReservation"] = "planned"
                        elif loss == "role":
                            c.w.repo["role"] = "reader"
                        elif loss == "logout":
                            c.session.rewrite = lambda reply: dict(reply, active=False)
                        elif loss == "rebind":
                            s.membership.authority = replace(s.authority)
                        elif loss == "expire":
                            c.w.now += 200_000
                        elif loss == "close":
                            s.invalidate()
                        with self.assertRaisesRegex(ValueError, UNAVAILABLE):
                            s.check()
                        c.w.user["id"] = c.w.owner
                        c.w.repo["role"] = "owner"
                        c.w.policy["writerLeaseId"] = c.intent.lease_id
                        c.w.controls["workerReservation"] = "absent"
                        s.membership.authority = s.authority
                        c.session.rewrite = lambda reply: reply
                        with self.assertRaises(ValueError):
                            observer._live()
                    self.assertTrue(c.session.closed)

    def test_stop_on_exit_even_after_an_earlier_good_read(self):
        for loss in ("files", "lease", "session", "close"):
            with self.subTest(loss=loss), self.setup_case() as c:
                with self.assertRaises(ValueError), first_host_session(**c.args) as s:
                    s.observe(snapshot=c.snapshot)
                    s.check()
                    if loss == "files":
                        c.targets[1].chmod(0o400)
                    if loss == "lease":
                        c.w.controls["otherWriters"] = "allowed"
                    if loss == "session":
                        c.session.rewrite = lambda reply: dict(reply, observationId=fixture.uid())
                    if loss == "close":
                        def unavailable():
                            c.session.closed = True
                            raise RuntimeError("private")
                        c.session.close = unavailable
                self.assertTrue(c.session.closed)

    def test_owner_disappears_between_live_observations(self):
        with self.setup_case() as c, self.assertRaises(ValueError), first_host_session(**c.args) as s:
            self.bind(c,s)
            def update(event):
                if event == "policy":
                    c.session.rewrite = lambda reply: dict(reply, active=False)
            c.w.update = update
            with self.assertRaises(ValueError):
                s.check()
            self.assertIsNone(s.membership.exclusion_until)

    def test_no_transfer_to_another_thread_or_reentrancy(self):
        for change in ("thread", "recursive"):
            with self.subTest(loss=change), self.setup_case() as c, self.assertRaises(ValueError), first_host_session(**c.args) as s:
                if change == "thread":
                    with ThreadPoolExecutor(max_workers=1) as pool, self.assertRaises(ValueError):
                        pool.submit(s.check).result(timeout=2)
                else:
                    def nested(**args):
                        with self.assertRaises(ValueError):
                            s.check()
                        return c.snapshot(**args)
                    with self.assertRaises(ValueError):
                        s.observe(snapshot=nested)
                with self.assertRaises(ValueError):
                    s.check()

    def test_no_private_transport_text(self):
        with self.setup_case() as c, self.assertRaises(ValueError), first_host_session(**c.args) as s:
            def faulty(reply):
                raise RuntimeError("private")
            c.session.rewrite = faulty
            with self.assertRaisesRegex(ValueError, "^"+UNAVAILABLE+"$"):
                s.check()


if __name__ == "__main__":
    unittest.main()
