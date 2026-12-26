"""Exercise the parent with a real stage, receipts, kernel locks and simulated PID 1."""
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import API, CHANNEL, pointer_maintenance_lock, save_receipt
from sealed_admin_observer import SHOW
from sealed_pid1 import UNIT
from sealed_slot import fingerprint
from vm1_authority import digest
from vm1_coordinator import prepare, reconcile
from vm1_fixture import Host, NEW, OLD, REPO, Crash
from vm1_host import LinuxHost
from vm1_ledger import OfflineLedger, preflight_ledger
from vm1_preparer_bundle import build_stage
from vm1_reader_units_test import Dummy
from vm1_stage_test import Lab


class Machine(Host):
    def __init__(self, root):
        super().__init__(root)
        self.outer = self.state
        self.outer.chmod(0o750)
        with pointer_maintenance_lock(self.outer):
            pass
        self.state = self.outer / "sealed"
        self.state.mkdir(mode=0o700)
        self.path = self.state / (self.op + ".json")
        self.legacy = self.outer / "20000000-0000-4000-8000-000000000001.json"
        self.history = dict(operationId=self.legacy.stem, planSha256="1"*64,
                            expectedCurrentSha="0"*40, sourceCommitSha=OLD,
                            artifactSha256="a"*64, snapshotSha256="b"*64,
                            pauseChannel=True, channelWasActive=True, expiresAtUnixSeconds=1700000000,
                            status="succeeded", phase="prepared")
        save_receipt(self.legacy, self.history)
        units = root / "units"
        units.mkdir()
        for name in (API, CHANNEL):
            shutil.copyfile(REPO / "deploy/linux" / name, units / name)
            (units / name).chmod(0o644)
        self.pid1 = Dummy(units)
        self.pid1.active = {API: True, CHANNEL: True}
        self.pid1.hook = self.move
        self.endpoint.group = 45008
        self.roles.update(stage_uid=45006, stage_gid=45007, controller_gid=self.endpoint.group)
        self.program = root / "stage.pyz"
        self.program.write_bytes(build_stage(REPO, NEW))
        self.program.chmod(0o444)
        self.scratch = root / "scratch"
        self.scratch.mkdir(mode=0o700)
        self.trusted = True
        self.program_trusted = True
        self.api_proof = True

    def move(self):
        effect = self.pid1.effects[-1]
        if effect == ("stop", "--", API):
            self.close()
        self.hook(effect)

    def healthy(self, source):
        self.services = {name: "active" if on else "inactive" for name, on in self.pid1.active.items()}
        return super().healthy(source)

    def isolated(self, owner, roles):
        return (self.trusted and owner == self.owner and roles == self.roles and super().isolated())

    def send_health(self, connection, challenge):
        raise AssertionError("the simulated reader must not use a real connection")


class Bound(LinuxHost):
    def __init__(self, machine):
        self.m = machine
        self.outer, self.runtime = machine.outer, machine.runtime
        self.slot, self.artifacts, self.pins = machine.slot, machine.artifacts, machine.pins
        super().__init__(machine.authority, machine.endpoint, machine.roles,
                         digest(machine.program.read_bytes()), machine)

    def _platform(self):
        return os.getegid()

    def boot_id(self):
        return self.m.pid1.boot

    def _readers(self, operation, plan, boot):
        reader = self.m.pid1
        reader.scope = operation, plan, boot
        reader.lease = self._permit
        return reader

    def _stage(self):
        stage = Lab(self.artifacts, os.geteuid(), os.getegid(), self.stage_hash, self._stage_guard)
        stage.program = self.m.program
        stage.scratch = self.m.scratch
        return stage

    def _system(self, *args):
        return self.m.system(*args)

    def prove_api(self, pid, invocation, current):
        current()
        return self.m.healthy(NEW) and self.m.api_proof and (pid, invocation) == ("155", "b"*32)

    def _check_node(self):
        # This fixture has only an inert executable witness.
        pass

    def _attest(self, source, rows, check):
        # PID 1 and Node are simulated in this suite.
        return self.m.program_trusted and check()


class BindingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.m = m = Machine(Path(folder.name))
        self.addCleanup(m.close)
        self.parent = Bound(m)
        self.lock = m.outer / "maintenance.lock"

    def test_full_prepare_preserves_original_history_and_requires_separate_activation(self):
        m = self.m
        image = [(p, fingerprint(p.lstat()), p.read_bytes()) for p in (self.lock, m.legacy)]
        result = self.parent.prepare()
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result, m.receipt())
        self.assertEqual(result["phase"], "prepared")
        self.assertEqual(os.readlink(m.current), "releases/" + NEW)
        self.assertEqual(m.events, ["start", "stop"])
        self.assertFalse(any(m.scratch.iterdir()))
        self.assertEqual(m.pid1.effects, [("stop", "--", CHANNEL), ("stop", "--", API), ("daemon-reload",)])
        self.assertTrue(m.pid1.units_fenced())
        self.assertFalse((m.state / "maintenance.lock").exists())
        with pointer_maintenance_lock(m.outer):
            self.assertEqual(self.parent.reconcile(m.op, m.pin)["status"], "busy")
        self.assertEqual(self.parent.prepare(), result)
        self.assertEqual(self.parent.reconcile(m.op, m.pin), result)
        self.assertEqual(len(m.pid1.effects), 3)
        self.assertEqual(image, [(p, fingerprint(p.lstat()), p.read_bytes()) for p, _, _ in image])
        for fn in (self.parent.stop_api, self.parent.unfence_units, self.parent.start_previous_api,
                   lambda: self.parent.system("start", "--", UNIT), lambda: self.parent.system(*SHOW)):
            with self.assertRaises(ValueError):
                fn()

    def no_action(self):
        self.assertEqual(self.parent.prepare()["status"], "blocked")
        self.assertEqual(self.m.events, [])
        self.assertEqual(self.m.pid1.effects, [])
        self.assertFalse(self.m.path.exists())

    def test_wrong_program_blocks_before_health_or_verification(self):
        self.m.program_trusted = False
        with patch.object(self.m, "healthy", return_value=True) as read:
            self.assertEqual(self.parent.prepare()["status"], "blocked")
        read.assert_not_called()
        self.assertFalse(self.m.events or self.m.pid1.effects)

    def test_missing_sender_blocks_before_maintenance(self):
        with patch.object(self.m, "send_health", None):
            result = self.parent.prepare()
        self.assertEqual((result["status"], result["phase"]), ("blocked", "reserved"))
        self.assertEqual(self.m.receipt(), result)
        self.assertEqual(self.parent.prepare(), result)
        self.assertEqual(self.m.events, [])
        self.assertEqual(self.m.pid1.effects, [])

    def test_no_unlocked_entry_or_manufactured_lock(self):
        self.assertEqual(prepare(self.parent)["status"], "blocked")
        self.assertEqual(reconcile(self.parent, self.m.op, self.m.pin)["status"], "outcome_unknown")
        self.lock.unlink()
        self.no_action()
        self.assertFalse(self.lock.exists())

    def test_lock_contention(self):
        with pointer_maintenance_lock(self.m.outer):
            self.assertEqual(self.parent.prepare()["status"], "busy")
        self.assertFalse(self.m.path.exists())

    def test_private_state_is_not_an_alternate_legacy_root(self):
        self.m.state.chmod(0o750)
        self.no_action()
        self.m.state.rmdir()
        self.no_action()
        self.m.state.symlink_to(self.m.outer, target_is_directory=True)
        self.no_action()

    def test_nonterminal_legacy_or_wrong_identity_refuses_before_reservation(self):
        m = self.m
        for change in (dict(status="running", phase="installing"), dict(operationId=m.op),
                       dict(expiresAtUnixSeconds=5000000000), dict(unknown="field")):
            save_receipt(m.legacy, dict(m.history, **change))
            self.no_action()

    def test_legacy_ids_cannot_be_spent_again(self):
        m = self.m
        m.legacy.unlink()
        for key in ("decisionId", "approvalId", "operationId"):
            identity = m.grant[key]
            path = m.outer / (identity + ".json")
            save_receipt(path, dict(m.history, operationId=identity))
            self.assertNotEqual(self.parent.prepare()["status"], "succeeded")
            self.assertFalse(m.path.exists())
            path.unlink()
        self.assertEqual(m.events, [])

    def test_unattested_or_shared_stage_identity_is_refused(self):
        m = self.m
        m.trusted = False
        self.no_action()
        m.trusted = True
        for field, other in (("stage_uid", "read_uid"), ("stage_gid", "controller_gid")):
            with patch.dict(m.roles, {field: m.roles[other]}):
                self.parent = Bound(m)
                self.no_action()

    def test_legacy_admin_group_is_not_for_the_controller_producer_or_stage(self):
        m = self.m
        for change in (dict(controller_gid=os.getegid()), dict(stage_gid=os.getegid()),
                       dict(producer_gids=[os.getegid()])):
            with patch.dict(m.roles, change), patch.object(m.endpoint, "group", m.roles["controller_gid"]):
                self.parent = Bound(m)
                self.no_action()

    def test_real_binding_cannot_be_enabled_by_the_packet_or_lab_observer(self):
        m = self.m
        self.parent = LinuxHost(m.authority, m.endpoint, m.roles, "a"*64, m)
        self.no_action()

    def test_online_probe_without_a_live_wal_must_not_create_sidecars(self):
        m = self.m
        before = sorted(m.root.glob("orchestrator.sqlite*"))
        self.assertEqual(before, [m.ledger])
        with self.assertRaises(ValueError):
            preflight_ledger(m.ledger)
        self.assertEqual(before, sorted(m.root.glob("orchestrator.sqlite*")))

    def test_sidecar_symlinks_or_shared_files_cannot_authorize_a_read(self):
        m = self.m
        shm = m.ledger.with_name(m.ledger.name+"-shm")
        wal = m.ledger.with_name(m.ledger.name+"-wal")
        shm.touch(mode=0o600)
        wal.symlink_to(shm)
        with patch.object(sqlite3, "connect") as connect, self.assertRaises(ValueError):
            preflight_ledger(m.ledger)
        connect.assert_not_called()
        wal.unlink()
        os.link(shm, wal)
        with patch.object(sqlite3, "connect") as connect, self.assertRaises(ValueError):
            preflight_ledger(m.ledger)
        connect.assert_not_called()

    def test_offline_acquisition_refuses_to_follow_an_aliased_ledger_parent(self):
        m = self.m
        alias = m.root / "other"
        alias.symlink_to(m.ledger.parent, target_is_directory=True)
        offline = OfflineLedger(alias / m.ledger.name)
        self.addCleanup(offline.close)
        with self.assertRaises(ValueError):
            offline.acquire()
        self.assertIsNone(offline.fd)

    def test_api_restart_between_admission_and_pause_does_not_stop_any_reader(self):
        m = self.m
        def restart(event):
            if event == "stop":
                def change(row):
                    if row["Id"] == API and row["ActiveState"] == "active":
                        row.update(MainPID="245", InvocationID="9"*32)
                m.pid1.change = change
        m.hook = restart
        self.assertEqual(self.parent.prepare()["status"], "blocked")
        self.assertEqual(m.events, ["start", "stop"])
        self.assertFalse(m.pid1.effects)

    def test_changed_invocation_during_health_readback_fails_before_verifier(self):
        m = self.m
        live = m.healthy
        def restart(source):
            def change(row):
                if row["Id"] == CHANNEL and row["ActiveState"] == "active":
                    row.update(InvocationID="8"*32)
            m.pid1.change = change
            return live(source)
        m.healthy = restart
        self.assertEqual(self.parent.prepare()["status"], "blocked")
        self.assertEqual(m.receipt()["phase"], "reserved")
        self.assertFalse(m.events or m.pid1.effects)

    def test_live_control_flip_before_pause_blocks_the_operation(self):
        m = self.m
        def flip(effect):
            if effect == "stop":
                m.controls["planning"] = "on"
        m.hook = flip
        self.assertEqual(self.parent.prepare()["status"], "outcome_unknown")
        self.assertEqual(m.events, ["start", "stop"])
        self.assertFalse(m.pid1.effects)

    def test_legacy_receipt_or_lock_change_invalidates_lease(self):
        def change(event):
            if event == "start":
                save_receipt(self.m.legacy, self.m.history)
        self.m.hook = change
        self.assertEqual(self.parent.prepare()["status"], "outcome_unknown")
        self.assertEqual(self.m.events, ["start"])
        self.assertFalse(self.m.pid1.effects)

    def test_failed_proof_does_not_pause_readers(self):
        (self.m.scratch / "stale").touch()
        self.assertEqual(self.parent.prepare()["status"], "outcome_unknown")
        self.assertFalse(self.m.pid1.effects)
        self.assertEqual(self.parent.reconcile(self.m.op, self.m.pin)["status"], "blocked")
        self.assertEqual(self.m.events, ["start", "stop"])

    def test_rollback_uses_original_call_order_after_grant_expires(self):
        m = self.m
        def revoke(effect):
            if effect == ("daemon-reload",):
                m.now += 200
        m.hook = revoke
        self.assertEqual(self.parent.prepare()["status"], "failed")
        self.assertEqual(m.receipt()["phase"], "reader_restored")
        self.assertEqual(os.readlink(m.current), "releases/" + OLD)
        self.assertEqual(m.pid1.effects[-3:], [("daemon-reload",), ("start", "--", API),
                                             ("start", "--", CHANNEL)])
        self.assertFalse(m.pid1.units_fenced())

    def test_originally_inactive_channel_remains_stopped(self):
        m = self.m
        m.pid1.active[CHANNEL] = False
        m.hook = lambda e: setattr(m, "now", m.now + 200) if e == ("daemon-reload",) else None
        self.assertEqual(self.parent.prepare()["status"], "failed")
        self.assertNotIn(("start", "--", CHANNEL), m.pid1.effects)
        self.assertFalse(m.pid1.active[CHANNEL])

    def test_boot_drift_never_releases_the_fence(self):
        m = self.m
        def crash(effect):
            if effect == ("daemon-reload",):
                raise Crash()
        m.hook = crash
        with self.assertRaises(Crash):
            self.parent.prepare()
        m.hook = lambda effect: None
        m.pid1.boot = "9"*32
        self.assertEqual(self.parent.reconcile(m.op, m.pin)["status"], "outcome_unknown")
        self.assertFalse(any(m.pid1.active.values()))
        self.assertFalse(any(effect[0] == "start" for effect in m.pid1.effects))

    def test_same_boot_after_interrupted_reload_restores_only_the_predecessor(self):
        m = self.m
        def crash(effect):
            if effect == ("daemon-reload",):
                raise Crash()
        m.hook = crash
        with self.assertRaises(Crash):
            self.parent.prepare()
        self.assertTrue(all(m.pid1.path(name).exists() for name in (API, CHANNEL)))
        self.assertFalse(any(m.pid1.loaded.values()))
        with self.assertRaises(ValueError):
            m.pid1.units_fenced()
        m.hook = lambda effect: None
        result = Bound(m).reconcile(m.op, m.pin)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["phase"], "reader_restored")
        self.assertEqual(os.readlink(m.current), "releases/" + OLD)
        self.assertFalse(m.pid1.units_fenced())
        self.assertEqual(m.pid1.effects[-2:], [("start", "--", API), ("start", "--", CHANNEL)])

    def test_lost_start_claim_is_not_sent_twice(self):
        m = self.m
        def crash(effect):
            if effect == ("daemon-reload",):
                m.now += 200
            if effect == ("start", "--", API):
                raise Crash()
        m.hook = crash
        with self.assertRaises(Crash):
            self.parent.prepare()
        m.hook = lambda effect: None
        self.assertEqual(m.receipt()["apiRestoreClaim"], OLD)
        self.assertEqual(Bound(m).reconcile(m.op, m.pin)["status"], "outcome_unknown")
        self.assertEqual(m.pid1.effects.count(("start", "--", API)), 1)
        self.assertFalse(m.pid1.active[CHANNEL])

    def test_lock_swapped_during_stop_blocks_all_further_effects(self):
        m = self.m
        def swap(effect):
            if effect == ("stop", "--", CHANNEL):
                self.lock.rename(self.lock.with_suffix(".saved"))
                self.lock.touch(mode=0o600)
        m.hook = swap
        self.assertEqual(self.parent.prepare()["status"], "outcome_unknown")
        self.assertEqual(m.pid1.effects, [("stop", "--", CHANNEL)])
        self.assertEqual(os.readlink(m.current), "releases/" + OLD)

    def test_no_stage_or_unit_authority_after_forced_expiry(self):
        m = self.m
        def stage_loss(event):
            if event == "stop":
                m.now += 200
        m.hook = stage_loss
        self.assertEqual(self.parent.prepare()["status"], "blocked")
        self.assertEqual(m.events, ["start", "stop"])
        self.assertFalse(m.pid1.effects)
        self.assertFalse(any(m.scratch.iterdir()))


if __name__ == "__main__":
    unittest.main()
