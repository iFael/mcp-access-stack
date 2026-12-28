"""First host session with real directory watches, lock, on-disk receipts and markers."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import save_receipt
import vm1_first_update_test as fixture
from vm1_first_update_test import HEAD, TestSession, TEMPLATE, prepared, preparing, uid
from vm1_handover import resolve, Handover
from vm1_first_host_session import first_host_session
from vm1_first_barrier import ReceiptBoundary
from vm1_first_state_test import locked_machine
from vm1_preparer_bundle import SUPERVISOR
from vm1_provision import LEGACY_RELEASE


@contextmanager
def machine(case, session):
    action = case.action
    case.auth = session.authority
    if action == "prepare":
        plan, binding = case.auth.resolve()
    else:
        record = case.history["record"]
        binding = record["authority"]
        plan = {k: record[k] for k in ("operationId", "sourceCommitSha", "expectedCurrentSha",
                                      "artifactSha256", "expiresAtUnixSeconds", "pauseChannel") if k in record}
    with locked_machine(case, action, plan, binding):
        host, c = case.host, case.c
        host.observer = SimpleNamespace(membership=session.membership)
        c.record = deepcopy(case.history["record"]) or dict(plan, planSha256=binding["planSha256"], authority=binding)
        case.bridge = ReceiptBoundary(session, case.attest)
        case.bridge.attach(host)
        yield case


@contextmanager
def live(action):
    trial = fixture.FirstAttempt()
    with trial.ready(action) as case:
        def start(scope):
            case.session = TestSession(case, scope)
            return case.session
        with first_host_session(approval_id=case.approval,
                decision_id=case.intent.decision_id, lease_id=case.intent.lease_id,
                supervisor=case.intent.supervisor_sha256, handover=case.intent.handover, authority=case.auth,
                owner_session=start, witness=lambda review: trial.publish(case, review), workflow=TEMPLATE.read_bytes(),
                sources=case.w.sources, roles=case.w.roles, boot=case.w.boot, stage=case.w.stage,
                github_read=case.github, github_get_commit_checks=case.obs.check) as session:
            with machine(case, session):
                yield case


def write(case, record):
    c, barrier = case.c, case.bridge
    prior = None if barrier.mode == "empty" else c.record
    barrier.before(prior, record)
    save_receipt(c.path, record)
    when = case.w.now * 1_000_000
    os.utime(c.path, ns=(when, when))
    barrier.after(record)
    c.record = deepcopy(record)
    barrier.check()


def switch(case, sha):
    current = case.c.current
    after = current.parent / "temp"
    after.symlink_to("releases/" + sha)
    after.replace(current)


def claim(case):
    c, barrier = case.c, case.bridge
    if case.action == "prepare":
        write(case, next(preparing(case, prepared(case))))
        barrier.before_markers()
        c.consume()
    else:
        tx = Handover(c, case.action)
        tx.grant = resolve(case.auth, c.record, case.action)
        barrier.before_markers()
        # This fixture isolates the observation of receipts and IDs. It does not run services.
        with patch.object(Handover, "guard", return_value=None):
            tx.reserve()
        case.tx = tx
    barrier.after_markers()
    barrier.check()


def play(case):
    c, barrier = case.c, case.bridge
    claim(case)
    if case.action == "prepare":
        terminal = prepared(case)
        for r in list(preparing(case, terminal))[1:]:
            write(case, r)
        write(case, dict(terminal, phase="installing", status="running"))
        barrier.effect()
        switch(case, HEAD)
        barrier.effect()
        write(case, terminal)
    else:
        steps = ["release_api", "start_api", "release_channel", "start_channel", "verified"]
        if case.action == "revert":
            steps = ["stop_channel", "stop_api", "fence", "switch", *steps]
        for step in steps:
            row = dict(case.tx.grant, phase=step)
            if step in ("release_channel", "start_channel", "verified"):
                row["api"] = "a"*32
            if step == "verified":
                row["channel"] = "b"*32
            write(case, dict(c.record, **{case.action: row}))
            if step == "switch":
                barrier.effect()
                switch(case, LEGACY_RELEASE[0])
                barrier.effect()
    return barrier.finish()


class BarrierProof(unittest.TestCase):
    def test_phases(self):
        self.assertNotIn("vm1_first_barrier", SUPERVISOR)
        for action, count in (("prepare", 3), ("activate", 5), ("revert", 7)):
            with self.subTest(action=action), live(action) as case:
                result = play(case)
                self.assertIs(result["authorizes"], False)
                self.assertEqual(result["action"], action)
                self.assertEqual(len(list((case.host.state / "consumed").iterdir())), count)
                self.assertEqual(case.bridge.mode, "complete")
                self.assertEqual(len(set(case.calls)), len(case.calls))
                self.assertEqual(len(case.requests), 1)
                self.assertGreater(len(case.session.probes), 0)
                self.assertGreater(len(case.events), 10)

    @contextmanager
    def stopped(self, action, *, reserve=True):
        # A setup error must fail the test, even though an interrupted
        # first_host_session also fails its closing check.
        exercised = False
        with self.assertRaises(ValueError), live(action) as case:
            if reserve:
                claim(case)
            yield case
            self.assertEqual(case.bridge.mode, "closed")
            with self.assertRaises(ValueError):
                case.bridge.check()
            exercised = True
        self.assertTrue(exercised)

    def test_stops(self):
        for action in ("prepare", "activate", "revert"):
            for loss in ("approval", "lease", "file", "pointer", "retired", "duplicate", "terminal",
                         "marker", "boot", "connection", "provider", "session"):
                with self.subTest(action=action, loss=loss), self.stopped(action) as case:
                    c, b = case.c, case.bridge
                    if loss == "approval":
                        case.targets[-1].unlink()
                    if loss == "lease":
                        case.w.policy["writerLeaseId"] = uid()
                    if loss == "file":
                        save_receipt(c.path, c.record)
                    if loss == "pointer":
                        switch(case, HEAD if action == "prepare" else LEGACY_RELEASE[0])
                    if loss == "retired":
                        c.lease = lambda _: False
                    if loss == "marker":
                        (case.host.state / "consumed" / case.approval).unlink()
                    if loss == "boot":
                        case.history["bootId"] = uid()
                    if loss == "connection":
                        case.session.rewrite = lambda r: {}
                    if loss == "provider":
                        case.run["runAttempt"] = 2
                    if loss == "session":
                        b.session.invalidate()
                    with self.assertRaises(ValueError):
                        if loss == "duplicate":
                            b.before_markers()
                        elif loss == "terminal":
                            b.finish()
                        else:
                            b.effect()

    def test_caught_nested_or_foreign_check_terminates_the_outer_observation(self):
        for failure in ("nested", "thread", "interrupted"):
            with self.subTest(failure=failure), self.stopped("prepare") as case:
                attempted = []

                def interrupt(_):
                    attempted.append(True)
                    if failure == "interrupted":
                        raise KeyboardInterrupt
                    if failure == "thread":
                        with ThreadPoolExecutor(max_workers=1) as pool, self.assertRaises(ValueError):
                            pool.submit(case.bridge.check).result(timeout=2)
                    else:
                        with self.assertRaises(ValueError):
                            case.bridge.check()

                case.mutate = interrupt
                with self.assertRaises(KeyboardInterrupt if failure == "interrupted" else ValueError):
                    case.bridge.effect()
                self.assertTrue(attempted)

    def test_claim_loss_blocks_the_next_receipt_before_it_is_written(self):
        for loss in ("marker", "parent", "pointer", "host", "boot", "roles"):
            with self.subTest(loss=loss), self.stopped("prepare") as case:
                c, b = case.c, case.bridge
                candidate = list(preparing(case, prepared(case)))[1]
                if loss == "marker":
                    c.consumed()[0].unlink()
                if loss == "parent":
                    c.host.observer.membership = object()
                if loss == "pointer":
                    switch(case, HEAD)
                if loss == "host":
                    c.host._bound = None
                if loss == "boot":
                    case.history["bootId"] = uid()
                if loss == "roles":
                    case.host.roles["release_uid"] += 1
                prior = c.path.read_bytes()
                with self.assertRaises(ValueError):
                    b.before(c.record, candidate)
                self.assertEqual(prior, c.path.read_bytes())

    def test_rejects_unusable_next_record_before_persistence(self):
        for action in ("prepare", "activate", "revert"):
            for loss in ("wrong_binding", "skip", "recovery", "different_predecessor"):
                with self.subTest(action=action, loss=loss), self.stopped(action) as case:
                    c, b = case.c, case.bridge
                    if action == "prepare":
                        r = list(preparing(case, prepared(case)))[1]
                        if loss == "skip":
                            r = prepared(case)
                    else:
                        step = "stop_channel" if action == "revert" else "release_api"
                        r = dict(c.record, **{action: dict(case.tx.grant,
                                 phase="verified" if loss == "skip" else step)})
                    r = deepcopy(r)
                    if loss == "wrong_binding":
                        r["authority"]["decisionId"] = uid()
                    if loss == "different_predecessor":
                        r["sourceCommitSha"] = "d"*40
                    if loss == "recovery":
                        r["apiRestoreClaim"] = "f"*32
                    prior = c.path.read_bytes()
                    with self.assertRaises(ValueError):
                        b.before(c.record, r)
                    self.assertEqual(c.path.read_bytes(), prior)

    def test_no_unclaimed_or_out_of_order_effect(self):
        for mode in ("empty", "partial", "pair", "before", "tampered"):
            with self.subTest(mode=mode), self.stopped("prepare", reserve=False) as case:
                c, b = case.c, case.bridge
                r = next(preparing(case, prepared(case)))
                if mode == "empty":
                    with self.assertRaises(ValueError):
                        b.effect()
                elif mode == "tampered":
                    b.before(None, r)
                    with self.assertRaises(ValueError):
                        b.after(dict(r, pauseChannel=False))
                else:
                    write(case, r)
                    if mode == "before":
                        with self.assertRaises(ValueError):
                            b.effect()
                    else:
                        b.before_markers()
                        if mode == "partial":
                            (case.host.state / "consumed").mkdir(mode=0o700)
                            c.consumed()[0].touch(mode=0o600)
                        with self.assertRaises(ValueError):
                            b.after_markers()


if __name__ == "__main__":
    unittest.main()
