"""Private Linux fixtures only. No service, credential, network or elevated access."""
import fcntl
from io import BytesIO
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import vm1_layout as layout
import vm1_preparer_bundle as bundle
import vm1_provision as provision
import vm1_provision_test as fixture
from maintenance_with_sealed_slot import pointer_maintenance_lock
from vm1_authority import digest

REPO = Path(__file__).resolve().parents[1]
SOURCE = "a" * 40
ERRORS = ValueError, OSError


class Layout(unittest.TestCase):
    def setUp(self):
        self.assertNotEqual(os.geteuid(), 0)
        parent = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(tempfile, "tempdir", parent))
        self.case = f = fixture.Provisioning()
        self.addCleanup(f.doCleanups)
        f.setUp()
        f.history()
        self.assertEqual(f.p.run("install"), "installed_inactive")
        self.enterContext(patch.object(layout, "LEGACY_RELEASE", provision.LEGACY_RELEASE))
        self.enterContext(patch.object(layout, "LEGACY_GROUP", os.getegid()))
        self.enterContext(patch.object(layout, "enrolled_group", return_value=os.getegid()))
        self.check_binding = self.enterContext(patch.object(layout, "no_worker_decision"))
        self.enterContext(patch("vm1_exclusion.verify_proc"))
        self.p = p = layout._Layout(f.p, bundle.build_stage(REPO, SOURCE))
        p.verifier.parent.mkdir(mode=0o755, parents=True)
        for folder in (p.verifier.parent, *p.verifier.parent.parents):
            folder.chmod(0o755)
            if folder == f.root:
                break
        p.verifier.write_bytes(b"inert verifier")
        p.verifier.chmod(0o400)
        self.enterContext(patch.object(layout, "VERIFIER", digest(p.verifier.read_bytes())))
        self.lock = f.p.state / "maintenance.lock"
        self.snapshot = f.p.state / "snapshots" / "protected"
        self.snapshot.write_bytes(b"old")
        self.initial = f.images()
        self.reloads = f.observer.reloads

    def tearDown(self):
        self.assertEqual(self.case.observer.reloads, self.reloads)

    def planned(self):
        status, stamp = self.p.run("inspect")
        self.assertEqual(status, "absent")
        self.assertRegex(stamp, r"^[0-9a-f]{64}$")
        return stamp

    def deny(self, action, expected=None):
        before = self.case.images()
        with self.assertRaises(ERRORS):
            self.p.run(action, expected)
        self.assertEqual(self.case.images(), before)

    def test_exact_new_paths_then_private_withdrawal_preserves_existing_layout(self):
        p = self.p
        stamp = self.planned()
        self.assertEqual(self.case.images(), self.initial)
        label, receipt = p.run("prepare", stamp)
        self.assertEqual(label, "prepared_inactive")
        self.assertNotEqual(receipt, stamp)
        self.assertEqual(p.run("inspect"), ("present", None))
        for path in (p.sealed, p.artifacts):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
            self.assertEqual(list(path.iterdir()), [])
        self.assertEqual(p.program.read_bytes(), bundle.build_stage(REPO, SOURCE))
        self.assertEqual(stat.S_IMODE(p.program.stat().st_mode), 0o444)
        self.assertEqual(p.program.stat().st_nlink, 1)
        self.deny("prepare", stamp)
        self.deny("withdraw", stamp)
        self.assertEqual(p.run("withdraw", receipt), ("withdrawn", None))
        self.assertEqual(self.case.images(), self.initial)
        self.deny("withdraw", receipt)
        self.deny("prepare", stamp)

    def test_layout_is_an_import_only_package_with_the_independent_stage(self):
        data = bundle._build(REPO, SOURCE, "vm1_layout")
        self.assertEqual(data, bundle._build(REPO, SOURCE, "vm1_layout"))
        with ZipFile(BytesIO(data)) as z:
            self.assertEqual(z.read("stage.pyz"), self.p.stage)
            self.assertEqual(z.namelist(), sorted(["sourceCommit", "stage.pyz",
                *(k + ".py" for k in bundle.LAYOUT), *("payload/" + k for k in provision.PAYLOAD)]))
        path = self.case.root / "layout.zip"
        path.write_bytes(data)
        for args in ((str(path), "prepare"), ("-c", "import sys; sys.path.insert(0,sys.argv[1]); "
                   "import vm1_layout; vm1_layout.open_layout(sys.argv[2])", str(path), digest(self.p.stage))):
            r = subprocess.run([sys.executable, "-I", "-B", "-S", *args],
                               capture_output=True, timeout=10, env={}, cwd=self.case.root)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(b"__main__" if len(args) == 2 else b"ValueError", r.stderr)

    def test_inspection_does_not_issue_a_removal_token_for_an_existing_layout(self):
        for path in self.p.paths[:2]:
            path.mkdir(mode=0o700)
        self.p.program.write_bytes(self.p.stage)
        self.p.program.chmod(0o444)
        self.assertEqual(self.p.run("inspect"), ("present", None))
        for action in ("prepare", "withdraw", "install", "repair", "reload", "activate"):
            self.deny(action)
            self.deny(action, "0" * 64)

    def test_existing_or_substituted_program_is_never_opened_for_writing(self):
        program = self.p.program
        stamp = self.planned()
        for create in (lambda: program.symlink_to(self.p.verifier),
                       lambda: program.write_bytes(self.p.stage),
                       lambda: program.symlink_to("missing")):
            create()
            self.deny("prepare", stamp)
            program.unlink()
        program.write_bytes(b"inert")
        program.chmod(0o444)
        self.deny("prepare", stamp)

    def test_partial_layout_cannot_be_retried_or_rolled_back_on_assumption(self):
        stamp = self.planned()
        original = os.mkdir

        def fail(name, *args, **kwargs):
            if name == self.p.artifacts.name:
                raise OSError("storage unavailable")
            return original(name, *args, **kwargs)

        with patch.object(os, "mkdir", fail), self.assertRaises(OSError):
            self.p.run("prepare", stamp)
        self.assertEqual(self.p.run("inspect"), ("partial", None))
        self.assertTrue(self.p.sealed.is_dir())
        self.assertFalse(self.p.artifacts.exists() or self.p.program.exists())
        for action in ("prepare", "withdraw"):
            self.deny(action, stamp)

    def test_original_lock_required_and_checked_during_every_step(self):
        with pointer_maintenance_lock(self.case.p.state, existing=True):
            self.deny("inspect")
        self.lock.unlink()
        self.deny("inspect")
        self.assertFalse(self.lock.exists())

    def test_lost_kernel_lock_cannot_be_recovered_by_reopening(self):
        stamp = self.planned()
        original = os.mkdir

        def lose(name, *args, **kwargs):
            original(name, *args, **kwargs)
            fd, _ = layout.kernel_lock(self.lock)
            fcntl.flock(fd, fcntl.LOCK_UN)

        with patch.object(os, "mkdir", lose), self.assertRaises(ValueError):
            self.p.run("prepare", stamp)
        self.assertTrue(self.p.sealed.exists())
        self.assertFalse(self.p.artifacts.exists() or self.p.program.exists())

    def test_no_named_fallback_without_anonymous_support(self):
        with patch.object(layout, "_anonymous", side_effect=OSError):
            self.deny("prepare", self.planned())

    def test_receipt_snapshot_reader_worker_and_approval_drift(self):
        stamp = self.planned()
        self.check_binding.side_effect = ValueError
        self.deny("prepare", stamp)
        self.check_binding.side_effect = None
        with patch.object(self.case.observer, "api", "c"*32):
            self.deny("prepare", stamp)
        with patch.object(self.case.observer, "sealed", "stale"):
            self.deny("prepare", stamp)
        self.snapshot.write_bytes(b"new")
        self.deny("prepare", stamp)
        stamp = self.planned()
        self.case.receipts[0][0].unlink()
        self.deny("prepare", stamp)
        self.deny("inspect")

    def test_modified_or_occupied_targets_block_withdrawal_even_if_emptied(self):
        _, receipt = self.p.run("prepare", self.planned())
        marker = self.p.sealed / "occupied"
        marker.touch()
        self.deny("withdraw", receipt)
        marker.unlink()
        self.deny("withdraw", receipt)
        self.assertTrue(self.p.program.exists())

    def test_an_identical_replacement_program_is_not_the_receipted_inode(self):
        _, receipt = self.p.run("prepare", self.planned())
        replacement = self.case.root / "other.pyz"
        replacement.write_bytes(self.p.stage)
        replacement.chmod(0o444)
        replacement.replace(self.p.program)
        self.deny("withdraw", receipt)

    def test_altered_verifier_or_occupied_slot_stops_before_creation(self):
        stamp = self.planned()
        marker = self.case.p.slot / "archive.tar.gz"
        marker.touch()
        self.deny("prepare", stamp)
        marker.unlink()
        self.p.verifier.chmod(0o600)
        self.deny("inspect")
        self.deny("prepare", stamp)

    def test_preexisting_symlink_mode_or_shared_directory_is_not_repaired(self):
        target = self.p.sealed
        stamp = self.planned()
        target.symlink_to(self.case.p.slot)
        self.deny("inspect")
        self.deny("prepare", stamp)
        target.unlink()
        target.mkdir(mode=0o700)
        target.chmod(0o750)
        self.deny("inspect")
        self.deny("prepare", stamp)


if __name__ == "__main__":
    unittest.main()
