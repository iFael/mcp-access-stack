"""Real disposable process and filesystem. No sudo or privileged host operations."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import vm1_stage as stage
from vm1_authority import digest
from vm1_fixture import OLD, NEW, pack, package
from vm1_preparer_bundle import build_stage

REPO = Path(__file__).resolve().parents[1]


class Lab(stage.StageProof):
    """The Linux VM1 parent runs as root. The local parent already has the test UID."""
    def protect(self):
        stage.pinned(self.program, self.program_hash, 0o444)

    def expected_groups(self):
        return os.getgroups()

    def launch(self, data):
        return subprocess.run([sys.executable, "-I", "-B", "-S", str(self.program)],
                              input=data, capture_output=True, check=True, cwd=self.scratch,
                              env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, timeout=20)


class StageTests(unittest.TestCase):
    def setUp(self):
        self.assertNotEqual(os.geteuid(), 0)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.artifacts = self.root / "artifacts"
        self.artifacts.mkdir(mode=0o700)
        self.scratch = self.root / "scratch"
        self.scratch.mkdir(mode=0o700)
        self.program = self.root / "stage.pyz"
        self.program.write_bytes(build_stage(REPO, NEW))
        self.program.chmod(0o444)
        self.program_hash = digest(self.program.read_bytes())
        self.archive = self.artifacts / (NEW + ".tar.gz")
        self.entries = package(NEW)
        self.archive.write_bytes(pack(self.entries))
        self.archive.chmod(0o600)
        self.intent = dict(operationId="b18b3e7b-96c6-4db1-bc49-1c1f4daf05fa",
                           planSha256="a"*64, expectedCurrentSha=OLD, sourceCommitSha=NEW,
                           artifactSha256=digest(self.archive.read_bytes()))
        self.manifest = digest(self.entries["manifest.json"])
        self.granted = True
        self.checks = 0
        self.stage = Lab(self.artifacts, os.geteuid(), os.getegid(), self.program_hash, self.guard)
        self.stage.program = self.program
        self.stage.scratch = self.scratch

    def guard(self, intent, manifest):
        self.checks += 1
        return self.granted and intent == self.intent and self.manifest == manifest

    def invoke(self):
        return self.stage.qualify_stage(dict(self.intent), self.manifest)

    def test_real_unprivileged_worker_verifies_the_release_and_cleans_up(self):
        before = self.archive.read_bytes()
        result = self.invoke()
        fingerprint = result.pop("stageFingerprint")
        self.assertRegex(fingerprint, r"^[a-f0-9]{64}$")
        self.assertEqual(result, dict(self.intent, status="passed", cleanupConfirmed=True))
        self.assertGreaterEqual(self.checks, 2)
        self.assertFalse(list(self.scratch.iterdir()))
        self.assertEqual(before, self.archive.read_bytes())
        self.assertNotEqual(fingerprint, self.invoke()["stageFingerprint"])

    def test_bundle_repeats_and_contains_only_fixed_verifier_code(self):
        self.assertEqual(self.program.read_bytes(), build_stage(REPO, NEW))
        with zipfile.ZipFile(self.program) as archive:
            self.assertEqual(archive.read("sourceCommit"), NEW.encode())
            self.assertEqual(archive.read("__main__.py"), (REPO / "tooling/vm1_stage.py").read_bytes())
            self.assertNotIn("vm1_fixture.py", archive.namelist())
            self.assertFalse(any(n.endswith((".js", ".mjs", ".sh", ".service")) for n in archive.namelist()))

    def test_no_arbitrary_file_or_verb_can_enter_the_scope(self):
        for key, bad in (("command", "other"), ("destination", "other"), ("sourceCommitSha", "../x"),
                         ("expectedCurrentSha", NEW), ("operationId", "old"), ("planSha256", "x")):
            with self.subTest(key=key), patch.dict(self.intent, {key: bad}), patch.object(self.stage, "launch") as run:
                with self.assertRaises(ValueError):
                    self.invoke()
                run.assert_not_called()
        with patch.object(self.stage, "launch") as run, self.assertRaises(ValueError):
            self.stage.qualify_stage(self.intent, "bad")
        run.assert_not_called()

    def test_denials_before_launch(self):
        with patch.object(self.stage, "launch") as run:
            for refusal in (False, None, "yes", 1):
                self.stage.guard = lambda *args: refusal
                with self.assertRaises(ValueError):
                    self.invoke()
            run.assert_not_called()

    def test_rejects_preexisting_content_and_unknown_executables(self):
        bad = self.scratch / "foreign"
        bad.write_bytes(b"keep")
        with patch.object(self.stage, "launch") as run:
            with self.assertRaises(ValueError):
                self.invoke()
            self.assertEqual(bad.read_bytes(), b"keep")
            bad.unlink()
            self.scratch.chmod(0o755)
            with self.assertRaises(ValueError):
                self.invoke()
            self.scratch.chmod(0o700)
            self.program.chmod(0o644)
            with self.assertRaises(ValueError):
                self.invoke()
            run.assert_not_called()

    def test_bad_archive_and_payload_are_denied(self):
        self.archive.write_bytes(b"damaged")
        with patch.object(self.stage, "launch") as run, self.assertRaises(ValueError):
            self.invoke()
        run.assert_not_called()
        self.entries["arbitrary.js"] = b"exit()"
        self.archive.write_bytes(pack(self.entries))
        self.intent["artifactSha256"] = digest(self.archive.read_bytes())
        with self.assertRaises((ValueError, subprocess.CalledProcessError)):
            self.invoke()
        self.assertFalse(list(self.scratch.iterdir()))

    def test_bad_manifest_and_settings_are_denied_without_a_proof(self):
        self.manifest = "1"*64
        with self.assertRaises((ValueError, subprocess.CalledProcessError)):
            self.invoke()
        self.assertFalse(list(self.scratch.iterdir()))
        for bad in (b"{}\n", b'{"command":true}\n', b"a"*4097):
            with self.assertRaises(subprocess.CalledProcessError) as failed:
                self.stage.launch(bad)
            self.assertEqual(failed.exception.output, b"")
            self.assertEqual(failed.exception.stderr, b"")

    def test_borrowed_or_ambiguous_child_acknowledgement_is_rejected(self):
        launch = self.stage.launch
        saved = []
        def remember(data):
            reply = launch(data)
            saved.append(reply)
            return reply
        with patch.object(self.stage, "launch", remember):
            self.invoke()
        for change in ({}, {"stdout": b"a"*64}, {"returncode": 1}, {"stderr": b"unexpected"}):
            result = subprocess.CompletedProcess([], 0, saved[0].stdout, b"")
            vars(result).update(change)
            with patch.object(self.stage, "launch", return_value=result), self.assertRaises(ValueError):
                self.invoke()

    def test_receipt_binds_the_effective_supplementary_groups(self):
        with patch.object(self.stage, "expected_groups", return_value=[*os.getgroups(), 61118]):
            with self.assertRaises(ValueError):
                self.invoke()

    def test_disposable_actor_has_no_inherited_groups_or_host_access(self):
        workflow = (REPO / ".github/workflows/vm1-sealed-preparer.yml").read_text()
        self.assertIn("private-stage-proof:", workflow)
        fixture = (REPO / "deploy/linux/Test-McpVm1PrivateStage.sh").read_text()
        for key in ("github-hosted", "EXPECTED_HEAD_SHA", "StageProof(", "cleanupConfirmed", "getpwuid",
                    "getgrgid", "mcp-access-stack-free-2", "stage.qualify_stage", "build_stage("):
            self.assertIn(key, fixture)

    def test_ci_uses_private_mounts_without_relaxing_the_real_ancestry_check(self):
        fixture = (REPO / "deploy/linux/Test-McpVm1PrivateStage.sh").read_text()
        self.assertIn("/usr/bin/unshare --mount --propagation private", fixture)
        self.assertIn('for base in ("/opt", "/run"):', fixture)
        self.assertIn('"/usr/bin/mount", "-n", "-t", "tmpfs"', fixture)
        self.assertIn("protected_directory(Path(base))", fixture)
        self.assertNotIn("StageProof.protect =", fixture)
        self.assertLess(fixture.index("/usr/bin/unshare"), fixture.index("/usr/bin/mount"))
        self.assertLess(fixture.index("/usr/bin/mount"), fixture.index("artifacts.mkdir"))

    def test_failure_after_child_does_not_turn_into_success(self):
        launch = self.stage.launch
        for name, action in (("revoked", lambda: setattr(self, "granted", False)),
                             ("file", lambda: (self.scratch/"keep").touch()),
                             ("source", lambda: self.archive.chmod(0o666))):
            def lose(data):
                reply = launch(data)
                action()
                return reply
            with self.subTest(name=name), patch.object(self.stage, "launch", lose), self.assertRaises(ValueError):
                self.invoke()
            self.granted = True
            if name == "file":
                self.assertTrue((self.scratch/"keep").exists())
                (self.scratch/"keep").unlink()

    def test_workspace_identity_cannot_change_during_execution(self):
        launch = self.stage.launch
        def swap(data):
            reply = launch(data)
            self.scratch.rename(self.root/"retained")
            self.scratch.mkdir(mode=0o700)
            return reply
        with patch.object(self.stage, "launch", swap), self.assertRaises(ValueError):
            self.invoke()

    def test_production_requires_separate_unprivileged_uid_and_installed_parent(self):
        for uid, gid in ((0, 42), (42, 0), (True, 1), (1, True), (-1, 42), (65534, 65534)):
            with self.assertRaises(ValueError):
                stage.StageProof(self.artifacts, uid, gid, self.program_hash, self.guard)
        real = stage.StageProof(self.artifacts, 61111, 61112, self.program_hash, self.guard)
        with patch.object(subprocess, "run") as run, self.assertRaises(ValueError):
            real.qualify_stage(self.intent, self.manifest)
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
