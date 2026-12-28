"""Independent, per-action decisions over real prepared receipts. No live services."""
import fcntl
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, contextmanager
from unittest.mock import patch
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import (
    API, CHANNEL, MAX_RECEIPT_BYTES, REPOSITORY, pointer_maintenance_lock,
    receipt_bytes, save_receipt, validate_checkpoint,
)
from vm1_authority import compact, digest
from vm1_exclusion import kernel_lock, retain_maintenance
from vm1_fixture import Crash, NEW, OLD
from vm1_host_test import Bound, Machine
from vm1_handover import approve_scope

A = ("start", "--", API)
W = ("start", "--", CHANNEL)
STOP_A = ("stop", "--", API)
STOP_W = ("stop", "--", CHANNEL)
RELOAD = ("daemon-reload",)


class Observed(Machine):
    def __init__(self, root):
        super().__init__(root)
        self.responds = True
        self.connected = True
        self.proofs = []

    def serving(self, source, api, channel):
        self.proofs.append((source, api, channel))
        self.hook("roundtrip" if channel else "health")
        return (api == "b"*32 and channel == ("c"*32 if self.pid1.active[CHANNEL] else "")
                and self.healthy(source) and self.responds and (not channel or self.connected))

    def owns_reader(self, source, api, channel):
        return (source == NEW and self.pid1.active[API] and api == "b"*32
                and channel == ("c"*32 if self.pid1.active[CHANNEL] else ""))


class Prepared(unittest.TestCase):
    channel = True

    def setUp(self):
        self.machine()
        self.prepare()

    def machine(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.m = m = Observed(Path(folder.name))
        self.addCleanup(m.close)
        m.pid1.active[CHANNEL] = self.channel
        self.host = Bound(m)

    def prepare(self):
        m = self.m
        self.before = self.host.prepare()
        self.assertEqual(self.before["status"], "succeeded")
        self.assertTrue(m.pid1.units_fenced())
        self.ledger = m.ledger.read_bytes()
        self.snapshot = m.state / "snapshots" / (m.op + ".sqlite")
        m.pid1.effects.clear()
        m.now += 200  # The preparer's grant has expired and cannot be reused.

    def grant(self, action, **changes):
        m = self.m
        subject = approve_scope(m.receipt(), action)
        self.assertEqual(subject["purpose"], "uc-vm1-sealed-" + action + "-v1")
        self.assertEqual(subject["repositoryId"], REPOSITORY)
        self.assertEqual(subject["receiptSha256"], digest(m.path.read_bytes()))
        decision = dict(subject, decisionId=str(uuid4()), issuedAt=m.now*1000, expiresAt=m.now*1000+60000)
        decision.update(changes)
        path = m.decisions / (decision["decisionId"] + ".json")
        path.touch(mode=0o600, exist_ok=False)
        path.write_bytes(compact(decision))
        self.decision = path
        self.approval = dict(decision, approvalId=str(uuid4()), decisionSha256=digest(path.read_bytes()),
                             kind="vm1-independent-" + action + "-v1")
        m.grant_path.write_bytes(compact(self.approval))

    def act(self, verb="activate"):
        return getattr(self.host, verb)(self.m.op, self.m.pin)["status"]

    def denied(self, action="activate"):
        m = self.m
        before = (list(m.pid1.effects), os.readlink(m.current), m.path.read_bytes())
        self.assertEqual(self.act(action), "blocked")
        self.assertEqual(before, (m.pid1.effects, os.readlink(m.current), m.path.read_bytes()))

    def verified(self, action, source):
        m = self.m
        self.assertEqual(self.act(action), "activated" if action == "activate" else "reverted")
        record = m.receipt()
        validate_checkpoint(record)
        self.assertLessEqual(len(receipt_bytes(record)), MAX_RECEIPT_BYTES)
        self.assertEqual(record[action]["phase"], "verified")
        self.assertEqual(record[action]["api"], "b"*32)
        self.assertEqual(record[action].get("channel"), "c"*32 if self.channel else None)
        self.assertEqual(os.readlink(m.current), "releases/" + source)
        self.assertEqual(m.pid1.active, {API: True, CHANNEL: self.channel})
        self.assertEqual(m.proofs[-1], (source, "b"*32, "c"*32 if self.channel else ""))
        self.assertFalse(m.pid1.units_fenced())
        self.assertEqual(m.ledger.read_bytes(), self.ledger)
        self.assertEqual(digest(self.snapshot.read_bytes()), self.before["snapshotSha256"])
        self.assertEqual({k: record[k] for k in self.before}, self.before)
        self.assertFalse((m.state / "maintenance.lock").exists())

class RetainedTests(Prepared):
    def setUp(self):
        self.machine()
        self.lock = self.m.outer / "maintenance.lock"
        # The trusted root and namespace are simulated. The kernel file,
        # descriptor, contenders, flock and two SQLite databases are real.
        self.enterContext(patch("vm1_exclusion.STATE", self.m.outer))
        self.enterContext(patch("vm1_exclusion.protected_directory"))
        self.enterContext(patch("vm1_exclusion.verify_proc"))

    def parent(self, lease):
        self.host = Bound(self.m)
        self.host.maintenance = lease
        return self.host

    def contender(self, *, busy=True):
        result = subprocess.run([sys.executable, "-I", "-B", "-S", "-c", """
import fcntl, sys
with open(sys.argv[1], "r+b") as handle:
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(2)
""", self.lock], timeout=5)
        self.assertEqual(result.returncode, 2 if busy else 0)

    def test_distinct_parents_share_one_lock_and_still_need_each_new_grant(self):
        with retain_maintenance() as lease:
            start = kernel_lock(self.lock)
            self.parent(lease)
            self.contender()
            self.prepare()
            self.contender()
            self.parent(lease)
            self.denied("activate")
            self.grant("activate")
            self.verified("activate", NEW)
            self.contender()
            self.parent(lease)
            self.denied("revert")
            self.grant("revert")
            self.verified("revert", OLD)
            self.contender()
            self.assertEqual(kernel_lock(self.lock), start)
        self.contender(busy=False)
        with self.assertRaises(ValueError):
            lease.check(self.m.outer)

    def test_interrupted_preparation_reconciles_without_reacquisition(self):
        def interrupt(effect):
            if effect == RELOAD:
                raise Crash()
        m = self.m
        with retain_maintenance() as lease:
            start = kernel_lock(self.lock)
            m.hook = interrupt
            with self.assertRaises(Crash):
                self.parent(lease).prepare()
            self.contender()
            m.hook = lambda effect: None
            restored = self.parent(lease).reconcile(m.op, m.pin)
            self.assertEqual(restored["phase"], "reader_restored")
            self.assertEqual(os.readlink(m.current), "releases/" + OLD)
            self.assertEqual(kernel_lock(self.lock), start)
            self.contender()

    @contextmanager
    def lost(self):
        with self.assertRaises(ValueError), retain_maintenance() as lease:
            yield lease
            with self.assertRaises(ValueError):
                lease.check(self.m.outer)

    def test_unlock_in_wait_is_not_repaired_by_next_action(self):
        with self.lost() as lease:
            self.parent(lease)
            self.prepare()
            self.grant("activate")
            fcntl.flock(kernel_lock(self.lock)[0], fcntl.LOCK_UN)
            self.contender(busy=False)
            self.parent(lease)
            self.denied()
            self.contender(busy=False)
        self.assertTrue(self.m.pid1.units_fenced())

    def test_unlock_during_pause_prevents_further_effects(self):
        def interrupt(effect):
            if effect == STOP_W:
                fcntl.flock(kernel_lock(self.lock)[0], fcntl.LOCK_UN)
        self.m.hook = interrupt
        with self.lost() as lease:
            self.assertEqual(self.parent(lease).prepare()["status"], "outcome_unknown")
        self.assertEqual(self.m.pid1.effects, [STOP_W])
        self.assertEqual(os.readlink(self.m.current), "releases/" + OLD)


class HandoverTests(Prepared):
    def test_unexpected_program_never_receives_authenticated_request(self):
        self.grant("activate")
        self.m.program_trusted = False
        with patch.object(self.host, "prove_api", return_value=True) as send:
            self.assertEqual(self.act(), "outcome_unknown")
        send.assert_not_called()
        self.assertEqual(self.m.pid1.effects, [RELOAD, A])
        self.assertFalse(self.m.proofs)

    def test_revert_must_identify_the_program_even_if_unhealthy(self):
        self.grant("activate")
        self.verified("activate", NEW)
        self.grant("revert")
        self.m.program_trusted = False
        self.denied("revert")
        self.assertEqual(self.m.pid1.effects, [RELOAD, A, RELOAD, W])

    def test_missing_sender_blocks_before_activation_without_disabling_reversal(self):
        self.grant("activate")
        self.m.send_health = None
        self.denied()
        self.assertTrue(self.m.pid1.units_fenced())
        self.grant("revert")
        self.verified("revert", OLD)

    def test_positive_observer_without_a_local_api_proof_cannot_release_channel(self):
        self.grant("activate")
        self.m.api_proof = False
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(self.m.pid1.effects, [RELOAD, A])
        self.assertTrue(self.m.pid1.loaded[CHANNEL])
        self.assertEqual(self.m.receipt()["activate"]["phase"], "start_api")
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(self.m.pid1.effects, [RELOAD, A])
        self.grant("revert")
        self.verified("revert", OLD)

    def test_separate_authority_and_historical_readback(self):
        self.denied()
        self.denied("revert")
        self.grant("activate")
        self.denied("revert")
        self.verified("activate", NEW)
        self.assertEqual(self.m.pid1.effects, [RELOAD, A, RELOAD, W])
        self.assertIn((NEW, "b"*32, ""), self.m.proofs)
        self.assertEqual(self.act(), "activated")
        self.assertEqual(self.m.pid1.effects.count(A), 1)
        self.denied("revert")
        self.grant("revert")
        self.verified("revert", OLD)
        self.assertEqual(self.m.pid1.effects[4:], [RELOAD, STOP_W, STOP_A, RELOAD, A, RELOAD, W])
        count = len(self.m.pid1.effects)
        self.assertEqual(self.act("revert"), "reverted")
        self.denied()
        self.assertEqual(len(self.m.pid1.effects), count)

    def activated_reversal(self):
        self.grant("activate")
        self.verified("activate", NEW)
        self.grant("revert")
        self.m.pid1.effects.clear()

    def test_uncertain_exclusion_at_first_offline_read_stays_fenced(self):
        self.activated_reversal()
        m = self.m
        with patch("vm1_ledger.OfflineLedger.acquire", side_effect=ValueError) as acquire:
            self.assertEqual(self.act("revert"), "outcome_unknown")
            acquire.assert_called_once()
        self.assertTrue(m.pid1.units_fenced())
        self.assertEqual(m.pid1.effects, [RELOAD, STOP_W, STOP_A])
        self.assertEqual(m.receipt()["revert"]["phase"], "stop_api")
        self.assertEqual(os.readlink(m.current), "releases/" + NEW)
        self.assertEqual(m.ledger.read_bytes(), self.ledger)
        before = m.path.read_bytes()
        self.assertEqual(self.act("revert"), "outcome_unknown")
        self.assertEqual(self.host.observe_handover(m.op, m.pin)["status"], "outcome_unknown")
        self.assertEqual(m.path.read_bytes(), before)
        self.assertEqual(m.pid1.effects, [RELOAD, STOP_W, STOP_A])

    def test_missing_return_protection_denies_even_a_claimed_stop(self):
        from contextlib import nullcontext
        self.activated_reversal()
        with patch.object(self.m.pid1, "protect_reversal", return_value=nullcontext()):
            self.assertEqual(self.act("revert"), "outcome_unknown")
        self.assertEqual(self.m.receipt()["revert"]["phase"], "stop_channel")
        self.assertFalse(self.m.pid1.effects)
        self.assertTrue(all(self.m.pid1.active.values()))

    def test_uncertainty_between_stops_cannot_restart_channel(self):
        self.activated_reversal()
        m = self.m
        original = m.owns_reader

        def census(source, api, channel):
            if not m.pid1.active[CHANNEL]:
                raise ValueError("occupant changed")
            return original(source, api, channel)

        m.owns_reader = census
        self.assertEqual(self.act("revert"), "outcome_unknown")
        self.assertEqual(m.pid1.effects, [RELOAD, STOP_W])
        self.assertEqual(m.pid1.active, {API: True, CHANNEL: False})
        self.assertTrue(all(m.pid1.loaded.values()))
        self.assertTrue(all(m.pid1._disk(name) for name in (API, CHANNEL)))
        self.assertEqual(m.receipt()["revert"]["phase"], "stop_api")
        self.assertEqual(os.readlink(m.current), "releases/" + NEW)
        with self.assertRaises(ValueError):
            m.pid1._pair()

    def test_revoked_during_reload_neither_stops_nor_replays(self):
        self.activated_reversal()
        m = self.m
        def hook(effect):
            if effect == RELOAD:
                m.grant_path.unlink()
        m.hook = hook
        self.assertEqual(self.act("revert"), "outcome_unknown")
        self.assertEqual(m.receipt()["revert"]["phase"], "stop_channel")
        self.assertEqual(m.pid1.effects, [RELOAD])
        self.assertTrue(all(m.pid1.active.values()) and all(m.pid1.loaded.values()))
        self.assertEqual(self.act("revert"), "outcome_unknown")
        self.assertEqual(m.pid1.effects, [RELOAD])
        with self.assertRaises(ValueError):
            m.pid1._pair()

    def test_reversal_never_adopts_an_existing_fence_on_a_live_unit(self):
        self.activated_reversal()
        m = self.m
        path = m.pid1.path(CHANNEL)
        path.write_bytes(m.pid1._bytes(CHANNEL))
        path.chmod(0o644)
        m.pid1.loaded[CHANNEL] = True
        self.denied("revert")
        self.assertTrue(all(m.pid1.active.values()))
        self.assertTrue(m.pid1._disk(CHANNEL))

    def test_revert_directly_from_successful_preparation(self):
        self.grant("revert")
        self.verified("revert", OLD)
        self.assertEqual(self.m.pid1.effects, [RELOAD, A, RELOAD, W])
        self.assertNotIn("activate", self.m.receipt())

    def test_no_ambiguous_approval_fields_or_cross_scope(self):
        for change in (dict(ownerId="usr_"+str(uuid4())), dict(repositoryId="other"),
                       dict(issuedAt=True), dict(expiresAt=self.m.now*1000+1800001),
                       dict(previousManifestSha256="d"*64), dict(ledgerSha256="e"*64),
                       dict(purpose="uc-worker-reservation"), dict(allow=True),
                       dict(receiptSha256="f"*64), dict(boot="9"*32)):
            with self.subTest(change=change):
                self.grant("activate", **change)
                self.denied()
        self.grant("activate")
        self.m.grant_path.write_bytes(compact(dict(self.approval, approvalId=self.m.op)))
        self.denied()

    def test_prepare_and_wrong_boot_never_authorize(self):
        self.grant("activate")
        self.m.pid1.boot = "7"*32
        self.denied()
        self.m.pid1.boot = "a"*32
        self.m.now += 61
        self.denied()

    def test_unknown_control_or_missing_consumption_is_not_proof(self):
        self.grant("activate")
        with patch.dict(self.m.controls, dict(otherWriters="unknown")):
            self.denied()
        (self.m.state / "consumed" / self.m.op).unlink()
        self.denied()

    def test_lease_contends_with_original_lock(self):
        self.grant("activate")
        with pointer_maintenance_lock(self.m.outer):
            self.assertEqual(self.act(), "busy")
        self.assertFalse(self.m.pid1.effects)

    def test_snapshot_or_release_drift_stays_fenced(self):
        m = self.m
        self.grant("activate")
        saved = self.snapshot.read_bytes()
        self.snapshot.write_bytes(b"changed")
        self.denied()
        self.snapshot.write_bytes(saved)
        entry = m.runtime / "releases" / NEW / "manifest.json"
        entry.write_bytes(entry.read_bytes()+b"\n")
        self.denied()
        self.assertTrue(m.pid1.units_fenced())

    def test_api_unhealthy_keeps_channel_fenced_until_independent_reversal(self):
        m = self.m
        self.grant("activate")
        m.responds = False
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(m.pid1.effects, [RELOAD, A])
        self.assertTrue(m.pid1.loaded[CHANNEL] and m.pid1.path(CHANNEL).exists())
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(m.pid1.effects.count(A), 1)
        self.grant("revert")
        m.responds = True
        self.verified("revert", OLD)

    def test_wrong_channel_acknowledgement_does_not_prove_success(self):
        self.grant("activate")
        self.m.connected = False
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(self.m.pid1.effects.count(W), 1)
        self.m.connected = True
        self.assertEqual(self.host.observe_handover(self.m.op, self.m.pin)["status"], "activated")
        self.assertEqual(self.m.pid1.effects.count(W), 1)

    def test_lost_ack_before_api_start_cannot_be_replayed(self):
        self.grant("activate")
        def crash(effect):
            if effect == A:
                raise Crash()
        self.m.hook = crash
        with self.assertRaises(Crash):
            self.act()
        self.m.hook = lambda _: None
        self.assertEqual(self.m.receipt()["activate"]["phase"], "start_api")
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(self.host.observe_handover(self.m.op, self.m.pin)["status"], "outcome_unknown")
        self.assertEqual(self.m.pid1.effects, [RELOAD, A])

    def test_revocation_after_api_proof_keeps_the_channel_stopped(self):
        self.grant("activate")
        def revoke(event):
            if event == "health":
                self.m.grant_path.unlink(missing_ok=True)
        self.m.hook = revoke
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertTrue(self.m.pid1.loaded[CHANNEL])
        self.assertEqual(self.m.pid1.effects, [RELOAD, A])

    def test_rollback_lost_after_api_health_keeps_channel_fenced(self):
        self.grant("activate")
        def revoke(event):
            if event == "health":
                self.m.compatible = False
        self.m.hook = revoke
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(self.m.pid1.effects, [RELOAD, A])
        self.assertTrue(self.m.pid1.loaded[CHANNEL] and self.m.pid1.path(CHANNEL).exists())

    def test_rollback_tree_changed_during_channel_read_cannot_certify_activation(self):
        self.grant("activate")
        def damage(event):
            if event == "roundtrip":
                (self.m.runtime / "releases" / OLD / "manifest.json").chmod(0o600)
        self.m.hook = damage
        self.assertEqual(self.act(), "outcome_unknown")
        self.assertEqual(self.host.observe_handover(self.m.op, self.m.pin)["status"], "outcome_unknown")
        self.assertEqual(self.m.receipt()["activate"]["phase"], "start_channel")
        self.assertEqual(self.m.pid1.effects.count(W), 1)

    def test_no_reversion_over_a_later_write_or_incompatible_reader(self):
        m = self.m
        self.grant("activate")
        self.verified("activate", NEW)
        self.grant("revert")
        m.compatible = False
        self.denied("revert")
        m.compatible = True
        with closing(sqlite3.connect(m.ledger)) as db:
            db.execute("UPDATE schema_migrations SET applied_at='after-activation'")
            db.commit()
        self.denied("revert")
        self.assertTrue(all(m.pid1.active.values()))
        self.assertEqual(os.readlink(m.current), "releases/" + NEW)
        m.close()
        with closing(sqlite3.connect(m.ledger)) as db:
            self.assertEqual(db.execute("SELECT DISTINCT applied_at FROM schema_migrations").fetchall(),
                             [("after-activation",)])

    def test_replayed_approval_even_after_receipt_archival_is_rejected(self):
        self.grant("activate")
        self.verified("activate", NEW)
        m = self.m
        m.path.rename(m.state / "retained-incident")
        save_receipt(m.path, self.before)
        m.pid1.active = {API: False, CHANNEL: False}
        m.close()
        m.pid1.lease = lambda *args: True
        m.pid1.fence_units()
        self.denied()

    def test_foreign_claim_or_extra_evidence_denied(self):
        self.grant("activate")
        self.verified("activate", NEW)
        row = self.m.receipt()
        for change in (dict(approvalId=self.m.op), dict(api="0"*32), dict(channel=""),
                       dict(phase="invented"), dict(skip=True)):
            with patch.dict(row["activate"], change), self.assertRaises(ValueError):
                validate_checkpoint(row)

    def test_terminal_read_requires_its_original_consumption_markers(self):
        self.grant("activate")
        self.verified("activate", NEW)
        (self.m.state / "consumed" / self.approval["approvalId"]).unlink()
        self.denied()

    def test_observation_cannot_hide_tree_drift(self):
        m = self.m
        self.grant("activate")
        self.verified("activate", NEW)
        self.grant("revert")
        calls = []
        def change(event):
            if event == "roundtrip":
                calls.append(event)
                if len(calls) == 2:
                    (m.runtime / "releases" / OLD / "manifest.json").write_bytes(b"{}")
        m.hook = change
        self.assertEqual(self.act("revert"), "outcome_unknown")
        self.assertEqual(len(calls), 2)
        self.assertNotEqual(m.receipt()["revert"]["phase"], "verified")

    def test_drop_before_switch_does_not_authorize_another_attempt(self):
        self.grant("revert")
        m = self.m
        original = os.replace
        def drop(a, b):
            if b == m.current:
                raise Crash()
            return original(a, b)
        with patch.object(os, "replace", side_effect=drop), self.assertRaises(Crash):
            self.act("revert")
        self.assertEqual(m.receipt()["revert"]["phase"], "switch")
        self.assertEqual(self.act("revert"), "outcome_unknown")
        self.assertEqual(os.readlink(m.current), "releases/" + NEW)
        self.assertTrue(m.pid1.units_fenced())
        self.assertFalse(m.pid1.effects)

    def test_no_other_prepare_while_handover_is_uncertain(self):
        self.grant("activate")
        self.m.connected = False
        self.assertEqual(self.act(), "outcome_unknown")
        m = self.m
        previous = m.path.read_bytes()
        m.plan["operationId"] = str(uuid4())
        m.plan["expiresAtUnixSeconds"] = m.now+240
        old, effects = m.path, list(m.pid1.effects)
        m.approve()
        self.assertEqual(Bound(m).prepare()["status"], "blocked")
        self.assertFalse(m.path.exists())
        self.assertEqual(old.read_bytes(), previous)
        self.assertEqual(m.pid1.effects, effects)

    def test_claim_loss_after_channel_start_is_read_back_without_a_second_start(self):
        self.grant("activate")
        m = self.m
        def drop(event):
            if event == "roundtrip":
                raise Crash()
        m.hook = drop
        with self.assertRaises(Crash):
            self.act()
        self.assertEqual(m.receipt()["activate"]["phase"], "start_channel")
        m.hook = lambda event: None
        effects = list(m.pid1.effects)
        self.assertEqual(Bound(m).observe_handover(m.op, m.pin)["status"], "activated")
        self.assertEqual(effects, m.pid1.effects)
        self.assertEqual(effects.count(W), 1)


class WithoutChannel(Prepared):
    channel = False

    def test_no_channel_is_started_across_either_handover(self):
        self.grant("activate")
        self.verified("activate", NEW)
        self.grant("revert")
        self.verified("revert", OLD)
        self.assertNotIn(W, self.m.pid1.effects)
        self.assertNotIn(STOP_W, self.m.pid1.effects)


if __name__ == "__main__":
    unittest.main()
