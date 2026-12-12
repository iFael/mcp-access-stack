import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "oracle_runtime_maintenance", Path(__file__).with_name("oracle-runtime-maintenance.py")
)
maintenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)

OP = "33333333-3333-4333-8333-333333333333"
PLAN = {
    "operationId": OP,
    "expectedCurrentSha": "1" * 40,
    "sourceCommitSha": "2" * 40,
    "artifactSha256": "a" * 64,
    "expiresAtUnixSeconds": 1900,
}
RAW = json.dumps(PLAN).encode()
PIN = hashlib.sha256(RAW).hexdigest()


class MaintenanceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name)
        self.runtime = Mock()
        self.runtime.preflight.return_value = False
        self.runtime.snapshot.return_value = "b" * 64
        self.runtime.restore_previous.return_value = True
        self.authorize = Mock(return_value=True)

    def apply(self, fingerprint=PIN):
        return maintenance.run_maintenance(PLAN, fingerprint, self.state, self.runtime, self.authorize)

    def test_approval_is_bound_to_immutable_bytes_and_expiry(self):
        self.assertEqual(maintenance.parse_approval(RAW, PIN, 1800), PLAN)
        for raw, pin, now in (
            (RAW, "c" * 64, 1800),
            (RAW, PIN, 1900),
            (RAW, PIN, 1200 - 86400),
            (b'{"operationId":0,"operationId":1}', None, 1800),
            (json.dumps({**PLAN, "path": "/tmp/arbitrary.tar.gz"}).encode(), None, 1800),
            (json.dumps({**PLAN, "expectedCurrentSha": PLAN["sourceCommitSha"]}).encode(), None, 1800),
        ):
            with self.subTest(raw=raw, pin=pin, now=now):
                with self.assertRaises(ValueError):
                    maintenance.parse_approval(raw, pin or hashlib.sha256(raw).hexdigest(), now)

    def test_pause_snapshot_install_and_reconcile_the_same_operation(self):
        done = self.apply()
        self.assertEqual((done["status"], done["phase"]), ("succeeded", "prepared"))
        self.assertEqual(done["snapshotSha256"], "b" * 64)
        self.assertEqual([call[0] for call in self.runtime.mock_calls],
                         ["preflight", "pause", "snapshot", "prepare", "verify_prepared"])
        self.assertEqual(self.apply(), done)
        self.assertEqual(self.runtime.pause.call_count, 1)
        self.assertEqual(self.runtime.prepare.call_count, 1)
        self.assertEqual(self.apply("c" * 64)["status"], "operation_conflict")

    def test_active_channel_requires_explicit_root_plan_opt_in(self):
        plan = {**PLAN, "pauseChannel": True}
        raw = json.dumps(plan).encode()
        self.assertEqual(maintenance.parse_approval(raw, hashlib.sha256(raw).hexdigest(), 1800), plan)
        for invalid in ("true", 1, None):
            raw = json.dumps({**PLAN, "pauseChannel": invalid}).encode()
            with self.assertRaises(ValueError):
                maintenance.parse_approval(raw, hashlib.sha256(raw).hexdigest(), 1800)

    def test_pause_orders_channel_before_api_and_preserves_old_plan_boundary(self):
        states = {maintenance.API: "active", maintenance.CHANNEL: "active"}

        def command(verb, unit):
            self.assertEqual(verb, "stop")
            states[unit] = "inactive"

        runtime = maintenance.InstalledRuntime()
        with patch.object(maintenance, "current_is", return_value=True), \
             patch.object(runtime, "previous_units_match", return_value=True), \
             patch.object(maintenance, "observe_unit", side_effect=states.__getitem__), \
             patch.object(maintenance, "unit_command", side_effect=command) as execute:
            with self.assertRaises(maintenance.PausePreconditionChanged):
                runtime.pause(PLAN, True)
            execute.assert_not_called()
            runtime.pause({**PLAN, "pauseChannel": True}, True)
            self.assertEqual([call.args for call in execute.call_args_list],
                             [("stop", maintenance.CHANNEL), ("stop", maintenance.API)])
            self.assertEqual(set(states.values()), {"inactive"})

    def test_pause_refuses_drift_from_observed_channel_state(self):
        runtime = maintenance.InstalledRuntime()
        with patch.object(maintenance, "current_is", return_value=True), \
             patch.object(maintenance, "observe_unit", return_value="active"), \
             patch.object(maintenance, "unit_command") as execute:
            with self.assertRaises(ValueError):
                runtime.pause({**PLAN, "pauseChannel": True}, False)
            execute.assert_not_called()

    def test_pre_pause_drift_never_starts_services_as_recovery(self):
        self.runtime.pause.side_effect = maintenance.PausePreconditionChanged("drift")
        result = self.apply()
        self.assertEqual((result["status"], result["phase"]), ("blocked", "reserved"))
        self.runtime.restore_previous.assert_not_called()
        self.runtime.snapshot.assert_not_called()
        self.runtime.prepare.assert_not_called()

    def test_recovery_restarts_only_originally_active_units_in_dependency_order(self):
        runtime = maintenance.InstalledRuntime()
        for channel_was_active in (False, True):
            states = {maintenance.API: "inactive", maintenance.CHANNEL: "inactive"}

            def command(verb, unit):
                self.assertEqual(verb, "start")
                states[unit] = "active"

            with self.subTest(channel_was_active=channel_was_active), \
                 patch.object(maintenance, "current_is", return_value=True), \
                 patch.object(runtime, "previous_units_match", return_value=True), \
                 patch.object(maintenance, "observe_unit", side_effect=states.__getitem__), \
                 patch.object(maintenance, "unit_command", side_effect=command) as execute:
                self.assertTrue(runtime.restore_previous(PLAN, channel_was_active))
                expected = [("start", maintenance.API)]
                if channel_was_active:
                    expected.append(("start", maintenance.CHANNEL))
                self.assertEqual([call.args for call in execute.call_args_list], expected)

    def test_recovery_refuses_changed_current_or_unit_templates(self):
        runtime = maintenance.InstalledRuntime()
        for current, templates in ((False, True), (True, False)):
            with patch.object(maintenance, "current_is", return_value=current), \
                 patch.object(runtime, "previous_units_match", return_value=templates), \
                 patch.object(maintenance, "unit_command") as execute:
                self.assertFalse(runtime.restore_previous(PLAN, True))
                execute.assert_not_called()

    def test_channel_state_is_persisted_before_service_pause(self):
        self.runtime.preflight.return_value = True
        plan = {**PLAN, "pauseChannel": True}
        pin = hashlib.sha256(json.dumps(plan).encode()).hexdigest()

        def pause(received, channel_was_active):
            record = json.loads((self.state / (OP + ".json")).read_bytes())
            self.assertEqual(record["phase"], "pausing")
            self.assertIs(record["channelWasActive"], True)
            self.assertEqual(received, plan)
            self.assertIs(channel_was_active, True)

        self.runtime.pause.side_effect = pause
        done = maintenance.run_maintenance(plan, pin, self.state, self.runtime, self.authorize)
        self.assertEqual(done["status"], "succeeded")
        self.assertIs(done["channelWasActive"], True)

    def test_rejects_unsettled_runs_before_pausing(self):
        self.runtime.preflight.side_effect = ValueError("unsettled")
        result = self.apply()
        self.assertEqual(result["status"], "blocked")
        self.runtime.pause.assert_not_called()
        self.runtime.snapshot.assert_not_called()
        self.runtime.prepare.assert_not_called()

    def test_snapshot_failure_restores_previous_reader_without_installing(self):
        self.runtime.snapshot.side_effect = OSError("snapshot failure")
        result = self.apply()
        self.assertEqual((result["status"], result["phase"]), ("failed", "reader_restored"))
        self.runtime.prepare.assert_not_called()
        self.runtime.restore_previous.assert_called_once_with(PLAN, False)

    def test_unverifiable_install_preserves_the_snapshot_and_never_reapplies(self):
        self.runtime.prepare.side_effect = OSError("install result unknown")
        self.runtime.restore_previous.return_value = False
        result = self.apply()
        self.assertEqual((result["status"], result["phase"]), ("outcome_unknown", "installing"))
        self.assertEqual(result["snapshotSha256"], "b" * 64)
        self.assertEqual(self.apply(), result)
        self.runtime.prepare.assert_called_once()

    def test_expired_approval_after_snapshot_cannot_install(self):
        self.authorize.side_effect = [True, True, False]
        result = self.apply()
        self.assertEqual((result["status"], result["phase"]), ("failed", "reader_restored"))
        self.runtime.snapshot.assert_called_once()
        self.runtime.prepare.assert_not_called()


    def test_a_different_plan_cannot_bypass_an_unresolved_operation(self):
        self.runtime.prepare.side_effect = OSError("install interrupted")
        self.runtime.restore_previous.return_value = False
        self.assertEqual(self.apply()["status"], "outcome_unknown")
        other = {**PLAN, "operationId": "44444444-4444-4444-8444-444444444444"}
        second = Mock()
        self.assertEqual(maintenance.run_maintenance(other, "c" * 64, self.state, second, self.authorize),
                         {"status": "blocked"})
        second.assert_not_called()
        second.pause.assert_not_called()


    def test_inspection_does_not_require_reading_the_private_polkit_directory(self):
        template = "/etc/systemd/system/mcp-v3-oracle-runtime-maintenance@.service"
        with patch.object(maintenance, "trusted") as trusted, \
             patch.object(maintenance, "unit_command", return_value=(
                 "LoadState=loaded\nFragmentPath=" + template + "\nDropInPaths=\n"
                 "NeedDaemonReload=no\nActiveState=inactive\nJob=0\n"
             )):
            _, state = maintenance.maintenance_unit_state(PIN)
            self.assertEqual(state, "inactive")
            trusted.assert_called_once_with(Path(template))

    def test_broker_dispatches_only_the_inspected_digest_and_reconciles(self):
        config = self.state / "approval.json"
        config.write_bytes(RAW)
        config.chmod(0o644)
        req = {"operationId": OP, "action": "inspect"}
        unit = "mcp-v3-oracle-runtime-maintenance@" + PIN + ".service"
        with patch.object(maintenance, "CONFIG", config), \
             patch.object(maintenance, "trusted", side_effect=lambda path: path.lstat()), \
             patch.object(maintenance.time, "time", return_value=1800), \
             patch.object(maintenance, "read_maintenance_receipt", return_value=None) as read, \
             patch.object(maintenance, "maintenance_unit_state", return_value=(unit, "inactive")), \
             patch.object(maintenance, "unit_command") as command:
            inspected = maintenance.broker_request(req)
            self.assertEqual(inspected["status"], "ready")
            self.assertEqual(inspected["maintenance"]["planSha256"], PIN)
            wrong = {**req, "action": "submit", "planSha256": "c" * 64}
            self.assertEqual(maintenance.broker_request(wrong), {"status": "operation_conflict"})
            command.assert_not_called()
            submit = {**req, "action": "submit", "planSha256": PIN}
            self.assertEqual(maintenance.broker_request(submit)["maintenance"]["phase"], "queued")
            command.assert_called_once_with("--no-block", "--no-ask-password", "start", unit)
            read.return_value = {**PLAN, "planSha256": PIN, "status": "succeeded", "phase": "prepared"}
            self.assertEqual(maintenance.broker_request({**submit, "action": "status"})["status"], "succeeded")
            self.assertEqual(maintenance.broker_request(submit)["status"], "succeeded")
            self.assertEqual(command.call_count, 1)

    def test_snapshot_of_closed_wal_database_from_read_only_directory(self):
        source = self.state / "readonly"
        source.mkdir()
        database = source / "ledger.sqlite"
        destination = self.state / "backup.sqlite"
        connection = sqlite3.connect(database)
        try:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.executescript(
                "CREATE TABLE release_runs(status TEXT);"
                "CREATE TABLE step_attempts(status TEXT);"
                "INSERT INTO release_runs VALUES ('succeeded');"
            )
        finally:
            connection.close()
        self.assertFalse(Path(str(database) + "-wal").exists())
        source.chmod(0o555)
        try:
            if os.access(source, os.W_OK):
                self.skipTest("requires a process without permission to write to source")
            with patch.object(maintenance, "known_ledger", return_value=database), \
                 patch.object(maintenance.InstalledRuntime, "assert_inactive"):
                digest = maintenance.InstalledRuntime().snapshot(destination)
            self.assertEqual(digest, hashlib.sha256(destination.read_bytes()).hexdigest())
            self.assertFalse(Path(str(database) + "-wal").exists())
            with sqlite3.connect(destination.as_uri() + "?mode=ro&immutable=1", uri=True) as copy:
                self.assertEqual(copy.execute("SELECT status FROM release_runs").fetchall(), [("succeeded",)])
        finally:
            source.chmod(0o700)

    def test_offline_snapshot_refuses_sidecar_before_opening_database(self):
        database = self.state / "ledger.sqlite"
        database.touch()
        destination = self.state / "backup.sqlite"
        for suffix in ("-wal", "-shm", "-journal"):
            with self.subTest(suffix=suffix):
                sidecar = Path(str(database) + suffix)
                sidecar.write_bytes(b"unverified state")
                try:
                    with self.assertRaisesRegex(ValueError, "SQLite sidecars"):
                        maintenance.verified_snapshot(database, destination, offline=True)
                    self.assertFalse(destination.exists())
                    self.assertEqual(sidecar.read_bytes(), b"unverified state")
                finally:
                    sidecar.unlink()

    def test_offline_snapshot_is_private_and_rejects_pending_effects(self):
        ledger, snapshot = self.state / "ledger.sqlite", self.state / "backup.sqlite"
        connection = sqlite3.connect(ledger)
        try:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.executescript(
                "CREATE TABLE release_runs(status TEXT);"
                "CREATE TABLE step_attempts(status TEXT);"
                "INSERT INTO release_runs VALUES ('succeeded');"
                "INSERT INTO step_attempts VALUES ('intent_recorded');"
            )
            with self.assertRaises(ValueError):
                maintenance.verified_snapshot(ledger, snapshot)
            self.assertFalse(snapshot.exists())
            connection.execute("UPDATE step_attempts SET status='succeeded'")
            connection.commit()
            digest = maintenance.verified_snapshot(ledger, snapshot)
            self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
            self.assertEqual(digest, hashlib.sha256(snapshot.read_bytes()).hexdigest())
            with sqlite3.connect(snapshot.as_uri() + "?mode=ro&immutable=1", uri=True) as recovered:
                self.assertEqual(recovered.execute("PRAGMA integrity_check").fetchone(), ("ok",))
                self.assertEqual(recovered.execute("SELECT status FROM release_runs").fetchone(), ("succeeded",))
            with self.assertRaises((FileExistsError, ValueError)):
                maintenance.verified_snapshot(ledger, snapshot)
        finally:
            connection.close()


if __name__ == "__main__":
    unittest.main()
