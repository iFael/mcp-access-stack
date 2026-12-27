"""Exercise static provisioning below a private root. No privileged commands."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import vm1_provision as p
import vm1_preparer_bundle as bundle
from maintenance_with_sealed_slot import API, CHANNEL, pointer_maintenance_lock, save_receipt
from vm1_fixture import package
from sealed_pid1 import UNIT
from vm1_package import STATIC_PINS, prepare_files

REPO = Path(__file__).resolve().parents[1]


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Observer:
    def __init__(self):
        self.api = "a" * 32
        self.sealed = "absent"
        self.reloads = 0
        self.interrupt = lambda: None

    def readers(self):
        return self.api, "b" * 32

    def settled(self):
        pass

    def worker(self):
        return self.sealed

    def reload(self):
        self.reloads += 1
        self.interrupt()
        self.sealed = "idle" if self.unit.exists() else "absent"


class Provisioning(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.observer = Observer()
        self.data = {name: (REPO / ("deploy/linux" if name == UNIT else "tooling") / name).read_bytes()
                     for name in (UNIT, "preparer-worker.mjs", "preparer-contract.mjs")}
        self.p = p.Provision(self.root, self.data, self.observer)
        self.observer.unit = self.p.unit
        for folder in (self.p.unit.parent, self.p.worker.parent, self.p.slot.parent,
                       self.p.state, self.p.policy.parent, self.p.node.parent):
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.p.state.chmod(0o700)
        for name in (API, CHANNEL):
            path = self.p.unit.parent / name
            path.write_bytes((REPO / "deploy/linux" / name).read_bytes())
            path.chmod(0o644)
        self.p.policy.write_bytes((REPO / "deploy/linux/mcp-v3-oracle-sealed-maintenance-deny.rules").read_bytes())
        self.p.policy.chmod(0o644)
        self.p.node.write_bytes(b"synthetic inert node")
        self.p.node.chmod(0o755)
        self.enterContext(patch.object(p, "NODE_PIN", sha(self.p.node.read_bytes())))

    def images(self):
        return {str(f.relative_to(self.root)): (f.lstat().st_mode, f.lstat().st_ino,
                sha(f.read_bytes()) if f.is_file() else None) for f in self.root.rglob("*")}

    def unchanged(self, action):
        before, reloads = self.images(), self.observer.reloads
        with self.assertRaises((ValueError, OSError)):
            self.p.run(action)
        self.assertEqual((before, reloads), (self.images(), self.observer.reloads))

    def test_inspect_install_idempotency_and_exact_rollback(self):
        initial = self.images()
        self.assertEqual(self.p.run("inspect"), "absent")
        self.assertEqual(self.images(), initial)
        self.assertEqual(self.p.run("install"), "installed_inactive")
        self.assertEqual(self.observer.reloads, 1)
        self.assertEqual(set(x.name for x in self.p.worker.iterdir()),
                         {"node", "preparer-worker.mjs", "preparer-contract.mjs"})
        self.assertFalse(list(self.p.slot.iterdir()))
        for path, mode in ((self.p.worker, 0o755), (self.p.unit, 0o644), (self.p.slot, 0o700),
                           (self.p.worker / "node", 0o555), (self.p.worker / "preparer-worker.mjs", 0o444),
                           (self.p.worker / "preparer-contract.mjs", 0o444)):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
            if path.is_file():
                self.assertEqual(sha(path.read_bytes()), p.NODE_PIN if path.name == "node" else STATIC_PINS[path.name])
        installed = self.images()
        for action in ("inspect", "install"):
            self.assertEqual(self.p.run(action), "installed_inactive")
            self.assertEqual(self.images(), installed)
            self.assertEqual(self.observer.reloads, 1)
        self.assertEqual(self.p.run("rollback"), "absent")
        self.assertEqual(self.p.run("rollback"), "absent")
        self.assertEqual(self.observer.reloads, 2)
        final = self.images()
        final.pop(str((self.p.state / "maintenance.lock").relative_to(self.root)), None)
        self.assertEqual(initial, final)

    def test_missing_deny_or_legacy_allow_never_provisions(self):
        self.p.policy.unlink()
        self.unchanged("install")
        self.p.policy.write_bytes((REPO / "deploy/linux" / self.p.policy.name).read_bytes())
        self.unchanged("install")
        self.assertFalse(self.p.unit.exists())

    def test_release_reader_drift_and_unknown_unit_are_rejected(self):
        self.observer.sealed = "other"
        self.unchanged("install")
        self.observer.sealed = "absent"
        (self.p.unit.parent / CHANNEL).write_bytes(b"unexpected")
        self.unchanged("install")

    def test_files_cannot_be_supplied_by_controller_or_modified_bundle(self):
        for key in (*self.data, "extra"):
            with self.subTest(key=key):
                with patch.dict(self.data, {key: b"changed"}):
                    self.unchanged("install")
        self.p.node.write_bytes(b"not the approved node")
        self.unchanged("install")

    def test_untrusted_directory_and_target_collisions(self):
        self.p.worker.parent.chmod(0o777)
        self.unchanged("install")
        self.p.worker.parent.chmod(0o755)
        self.p.slot.symlink_to(self.p.state)
        self.unchanged("install")
        self.p.slot.unlink()
        self.p.unit.write_bytes(self.data[UNIT])
        self.unchanged("install")
        self.unchanged("rollback")

    def test_reserved_or_unknown_maintenance_blocks_every_change(self):
        (self.p.state / "broken.json").write_bytes(b"{}")
        self.unchanged("install")

    def history(self):
        # Same distribution as the aggregate administrator observation.
        # No identifiers, user data or snapshot bytes come from a host.
        self.p.state.chmod(0o750)
        self.enterContext(patch.object(p, "enrolled_group", return_value=os.getegid()))
        runtime = self.root / "opt/mcp-access-stack/update-control"
        releases = runtime / "releases"
        releases.mkdir(parents=True)
        runtime.chmod(0o755)
        releases.chmod(0o755)
        source = "5" * 40
        tree = package(source)
        prepare_files(releases / source, tree, lambda: None)
        self.link = runtime / "current"
        self.link.symlink_to("releases/" + source)
        self.enterContext(patch.object(p, "LEGACY_RELEASE", (source, sha(tree["manifest.json"])), create=True))
        (self.p.state / "snapshots").mkdir(mode=0o700)
        with pointer_maintenance_lock(self.p.state):
            pass
        self.receipts = []
        for i in range(1, 7):
            identity = f"20000000-0000-4000-8000-{i:012d}"
            path = self.p.state / (identity + ".json")
            receipt = dict(operationId=identity, planSha256=str(i)*64, expectedCurrentSha=str(i-1)*40,
                           sourceCommitSha=str(i)*40, artifactSha256="a"*64, snapshotSha256="b"*64,
                           pauseChannel=True, channelWasActive=True, expiresAtUnixSeconds=1700000000+i,
                           status="succeeded" if i != 6 else "failed",
                           phase="prepared" if i != 6 else "reader_restored")
            save_receipt(path, receipt)
            self.receipts.append((path, receipt))

    def original(self):
        """Use the test user's group for legacy state, with a separate verifier group."""
        self.history()
        group = os.getegid()
        self.enterContext(patch.object(p, "RUNTIME", self.link.parent))
        self.enterContext(patch.object(p, "STATE", self.p.state))
        self.enterContext(patch.object(p, "LEGACY_GROUP", group, create=True))
        self.enterContext(patch.object(p, "protected_directory", side_effect=self.p.directory))
        raw = self.link.lstat()
        stamp = (raw.st_ino, raw.st_mode, raw.st_nlink, raw.st_size, raw.st_ctime_ns, raw.st_mtime_ns)
        proof = "vm1-legacy-current-v1\n" + os.readlink(self.link) + "\n" + ",".join(map(str, stamp)) + "\n"
        self.enterContext(patch.object(p, "ORIGINAL_POINTER", sha(proof.encode("ascii")), create=True))
        self.enterContext(patch.object(os, "getegid", return_value=group + 1))

    def test_enrolled_pointer_is_only_an_origin_not_a_new_destination(self):
        self.original()
        before = self.images()
        self.assertEqual(p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True), self.link.lstat())
        with self.assertRaises(ValueError):
            p.checked_current(self.link, *p.LEGACY_RELEASE)
        self.assertEqual(before, self.images())

    def test_same_target_recreated_or_moved_to_another_root_does_not_match(self):
        self.original()
        other = self.root / "current"
        other.symlink_to(os.readlink(self.link))
        with self.assertRaises(ValueError):
            p.checked_current(other, *p.LEGACY_RELEASE, origin=True)
        os.replace(other, self.link)
        with self.assertRaises(ValueError):
            p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True)

    def test_legacy_service_group_cannot_become_the_publication_group(self):
        self.history()
        fields = list(self.link.lstat())
        fields[stat.ST_UID], fields[stat.ST_GID] = 0, 986
        with patch.object(os, "geteuid", return_value=0), patch.object(os, "getegid", return_value=986), \
                patch.object(Path, "lstat", return_value=os.stat_result(fields)), self.assertRaises(ValueError):
            p.checked_current(self.link, *p.LEGACY_RELEASE)

    def test_original_requires_enrollment_and_independent_digests(self):
        self.original()
        source, manifest = p.LEGACY_RELEASE
        for args in (("6"*40, manifest), (source, "0"*64)):
            with self.assertRaises(ValueError):
                p.checked_current(self.link, *args, origin=True)
        for change in (patch.object(p, "enrolled_group", return_value=p.LEGACY_GROUP+2),
                       patch.object(p, "LEGACY_GROUP", p.LEGACY_GROUP+1),
                       patch.object(p, "ORIGINAL_POINTER", "0"*64)):
            with change, self.assertRaises(ValueError):
                p.checked_current(self.link, source, manifest, origin=True)

    def test_original_requires_one_corresponding_terminal_legacy_receipt(self):
        self.original()
        path, row = self.receipts[4]
        for change in (dict(status="failed", phase="reader_restored"),
                       dict(sourceCommitSha="9"*40), dict(expiresAtUnixSeconds=int(time.time())+30),
                       dict(authority={}), dict(status="running", phase="installing")):
            save_receipt(path, dict(row, **change))
            with self.assertRaises(ValueError):
                p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True)
        save_receipt(path, row)
        p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True)
        other = self.receipts[1][0]
        save_receipt(other, dict(row, operationId=other.stem))
        with self.assertRaises(ValueError):
            p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True)
        other.unlink()
        path.unlink()
        with self.assertRaises(ValueError):
            p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True)

    def test_original_needs_the_protected_state_and_original_lock(self):
        self.original()
        self.p.state.chmod(0o700)
        with self.assertRaises(ValueError):
            p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True)
        self.p.state.chmod(0o750)
        (self.p.state / "maintenance.lock").unlink()
        with self.assertRaises((ValueError, OSError)):
            p.checked_current(self.link, *p.LEGACY_RELEASE, origin=True)

    def test_noncanonical_pointer_cannot_be_ignored_when_all_history_is_gone(self):
        self.history()
        for path, _ in self.receipts:
            path.unlink()
        real = Path.lstat
        def metadata(path):
            from types import SimpleNamespace
            row = real(path)
            if path == self.link:
                return SimpleNamespace(st_gid=row.st_gid+1, st_uid=row.st_uid, st_mode=row.st_mode)
            return row
        with patch.object(Path, "lstat", metadata), self.assertRaises(ValueError):
            self.p.run("inspect")

    def test_six_historical_receipts_are_kept_exact_with_existing_lock_and_snapshots(self):
        self.history()
        before = self.images()
        self.assertEqual(self.p.run("inspect"), "absent")
        self.assertEqual(self.p.run("install"), "installed_inactive")
        self.assertEqual(self.p.run("rollback"), "absent")
        self.assertEqual(before, self.images())

    def test_legacy_history_is_not_evidence_for_another_pointer(self):
        self.history()
        self.link.unlink()
        self.link.symlink_to("releases/" + "4"*40)
        self.unchanged("install")

    def test_matching_history_cannot_hide_a_changed_file_or_manifest(self):
        self.history()
        for name in ("services/oracle-release-orchestrator/dist/server.js", "manifest.json"):
            path = self.link / name
            original = path.read_bytes()
            path.write_bytes(b"unknown")
            self.unchanged("install")
            path.write_bytes(original)

    def test_pending_foreign_sealed_or_unexpired_preparation_is_never_historical(self):
        self.history()
        path, receipt = self.receipts[2]
        for changes in (dict(status="running", phase="installing"),
                        dict(status="outcome_unknown", phase="paused"),
                        dict(authority={}), dict(pointerIntent={}), dict(unexpected=True),
                        dict(expiresAtUnixSeconds=int(time.time())+3600),
                        dict(operationId=self.receipts[0][1]["operationId"]),
                        dict(channelWasActive=True, pauseChannel=False)):
            save_receipt(path, dict(receipt, **changes))
            self.unchanged("install")
        save_receipt(path, receipt)
        self.receipts[4][0].unlink()
        self.unchanged("install")

    def test_legacy_history_requires_the_original_administrative_group(self):
        self.history()
        self.p.state.chmod(0o700)
        self.unchanged("install")

    def test_legacy_history_cannot_change_while_held(self):
        self.history()
        path, receipt = self.receipts[0]
        push = self.p.stage_worker
        def changed():
            push()
            save_receipt(path, dict(receipt, artifactSha256="c"*64))
        with patch.object(self.p, "stage_worker", changed), self.assertRaises(ValueError):
            self.p.run("install")
        self.assertTrue(self.p.worker.exists())
        self.assertFalse(self.p.unit.exists())
        self.assertEqual(self.observer.reloads, 0)

    def test_same_maintenance_lock(self):
        with pointer_maintenance_lock(self.p.state):
            self.unchanged("install")

    def test_never_remove_active_or_unrecognized_content(self):
        self.p.run("install")
        self.observer.sealed = "running"
        self.unchanged("rollback")
        self.observer.sealed = "idle"
        for path in (self.p.slot / "plan.json", self.p.worker / "extra"):
            path.touch()
            self.unchanged("rollback")
            path.unlink()
        (self.p.worker / "node").chmod(0o755)
        self.unchanged("rollback")
        self.unchanged("install")

    def test_unknown_manager_result_is_reconciled_without_reinstall(self):
        def lost():
            raise TimeoutError
        self.observer.interrupt = lost
        with self.assertRaises(TimeoutError):
            self.p.run("install")
        before = self.images()
        self.observer.sealed = "idle"
        self.assertEqual(self.p.run("inspect"), "installed_inactive")
        self.assertEqual(self.images(), before)
        self.assertEqual(self.observer.reloads, 1)

    def test_readers_cannot_restart_during_reload(self):
        self.observer.interrupt = lambda: setattr(self.observer, "api", "f" * 32)
        with self.assertRaises(ValueError):
            self.p.run("install")

    def test_first_install_without_a_legacy_state_keeps_the_new_lock(self):
        self.p.state.rmdir()
        before = self.images()
        self.assertEqual(self.p.run("inspect"), "absent")
        self.assertEqual(before, self.images())
        self.assertEqual(self.p.run("install"), "installed_inactive")
        lock = self.p.state / "maintenance.lock"
        self.assertEqual(stat.S_IMODE(self.p.state.stat().st_mode), 0o700)
        identity = lock.stat().st_ino
        self.assertEqual(self.p.run("rollback"), "absent")
        self.assertEqual(identity, lock.stat().st_ino)

    def test_unknown_reload_needs_an_explicit_matching_action(self):
        def lost():
            raise TimeoutError
        self.observer.interrupt = lost
        with self.assertRaises(TimeoutError):
            self.p.run("install")
        before = self.images()
        self.assertEqual(self.p.run("inspect"), "install_reload_required")
        self.unchanged("rollback")
        self.observer.interrupt = lambda: None
        self.assertEqual(self.p.run("install"), "installed_inactive")
        self.assertEqual(before, self.images())
        self.observer.interrupt = lost
        with self.assertRaises(TimeoutError):
            self.p.run("rollback")
        self.assertEqual(self.p.run("inspect"), "rollback_reload_required")
        self.unchanged("install")
        self.observer.interrupt = lambda: None
        self.assertEqual(self.p.run("rollback"), "absent")

    def test_interrupted_cleanup_only_resumes_the_exact_retired_worker(self):
        self.p.run("install")
        normal = Path.unlink
        def stop(path, *args, **kwargs):
            if path.name == "preparer-contract.mjs":
                raise TimeoutError
            return normal(path, *args, **kwargs)
        with patch.object(Path, "unlink", stop), self.assertRaises(TimeoutError):
            self.p.run("rollback")
        self.assertFalse(self.p.worker.exists())
        self.assertEqual(self.p.run("inspect"), "cleanup_required")
        self.unchanged("install")
        foreign = self.p.retired / "keep"
        foreign.touch()
        self.unchanged("rollback")
        foreign.unlink()
        self.assertEqual(self.p.run("rollback"), "absent")
        self.assertFalse(self.p.retired.exists())
        self.assertEqual(self.observer.reloads, 2)

    def test_unknown_retirement_path_cannot_be_touched(self):
        self.p.run("install")
        self.p.retired.mkdir()
        self.unchanged("rollback")

    def test_active_legacy_operation_or_queued_job_is_not_idle(self):
        for index in (0, 1):
            observed = [(0, ""), (0, "")]
            observed[index] = (0, "nonempty")
            with patch.object(p, "run_system", side_effect=observed), self.assertRaises(ValueError):
                p.Manager().settled()

    def test_reader_properties_are_strict_and_independent(self):
        def read(*args):
            name = args[-1]
            row = dict(Id=name, LoadState="loaded", FragmentPath="/etc/systemd/system/" + name,
                       DropInPaths="", NeedDaemonReload="no", ActiveState="active", SubState="running",
                       MainPID="1" if name == API else "2", Job="", InvocationID=("a" if name == API else "b") * 32,
                       Result="success")
            if name == CHANNEL:
                row.update(changes)
            return 0, "".join(k + "=" + v + "\n" for k, v in row.items())
        changes = {}
        with patch.object(p, "run_system", read):
            self.assertEqual(p.Manager().readers(), (("1", "a" * 32), ("2", "b" * 32)))
            for changes in ({"Job": "3"}, {"MainPID": "1"}, {"InvocationID": "a" * 32},
                            {"Result": "failed"}, {"NeedDaemonReload": "yes"}, {"DropInPaths": "x"}):
                with self.assertRaises(ValueError):
                    p.Manager().readers()

    def test_legacy_state_keeps_its_existing_mode_and_lock(self):
        # The published unit owns a 0750 directory. Static provisioning
        # neither turns that into supervisor authority nor changes access.
        self.p.state.chmod(0o750)
        with patch.object(p, "enrolled_group", return_value=os.getegid()):
            self.assertEqual(self.p.run("install"), "installed_inactive")
            self.assertEqual(self.p.run("rollback"), "absent")
        self.assertEqual(stat.S_IMODE(self.p.state.lstat().st_mode), 0o750)
        with patch.object(p, "enrolled_group", return_value=os.getegid() + 1):
            self.unchanged("install")

    def test_no_colliding_unit_is_ever_overwritten(self):
        publish = self.p.publish_unit

        def interrupt():
            self.p.unit.write_bytes(b"concurrent")
            publish()

        with patch.object(self.p, "publish_unit", interrupt), self.assertRaises(FileExistsError):
            self.p.run("install")
        self.assertEqual(self.p.unit.read_bytes(), b"concurrent")
        self.assertEqual(self.observer.reloads, 0)
        self.unchanged("rollback")

    def test_interruption_before_publication_resumes_only_verified_files(self):
        with patch.object(self.p, "publish_unit", side_effect=TimeoutError), self.assertRaises(TimeoutError):
            self.p.run("install")
        self.assertEqual(self.p.run("inspect"), "staged")
        before = self.p.worker.stat().st_ino
        self.assertEqual(self.p.run("install"), "installed_inactive")
        self.assertEqual(before, self.p.worker.stat().st_ino)
        self.assertEqual(self.observer.reloads, 1)

    def test_read_only_inspection_refuses_a_hidden_or_invalid_unit(self):
        for folder in ("run/systemd/system", "usr/lib/systemd/system"):
            directory = self.root / folder
            directory.mkdir(parents=True)
            (directory / UNIT).write_bytes(b"conflict")
            self.unchanged("install")
            (directory / UNIT).unlink()
        self.p.unit.with_name(UNIT + ".d").mkdir()
        self.unchanged("install")

    def test_rejects_boot_links_before_publishing_even_with_empty_slot(self):
        for suffix in ("wants", "requires", "upholds"):
            folder = self.p.unit.parent / ("multi-user.target." + suffix)
            folder.mkdir()
            link = folder / UNIT
            link.symlink_to("../" + UNIT)
            self.unchanged("install")
            link.unlink()

    def test_prepared_pointer_must_not_be_treated_as_idle(self):
        from unittest.mock import Mock
        identity = "68ef6675-da62-43e1-b30c-e0058d9b8ff4"
        (self.p.state / (identity + ".json")).touch()
        prepared = {"operationId": identity, "status": "succeeded", "phase": "prepared"}
        with patch.object(p, "read_pointer_record", return_value=prepared), \
                patch.object(p, "validate_checkpoint", Mock()):
            self.unchanged("install")

    def test_inspect_does_not_report_ready_with_an_invalid_existing_lock(self):
        (self.p.state / "maintenance.lock").symlink_to(self.p.node)
        self.unchanged("inspect")

    def test_static_unit_must_have_no_other_loaded_activation_paths(self):
        row = {name: "" for name in p.PROPS}
        row.update(Id=UNIT, LoadState="loaded", FragmentPath="/etc/systemd/system/" + UNIT,
                   NeedDaemonReload="no", Type="oneshot", RemainAfterExit="yes",
                   ActiveState="inactive", SubState="dead", MainPID="0")
        values = {name: "" for name in p.REVERSE}
        def read(*args):
            if args[0] == "is-enabled":
                return 0, "static\n"
            fields = row if "Id," in args[3] else values
            return 0, "".join(k + "=" + v + "\n" for k, v in fields.items())
        with patch.object(p, "run_system", read):
            self.assertEqual(p.Manager().worker(), "idle")
            for name in values:
                values[name] = "multi-user.target"
                with self.assertRaises(ValueError):
                    p.Manager().worker()
                values[name] = ""

    def test_manager_cannot_start_or_select_a_unit(self):
        with patch.object(subprocess, "run") as call:
            for args in (("start", UNIT), ("start", API), ("stop", CHANNEL), ("reload",), ("show", "other")):
                with self.assertRaises(ValueError):
                    p.run_system(*args)
            call.assert_not_called()

    def test_bundle_reproducible_and_fail_closed_outside_host(self):
        path = self.root / "verify.pyz"
        data = bundle.build(REPO, "a" * 40)
        self.assertEqual(data, bundle.build(REPO, "a" * 40))
        path.write_bytes(data)
        with zipfile.ZipFile(path) as z:
            self.assertEqual(z.read("sourceCommit"), b"a" * 40)
            self.assertEqual(set(z.namelist()), {"sourceCommit", "__main__.py",
                "vm1_package.py", "vm1_authority.py", "maintenance_with_sealed_slot.py",
                "sealed_pid1.py", "sealed_slot.py", *("payload/" + n for n in p.PAYLOAD)})
            for name in p.PAYLOAD:
                self.assertEqual(z.read("payload/" + name), self.data[name])
        result = subprocess.run([sys.executable, "-I", "-B", str(path), "inspect"],
                                capture_output=True, timeout=10, cwd=self.root)
        self.assertEqual(result.returncode, 1)
        self.assertIn(b'"status": "blocked"', result.stdout)
        self.assertEqual(json.loads(result.stdout), {"status": "blocked", "check": "entry",
                                                  "activation": False, "maintenanceAuthorized": False})
        self.assertEqual(result.stderr, b"")

    def test_failure_reports_only_a_fixed_checkpoint_name(self):
        self.p.policy.unlink()
        with self.assertRaises(FileNotFoundError):
            self.p.run("inspect")
        self.assertEqual(self.p.check, "policy")

    def test_pid1_job_uses_the_production_provisioner(self):
        workflow = (REPO / ".github/workflows/vm1-sealed-preparer.yml").read_text()
        proof = (REPO / "deploy/linux/Test-McpVm1SealedPreparer.sh").read_text()
        self.assertIn("node-version: 26.10.0", workflow)
        for path in ("tooling/vm1_provision.py", "tooling/vm1_preparer_bundle.py"):
            self.assertIn("- " + path, workflow)
        self.assertTrue(proof.index("provision install") < proof.index('trial "$good" 0'))
        self.assertTrue(proof.index("provision rollback") > proof.rindex('trial "$good" 0'))
        self.assertNotIn("transient_fixture=True", proof)

    def test_cli_has_no_unattended_or_alternate_host_mode(self):
        for name in ("start", "activate", "enable", "prepare", "submit", "other"):
            self.unchanged(name)
        with patch("builtins.print"):
            self.assertNotEqual(p.main(["install"]), 0)


if __name__ == "__main__":
    unittest.main()
