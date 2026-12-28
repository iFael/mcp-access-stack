from contextlib import closing
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
import sqlite3
import subprocess
import sys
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


class EnrollmentTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.state = self.root / "state"
        self.state.mkdir()
        (self.state / "artifacts").mkdir()
        self.config = self.root / "approval.json"
        self.source = self.root / "input"
        self.source.mkdir()
        self.package = self.source / ("mcp-orchestrator-" + PLAN["sourceCommitSha"] + ".tar.gz")
        self.package.write_bytes(b"package")
        self.plan = {**PLAN, "artifactSha256": maintenance.sha256(self.package), "pauseChannel": True}
        for name, value in (("STATE", self.state), ("CONFIG", self.config), ("ENROLLMENT_SOURCE", self.source)):
            patcher = patch.object(maintenance, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for name, value in (("trusted", lambda path, **kwargs: path.lstat()),
                            ("maintenance_unit_state", lambda digest: ("unit", "inactive"))):
            patcher = patch.object(maintenance, name, side_effect=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for name, value in (("current_is", True), ("artifact_group", os.getgid())):
            patcher = patch.object(maintenance, name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        preflight = patch.object(maintenance.InstalledRuntime, "preflight", return_value=True)
        preflight.start()
        self.addCleanup(preflight.stop)
        self.clock = patch.object(maintenance.time, "time", return_value=1800)
        self.clock.start()
        self.addCleanup(self.clock.stop)

    def enroll(self, plan=None):
        raw = json.dumps(plan or self.plan).encode()
        return maintenance.enroll_plan(raw, hashlib.sha256(raw).hexdigest())

    def test_enrolls_exact_bytes_and_artifact_without_service_changes(self):
        with patch.object(maintenance, "unit_command") as command:
            result = self.enroll()
            self.assertEqual(result["status"], "enrolled")
            self.assertEqual(self.enroll(), result)
            command.assert_not_called()
        self.assertEqual(json.loads(self.config.read_bytes()), self.plan)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o644)
        artifact = self.state / "artifacts" / (PLAN["sourceCommitSha"] + ".tar.gz")
        self.assertEqual(artifact.read_bytes(), b"package")
        self.assertEqual(artifact.stat().st_mode & 0o777, 0o640)

    def test_terminal_approval_requires_exact_human_confirmation(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True

        raw = json.dumps(self.plan).encode()
        pin = hashlib.sha256(raw).hexdigest()
        for response in ("", "yes\n", "APPROVE " + OP + " extra\n"):
            display = Terminal()
            result = maintenance.approve_plan(raw, pin, Terminal(response), display)
            self.assertEqual(result, {"status": "denied"})
            self.assertFalse(self.config.exists())
            self.assertIn(pin, display.getvalue())
            for field in ("operationId", "expectedCurrentSha", "sourceCommitSha",
                          "artifactSha256", "expiresAtUnixSeconds", "pauseChannel"):
                self.assertIn(field, display.getvalue())
        with patch.object(maintenance, "unit_command") as command:
            result = maintenance.approve_plan(raw, pin, Terminal("APPROVE " + OP + "\n"), Terminal())
            self.assertEqual(result["status"], "enrolled")
            self.assertEqual(result["planSha256"], pin)
            self.assertEqual(self.config.read_bytes(), raw)
            command.assert_not_called()

    def test_approved_plan_runs_through_broker_snapshot_and_preparation_once(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True

        raw = json.dumps(self.plan).encode()
        pin = hashlib.sha256(raw).hexdigest()
        database = self.root / "ledger.sqlite"
        with sqlite3.connect(database) as source:
            source.executescript(
                "CREATE TABLE release_runs(status TEXT);"
                "CREATE TABLE step_attempts(status TEXT);"
                "INSERT INTO release_runs VALUES ('succeeded');"
            )
        source.close()
        state = {maintenance.API: "active", maintenance.CHANNEL: "active"}
        current = self.plan["expectedCurrentSha"]
        unit = "mcp-v3-oracle-runtime-maintenance@" + pin + ".service"

        def command(*args):
            if args == ("--no-block", "--no-ask-password", "start", unit):
                return
            verb, name = args
            self.assertEqual(verb, "stop")
            state[name] = "inactive"

        def prepare(plan):
            nonlocal current
            self.assertEqual(plan, self.plan)
            self.assertEqual(set(state.values()), {"inactive"})
            self.assertEqual(maintenance.sha256(maintenance.artifact_path(plan)), plan["artifactSha256"])
            snapshot = self.state / "snapshots" / (OP + ".sqlite")
            with closing(sqlite3.connect(snapshot.as_uri() + "?mode=ro&immutable=1", uri=True)) as copy:
                self.assertEqual(copy.execute("PRAGMA integrity_check").fetchone(), ("ok",))
                self.assertEqual(copy.execute("SELECT status FROM release_runs").fetchall(), [("succeeded",)])
            current = plan["sourceCommitSha"]

        runtime = maintenance.InstalledRuntime()
        with patch.object(maintenance, "current_is", side_effect=lambda sha: current == sha), \
             patch.object(runtime, "previous_units_match", return_value=True), \
             patch.object(maintenance, "observe_unit", side_effect=state.__getitem__), \
             patch.object(maintenance, "known_ledger", return_value=database), \
             patch.object(maintenance, "maintenance_unit_state", return_value=(unit, "inactive")), \
             patch.object(maintenance, "unit_command", side_effect=command) as execute, \
             patch.object(runtime, "prepare", side_effect=prepare) as install:
            approved = maintenance.approve_plan(raw, pin, Terminal("APPROVE " + OP + "\n"), Terminal())
            self.assertEqual(approved["planSha256"], pin)
            execute.assert_not_called()
            request = {"action": "inspect", "operationId": OP}
            inspected = maintenance.broker_request(request)
            self.assertEqual(inspected["maintenance"]["planSha256"], pin)
            submit = {**request, "action": "submit", "planSha256": pin}
            self.assertEqual(maintenance.broker_request(submit)["maintenance"]["phase"], "queued")
            plan = maintenance.load_approval(pin)
            result = maintenance.run_maintenance(
                plan, pin, self.state, runtime, lambda: maintenance.load_approval(pin) == plan
            )
            self.assertEqual((result["status"], result["phase"]), ("succeeded", "prepared"))
            snapshot = self.state / "snapshots" / (OP + ".sqlite")
            self.assertEqual(result["snapshotSha256"], maintenance.sha256(snapshot))
            self.assertEqual(current, plan["sourceCommitSha"])
            self.assertEqual(set(state.values()), {"inactive"})
            self.assertEqual(maintenance.broker_request({**submit, "action": "status"})["status"], "succeeded")
            self.assertEqual(maintenance.broker_request(submit)["status"], "succeeded")
            self.assertEqual(maintenance.run_maintenance(
                plan, pin, self.state, runtime, lambda: maintenance.load_approval(pin) == plan
            ), result)
            install.assert_called_once_with(plan)
            self.assertEqual([call.args for call in execute.call_args_list], [
                ("--no-block", "--no-ask-password", "start", unit),
                ("stop", maintenance.CHANNEL),
                ("stop", maintenance.API),
            ])

    def test_terminal_approval_rejects_non_tty_and_changed_or_expired_plan(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True

        raw = json.dumps(self.plan).encode()
        pin = hashlib.sha256(raw).hexdigest()
        accepted = "APPROVE " + OP + "\n"
        with self.assertRaises(ValueError):
            maintenance.approve_plan(raw, pin, io.StringIO(accepted), Terminal())
        with self.assertRaises(ValueError):
            maintenance.approve_plan(raw, pin, Terminal(accepted), io.StringIO())
        display = Terminal()
        with self.assertRaises(ValueError):
            maintenance.approve_plan(raw, "b" * 64, Terminal(accepted), display)
        self.assertEqual(display.getvalue(), "")
        with patch.object(maintenance.time, "time", side_effect=[1800, 1901]):
            with self.assertRaises(ValueError):
                maintenance.approve_plan(raw, pin, Terminal(accepted), Terminal())
        self.assertFalse(self.config.exists())

    def test_terminal_command_does_not_take_consent_from_stdin_or_unprivileged_caller(self):
        raw = json.dumps(self.plan).encode()
        pin = hashlib.sha256(raw).hexdigest()
        with patch.object(maintenance.os, "geteuid", return_value=1000), \
                patch.object(maintenance, "enroll_plan") as enroll:
            self.assertEqual(maintenance.main(["approve", pin]), 2)
            enroll.assert_not_called()
        with patch.object(maintenance.os, "geteuid", return_value=0), \
                patch.object(maintenance.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(raw))), \
                patch("builtins.open", side_effect=OSError("no controlling terminal")) as tty, \
                patch.object(maintenance, "enroll_plan") as enroll:
            with self.assertRaises(OSError):
                maintenance.main(["approve", pin])
            tty.assert_called_once_with("/dev/tty", "r", encoding="ascii")
            enroll.assert_not_called()

    def test_rejects_mismatched_artifact_and_symlink(self):
        self.package.write_bytes(b"changed")
        with self.assertRaises(ValueError):
            self.enroll()
        self.assertFalse(self.config.exists())
        self.package.unlink()
        self.package.symlink_to("/dev/null")
        with self.assertRaises((ValueError, OSError)):
            self.enroll()
        self.assertFalse(self.config.exists())

    def test_does_not_replace_live_plan_or_rebind_operation_id(self):
        self.enroll()
        original = self.config.read_bytes()
        new_op = {**self.plan, "operationId": "44444444-4444-4444-8444-444444444444"}
        with self.assertRaises(ValueError):
            self.enroll(new_op)
        with self.assertRaises(ValueError):
            self.enroll({**self.plan, "expiresAtUnixSeconds": 1950})
        self.assertEqual(self.config.read_bytes(), original)

    def test_expired_plan_can_be_replaced_but_never_reissued(self):
        self.enroll()
        with patch.object(maintenance.time, "time", return_value=1901):
            with self.assertRaises(ValueError):
                self.enroll({**self.plan, "expiresAtUnixSeconds": 2000})
            other = {**self.plan, "operationId": "44444444-4444-4444-8444-444444444444",
                     "expiresAtUnixSeconds": 2000}
            self.assertEqual(self.enroll(other)["status"], "enrolled")
        self.assertEqual(json.loads(self.config.read_bytes()), other)

    def test_abandoned_enrollment_reservation_cannot_be_superseded(self):
        original = maintenance.publish_enrollment_bytes
        def fail_config(path, raw, mode, **kwargs):
            if path == self.config:
                raise OSError("interrupted before config publication")
            return original(path, raw, mode, **kwargs)
        with patch.object(maintenance, "publish_enrollment_bytes", side_effect=fail_config):
            with self.assertRaises(OSError):
                self.enroll()
        self.assertFalse(self.config.exists())
        other = {**self.plan, "operationId": "44444444-4444-4444-8444-444444444444"}
        with self.assertRaisesRegex(ValueError, "other enrollment pending"):
            self.enroll(other)
        self.assertEqual(self.enroll()["status"], "enrolled")

    def test_rejects_modified_staged_artifact(self):
        self.enroll()
        artifact = self.state / "artifacts" / (PLAN["sourceCommitSha"] + ".tar.gz")
        artifact.write_bytes(b"corrupted")
        with self.assertRaises(ValueError):
            self.enroll()
        self.assertEqual(artifact.read_bytes(), b"corrupted")

    def test_drift_and_unresolved_receipt_block_enrollment(self):
        with patch.object(maintenance, "current_is", return_value=False):
            with self.assertRaises(ValueError):
                self.enroll()
        (self.state / (OP + ".json")).write_text(json.dumps({
            **self.plan, "planSha256": PIN, "status": "outcome_unknown", "phase": "installing",
            "snapshotSha256": "b" * 64,
        }))
        (self.state / (OP + ".json")).chmod(0o640)
        with self.assertRaises(ValueError):
            self.enroll()
        self.assertFalse(self.config.exists())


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
            with closing(sqlite3.connect(destination.as_uri() + "?mode=ro&immutable=1", uri=True)) as copy:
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
            with closing(sqlite3.connect(snapshot.as_uri() + "?mode=ro&immutable=1", uri=True)) as recovered:
                self.assertEqual(recovered.execute("PRAGMA integrity_check").fetchone(), ("ok",))
                self.assertEqual(recovered.execute("SELECT status FROM release_runs").fetchone(), ("succeeded",))
            with self.assertRaises((FileExistsError, ValueError)):
                maintenance.verified_snapshot(ledger, snapshot)
        finally:
            connection.close()



class SubmitObservabilityTest(unittest.TestCase):
    def test_emits_only_fixed_codes_and_preserves_broker_behavior(self):
        request = {"action": "submit", "operationId": OP, "planSha256": PIN}
        unit = "mcp-v3-oracle-runtime-maintenance@" + PIN + ".service"
        private = "private synthetic error"
        cases = [
            ("approval mismatch", {**PLAN, "operationId": "other"}, "inactive", None,
             ["PRECHECK_REJECTED"], "operation_conflict"),
            ("existing job", PLAN, "running", None,
             ["EXISTING_OPERATION_OBSERVED"], "running"),
            ("accepted", PLAN, "inactive", None,
             ["START_REQUESTED", "START_ACCEPTED"], "running"),
            ("nonzero", PLAN, "inactive", subprocess.CalledProcessError(1, "systemctl", stderr=private),
             ["START_REQUESTED", "START_EXIT_NONZERO"], None),
            ("timeout", PLAN, "inactive", subprocess.TimeoutExpired("systemctl", 1, stderr=private),
             ["START_REQUESTED", "START_TIMEOUT"], None),
            ("unknown", PLAN, "inactive", OSError(private),
             ["START_REQUESTED", "START_RESPONSE_UNKNOWN"], None),
        ]
        for name, plan, unit_state, error, codes, expected in cases:
            with self.subTest(name=name), \
                 patch.object(maintenance, "CONFIG") as config, \
                 patch.object(maintenance, "trusted", return_value=SimpleNamespace(st_mode=0o644, st_size=len(RAW))), \
                 patch.object(maintenance, "load_approval", return_value=plan), \
                 patch.object(maintenance, "read_maintenance_receipt", return_value=None), \
                 patch.object(maintenance, "maintenance_unit_state", return_value=(unit, unit_state)), \
                 patch.object(maintenance, "unit_command", side_effect=error) as start, \
                 patch("sys.stderr", new_callable=io.StringIO) as journal:
                config.read_bytes.return_value = RAW
                if error is not None:
                    with self.assertRaises(type(error)):
                        maintenance.broker_request(request)
                else:
                    self.assertEqual(maintenance.broker_request(request)["status"], expected)
                if "START_REQUESTED" in codes:
                    start.assert_called_once_with("--no-block", "--no-ask-password", "start", unit)
                else:
                    start.assert_not_called()
                self.assertEqual([json.loads(line) for line in journal.getvalue().splitlines()], [
                    {"event": "oracle_maintenance_submit", "operationId": OP, "planSha256": PIN, "code": code}
                    for code in codes
                ])


def load_tests(loader, tests, pattern):
    # Keep the published helper suite and the pinned workflow intact.
    if sys.platform == "linux":
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        try:
            for module in ("vm1_coordinator_admission_test", "vm1_sealed_test",
                           "vm1_provision_test", "vm1_reader_units_test", "vm1_stage_test",
                           "vm1_host_test", "vm1_handover_test", "vm1_reader_probe_test",
                           "vm1_exclusion_test", "vm1_legacy_guard_test", "vm1_offline_lease_test",
                           "vm1_process_test", "vm1_readback_test",
                           "vm1_owner_intent_test", "vm1_first_update_test", "vm1_first_witness_test",
                           "vm1_first_state_test", "vm1_first_host_session_test", "vm1_first_barrier_test",
                           "vm1_owner_recipient_test", "vm1_owner_ssh_test",
                           "vm1_writer_peer_test", "vm1_writer_window_test",
                           "vm1_writer_kernel_test", "vm1_writer_custody_test", "vm1_writer_service_test",
                           "vm1_writer_terminal_test",
                           "vm1_first_stage_test", "vm1_membership_test", "vm1_layout_test",
                           "vm1_parent_test", "vm1_bundle_test", "vm1_identities_test"):
                tests.addTests(loader.loadTestsFromName(module))
        finally:
            sys.path.pop(0)
    return tests


if __name__ == "__main__":
    unittest.main()
