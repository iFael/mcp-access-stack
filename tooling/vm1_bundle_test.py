"""Offline checks of the administrator artifacts. No service or installation."""
import ast
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import vm1_preparer_bundle as bundle
import vm1_writer_install as installer
from vm1_writer_recovery import RecoveryBarrier, recovery_record

REPO = Path(__file__).resolve().parents[1]
SOURCE = "a"*40


def closure():
    pending = ["vm1_parent", "vm1_handover"]
    files = set()
    while pending:
        name = pending.pop() + ".py"
        path = REPO / "tooling" / name
        if name in files or not path.is_file():
            continue
        files.add(name)
        for node in ast.walk(ast.parse(path.read_bytes())):
            if isinstance(node, ast.ImportFrom):
                pending.append(node.module)
            if isinstance(node, ast.Import):
                pending.extend(alias.name for alias in node.names)
    return files


class Bundles(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.archive = self.root / "supervisor.zip"

    def test_library_has_only_the_exact_production_imports_and_commit(self):
        data = bundle.build_supervisor(REPO, SOURCE)
        self.assertEqual(data, bundle.build_supervisor(REPO, SOURCE))
        self.assertNotEqual(data, bundle.build_supervisor(REPO, "b"*40))
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            files = closure()
            self.assertIn("vm1_parent.py", files)
            self.assertIn("vm1_readback.py", files)
            self.assertFalse(any("test" in name or "fixture" in name for name in files))
            self.assertEqual(z.namelist(), sorted(files | {"sourceCommit"}))
            self.assertEqual(z.read("sourceCommit"), SOURCE.encode())
            for name in files:
                self.assertEqual(z.read(name), (REPO / "tooling" / name).read_bytes())
                self.assertEqual(z.getinfo(name).external_attr >> 16, 0o100400)

    def test_no_cli_and_import_without_checkout_listener_or_program(self):
        self.archive.write_bytes(bundle.build_supervisor(REPO, SOURCE))
        py = [sys.executable, "-I", "-B", "-S"]
        opts = dict(check=False, capture_output=True, timeout=15, cwd=self.root, env={"LC_ALL": "C"})
        attempt = subprocess.run([*py, str(self.archive), "prepare"], **opts)
        self.assertNotEqual(attempt.returncode, 0)
        self.assertIn(b"__main__", attempt.stderr)
        probe = """
import sys
def audit(event, args):
    if event in ("socket.__new__", "subprocess.Popen", "os.system", "os.exec", "os.fork"):
        raise AssertionError(event)
sys.addaudithook(audit)
sys.path.insert(0, sys.argv[1])
from vm1_parent import independent_host
from vm1_handover import handover
from vm1_membership import Sources, continuity
from vm1_readback import Readback
assert all(callable(c) for c in (independent_host, handover, Sources, Readback, continuity))
for name, module in sys.modules.items():
    if name.startswith(("sealed_", "vm1_", "maintenance_with_")):
        assert module.__file__.startswith(sys.argv[1] + "/")
"""
        result = subprocess.run([*py, "-c", probe, str(self.archive)], **opts)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout + result.stderr, b"")
        self.assertEqual(list(self.root.iterdir()), [self.archive])

    def test_roles_are_import_only_separate_from_stage_and_supervisor(self):
        data = bundle._build(REPO, SOURCE, "vm1_identities")
        self.assertEqual(data, bundle._build(REPO, SOURCE, "vm1_identities"))
        self.assertNotEqual(data, bundle._build(REPO, "b"*40, "vm1_identities"))
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            self.assertEqual(z.namelist(), sorted(["sourceCommit", *(k+".py" for k in bundle.ROLES),
                                                  *("payload/"+k for k in bundle.PAYLOAD)]))
            self.assertEqual(z.read("sourceCommit"), SOURCE.encode())
            for name in bundle.ROLES:
                self.assertEqual(z.read(name+".py"), (REPO / "tooling" / (name+".py")).read_bytes())
            for entry in ("__main__.py", "vm1_first_stage.py", "stage.pyz", "vm1_parent.py"):
                self.assertNotIn(entry, z.namelist())
        for entry in ("vm1_provision", "vm1_layout", "vm1_stage", None):
            with zipfile.ZipFile(io.BytesIO(bundle._build(REPO, SOURCE, entry))) as z:
                self.assertNotIn("vm1_identities.py", z.namelist())
                self.assertNotIn("vm1_role_checks.py", z.namelist())
        self.archive.write_bytes(data)
        py = [sys.executable, "-I", "-B", "-S"]
        opts = dict(capture_output=True, timeout=5, cwd=self.root, env={"LC_ALL":"C"})
        self.assertNotEqual(subprocess.run([*py, str(self.archive), "prepare"], **opts).returncode, 0)
        probe = "import sys; sys.path.insert(0,sys.argv[1]); import vm1_identities"
        result = subprocess.run([*py, "-c", probe, str(self.archive)], **opts)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(list(self.root.iterdir()), [self.archive])

    def test_writer_guardian_bundle_keeps_normal_host_packages_unchanged(self):
        units = bundle.GUARDIAN_UNITS
        data = bundle.build_guardian(REPO, SOURCE)
        self.assertEqual(data, bundle.build_guardian(REPO, SOURCE))
        self.assertNotEqual(data, bundle.build_guardian(REPO, "b"*40))
        with zipfile.ZipFile(io.BytesIO(data)) as outer:
            self.assertEqual(outer.namelist(), sorted(("guardian.pyz", "sourceCommit", "install-guardian.py", *units)))
            self.assertEqual(outer.read("sourceCommit"), SOURCE.encode())
            for unit in units:
                supplied = outer.read(unit)
                self.assertEqual(supplied, (REPO / "deploy/linux" / unit).read_bytes())
                self.assertNotIn(b"[Install]", supplied)
                self.assertIn(b"RefuseManualStart=yes", supplied)
                self.assertNotIn(b"/lab", supplied)
            capsule = self.root / "guardian.pyz"
            capsule.write_bytes(outer.read(capsule.name))
        with zipfile.ZipFile(capsule) as inner:
            self.assertIn("vm1_writer_service.py", inner.namelist())
            self.assertEqual(inner.read("sourceCommit"), SOURCE.encode())
            self.assertEqual(inner.read("__main__.py"), (REPO / "tooling/vm1_writer_recovery.py").read_bytes())
            self.assertFalse(any("test" in name or "fixture" in name or name.startswith("payload/")
                                 for name in inner.namelist()))
        for entry in ("vm1_provision", "vm1_layout", "vm1_stage", "vm1_identities", None):
            with zipfile.ZipFile(io.BytesIO(bundle._build(REPO, SOURCE, entry))) as prior:
                self.assertFalse(any(name.startswith("vm1_writer_") or name in units or name == "guardian.pyz"
                                     for name in prior.namelist()))

        for arg, expected in (("gate-api", 47), ("gate-channel", 47), ("activate", 64)):
            proc = subprocess.run([sys.executable, "-I", "-B", "-S", str(capsule), arg],
                                  cwd=self.root, env={"LC_ALL": "C"}, capture_output=True, timeout=5)
            self.assertEqual((proc.returncode, proc.stdout, proc.stderr), (expected, b"", b""))

    def test_writer_guardian_cannot_issue_or_adopt_a_recovery_from_this_boot(self):
        from vm1_authority import compact

        old_boot = "1"*32
        boot = "2"*32
        row = dict(kind="vm1-writer-recovery-v1", originBoot=old_boot, sourceCommit=SOURCE)
        self.assertEqual(recovery_record(compact(row), boot, SOURCE), row)
        with self.assertRaises(ValueError):
            recovery_record(compact(row), old_boot, SOURCE)
        with self.assertRaises(ValueError):
            recovery_record(compact(row), boot, "b"*40)
        with self.assertRaises(ValueError):
            recovery_record(compact(dict(row, permits=True)), boot, SOURCE)
        barrier = object.__new__(RecoveryBarrier)
        self.assertIs(barrier._permit(2, 3), False)
        with self.assertRaises(ValueError):
            barrier.bind(None)
        with self.assertRaises(ValueError):
            barrier.allow_next_api(0)

    def test_guardian_installer_pins_archive_and_writes_only_the_new_files(self):
        from hashlib import sha256

        raw = bundle.build_guardian(REPO, SOURCE)
        pin = sha256(raw).hexdigest()
        package = installer.payload(raw, pin, SOURCE)
        self.assertEqual(set(package), {"guardian.pyz", *installer.UNITS})
        with self.assertRaises(ValueError):
            installer.payload(raw + b"unreviewed", pin, SOURCE)
        with self.assertRaises(ValueError):
            installer.payload(raw, pin, "b"*40)

        program = self.root / "libexec" / "guardian"
        system = self.root / "system"
        program.parent.mkdir()
        system.mkdir()
        with (patch.object(installer, "PROGRAM", program), patch.object(installer, "SYSTEM", system),
              patch.object(installer, "protected_directory"), patch.object(installer, "readers", return_value="live"),
              patch.object(installer.os, "getresuid", return_value=(0, 0, 0)),
              patch.object(installer.os, "getresgid", return_value=(0, 0, 0)),
              patch.object(installer.socket, "gethostname", return_value="mcp-access-stack"),
              patch.object(installer, "_write") as write):
            occupied = system / installer.UNITS[0]
            occupied.write_bytes(b"existing unit")
            with self.assertRaises(ValueError):
                installer.install(package)
            self.assertFalse(program.exists())
            self.assertEqual(occupied.read_bytes(), b"existing unit")
            write.assert_not_called()
            occupied.unlink()

            installer.install(package)
            self.assertTrue(program.is_dir())
            self.assertEqual([call.args for call in write.call_args_list], [
                (program, "guardian.pyz", package["guardian.pyz"], 0o444),
                *((system, unit, package[unit], 0o644) for unit in installer.UNITS),
            ])

    def test_guardian_write_is_no_clobber(self):

        name = installer.UNITS[0]
        path = self.root / name
        path.write_bytes(b"original")
        with self.assertRaises(FileExistsError):
            installer._write(self.root, name, b"competing", 0o644)
        self.assertEqual(path.read_bytes(), b"original")

    def test_inactive_guardian_upgrade_atomically_preserves_original_capsule(self):
        from hashlib import sha256

        old = bundle.build_guardian(REPO, SOURCE)
        new = bundle.build_guardian(REPO, "b"*40)
        previous = installer.payload(old, sha256(old).hexdigest(), SOURCE)["guardian.pyz"]
        candidate = installer.payload(new, sha256(new).hexdigest(), "b"*40)
        current = self.root / installer.CURRENT
        backup = self.root / installer.PREVIOUS
        current.write_bytes(previous)
        old_inode = current.stat().st_ino

        def stage(folder, name, data, mode):
            self.assertEqual(mode, 0o444)
            self.assertEqual(current.stat().st_ino, old_inode)
            with (folder / name).open("xb") as f:
                f.write(data)

        with (patch.object(installer, "PROGRAM", self.root), patch.object(installer, "_original_host"),
              patch.object(installer, "protected_directory"), patch.object(installer, "readers", return_value="live"),
              patch.object(installer, "BASELINE_CAPSULE", sha256(previous).hexdigest()),
              patch.object(installer, "_inactive_units") as units,
              patch.object(installer, "_read_installed", lambda path, _: path.read_bytes()),
              patch.object(installer, "_write", side_effect=stage) as write):
            installer.upgrade_inactive(candidate)
            self.assertEqual(current.read_bytes(), candidate["guardian.pyz"])
            self.assertEqual(backup.read_bytes(), previous)
            self.assertEqual(backup.stat().st_ino, old_inode)
            self.assertEqual(units.call_count, 3)
            with self.assertRaises(ValueError):
                installer.upgrade_inactive(candidate)
            installer.restore_inactive(candidate)
            self.assertEqual(current.read_bytes(), previous)
            self.assertEqual(current.stat().st_ino, old_inode)
            self.assertEqual(backup.read_bytes(), candidate["guardian.pyz"])
            with self.assertRaises(ValueError):
                installer.restore_inactive(candidate)
            write.assert_called_once_with(self.root, installer.PREVIOUS, candidate["guardian.pyz"], 0o444)

    def test_inactive_guardian_upgrade_stops_before_exchange_if_reader_changes(self):
        from hashlib import sha256

        old = bundle.build_guardian(REPO, SOURCE)
        new = bundle.build_guardian(REPO, "c"*40)
        previous = installer.payload(old, sha256(old).hexdigest(), SOURCE)["guardian.pyz"]
        candidate = installer.payload(new, sha256(new).hexdigest(), "c"*40)
        current = self.root / installer.CURRENT
        current.write_bytes(previous)
        with (patch.object(installer, "PROGRAM", self.root), patch.object(installer, "_original_host"),
              patch.object(installer, "protected_directory"),
              patch.object(installer, "BASELINE_CAPSULE", sha256(previous).hexdigest()),
              patch.object(installer, "_inactive_units"),
              patch.object(installer, "readers", side_effect=["live", "changed"]),
              patch.object(installer, "_read_installed", lambda path, _: path.read_bytes()),
              patch.object(installer, "_write", side_effect=lambda root, name, data, _: (root / name).write_bytes(data)),
              patch.object(installer, "_exchange") as exchange):
            with self.assertRaises(ValueError):
                installer.upgrade_inactive(candidate)
            self.assertEqual(current.read_bytes(), previous)
            exchange.assert_not_called()

    def test_guardian_recovery_record_must_be_provably_absent(self):
        unknown = unittest.mock.Mock()
        unknown.lstat.side_effect = PermissionError("recovery directory is unavailable")
        with patch.object(installer, "RECOVERY", unknown):
            with self.assertRaises(PermissionError):
                installer._no_recovery_record()

    def test_unknown_entry_or_missing_module_is_rejected(self):
        with self.assertRaises(ValueError):
            bundle._build(REPO, SOURCE, "vm1_fixture")
        with self.assertRaises(ValueError):
            bundle.build_supervisor(REPO, "branch")
        folder = self.root / "tooling"
        folder.mkdir()
        for name in closure():
            shutil.copyfile(REPO / "tooling" / name, folder / name)
        self.assertEqual(bundle.build_supervisor(self.root, SOURCE), bundle.build_supervisor(REPO, SOURCE))
        path = folder / "vm1_reader_probe.py"
        path.unlink()
        with self.assertRaises(ValueError):
            bundle.build_supervisor(self.root, SOURCE)
        path.symlink_to(REPO / "tooling" / path.name)
        with self.assertRaises(ValueError):
            bundle.build_supervisor(self.root, SOURCE)

    def checkout(self, original):
        def checkout(argv, **kwargs):
            self.assertEqual(kwargs["cwd"], REPO)
            if "branch" in argv:
                return "main\n"
            if "rev-parse" in argv:
                return SOURCE + "\n"
            if "status" in argv:
                return ""
            self.assertIn("cat-file", argv)
            self.assertIn("--no-replace-objects", argv)
            self.assertTrue(argv[-1].startswith(SOURCE + ":"))
            return original(REPO / argv[-1][41:])
        return checkout

    def test_cli_refuses_to_pack_bytes_absent_from_the_pinned_commit(self):
        # Even clean status is insufficient evidence of every input byte.
        target = REPO / "tooling" / "vm1_package.py"
        original = Path.read_bytes

        def modified(path):
            return original(path) + (b"\n# hidden edit\n" if path == target else b"")

        with patch.object(Path, "read_bytes", modified), patch.object(subprocess, "check_output", self.checkout(original)), \
                patch.object(os, "geteuid", return_value=1500):
            for mode in ([], ["--stage"], ["--supervisor"], ["--layout"], ["--roles"]):
                with self.subTest(mode=mode), self.assertRaises(ValueError):
                    bundle.main([SOURCE, str(self.archive), *mode])
                self.assertFalse(self.archive.exists())

    def test_checks_each_module_and_never_replaces_an_existing_output(self):
        with patch.object(subprocess, "check_output", side_effect=self.checkout(Path.read_bytes)) as git, \
                patch.object(os, "geteuid", return_value=1500), patch("builtins.print") as output:
            args = [SOURCE, str(self.archive), "--supervisor"]
            bundle.main(args)
            paths = [call.args[0][-1] for call in git.call_args_list if "cat-file" in call.args[0]]
            self.assertEqual(sorted(paths), sorted(SOURCE + ":tooling/" + name for name in closure()))
            data = self.archive.read_bytes()
            self.assertEqual(data, bundle.build_supervisor(REPO, SOURCE))
            output.assert_called_once_with(bundle.digest(data))
            with self.assertRaises(FileExistsError):
                bundle.main(args)
            self.assertEqual(self.archive.read_bytes(), data)
            for mode in ("--activate", "--serve", "--install", "", "--stage --supervisor"):
                with self.subTest(mode=mode), self.assertRaises(ValueError):
                    bundle.main([*args[:2], mode])


if __name__ == "__main__":
    unittest.main()
