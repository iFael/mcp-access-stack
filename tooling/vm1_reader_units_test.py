"""Disposable filesystem and PID 1 observations. Never call the host manager."""
from pathlib import Path
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import vm1_reader_units as u
from maintenance_with_sealed_slot import API, CHANNEL

OP = "8d58d8ac-0544-4923-813e-c5e5337688d1"
PLAN = "2" * 64
BOOT = "a" * 32
REPO = Path(__file__).resolve().parents[1]


class Dummy(u.ReaderUnits):
    def __init__(self, root, *, reload_guard=None):
        self.directory = root
        self.boot = BOOT
        self.allowed = True
        self.loaded = {API: False, CHANNEL: False}
        self.active = {API: False, CHANNEL: False}
        self.effects = []
        self.change = lambda row: None
        self.hook = lambda: None
        self.queries = []
        super().__init__(OP, PLAN, BOOT, self.lease, reload_guard=reload_guard)

    def boot_id(self):
        return self.boot

    def lease(self, op, plan, boot, action):
        self.queries.append((op, plan, boot, action))
        return self.allowed

    def manager(self, *args):
        if args == ("daemon-reload",):
            self.effects.append(args)
            self.hook()
            for name in self.loaded:
                self.loaded[name] = self.path(name).exists()
            return 0, ""
        name = args[-1]
        if args[0] in ("start", "stop"):
            self.effects.append(args)
            self.hook()
            self.active[name] = args[0] == "start"
            return 0, ""
        if args != u.show(name):
            raise AssertionError("unexpected request")
        on, fenced = self.active[name], self.loaded[name]
        row = dict(Id=name, LoadState="loaded", FragmentPath=str(self.directory / name),
                   DropInPaths=str(self.path(name)) if fenced else "",
                   NeedDaemonReload="no" if fenced == self.path(name).exists() else "yes",
                   ActiveState="active" if on else "inactive", SubState="running" if on else "dead",
                   MainPID=("155" if name == API else "156") if on else "0", ControlPID="0", Job="",
                   InvocationID=("b" if name == API else "c")*32 if on else "",
                   Result="success", Type="simple", DynamicUser="yes", RefuseManualStart="yes" if fenced else "no",
                   Transient="no", Names=name, TriggeredBy="", UnitFileState="enabled")
        self.change(row)
        return 0, "".join(key+"="+value+"\n" for key, value in row.items())


class ReaderProof(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.u = Dummy(self.root)
        for name in (API, CHANNEL):
            shutil.copyfile(REPO / "deploy/linux" / name, self.root / name)
            (self.root / name).chmod(0o644)

    def image(self):
        return [(str(p), p.lstat().st_ino, p.lstat().st_mode,
                 None if p.is_symlink() or not p.is_file() else p.read_bytes()) for p in sorted(self.root.rglob("*"))]

    def blocked(self, call):
        before, effects = self.image(), list(self.u.effects)
        with self.assertRaises((ValueError, OSError)):
            call()
        self.assertEqual(before, self.image())
        self.assertEqual(effects, self.u.effects)

    def test_durable_fence_idempotent_without_any_automatic_start(self):
        self.assertFalse(self.u.units_fenced())
        self.u.fence_units()
        self.assertTrue(self.u.units_fenced())
        before = self.image()
        for unit in (API, CHANNEL):
            path = self.u.path(unit)
            self.assertEqual(stat.S_IMODE(path.lstat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE(path.parent.lstat().st_mode), 0o755)
            data = path.read_text()
            self.assertIn("\nRefuseManualStart=yes\n", data)
            self.assertIn("\nConditionPathExists=!" + str(path) + "\n", data)
            self.assertNotIn(OP, data)
            self.assertNotIn(PLAN, data)
            self.assertEqual(self.u.observe(unit), "inactive")
        self.u.fence_units()
        self.assertEqual(self.image(), before)
        self.assertEqual(self.u.effects, [("daemon-reload",)])
        self.blocked(self.u.start_previous_api)
        self.u.unfence_units()
        self.u.unfence_units()
        self.assertFalse(self.u.units_fenced())
        self.assertEqual(self.u.effects, [("daemon-reload",)]*2)
        self.assertTrue(all(q[:3] == (OP, PLAN, BOOT) for q in self.u.queries))
        self.assertEqual({q[-1] for q in self.u.queries}, {"fence", "unfence"})

    def test_guarded_reload_is_bound_to_the_effect(self):
        observed = []

        def guard(scope, effect, run):
            observed.append((scope, effect))
            return run("daemon-reload")

        self.u = Dummy(self.root, reload_guard=guard)
        self.u.fence_units()
        self.u.unfence_units()
        self.assertEqual(observed, [((OP, PLAN, BOOT), "fence"), ((OP, PLAN, BOOT), "unfence")])
        self.assertEqual(self.u.effects, [("daemon-reload",)] * 2)

    def test_guarded_reload_stops_on_lost_authority_or_acknowledgement(self):
        for mode in ("no call", "revoked", "ack lost", "duplicate", "wrong verb"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as workspace:
                calls = []

                def guard(scope, effect, run):
                    calls.append(run)
                    if mode == "no call":
                        return 0, ""
                    if mode == "revoked":
                        unit.boot = "e"*32
                    if mode == "wrong verb":
                        return run("start", "--", API)
                    answer = run("daemon-reload")
                    if mode == "ack lost":
                        raise ValueError("custody unavailable")
                    if mode == "duplicate":
                        with self.assertRaises(ValueError):
                            run("daemon-reload")
                    return answer

                directory = Path(workspace)
                for name in u.UNITS:
                    shutil.copyfile(self.root / name, directory / name)
                    (directory / name).chmod(0o644)
                unit = Dummy(directory, reload_guard=guard)
                with self.assertRaises(ValueError):
                    unit.fence_units()
                self.assertEqual(unit.effects, [("daemon-reload",)] if mode in ("ack lost", "duplicate") else [])
                self.assertTrue(all(unit.path(name).exists() for name in u.UNITS))
                unit.allowed = True
                unit.boot = BOOT
                with self.assertRaises(ValueError):
                    unit.unfence_units()
                with self.assertRaises(ValueError):
                    calls[0]("daemon-reload")
                self.assertTrue(all(unit.path(name).exists() for name in u.UNITS))

    def test_reversal_requires_persistent_pair_before_either_stop(self):
        u = self.u
        u.active = {API: True, CHANNEL: True}
        before = u._pair()
        with u.protect_reversal(before):
            self.assertEqual(u.effects, [("daemon-reload",)])
            self.assertTrue(all(u.loaded.values()))
            self.assertTrue(all(u.path(k).read_bytes() == u._bytes(k) for k in u.active))
            with self.assertRaises(ValueError):
                u.units_fenced()
            with self.assertRaises(ValueError), u.protect_reversal(u._pair()):
                self.fail("nested return")
            for forbidden in (u.unfence_units, u.start_previous_api, lambda: u.release_one(CHANNEL)):
                with self.assertRaises(ValueError):
                    forbidden()
            self.assertEqual(u.effects, [("daemon-reload",)])
            u.stop_channel()
            u.stop_released_api(channel_fenced=True)
        self.assertTrue(u.units_fenced())
        self.assertEqual(u.effects, [("daemon-reload",), ("stop", "--", CHANNEL), ("stop", "--", API)])
        self.assertEqual([args[-1] for args in u.queries], ["protect_reversal"]*5+["stop_channel", "stop_api"])

    def test_partial_reversal_pair_never_stops_or_adopts_an_existing_condition(self):
        u = self.u
        u.active = {API: True, CHANNEL: True}
        before = u._pair()
        def lease(*args):
            return not u.path(CHANNEL).exists()
        u.lease = lease
        with self.assertRaises(ValueError), u.protect_reversal(before):
            self.fail("unauthorized reload")
        self.assertFalse(u.effects)
        self.assertTrue(u._disk(CHANNEL) and not u._disk(API))
        self.assertTrue(all(u.active.values()))
        u.lease = lambda *args: True
        with self.assertRaises(ValueError), u.protect_reversal(before):
            self.fail("partially written guard reused")
        self.assertFalse(u.effects)

    def test_reversal_never_accepts_invocation_change_on_reload(self):
        reader = self.u
        reader.active[API] = True
        def change(row):
            if row["Id"] == API and reader.loaded[API]:
                row["InvocationID"] = "d"*32
        reader.change = change
        with self.assertRaises(ValueError), reader.protect_reversal(reader._pair()):
            self.fail("changed invocation")
        self.assertEqual(reader.effects, [("daemon-reload",)])
        self.assertTrue(reader.active[API] and all(reader.loaded.values()))
        with self.assertRaises(ValueError):
            reader._pair()

    def test_reversal_mismatched_boot_after_first_stop_prevents_the_second(self):
        reader = self.u
        reader.active = {API: True, CHANNEL: True}
        with self.assertRaises(ValueError), reader.protect_reversal(reader._pair()):
            reader.stop_channel()
            reader.boot = "f"*32
            reader.stop_released_api(channel_fenced=True)
        self.assertEqual(reader.effects, [("daemon-reload",), ("stop", "--", CHANNEL)])
        self.assertTrue(all(reader.loaded.values()))

    def test_reversal_dropped_protection_during_permission_blocks_first_stop(self):
        reader = self.u
        reader.active = {API: True, CHANNEL: True}
        def lease(*args):
            if args[-1] == "stop_channel":
                reader.path(API).unlink()
                reader.loaded[API] = False
            return True
        reader.lease = lease
        with self.assertRaises(ValueError), reader.protect_reversal(reader._pair()):
            reader.stop_channel()
        self.assertEqual(reader.effects, [("daemon-reload",)])
        self.assertTrue(all(reader.active.values()))

    def test_reversal_rejects_same_bytes_republished_while_a_stop_is_pending(self):
        reader = self.u
        reader.active = {API: True, CHANNEL: True}
        with self.assertRaises(ValueError), reader.protect_reversal(reader._pair()):
            path = reader.path(CHANNEL)
            copy = self.root / "duplicate"
            shutil.copyfile(path, copy)
            copy.chmod(0o644)
            os.replace(copy, path)
            reader.stop_channel()
        self.assertEqual(reader.effects, [("daemon-reload",)])

    def test_reversal_cannot_repair_a_lost_pair_after_stops(self):
        reader = self.u
        reader.active = {API: True, CHANNEL: True}
        with reader.protect_reversal(reader._pair()):
            reader.stop_channel()
            reader.stop_released_api(channel_fenced=True)
        for unit in (API, CHANNEL):
            reader.path(unit).unlink()
            reader.loaded[unit] = False
        self.blocked(reader.fence_units)

    def test_changed_dropin_after_reload_cannot_authorize_a_stop(self):
        reader = self.u
        reader.active = {API: True, CHANNEL: True}
        def replace():
            reader.path(CHANNEL).write_bytes(reader._bytes(API))
        reader.hook = replace
        with self.assertRaises(ValueError), reader.protect_reversal(reader._pair()):
            self.fail("mismatched bytes")
        self.assertTrue(all(reader.active.values()))
        self.assertEqual(reader.effects, [("daemon-reload",)])

    def test_permit_must_be_live_and_strict_before_each_change(self):
        for denial in (None, 1, False, "yes"):
            self.u.allowed = denial
            self.blocked(self.u.fence_units)
        self.u.allowed = True
        self.u.fence_units()
        self.u.allowed = False
        self.blocked(self.u.unfence_units)
        self.assertTrue(self.u.units_fenced())

    def test_boot_drift_never_clears_existing_protection(self):
        self.u.fence_units()
        self.u.boot = "f"*32
        self.blocked(self.u.unfence_units)
        self.assertTrue(self.u.units_fenced())

    def test_other_decision_cannot_adopt_or_remove_fences(self):
        self.u.fence_units()
        other = Dummy(self.root)
        other.loaded = self.u.loaded.copy()
        u.ReaderUnits.__init__(other, OP, "3"*64, BOOT, other.lease)
        for action in (other.units_fenced, other.fence_units, other.unfence_units):
            self.blocked(action)
        self.assertFalse(other.effects)

    def test_unsafe_parent_alias_or_unknown_dropin_never_modified(self):
        folder = self.u.path(API).parent
        folder.mkdir(mode=0o755)
        folder.chmod(0o755)
        alien = folder / "10-alien.conf"
        alien.touch()
        self.blocked(self.u.fence_units)
        alien.unlink()
        folder.chmod(0o777)
        self.blocked(self.u.fence_units)
        folder.rmdir()
        folder.symlink_to(self.root)
        self.blocked(self.u.fence_units)

    def test_rechecks_unit_pins_and_job_before_any_change(self):
        for key, val in [("Id", "fake"), ("Job", "1"), ("Result", "timeout"), ("Names", "other"),
                         ("TriggeredBy", "bad.socket"), ("UnitFileState", "disabled"), ("ControlPID", "15"),
                         ("DynamicUser", "no"), ("Transient", "yes"), ("DropInPaths", "other.conf"),
                         ("RefuseManualStart", "yes"), ("NeedDaemonReload", "yes")]:
            with self.subTest(key=key):
                self.u.change = lambda row: row.update({key: val})
                self.blocked(self.u.fence_units)
        self.u.change = lambda row: None
        (self.root / API).write_text("unknown")
        self.blocked(self.u.fence_units)

    def test_no_partial_evidence_is_a_boolean(self):
        self.u.fence_units()
        self.u.path(CHANNEL).unlink()
        self.blocked(self.u.units_fenced)
        self.u.unfence_units()
        self.assertFalse(self.u.units_fenced())

    def test_handover_fixture_and_ordered_release(self):
        self.u.fence_units()
        self.blocked(lambda: self.u.release_one(CHANNEL))
        self.u.release_one(API)
        self.assertTrue(self.u.loaded[CHANNEL])
        self.blocked(self.u.start_released_channel)
        self.u.start_released_api()
        self.assertTrue(self.u.path(CHANNEL).exists())
        self.assertEqual(self.u.observe(CHANNEL), "inactive")
        self.u.release_one(CHANNEL)
        self.u.start_released_channel()
        self.assertTrue(all(self.u.active.values()))
        script = (REPO / "deploy/linux/Test-McpVm1ReaderFence.sh").read_text()
        self.assertIn("reader.release_one(API)", script)
        self.assertIn("reader.release_one(CHANNEL)", script)
        self.assertIn("VM1_HANDOVER", script)

    def test_no_replay_of_uncertain_reload_after_readback(self):
        def lost():
            for name in (API, CHANNEL):
                self.u.loaded[name] = True
            raise TimeoutError
        self.u.hook = lost
        with self.assertRaises(TimeoutError):
            self.u.fence_units()
        self.assertTrue(self.u.units_fenced())
        self.u.fence_units()
        self.assertEqual(self.u.effects, [("daemon-reload",)])

    def test_partial_effect_resumes_with_only_the_same_scope(self):
        def crash():
            raise TimeoutError
        self.u.hook = crash
        with self.assertRaises(TimeoutError):
            self.u.fence_units()
        self.blocked(self.u.units_fenced)
        self.u.hook = lambda: None
        self.u.fence_units()
        self.assertTrue(self.u.units_fenced())

    def test_unknown_file_after_commit_blocks_both_directions(self):
        self.u.fence_units()
        self.u.path(CHANNEL).write_text("[Unit]\n")
        self.blocked(self.u.units_fenced)
        self.blocked(self.u.unfence_units)
        self.blocked(self.u.fence_units)

    def test_duplicate_process_or_invocation_cannot_prove_distinct_readers(self):
        self.u.active = {API: True, CHANNEL: True}
        for field, duplicate in (("MainPID", "155"), ("InvocationID", "b"*32)):
            self.u.change = lambda row: row.update({field: duplicate})
            self.blocked(self.u.stop_channel)

    def test_guard_cannot_restart_the_unaffected_reader_between_observations(self):
        self.u.active = {API: True, CHANNEL: True}
        def change(row):
            if row["Id"] == API:
                row["InvocationID"] = "d"*32
        def drift(*args):
            self.u.change = change
            return True
        self.u.lease = drift
        self.blocked(self.u.stop_channel)

    def test_uncertain_stop_requires_observation_without_replay(self):
        self.u.active = {API: True, CHANNEL: True}
        def lost():
            self.u.active[CHANNEL] = False
            raise TimeoutError
        self.u.hook = lost
        with self.assertRaises(TimeoutError):
            self.u.stop_channel()
        self.assertEqual(self.u.observe(CHANNEL), "inactive")
        self.blocked(self.u.stop_channel)
        self.assertEqual(self.u.effects, [("stop", "--", CHANNEL)])

    def test_refuse_approval_drift_after_partial_disk_change(self):
        def revoke(*args):
            return not self.u.path(API).exists()
        self.u.lease = revoke
        with self.assertRaises(ValueError):
            self.u.fence_units()
        self.assertTrue(self.u.path(API).exists())
        self.assertFalse(self.u.path(CHANNEL).exists())
        self.assertFalse(self.u.effects)
        self.blocked(self.u.units_fenced)

    def test_start_and_stop_require_correct_order_and_fresh_scope(self):
        self.u.active = {API: True, CHANNEL: True}
        self.blocked(self.u.stop_api)
        self.blocked(self.u.fence_units)
        self.u.stop_channel()
        self.u.stop_api()
        self.blocked(self.u.stop_api)
        self.blocked(self.u.start_previous_channel)
        self.u.allowed = False
        self.blocked(self.u.start_previous_api)
        self.u.allowed = True
        self.u.start_previous_api()
        self.u.start_previous_channel()
        self.assertEqual(self.u.effects, [("stop", "--", CHANNEL), ("stop", "--", API),
                                         ("start", "--", API), ("start", "--", CHANNEL)])
        self.blocked(self.u.start_previous_channel)
        self.blocked(self.u.unfence_units)

    def test_no_unbounded_command_or_unit(self):
        with patch.object(subprocess, "run") as run:
            for args in (("start", "--", "other"), ("restart", "--", API), ("disable", API),
                         ("start", API), ("show", CHANNEL), ("enable", CHANNEL), ("daemon-reexec",)):
                with self.assertRaises(ValueError):
                    u.ReaderUnits.manager(*args)
            run.assert_not_called()
            with self.assertRaises(ValueError):
                self.u.observe("other")
        for anchor in ("0" * 32, "garbage", None):
            with self.assertRaises(ValueError):
                u.ReaderUnits(OP, PLAN, anchor, self.u.lease)

    def test_boot_id_is_the_kernel_uuid_in_canonical_form(self):
        self.assertEqual(u.ReaderUnits.boot_id(), Path("/proc/sys/kernel/random/boot_id").read_text().strip().replace("-", ""))

    def test_disposable_pid1_job_covers_manual_and_dependency_activation(self):
        workflow = (REPO / ".github/workflows/vm1-sealed-preparer.yml").read_text()
        self.assertIn("reader-fence-proof:", workflow)
        self.assertIn("deploy/linux/Test-McpVm1ReaderFence.sh", workflow)
        proof = (REPO / "deploy/linux/Test-McpVm1ReaderFence.sh").read_text()
        for required in ("github-hosted", "EXPECTED_HEAD_SHA", "mcp-access-stack-free-2",
                         "ConditionResult", "ConditionTimestampMonotonic", "reader.fence_units()",
                         "reader.unfence_units()", "reader.start_previous_api()", "reader.stop_api()",
                         "reader.protect_reversal(", "reversal_rows(reader)", "VM1_RETURN_FENCE"):
            self.assertIn(required, proof)
        self.assertNotIn("systemctl reboot", proof)


if __name__ == "__main__":
    unittest.main()
