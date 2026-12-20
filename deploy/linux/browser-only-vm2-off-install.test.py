"""Filesystem-only OFF installation tests. No signature, UID or Snap proof is simulated."""
import fcntl
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("install-browser-only-vm2-off.py")
spec = importlib.util.spec_from_file_location("installer", SCRIPT)
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
SOURCE = "a" * 40
STAGE_FILES = {
    "services/mcp-gateway/dist/browser-only-vm2-cli.js": b"// test bytes, not executed\n",
    "deploy/linux/mcp-vm2-snap-supervisor-preflight.py": b"# test bytes, not executed\n",
    "services/browser-worker/dist/server.js": b"// no browser started\n",
    "deploy/linux/browser-only-native-group/manifest.json": b"{}\n",
    "deploy/linux/mcp-vm2-snap-runtime-supervisor.py": b"# runtime supervisor fixture, not executed\n",
    "deploy/linux/browser-only-native-group/default-deny.json": b"[]\n",
    ("node_modules/" + "publisher-name-" * 12 + "/package.json"): b"{}\n",
}
def hash_bytes(value):
    return hashlib.sha256(value).hexdigest()

def pack_like_producer(parent):
    tree = parent / "tree"
    tree.mkdir()
    for rel, data in STAGE_FILES.items():
        p = tree / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        p.chmod(0o644)
    inventory = {"schemaVersion": 4, "kind": "browser-only-worker-ci-fixture", "sourceCommit": SOURCE,
                 "vm2Runtime": "off-only-no-authority",
                 "files": {path: hash_bytes(data) for path, data in STAGE_FILES.items()}}
    (tree / installer.INVENTORY).write_text(json.dumps(inventory))
    destination = parent / "payload.tar.gz"
    subprocess.run(
        ["/usr/bin/tar", "--format=posix", "--sort=name", "--numeric-owner", "--owner=0", "--group=0",
         "--mtime=@0", "--pax-option=delete=atime,delete=ctime", "-czf", str(destination), "-C", str(tree), "."],
        check=True, timeout=5,
    )
    return destination

def archive_tuple(archive):
    return (archive.stat().st_size, hash_bytes(archive.read_bytes()))

class InstallerTests(unittest.TestCase):
    def test_extracts_the_producers_posix_format_without_modes_or_post_extract_execution(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = pack_like_producer(root)
            stage = root / "candidate"
            stage.mkdir()
            installer.extract_qualified_archive(archive, stage, SOURCE, archive_tuple(archive))
            for path, data in STAGE_FILES.items():
                f = stage / path
                self.assertEqual(f.read_bytes(), data)
                self.assertEqual(f.stat().st_mode & 0o7777, 0o444)
            self.assertFalse((root / "current").exists())

    def test_rejects_unsafe_entries_even_with_matching_compressed_digest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage = root / "stage"
            stage.mkdir()
            archive = root / "payload.tar.gz"
            cases = [
                ("../escaped", tarfile.REGTYPE, {}, 0o644),
                ("/escaped", tarfile.REGTYPE, {}, 0o644),
                ("symlink", tarfile.SYMTYPE, {}, 0o644),
                ("hardlink", tarfile.LNKTYPE, {}, 0o644),
                ("fifo", tarfile.FIFOTYPE, {}, 0o644),
                ("pax", tarfile.REGTYPE, {"SCHILY.xattr.user.bad": "yes"}, 0o644),
                ("uid-mode", tarfile.REGTYPE, {}, 0o4644),
                ("pax-mode", tarfile.REGTYPE, {"path": "normal.txt"}, 0o4644),
                ("pax-overrides-uid", tarfile.REGTYPE, {"uid": "0"}, 0o644),
                ("pax-escape", tarfile.REGTYPE, {"path": "../outside"}, 0o644),
                ("writable", tarfile.REGTYPE, {}, 0o666),
            ]
            for path, kind, pax, mode in cases:
                with self.subTest(kind=kind, path=path):
                    with tarfile.open(archive, "w:gz", format=tarfile.PAX_FORMAT) as out:
                        item = tarfile.TarInfo(path)
                        item.type, item.mode, item.pax_headers = kind, mode, pax
                        if path == "pax-overrides-uid":
                            item.uid = 1
                        out.addfile(tarfile.TarInfo("previous-regular"))
                        if kind in (tarfile.LNKTYPE, tarfile.SYMTYPE):
                            item.linkname = "missing"
                        out.addfile(item)
                    with self.assertRaises(installer.Refused):
                        installer.extract_qualified_archive(archive, stage, SOURCE, archive_tuple(archive))
                    self.assertEqual(list(stage.iterdir()), [])
            self.assertFalse((root / "escaped").exists())

    def test_duplicate_and_trailing_member_and_stream_bounds_do_not_admit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "payload.tar.gz"
            stage = root / "stage"
            stage.mkdir()
            with tarfile.open(archive, "w:gz", format=tarfile.PAX_FORMAT) as out:
                for marker in [b"first", b"second"]:
                    item = tarfile.TarInfo("same")
                    item.size = len(marker)
                    out.addfile(item, io.BytesIO(marker))
            with self.assertRaisesRegex(installer.Refused, "DUPLICATE"):
                installer.extract_qualified_archive(archive, stage, SOURCE, archive_tuple(archive))
            self.assertEqual(list(stage.iterdir()), [])
            self.assertFalse((root / "current").exists())
            stage2 = root / "new"
            stage2.mkdir()
            with patch.object(installer, "MAX_EXPANDED", 64):
                with self.assertRaisesRegex(installer.Refused, "LIMIT"):
                    installer.extract_qualified_archive(archive, stage2, SOURCE, archive_tuple(archive))
            self.assertEqual(list(stage2.iterdir()), [])
            valid = pack_like_producer(root)
            tail = gzip.decompress(valid.read_bytes()) + b"not-a-zero-block".ljust(512, b"\0")
            valid.write_bytes(gzip.compress(tail))
            with self.assertRaisesRegex(installer.Refused, "TRAILING_ARCHIVE"):
                installer.extract_qualified_archive(valid, stage2, SOURCE, archive_tuple(valid))
            self.assertEqual(list(stage2.iterdir()), [])

    def test_compressed_bytes_must_match_before_any_file_is_extracted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = pack_like_producer(root)
            stage = root / "stage"
            stage.mkdir()
            with self.assertRaisesRegex(installer.Refused, "ARCHIVE_DIGEST"):
                installer.extract_qualified_archive(archive, stage, SOURCE, (archive.stat().st_size, "d" * 64))
            self.assertEqual(list(stage.iterdir()), [])

    def test_current_is_preserved_if_preflight_refuses_and_switch_is_atomic_after_qualification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            releases = root / "releases"
            releases.mkdir()
            previous = "release-" + "e" * 40 + "-" + "f" * 64
            (releases / previous).mkdir()
            current = root / "current"
            current.symlink_to("releases/" + previous)
            archive = pack_like_producer(root)
            size, digest = archive_tuple(archive)
            identity = (SOURCE, size, digest)
            calls = []
            def local_file_check_only(path):
                calls.append(path)
                self.assertTrue((path / "services/mcp-gateway/dist/browser-only-vm2-cli.js").is_file())
                self.assertEqual(os.readlink(current), "releases/" + previous)
                return False

            with self.assertRaisesRegex(installer.Refused, "PREFLIGHT"):
                installer.stage_and_switch(root, archive, identity, local_file_check_only)
            self.assertEqual(os.readlink(current), "releases/" + previous)
            self.assertEqual([p.name for p in releases.iterdir()], [previous])
            self.assertEqual(len(calls), 1)

            # This callback checks the filesystem transaction only; neither
            # trusted signature nor a real OFF preflight is claimed here.
            def filesystem_marker(path):
                self.assertEqual((path / installer.INVENTORY).is_file(), True)
                self.assertEqual(os.readlink(current), "releases/" + previous)
                return True
            result = installer.stage_and_switch(root, archive, identity, filesystem_marker)
            self.assertEqual(result, "release-" + SOURCE + "-" + digest)
            self.assertEqual(os.readlink(current), "releases/" + result)
            self.assertTrue((releases / previous).is_dir())
            self.assertTrue((releases / result / installer.INVENTORY).is_file())

    def test_uncertain_fsync_preserves_both_versions_and_reconciles_exact_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            releases = root / "releases"
            releases.mkdir()
            previous = "release-" + "e" * 40 + "-" + "f" * 64
            (releases / previous).mkdir()
            current = root / "current"
            current.symlink_to("releases/" + previous)
            archive = pack_like_producer(root)
            size, digest = archive_tuple(archive)
            identity = (SOURCE, size, digest)
            wanted = "release-" + SOURCE + "-" + digest
            real_flush = installer.flush_directory

            def interrupted_flush(path):
                if path == root:
                    raise OSError("test failure after replacement")
                real_flush(path)

            with patch.object(installer, "flush_directory", interrupted_flush):
                with self.assertRaisesRegex(installer.Refused, "SWITCH_OUTCOME_UNKNOWN"):
                    installer.stage_and_switch(root, archive, identity, lambda _: True)
            self.assertIn(os.readlink(current), ("releases/" + previous, "releases/" + wanted))
            self.assertTrue((releases / previous).is_dir())
            self.assertTrue((releases / wanted / installer.RECORD).is_file())
            self.assertEqual(installer.stage_and_switch(root, archive, identity, lambda _: True), wanted)
            self.assertEqual(os.readlink(current), "releases/" + wanted)

    def test_unknown_or_disabled_maintenance_gate_preserves_current(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            releases = root / "releases"
            releases.mkdir()
            previous = "release-" + "e" * 40 + "-" + "f" * 64
            (releases / previous).mkdir()
            current = root / "current"
            current.symlink_to("releases/" + previous)
            lock = root / "maintenance.lock"
            archive = pack_like_producer(root)
            size, digest = archive_tuple(archive)
            identity = (SOURCE, size, digest)
            def must_not_qualify(_):
                self.fail("unverified maintenance must never reach staged preflight")
            with patch.object(installer, "MAINTENANCE_UID", os.geteuid()):
                with self.assertRaisesRegex(installer.Refused, "MAINTENANCE_GATE_UNKNOWN"):
                    installer.install_with_maintenance(root, archive, identity, must_not_qualify, os.getegid())
                lock.touch(mode=0o440)
                lock.chmod(0o440)
                with patch.object(installer, "prove_persistent_mask"), patch.object(
                    installer, "bounded_child",
                    return_value=b"MainPID=0\nLoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n"
                ):
                    with self.assertRaisesRegex(installer.Refused, "UNIT_UNCONFIRMED"):
                        installer.install_with_maintenance(root, archive, identity, must_not_qualify, os.getegid())
                with patch.object(installer, "prove_persistent_mask"), patch.object(
                    installer, "bounded_child",
                    return_value=b"MainPID=0\nLoadState=not-found\nActiveState=inactive\nUnitFileState=\n"
                ):
                    with self.assertRaisesRegex(installer.Refused, "UNIT_UNCONFIRMED"):
                        installer.install_with_maintenance(root, archive, identity, must_not_qualify, os.getegid())
            self.assertEqual(os.readlink(current), "releases/" + previous)
            self.assertEqual([path.name for path in releases.iterdir()], [previous])

    def test_cooperative_launcher_and_installer_exclude_each_other_through_readback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            releases = root / "releases"
            releases.mkdir()
            lock = root / "maintenance.lock"
            lock.touch(mode=0o440)
            lock.chmod(0o440)
            archive = pack_like_producer(root)
            size, digest = archive_tuple(archive)
            identity = (SOURCE, size, digest)
            current = root / "current"
            real_read_current = installer.read_current
            def launcher_must_be_locked_out():
                with lock.open("rb") as competing:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(competing.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
            def readback(path):
                launcher_must_be_locked_out()
                return real_read_current(path)
            def local_preflight(_):
                launcher_must_be_locked_out()
                return True
            with patch.object(installer, "MAINTENANCE_UID", os.geteuid()), patch.object(
                installer, "prove_unit_inactive"
            ) as masked:
                with lock.open("rb") as earlier_launcher:
                    fcntl.flock(earlier_launcher.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
                    with self.assertRaisesRegex(installer.Refused, "MAINTENANCE_BUSY"):
                        installer.install_with_maintenance(root, archive, identity, local_preflight, os.getegid())
                    self.assertFalse(current.exists())
                    masked.assert_not_called()
                with patch.object(installer, "read_current", side_effect=readback):
                    wanted = installer.install_with_maintenance(root, archive, identity, local_preflight, os.getegid())
                self.assertEqual(masked.call_count, 2)
            self.assertEqual(os.readlink(current), "releases/" + wanted)
            with lock.open("rb") as later_launcher:
                fcntl.flock(later_launcher.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)

    def test_even_matching_inventory_cannot_omit_runtime_supervisor_or_default_deny(self):
        required = ("deploy/linux/mcp-vm2-snap-runtime-supervisor.py",
                    "deploy/linux/browser-only-native-group/default-deny.json")
        for missing in required:
            with self.subTest(missing=missing), tempfile.TemporaryDirectory() as temporary:
                base = Path(temporary)
                stage = base / "stage"
                stage.mkdir()
                files = {path: content for path, content in STAGE_FILES.items() if path != missing}
                with patch.dict(STAGE_FILES, files, clear=True):
                    archive = pack_like_producer(base)
                with self.assertRaisesRegex(installer.Refused, "MISSING_RUNTIME"):
                    installer.extract_qualified_archive(archive, stage, SOURCE, archive_tuple(archive))
                self.assertFalse((base / "current").exists())

if __name__ == "__main__":
    unittest.main()
