"""Filesystem-only OFF installation tests. No signature, UID or Snap proof is simulated."""
from contextlib import contextmanager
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
from types import SimpleNamespace
from unittest import mock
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
            stage.mkdir(mode=0o700)
            previous_umask = os.umask(0o077)
            try:
                installer.extract_qualified_archive(archive, stage, SOURCE, archive_tuple(archive))
            finally:
                os.umask(previous_umask)
            self.assertEqual(stage.stat().st_mode & 0o7777, 0o700)
            for base, dirs, files in os.walk(stage):
                for dirname in dirs:
                    path = Path(base) / dirname
                    self.assertEqual(path.stat().st_mode & 0o7777, 0o755, str(path.relative_to(stage)))
                for filename in files:
                    path = Path(base) / filename
                    self.assertEqual(path.stat().st_mode & 0o7777, 0o444, str(path.relative_to(stage)))
            for path, data in STAGE_FILES.items():
                f = stage / path
                self.assertEqual(f.read_bytes(), data)
                self.assertEqual(f.stat().st_mode & 0o7777, 0o444)
            self.assertFalse(os.path.lexists(root / "current"))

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

class BoundaryTests(unittest.TestCase):
    source = "a" * 40
    machine = "b" * 32
    fixture_uid = 994
    fixture_gid = os.getegid()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "releases").mkdir()
        (self.root / "quarantine").mkdir(mode=0o700)
        self.lock = self.root / "maintenance.lock"
        self.lock.touch()
        self.lock.chmod(0o440)
        self.archive_name = "mcp-vm2-browser-only-off-" + self.source + ".tar.gz"
        self.location = self.root / self.archive_name
        self.policy = {
            "schemaVersion": 1, "enabled": True, "machineId": self.machine,
            "uid": self.fixture_uid, "gid": self.fixture_gid,
            "nodeSha256": "c" * 64, "verifierSha256": "d" * 64,
        }
        self.prepare = lambda: None
        self.proof_status = "verified-off-artifact-only"
        self.qualify = lambda: None
        self.reads = 0
        self.owner_uid = os.geteuid()
        for obj, name, value in [
            (installer, "ROOT", self.root),
            (installer, "MAINTENANCE_UID", self.owner_uid),
            (installer, "prove_unit_inactive", lambda: None),
            (installer, "read_policy", self.read_policy),
            (installer, "protect_path", self.protect_path),
            (installer, "fixed_file", self.fixed_file),
            (installer, "copy_hash", self.copy_hash),
            (installer, "bounded_child", self.child),
            (installer, "quarantine_input", self.ingest),
            (installer.pwd, "getpwnam", lambda _: SimpleNamespace(pw_uid=self.fixture_uid,
                                                            pw_gid=self.fixture_gid, pw_shell="/sbin/nologin")),
        ]:
            p = mock.patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.original_path = installer.Path
        def fixture_path(path):
            if path == "/etc/machine-id":
                path = self.root / "machine-id"
            return self.original_path(path)
        p = mock.patch.object(installer, "Path", fixture_path)
        p.start()
        self.addCleanup(p.stop)
        (self.root / "machine-id").write_text(self.machine + "\n")
        # Keep installer's actual filesystem ownership checks intact. Elevation
        # belongs to the real CLI; only its precondition is simulated here.
        old_ensure = installer.ensure
        p = mock.patch.object(installer, "ensure", lambda cond, code:
                              old_ensure(cond or code == "VM2_OFF_PRIVILEGED_BOOTSTRAP_REQUIRED", code))
        p.start()
        self.addCleanup(p.stop)
        self.make_archive()

    def read_policy(self, path):
        if path == installer.HOST_POLICY:
            self.reads += 1
            if self.reads > 1:
                with self.lock.open("rb") as fd:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(fd.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
            return self.policy.copy()
        if path == installer.SLOT_POLICY:
            return {"slotId": "auxiliary", "uid": self.fixture_uid, "ownerScope": "fixture"}
        if path == installer.ARTIFACT_POLICY:
            return {"sourceCommit": self.source}
        self.fail("Unexpected policy read")

    def protect_path(self, path, file=False):
        if path == installer.NODE or path == installer.VERIFIER:
            return None
        return path.stat()

    plain_open = staticmethod(installer.fixed_file)
    plain_hash = staticmethod(installer.copy_hash)

    def fixed_file(self, path, directory_fd=None):
        if path == installer.NODE:
            f = io.BytesIO()
            f.fixture_digest = "c" * 64
            return f
        if path == installer.VERIFIER:
            f = io.BytesIO()
            f.fixture_digest = "d" * 64
            return f
        return self.plain_open(path, directory_fd)

    def copy_hash(self, source, maximum, dest=None):
        if hasattr(source, "fixture_digest"):
            return 1, source.fixture_digest
        return self.plain_hash(source, maximum, dest)

    def make_archive(self):
        files = {entry: b"fixture\n" for entry in installer.REQUIRED}
        manifest = {"schemaVersion": 4, "kind": "browser-only-worker-ci-fixture", "sourceCommit": self.source,
                    "vm2Runtime": "off-only-no-authority",
                    "files": {path: hashlib.sha256(data).hexdigest() for path, data in files.items()}}
        files[installer.INVENTORY] = json.dumps(manifest).encode()
        with gzip.open(self.location, "wb") as compressed, tarfile.open(fileobj=compressed, mode="w|") as stream:
            for path, data in sorted(files.items()):
                member = tarfile.TarInfo(path)
                member.size = len(data)
                stream.addfile(member, io.BytesIO(data))

    def ingest(self, location, copied, name):
        (copied / name).write_bytes(location.read_bytes())

    def child(self, argv, duration, *scope):
        if argv[1] == installer.VERIFIER and argv[2] == "verify":
            self.prepare()
            data = self.location.read_bytes()
            return json.dumps({"status": self.proof_status, "schemaVersion": 1,
                               "kind": "mcp-vm2-browser-only-off", "target": "auxiliary",
                               "runtime": "browser-only-node-linux-x64", "activation": "off",
                               "sourceCommit": self.source, "archiveName": self.archive_name,
                               "archiveLength": len(data), "archiveSha256": hashlib.sha256(data).hexdigest()}).encode()
        self.assertEqual(argv[2], "--check-installed-slot-off")
        self.qualify()
        return b"VM2_BROWSER_ONLY_VERIFIED_OFF\n"

    def test_default_plain_policy_preserves_canonical_install(self):
        version = installer.install(self.location)
        self.assertEqual(os.readlink(self.root / "current"), "releases/" + version)

    def test_preconfigured_coordinated_mode_does_not_verify_or_stage(self):
        self.policy["writerMode"] = "coordinated"
        self.prepare = lambda: self.fail("must refuse before verifier")
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_COORDINATED_WRITER_REQUIRED"):
            installer.install(self.location)
        self.assertFalse((self.root / "current").is_symlink())

    def test_change_during_verification_is_seen_under_lock_before_stage(self):
        self.prepare = lambda: self.policy.update(writerMode="coordinated")
        self.qualify = lambda: self.fail("must refuse before staging")
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_COORDINATED_WRITER_REQUIRED"):
            installer.install(self.location)
        self.assertFalse((self.root / "current").is_symlink())

    def test_configured_during_slot_probe_does_not_swap_or_report_success(self):
        self.qualify = lambda: self.policy.update(writerMode="coordinated")
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_COORDINATED_WRITER_REQUIRED"):
            installer.install(self.location)
        self.assertFalse((self.root / "current").is_symlink())

    def test_invalid_and_unknown_mode_fail_closed(self):
        for mode in (None, False, "", "legacy", "COORDINATED", {}):
            with self.subTest(mode=mode):
                self.reads = 0
                self.policy["writerMode"] = mode
                with self.assertRaisesRegex(installer.Refused, "VM2_OFF_BOOTSTRAP_POLICY"):
                    installer.install(self.location)
        self.assertFalse((self.root / "current").is_symlink())

    def test_missing_attestation_does_not_reach_lock_or_stage(self):
        self.proof_status = "unverified"
        self.qualify = lambda: self.fail("must not qualify")
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_ATTESTATION_REQUIRED"):
            installer.install(self.location)
        self.assertEqual(self.reads, 1)
        self.assertFalse((self.root / "current").is_symlink())

    def test_same_candidate_does_not_report_success_after_mode_change(self):
        version = installer.install(self.location)
        inode = (self.root / "current").lstat().st_ino
        self.reads = 0
        self.qualify = lambda: self.policy.update(writerMode="coordinated")
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_COORDINATED_WRITER_REQUIRED"):
            installer.install(self.location)
        self.assertEqual((self.root / "current").lstat().st_ino, inode)
        self.assertEqual(os.readlink(self.root / "current"), "releases/" + version)

    def test_other_bootstrap_policy_change_refuses_legacy_swap(self):
        self.qualify = lambda: self.policy.update(enabled=False)
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_BOOTSTRAP_POLICY_CHANGED"):
            installer.install(self.location)
        self.assertFalse((self.root / "current").is_symlink())



    def once_install_fixture(self):
        self.policy["enabled"] = False
        candidate = self.root / "quarantine" / "candidate-fixture"
        candidate.mkdir(mode=0o700)
        manifest, bundle = b"fixture manifest", b"fixture bundle"
        archive = self.location.read_bytes()
        source = {"schemaVersion": 1, "machineId": self.machine, "uid": self.fixture_uid,
                  "gid": self.fixture_gid, "slotId": "auxiliary", "ownerScope": "fixture",
                  "repositoryId": "1379020190", "sourceCommit": self.source,
                  "archiveLength": len(archive), "archiveSha256": hash_bytes(archive),
                  "manifestSha256": hash_bytes(manifest), "bundleSha256": hash_bytes(bundle),
                  "runId": "50977912261", "runAttempt": 1, "artifactId": "17514103173",
                  "candidate": candidate.name, "expectedCurrent": None,
                  "issuedAt": 100, "expiresAt": 200}
        journal = self.root / "off-install-journal"
        journal.mkdir(mode=0o700)
        active = self.root / "grant.json"
        active.touch()

        def read_policy(path):
            if path == installer.ARTIFACT_POLICY:
                return {"sourceCommit": self.source, "repositoryId": "1379020190"}
            return self.read_policy(path)

        def ingest(location, copied, name):
            self.assertEqual(location, str(candidate))
            (copied / name).write_bytes(archive)
            (copied / installer.MANIFEST).write_bytes(manifest)
            (copied / installer.BUNDLE).write_bytes(bundle)

        def trusted_path(path, file=False):
            if path == candidate:
                meta = path.stat()
                return SimpleNamespace(st_gid=0, st_mode=meta.st_mode, st_dev=meta.st_dev)
            return self.protect_path(path, file=file)

        # Root metadata and GitHub verification are simulated. The maintenance flock,
        # consumption filesystem, canonical extraction and current pointer are real.
        for name, value in [("ONCE_GRANT", active), ("read_once_file", lambda _: source.copy()),
                            ("once_journal", lambda: journal), ("read_policy", read_policy),
                            ("quarantine_input", ingest), ("protect_path", trusted_path),
                            ("time", SimpleNamespace(time=lambda: 101, monotonic=installer.time.monotonic))]:
            change = mock.patch.object(installer, name, value)
            change.start()
            self.addCleanup(change.stop)
        return source, active, journal

    def test_full_once_holds_same_lock_and_claims_before_current(self):
        grant, active, journal = self.once_install_fixture()
        def qualify():
            with self.lock.open("rb") as fd:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(fd.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
            self.assertTrue((journal / installer.once_key(grant) / "claim.json").is_file())
            self.assertFalse((self.root / "current").is_symlink())
        self.qualify = qualify
        version = installer.install(once=True, expected_once=(installer.once_key(grant), installer.grant_digest(grant)))
        self.assertEqual(os.readlink(self.root / "current"), "releases/" + version)
        self.assertTrue((journal / installer.once_key(grant) / "settled.json").is_file())
        self.assertFalse(active.exists())
        self.assertFalse(self.policy["enabled"])

    def test_full_once_refuses_a_different_active_grant_before_ingest_or_claim(self):
        grant, active, journal = self.once_install_fixture()
        expected = (installer.once_key(grant), installer.grant_digest(grant))
        with mock.patch.object(installer, "quarantine_input") as ingest:
            with self.assertRaisesRegex(installer.Refused, "VM2_OFF_ONCE_EXPECTED_GRANT_REQUIRED"):
                installer.install(once=True)
            for replacement in ({**grant, "archiveSha256": "0" * 64},
                                {**grant, "artifactId": "17514103174"}):
                with self.subTest(replacement=replacement), mock.patch.object(
                        installer, "read_once_file", return_value=replacement):
                    self.reads = 0  # Start a simulated invocation without altering the host fixture.
                    with self.assertRaisesRegex(installer.Refused, "VM2_OFF_ONCE_ACTIVE_GRANT_CHANGED"):
                        installer.install(once=True, expected_once=expected)
            ingest.assert_not_called()
        self.assertTrue(active.exists())
        self.assertEqual(list(journal.iterdir()), [])
        self.assertFalse((self.root / "current").is_symlink())
        self.assertFalse(self.policy["enabled"])

    def test_full_once_failed_preflight_is_not_replayed(self):
        grant, _, journal = self.once_install_fixture()
        self.qualify = mock.Mock(side_effect=subprocess.SubprocessError("fixture failure"))
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_PREFLIGHT"):
            installer.install(once=True, expected_once=(installer.once_key(grant), installer.grant_digest(grant)))
        self.assertTrue((journal / installer.once_key(grant) / "claim.json").is_file())
        self.assertFalse((self.root / "current").is_symlink())
        self.assertFalse((journal / installer.once_key(grant) / "settled.json").exists())
        self.reads = 0  # Start a new simulated process; keep the durable fixture state.
        with self.assertRaisesRegex(installer.Refused, "VM2_OFF_ONCE_ALREADY_RESERVED"):
            installer.install(once=True, expected_once=(installer.once_key(grant), installer.grant_digest(grant)))
        self.qualify.assert_called_once_with()

class OnceGrantTests(unittest.TestCase):
    def grant(self):
        return {"schemaVersion": 1, "machineId": "b" * 32, "uid": 993, "gid": 985,
                "slotId": "auxiliary", "ownerScope": "usr-test", "repositoryId": "1379020190",
                "sourceCommit": SOURCE, "archiveLength": 100, "archiveSha256": "a" * 64,
                "manifestSha256": "b" * 64, "bundleSha256": "c" * 64, "runId": "50977912261",
                "runAttempt": 1, "artifactId": "17514103173", "candidate": "candidate-fixture",
                "expectedCurrent": None, "issuedAt": 100, "expiresAt": 200}

    def snapshot(self, grant):
        return {key: grant[key] for key in ("machineId", "uid", "gid", "slotId",
                                             "ownerScope", "repositoryId", "sourceCommit")}

    def test_once_grant_is_strict_about_host_expiry_and_directory(self):
        source = self.grant()
        expected = self.snapshot(source)
        self.assertEqual(installer.check_once_grant(source, expected, 100), source)
        for altered, now in [({"machineId": "e" * 32}, 101), ({"candidate": "../other"}, 101),
                             ({"artifactId": 17514103173}, 101), ({}, 200),
                             ({"expectedCurrent": "releases/unknown"}, 101)]:
            with self.subTest(altered=altered, now=now), self.assertRaises(installer.Refused):
                installer.check_once_grant({**source, **altered}, expected, now)

    def test_one_claim_prevents_replay_after_ambiguous_failure(self):
        grant = self.grant()
        with tempfile.TemporaryDirectory() as tmp:
            journal = Path(tmp)
            key = installer.once_key(grant)
            entry = installer.reserve_once(journal, grant, "claimed")
            self.assertEqual(entry, journal / key)
            self.assertEqual(json.loads((entry / "claim.json").read_bytes())["state"], "claimed")
            reissued = {**grant, "runId": "60000000061", "artifactId": "17514103174", "expiresAt": 300}
            self.assertEqual(installer.once_key(reissued), key)
            with self.assertRaisesRegex(installer.Refused, "VM2_OFF_ONCE_ALREADY_RESERVED"):
                installer.reserve_once(journal, reissued, "claimed")

    def test_revocation_and_incomplete_reservation_cannot_be_reopened(self):
        grant = self.grant()
        with tempfile.TemporaryDirectory() as tmp:
            journal = Path(tmp)
            entry = installer.reserve_once(journal, grant, "revoked")
            with self.assertRaises(installer.Refused):
                installer.reserve_once(journal, grant, "claimed")
            (entry / "claim.json").unlink()  # Model crash before claim write.
            with self.assertRaises(installer.Refused):
                installer.reserve_once(journal, grant, "claimed")

    def test_once_binds_attested_hashes_and_current_before_release(self):
        grant = self.grant()
        proof = {"archiveLength": grant["archiveLength"], "archiveSha256": grant["archiveSha256"]}
        actual = {"manifestSha256": grant["manifestSha256"], "bundleSha256": grant["bundleSha256"]}
        installer.check_once_release(grant, proof, actual, None)
        for p, a, cur in [({**proof, "archiveSha256": "0"*64}, actual, None),
                          (proof, {**actual, "bundleSha256": "0"*64}, None),
                          (proof, actual, "releases/release-" + SOURCE + "-" + "0"*64)]:
            with self.subTest(current=cur), self.assertRaises(installer.Refused):
                installer.check_once_release(grant, p, a, cur)


    @contextmanager
    def administrative_fixture(self, root):
        grant = self.grant()
        pending, active, journal = root / "pending.json", root / "active.json", root / "journal"
        journal.mkdir(mode=0o700)
        lock = root / "maintenance.lock"
        lock.touch(mode=0o440)
        lock.chmod(0o440)
        account = SimpleNamespace(pw_gid=os.getegid())
        expected = self.snapshot(grant)
        host = {k: expected[k] for k in ("machineId", "uid", "gid")}
        slot = {k: expected[k] for k in ("slotId", "ownerScope")}
        artifact = {k: expected[k] for k in ("repositoryId", "sourceCommit")}
        now = [110]
        current = [None]

        def local_path(path, file=False):
            actual = path.lstat()
            return SimpleNamespace(st_gid=0, st_mode=actual.st_mode, st_dev=actual.st_dev)

        def local_read(path):
            return installer.parse_json(path.read_bytes())

        with mock.patch.multiple(installer, ROOT=root, ONCE_PENDING=pending, ONCE_GRANT=active,
                                 ONCE_JOURNAL=journal, MAINTENANCE_UID=os.geteuid(),
                                 host_context=lambda _: (host, slot, artifact, account),
                                 prove_unit_inactive=lambda: None, protect_path=local_path,
                                 read_policy=local_read, read_current=lambda _: current[0]), \
                mock.patch.object(installer.time, "time", side_effect=lambda: now[0]):
            yield grant, pending, active, journal, now, current

    def test_admin_publish_and_revoke_ack_reconciliation(self):
        with tempfile.TemporaryDirectory() as tmp, self.administrative_fixture(Path(tmp)) as f:
            grant, pending, active, journal, _, _ = f
            key, exact = installer.once_key(grant), installer.grant_digest(grant)
            self.assertEqual(installer.inspect_once(key, exact), {"state": "not_reserved"})
            installer.once_record(pending, grant)
            self.assertEqual(installer.inspect_once(key, exact), {"state": "pending_unpublished"})
            self.assertEqual(installer.inspect_once(key, "d" * 64), {"state": "reconciliation_required"})
            self.assertEqual(installer.once_admin("publish", key, exact), "published_unclaimed")
            inode = active.stat().st_ino
            # Lost ACK: already published exact lease is neither a new mutation nor absent.
            self.assertEqual(installer.once_admin("publish", key, exact), "published_unclaimed")
            self.assertEqual(active.stat().st_ino, inode)
            self.assertEqual(installer.inspect_once(key, exact), {"state": "published_unclaimed"})
            self.assertFalse((journal / key).exists())
            self.assertEqual(installer.once_admin("revoke", key, exact), "revoked")
            self.assertEqual(installer.once_admin("revoke", key, exact), "revoked")
            self.assertEqual(installer.inspect_once(key, exact), {"state": "revoked"})
            self.assertFalse(active.exists())
            reissue = {**grant, "expiresAt": 230}
            installer.once_record(pending, reissue)
            with self.assertRaises(installer.Refused):
                installer.once_admin("publish", key, installer.grant_digest(reissue))
            self.assertTrue(pending.is_file())

    def test_inspect_expiry_and_partial_claim_are_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp, self.administrative_fixture(Path(tmp)) as f:
            grant, pending, active, journal, now, _ = f
            key, exact = installer.once_key(grant), installer.grant_digest(grant)
            installer.once_record(pending, grant)
            now[0] = grant["expiresAt"]
            self.assertEqual(installer.inspect_once(key, exact), {"state": "pending_expired"})
            with self.assertRaisesRegex(installer.Refused, "VM2_OFF_ONCE_GRANT_EXPIRED"):
                installer.once_admin("publish", key, exact)
            self.assertFalse(active.exists())
            (journal / key).mkdir(mode=0o700)
            self.assertEqual(installer.inspect_once(key, exact), {"state": "reconciliation_required"})
            (journal / key / "claim.json").write_text("{")
            (journal / key / "claim.json").chmod(0o400)
            self.assertEqual(installer.inspect_once(key, exact), {"state": "reconciliation_required"})

    def test_readback_distinguishes_claimed_unsettled_and_historical(self):
        with tempfile.TemporaryDirectory() as tmp, self.administrative_fixture(Path(tmp)) as f:
            grant, _, _, journal, _, current = f
            key, exact = installer.once_key(grant), installer.grant_digest(grant)
            entry = installer.reserve_once(journal, grant, "claimed")
            self.assertEqual(installer.inspect_once(key, exact), {"state": "claimed"})
            current[0] = "releases/release-" + grant["sourceCommit"] + "-" + grant["archiveSha256"]
            release = Path(tmp) / current[0]
            release.mkdir(parents=True)
            record = {"schemaVersion": 1, "sourceCommit": grant["sourceCommit"],
                      "archiveLength": grant["archiveLength"], "archiveSha256": grant["archiveSha256"]}
            installer.once_record(release / installer.RECORD, record)
            self.assertEqual(installer.inspect_once(key, exact), {"state": "current_matches_claim"})
            installer.once_record(entry / "settled.json", record)
            self.assertEqual(installer.inspect_once(key, exact), {"state": "installed_off"})
            current[0] = None
            self.assertEqual(installer.inspect_once(key, exact), {"state": "settled_not_current"})

    def test_journal_record_fsync_error_cannot_publish_partial_final(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "claim.json"
            with mock.patch.object(installer.os, "fsync", side_effect=OSError("fixture interrupted")):
                with self.assertRaises(OSError):
                    installer.once_record(target, {"state": "claimed"})
            self.assertFalse(target.exists())


    def test_only_the_first_signing_workflow_attempt_is_eligible(self):
        grant = self.grant()
        expected = self.snapshot(grant)
        self.assertEqual(installer.check_once_grant(grant, expected, 110), grant)
        for wrong_attempt in (2, True):
            with self.subTest(signing_attempt=wrong_attempt), self.assertRaisesRegex(
                    installer.Refused, "VM2_OFF_ONCE_GRANT_INVALID"):
                installer.check_once_grant({**grant, "runAttempt": wrong_attempt}, expected, 110)

    def test_revoke_exact_active_despite_conflicting_pending_and_preserve_pending(self):
        with tempfile.TemporaryDirectory() as tmp, self.administrative_fixture(Path(tmp)) as f:
            grant, pending, active, journal, _, _ = f
            key, exact = installer.once_key(grant), installer.grant_digest(grant)
            installer.once_record(pending, grant)
            self.assertEqual(installer.once_admin("publish", key, exact), "published_unclaimed")
            conflicting = {**grant, "expiresAt": grant["expiresAt"] + 10}
            self.assertEqual(installer.once_key(conflicting), key)
            installer.once_record(pending, conflicting)
            original_pending = pending.read_bytes()
            self.assertEqual(installer.inspect_once(key, exact), {"state": "reconciliation_required"})
            self.assertEqual(installer.once_admin("revoke", key, exact), "revoked")
            self.assertFalse(active.exists())
            self.assertEqual(pending.read_bytes(), original_pending)
            self.assertEqual(json.loads((journal / key / "claim.json").read_bytes()),
                             {"state": "revoked", "grant": grant})
            self.assertEqual(installer.once_admin("revoke", key, exact), "revoked")
            with self.assertRaises(installer.Refused):
                installer.once_admin("publish", key, installer.grant_digest(conflicting))
            self.assertEqual(pending.read_bytes(), original_pending)


if __name__ == '__main__':
    unittest.main()
