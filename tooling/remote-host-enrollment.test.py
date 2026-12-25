"""Synthetic owner enrollment capsule tests; never SSH or run root installers."""
import base64
import hashlib
import importlib.util
import json
import os
import subprocess
import stat
import tarfile
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("enrollment", Path(__file__).with_name("remote-host-enrollment.py"))
enrollment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(enrollment)
ROOT = Path(__file__).parent.parent
ID = "d6b2091e-0c7c-4b8b-88a3-b043c8bcd42e"
OTHER = "f66b469e-efcc-4c7b-831a-7c1975c711f3"
def key(byte):
    return "ssh-ed25519 " + base64.b64encode(b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + byte * 32).decode()
ARTIFACTS = {name: base64.b64encode((ROOT / name).read_bytes()).decode() for name in enrollment.PINS}
# The Linux assurance lane intentionally has no npm dependencies. Exercise the
# capsule with a synthetic runtime pin here; the release builder separately
# verifies the actual bundled runtime against its immutable production digest.
RUNTIME_FIXTURE = b"synthetic qualification runtime"
CREDENTIAL_ARTIFACTS = {
    name: base64.b64encode(RUNTIME_FIXTURE if name == enrollment.CREDENTIAL_RUNTIME else (ROOT / name).read_bytes()).decode()
    for name in enrollment.CREDENTIAL_PINS
}

def request(phase="prepare", operation_id=ID, target="primary", peer=key(b"y")):
    value = {"phase": phase, "target": target, "operationId": operation_id}
    if phase != "inspect":
        value["artifacts"] = ARTIFACTS
    if phase == "activate":
        value["peerKey"] = peer
    return value

class Tests(unittest.TestCase):

    def maintenance_request(self, phase="issue_runtime_maintenance_approval"):
        plan = json.dumps({"operationId": ID, "expectedCurrentSha": "1" * 40,
                           "sourceCommitSha": "2" * 40, "artifactSha256": "a" * 64,
                           "expiresAtUnixSeconds": 1600, "pauseChannel": True}, separators=(",", ":"))
        return {"phase": phase, "target": "primary", "operationId": ID,
                "plan": plan, "planSha256": hashlib.sha256(plan.encode()).hexdigest()}

    def test_maintenance_rejects_changed_plan_digest_target_and_extra_fields(self):
        req = self.maintenance_request()
        self.assertEqual(enrollment.validate(req), req)
        for bad in ({**req, "target": "auxiliary"}, {**req, "path": "/tmp/file"},
                    {**req, "planSha256": "b" * 64}, {**req, "operationId": OTHER},
                    {**req, "plan": req["plan"].replace("true", "false")}):
            with self.assertRaises(ValueError):
                enrollment.validate(bad)

    def test_maintenance_inspects_and_only_invokes_pinned_enrollment(self):
        self.assertEqual(len(set(enrollment.MAINTENANCE_HELPER_PINS)), 2)
        candidate = (ROOT / "tooling/oracle-runtime-maintenance.py").read_bytes()
        self.assertEqual(hashlib.sha256(candidate).hexdigest(), enrollment.MAINTENANCE_HELPER_PINS[1])
        predecessor = b"synthetic predecessor fixture"
        pins = (hashlib.sha256(predecessor).hexdigest(), enrollment.MAINTENANCE_HELPER_PINS[1])
        for binary in (predecessor, candidate):
            with self.subTest(helper_sha256=hashlib.sha256(binary).hexdigest()):
                self.assert_pinned_maintenance_enrollment(binary, pins)

    def assert_pinned_maintenance_enrollment(self, binary, pins):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subject = enrollment.Enrollment(root)
            config = root / "plan.json"
            archive = root / "archive"
            archive.mkdir()
            helper = root / "helper.py"
            helper.write_bytes(binary)
            helper.chmod(0o755)
            req = self.maintenance_request()
            inspect = {**req, "phase": "inspect_runtime_maintenance_approval"}
            def execute(args, **kwargs):
                self.assertEqual(args, ["/usr/bin/python3", "-I", "-B", str(helper), "enroll", req["planSha256"]])
                self.assertEqual(kwargs["input"], req["plan"].encode())
                config.write_bytes(kwargs["input"])
                config.chmod(0o644)
                return SimpleNamespace(returncode=0, stdout=b"")
            with patch.object(subject, "primary_enrollment_active", return_value=True), \
                 patch.object(enrollment, "MAINTENANCE_CONFIG", config), \
                 patch.object(enrollment, "MAINTENANCE_ARCHIVE", archive), \
                 patch.object(enrollment, "MAINTENANCE_HELPER", helper), \
                 patch.object(enrollment, "MAINTENANCE_HELPER_PINS", pins), \
                 patch.object(enrollment, "trusted_directory"), \
                 patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()), \
                 patch.object(enrollment.time, "time", return_value=1000), \
                 patch.object(enrollment.subprocess, "run", side_effect=execute) as run:
                helper.write_bytes(b"not one of the transition pins")
                self.assertEqual(subject.runtime_maintenance_approval(inspect)["status"], "blocked")
                self.assertEqual(subject.runtime_maintenance_approval(req)["status"], "blocked")
                run.assert_not_called()
                helper.write_bytes(binary)
                self.assertEqual(subject.runtime_maintenance_approval(inspect)["status"], "not_found")
                run.assert_not_called()
                self.assertEqual(subject.runtime_maintenance_approval(req)["planSha256"], req["planSha256"])
                self.assertEqual(subject.runtime_maintenance_approval(inspect)["status"], "authorized")
                self.assertEqual(subject.runtime_maintenance_approval(req)["status"], "authorized")
                run.assert_called_once()
                config.unlink()
                (archive / (ID + ".json")).write_text(req["plan"])
                self.assertEqual(subject.runtime_maintenance_approval(req)["status"], "outcome_unknown")
                run.assert_called_once()

    def test_staging_preserves_only_the_trusted_previous_installer(self):
        old = b"synthetic previous enrolled installer"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            installer = root / enrollment.INSTALLER
            for name in enrollment.PINS:
                (root / name).parent.mkdir(parents=True, exist_ok=True)
            installer.write_bytes(old)
            installer.chmod(0o600)
            with patch.object(enrollment, "ROOT", root), \
                 patch.object(enrollment, "PREVIOUS_INSTALLER_PIN", hashlib.sha256(old).hexdigest()), \
                 patch.object(enrollment, "trusted_directory"), \
                 patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()), \
                 patch.object(enrollment, "publish", wraps=enrollment.publish) as publish, \
                 patch.object(enrollment.subprocess, "run", return_value=SimpleNamespace(stdout=b'{"status":"prepared"}')) as execute:
                # Skip only the exact predecessor; publish the rest normally.
                enrollment.stage(request())
                self.assertEqual(installer.read_bytes(), old)
                self.assertNotIn(installer, [call.args[0] for call in publish.call_args_list])
                self.assertEqual(enrollment.run_installer("prepare"), {"status": "prepared"})
                execute.assert_called_once()
                installer.write_bytes(b"unexpected installer")
                with self.assertRaisesRegex(ValueError, "existing_file_drift"):
                    enrollment.stage(request())
                with self.assertRaisesRegex(ValueError, "installer_mismatch"):
                    enrollment.run_installer("prepare")
                execute.assert_called_once()

    def receipt_rehearsal_request(self, phase="issue_receipt_rehearsal_approval"):
        return {"phase": phase, "target": "primary", "operationId": ID,
                "ownerId": "usr_" + ID, "repositoryId": "repo_" + ID,
                "materializationId": "mat_" + ID}

    def test_receipt_rehearsal_rejects_paths_auxiliary_targets_and_invalid_scope(self):
        req = self.receipt_rehearsal_request()
        self.assertEqual(enrollment.validate(req), req)
        for bad in ({**req, "stateRoot": "/tmp"}, {**req, "target": "auxiliary"},
                    {**req, "repositoryId": "repo_other"}, {**req, "operationId": "../escape"}):
            with self.assertRaises(ValueError):
                enrollment.validate(bad)

    def test_receipt_rehearsal_approval_is_readable_only_by_the_runtime_group_and_never_renewed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            approvals = root / "approvals"
            subject = enrollment.Enrollment(root)
            subject.save({"operationId": enrollment.INVENTORY_ID, "target": "primary", "status": "active",
                          "publicKey": key(b"x"), "peerKeySha256": hashlib.sha256(key(b"y").encode()).hexdigest()})
            req = self.receipt_rehearsal_request()
            inspect = self.receipt_rehearsal_request("inspect_receipt_rehearsal_approval")
            with patch.object(enrollment, "REHEARSAL_APPROVALS", approvals), \
                 patch.object(enrollment, "trusted_directory", side_effect=lambda path, create=False: path.mkdir(exist_ok=True) if create else None), \
                 patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()), \
                 patch.object(enrollment.pwd, "getpwnam", return_value=SimpleNamespace(pw_gid=os.getgid())), \
                 patch.object(enrollment.os, "fchown"), patch.object(enrollment.time, "time", return_value=1000) as now:
                self.assertEqual(subject.receipt_rehearsal_approval(inspect)["status"], "not_found")
                self.assertFalse(approvals.exists())
                self.assertEqual(subject.receipt_rehearsal_approval(req)["status"], "authorized")
                approval = approvals / (ID + ".json")
                before = approval.read_bytes()
                self.assertEqual(stat.S_IMODE(approval.stat().st_mode), 0o640)
                expected = {"operationId": ID, "workspaceId": "mcp-access-stack", "hostId": "mcp-access-stack",
                            "workspaceRoot": "/srv/mcp-access-stack", "stateRoot": "/var/lib/mcp-access-stack",
                            "ownerId": "usr_" + ID, "repositoryId": "repo_" + ID, "materializationId": "mat_" + ID,
                            "issuedAtMs": 1000000, "expiresAtMs": 2800000}
                self.assertEqual(json.loads(before), expected)
                self.assertEqual(subject.receipt_rehearsal_approval(inspect)["status"], "authorized")
                self.assertEqual(subject.receipt_rehearsal_approval({**req, "materializationId": "mat_" + OTHER})["status"],
                                 "operation_conflict")
                now.return_value = 2800
                self.assertEqual(subject.receipt_rehearsal_approval(req)["status"], "blocked")
                self.assertEqual(approval.read_bytes(), before)

    def test_pending_receipt_approval_is_separate_and_read_requires_it(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subject = enrollment.Enrollment(root)
            subject.save({"operationId": enrollment.INVENTORY_ID, "target": "primary", "status": "active",
                          "publicKey": key(b"x"), "peerKeySha256": hashlib.sha256(key(b"y").encode()).hexdigest()})
            old = self.receipt_rehearsal_request()
            grant = {**old, "phase": "issue_receipt_reconciliation_approval"}
            inspect = {**old, "phase": "inspect_receipt_reconciliation_approval"}
            read = {**old, "phase": "read_pending_receipt_reconciliation"}
            self.assertEqual(enrollment.validate(grant), grant)
            for bad in ({**read, "command": "id"}, {**grant, "target": "auxiliary"}, {**read, "purpose": "rehearsal"}):
                with self.assertRaises(ValueError):
                    enrollment.validate(bad)
            with patch.object(enrollment, "REHEARSAL_APPROVALS", root / "old"), \
                 patch.object(enrollment, "RECONCILIATION_APPROVALS", root / "new"), \
                 patch.object(enrollment, "trusted_directory", side_effect=lambda path, create=False: path.mkdir(exist_ok=True) if create else None), \
                 patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()), \
                 patch.object(enrollment.pwd, "getpwnam", return_value=SimpleNamespace(pw_gid=os.getgid())), \
                 patch.object(enrollment.os, "fchown"), patch.object(enrollment.time, "time", return_value=1000) as now, \
                 patch.object(enrollment, "inspect_pending_receipts", return_value={"status": "inspected", "scope": {
                     "source": "oracle", "hostId": "mcp-access-stack", "workspaceId": "mcp-access-stack",
                     "ownerId": "usr_" + ID, "repositoryId": "repo_" + ID, "materializationId": "mat_" + ID}}) as execute:
                self.assertEqual(subject.receipt_rehearsal_approval(old)["status"], "authorized")
                self.assertEqual(subject.receipt_rehearsal_approval(inspect)["status"], "not_found")
                self.assertEqual(subject.read_pending_receipt_reconciliation(read)["status"], "not_found")
                execute.assert_not_called()
                self.assertEqual(subject.receipt_rehearsal_approval(grant)["status"], "authorized")
                approval = root / "new" / (ID + ".json")
                self.assertEqual(json.loads(approval.read_bytes())["purpose"], "pending-receipt-reconciliation")
                self.assertEqual(stat.S_IMODE(approval.stat().st_mode), 0o640)
                self.assertEqual(subject.read_pending_receipt_reconciliation({**read, "materializationId": "mat_" + OTHER})["status"], "operation_conflict")
                execute.assert_not_called()
                self.assertEqual(subject.read_pending_receipt_reconciliation(read)["status"], "inspected")
                execute.assert_called_once()
                for reason in ("snapshot_unavailable", "staging_unavailable", "restore_unavailable",
                               "assessment_unavailable", "cleanup_unavailable"):
                    execute.return_value = {"status": "blocked", "reason": reason}
                    self.assertEqual(subject.read_pending_receipt_reconciliation(read)["receiptDiagnostic"], reason)
                execute.return_value = {"status": "blocked", "reason": "private unexpected output"}
                self.assertEqual(subject.read_pending_receipt_reconciliation(read)["receiptDiagnostic"], "report_invalid")
                execute.side_effect = lambda _: (setattr(now, "return_value", 2800) or {"status": "inspected"})
                self.assertEqual(subject.read_pending_receipt_reconciliation(read)["receiptDiagnostic"], "approval_unavailable")
                execute.reset_mock()
                self.assertEqual(subject.read_pending_receipt_reconciliation(read)["status"], "blocked")
                execute.assert_not_called()

    def test_pending_reader_uses_fixed_unprivileged_command_and_bounded_output(self):
        account = SimpleNamespace(pw_uid=1234, pw_gid=1234, pw_dir="/var/lib/mcp-access-stack")
        def child(args, **kwargs):
            self.assertEqual(args, ["/opt/mcp-access-stack/node-v26.10.0-linux-x64/bin/node",
                                    "/var/lib/mcp-access-stack/current/tooling/oracle-git-receipt-rehearsal.mjs",
                                    "--pending", ID])
            self.assertEqual(kwargs["user"], 1234)
            self.assertEqual(kwargs["group"], 1234)
            self.assertEqual(kwargs["extra_groups"], [])
            self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
            self.assertNotIn("NODE_OPTIONS", kwargs["env"])
            kwargs["stdout"].write(b'{"status":"inspected"}')
            return SimpleNamespace(returncode=0)
        with patch.object(enrollment.pwd, "getpwnam", return_value=account), patch.object(enrollment.subprocess, "run", side_effect=child):
            self.assertEqual(enrollment.inspect_pending_receipts(ID), {"status": "inspected"})
        for payload, code, reason in (
                *((json.dumps({"status": "blocked", "reason": reason}).encode(), 1, reason)
                  for reason in ("snapshot_unavailable", "staging_unavailable", "restore_unavailable",
                                 "assessment_unavailable", "cleanup_unavailable")),
                (b'{"status":"blocked","reason":"private unexpected output"}', 1, "report_invalid"),
                (b'not-json', 1, "report_invalid"),
                (b'x' * enrollment.PENDING_REPORT_LIMIT, 0, "report_unavailable")):
            def blocked_child(args, **kwargs):
                kwargs["stdout"].write(payload)
                return SimpleNamespace(returncode=code)
            with patch.object(enrollment.pwd, "getpwnam", return_value=account), patch.object(enrollment.subprocess, "run", side_effect=blocked_child):
                self.assertEqual(enrollment.inspect_pending_receipts(ID), {"status": "blocked", "reason": reason})
        with patch.object(enrollment.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=0, pw_gid=0)), patch.object(enrollment.subprocess, "run") as child:
            with self.assertRaises(ValueError):
                enrollment.inspect_pending_receipts(ID)
            child.assert_not_called()

    def test_exact_release_payloads_and_target(self):
        self.assertEqual(enrollment.validate(request()), request())
        for bad in ({**request(), "command": "id"}, {**request(), "path": "/tmp"},
                    request(target="other"), request(operation_id="../escape"),
                    {**request(), "artifacts": {**ARTIFACTS, "tooling/remote-host-admin.py": "eA=="}},
                    {**request(), "artifacts": {**ARTIFACTS, "../escape": "eA=="}},
                    request("activate", peer="ssh-rsa x")):
            with self.assertRaises(ValueError):
                enrollment.validate(bad)

    def test_swap_grant_rejects_arbitrary_operation_target_and_artifacts(self):
        request = {"phase": "grant_swap", "target": "auxiliary", "operationId": enrollment.SWAP_ID}
        self.assertEqual(enrollment.validate(request), request)
        for bad in ({**request, "operationId": ID}, {**request, "target": "primary"},
                    {**request, "artifacts": ARTIFACTS}, {**request, "command": "id"}):
            with self.assertRaises(ValueError):
                enrollment.validate(bad)

    def test_swap_grant_requires_active_original_enrollment(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()):
            calls = []
            subject = enrollment.Enrollment(Path(directory), lambda req: None, lambda phase: calls.append(phase))
            req = {"phase": "grant_swap", "target": "auxiliary", "operationId": enrollment.SWAP_ID}
            self.assertEqual(subject.swap_grant(req)["status"], "blocked")
            subject.save({"operationId": ID, "target": "auxiliary", "status": "active",
                          "publicKey": key(b"x"), "peerKeySha256": hashlib.sha256(key(b"y").encode()).hexdigest()})
            self.assertEqual(subject.swap_grant(req)["status"], "blocked")
            self.assertEqual(calls, [])

    def test_grant_only_publishes_fixed_authority_and_reconciles_without_repeating_install(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state, bundle, config, sudoers = root / "state", root / "bundle", root / "config", root / "sudoers"
            for path in (state, bundle, config):
                path.mkdir()
            sudo_bytes = (ROOT / "deploy/linux/mcp-v3-remote-host-admin.sudoers").read_bytes()
            admin = Mock()
            admin.STATE = root / "admin-state"
            admin.ACCOUNT = "synthetic"
            admin.HELPER_ARGS = ["/fixed/helper"]
            admin.observe_swap.return_value = "absent"
            calls = []
            def install(phase):
                calls.append(phase)
                self.assertTrue((state / "swap-grant.json").is_file())
                (config / "swap-operation.json").write_bytes((bundle / "swap-operation.json").read_bytes())
                sudoers.write_bytes(sudo_bytes)
                return {"status": "installed", "capability": "remote_host_admin", "role": "mcp-access-stack-free-2"}
            subject = enrollment.Enrollment(state, lambda req: self.fail("inventory staging not allowed"), install)
            subject.save({"operationId": enrollment.INVENTORY_ID, "target": "auxiliary", "status": "active",
                          "publicKey": key(b"x"), "peerKeySha256": hashlib.sha256(key(b"y").encode()).hexdigest()})
            original = subject.path.read_bytes()
            req = {"phase": "grant_swap", "target": "auxiliary", "operationId": enrollment.SWAP_ID}
            with patch.object(enrollment, "ROOT", bundle), patch.object(enrollment, "CONFIG", config), \
                 patch.object(enrollment, "SUDOERS", sudoers), patch.object(enrollment, "load_admin", return_value=admin), \
                 patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()), \
                 patch.object(enrollment, "trusted_directory"), \
                 patch.object(enrollment, "publish", side_effect=lambda path, data: path.write_bytes(data)), \
                 patch.object(enrollment.pwd, "getpwnam", return_value=SimpleNamespace(pw_gid=123)), \
                 patch.object(enrollment.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as check:
                self.assertEqual(subject.swap_grant({**req, "phase": "inspect_swap"})["status"], "not_found")
                admin.observe_swap.return_value = "partial"
                self.assertEqual(subject.swap_grant(req)["status"], "blocked")
                self.assertEqual(calls, [])
                admin.observe_swap.return_value = "absent"
                self.assertEqual(subject.swap_grant(req)["status"], "granted")
                self.assertEqual(subject.swap_grant(req)["status"], "granted")
                self.assertEqual(subject.swap_grant({**req, "phase": "inspect_swap"})["status"], "granted")
                self.assertEqual(calls, ["activate"])
                self.assertEqual(subject.path.read_bytes(), original)
                self.assertEqual(json.loads((config / "swap-operation.json").read_bytes()), {"operationId": enrollment.SWAP_ID})
                self.assertTrue(all("-l" in args[0] for args, kwargs in check.call_args_list))
                sudoers.unlink()
                self.assertEqual(subject.swap_grant(req)["status"], "outcome_unknown")
                self.assertEqual(calls, ["activate"])

    def test_credential_bootstrap_rejects_arbitrary_targets_payloads_and_secrets(self):
        req = {"phase": "bootstrap_credentials", "target": "primary", "operationId": ID,
               "artifacts": CREDENTIAL_ARTIFACTS}
        with patch.dict(enrollment.CREDENTIAL_PINS, {enrollment.CREDENTIAL_RUNTIME: hashlib.sha256(RUNTIME_FIXTURE).hexdigest()}):
            self.assertEqual(enrollment.validate(req), req)
        for invalid in ({**req, "target": "auxiliary"}, {**req, "operationId": "../escape"},
                        {**req, "secret": "fixture"}, {**req, "command": "id"},
                        {**req, "artifacts": {**req["artifacts"], "../escape": "eA=="}},
                        {**req, "artifacts": {**req["artifacts"], enrollment.CREDENTIAL_RUNTIME: "eA=="}}):
            with self.assertRaises(ValueError):
                enrollment.validate(invalid)

    def test_credential_diagnosis_is_bound_read_only_and_sanitized(self):
        req = {"phase": "diagnose_credentials", "target": "primary", "operationId": ID}
        self.assertEqual(enrollment.validate(req), req)
        for invalid in ({**req, "target": "auxiliary"}, {**req, "operationId": "../escape"},
                        {**req, "secret": "fixture"}, {**req, "command": "id"}, {**req, "artifacts": {}}):
            with self.assertRaises(ValueError):
                enrollment.validate(invalid)
        subject = enrollment.Enrollment()
        with patch.object(subject, "credential_bootstrap") as bootstrap, \
             patch.object(enrollment, "credential_install_preflight") as diagnose, \
             patch.object(enrollment, "publish") as publish, \
             patch.object(enrollment, "credential_bootstrap_install") as install:
            for status in ("operation_conflict", "blocked", "not_found", "outcome_unknown"):
                bootstrap.return_value = subject.receipt(req, status)
                self.assertEqual(subject.credential_diagnose(req), subject.receipt(req, status))
            diagnose.assert_not_called()
            bootstrap.return_value = subject.receipt(req, "bootstrap_installed")
            for code, status in (("key_metadata_untrusted", "blocked"), ("host_preconditions_pass", "bootstrap_installed")):
                diagnose.return_value = code
                self.assertEqual(subject.credential_diagnose(req), subject.receipt(req, status, diagnostic=code))
                bootstrap.assert_called_with({**req, "phase": "inspect_credentials"})
            publish.assert_not_called()
            install.assert_not_called()

    def test_node_repair_request_is_fixed_and_one_shot(self):
        req = {"phase": "repair_node_credentials", "target": "primary", "operationId": ID}
        for phase in ("repair_node_credentials", "status_node_repair_credentials"):
            self.assertEqual(enrollment.validate({**req, "phase": phase}), {**req, "phase": phase})
        for bad in ({**req, "target": "auxiliary"}, {**req, "operationId": "../escape"},
                    {**req, "path": "/tmp"}, {**req, "url": "https://example.org"}, {**req, "command": "id"}):
            with self.assertRaises(ValueError):
                enrollment.validate(bad)
        subject = enrollment.Enrollment()
        with patch.object(subject, "credential_bootstrap") as bootstrap, \
             patch.object(enrollment, "node_repair_status") as status, \
             patch.object(enrollment, "repair_node_runtime", return_value="outcome_unknown") as repair:
            bootstrap.return_value = subject.receipt(req, "operation_conflict")
            self.assertEqual(subject.credential_node_repair(req)["status"], "operation_conflict")
            status.assert_not_called()
            bootstrap.return_value = subject.receipt(req, "bootstrap_installed")
            status.return_value = "not_found"
            self.assertEqual(subject.credential_node_repair({**req, "phase": "status_node_repair_credentials"})["status"], "not_found")
            repair.assert_not_called()
            self.assertEqual(subject.credential_node_repair(req)["status"], "outcome_unknown")
            status.return_value = "outcome_unknown"
            self.assertEqual(subject.credential_node_repair(req)["status"], "outcome_unknown")
            status.return_value = "repaired"
            self.assertEqual(subject.credential_node_repair(req)["status"], "repaired")
            repair.assert_called_once_with(enrollment.NODE_ROOT.parent / (".credential-node-repair-" + ID), ID)

    def test_node_tree_checks_exact_bytes_types_modes_and_links(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            reference, actual = root / "official", root / "existing"
            for tree in (reference, actual):
                (tree / "bin").mkdir(parents=True)
                (tree / "bin/node").write_bytes(b"official synthetic bytes")
                (tree / "bin/node").chmod(0o755)
                (tree / "bin/npm").symlink_to("node")
            lstat = Path.lstat
            def owner(path):
                info = lstat(path)
                return SimpleNamespace(st_mode=info.st_mode, st_uid=0, st_gid=0, st_size=info.st_size)
            fd = os.open(actual, os.O_RDONLY | os.O_DIRECTORY)
            try:
                with patch.object(Path, "lstat", autospec=True, side_effect=owner):
                    self.assertTrue(enrollment.node_tree_matches(reference, fd))
                    (actual / "bin/node").write_bytes(b"modified synthetic byte!")
                    self.assertFalse(enrollment.node_tree_matches(reference, fd))
                    (actual / "bin/node").write_bytes(b"official synthetic bytes")
                    (actual / "bin/node").chmod(0o775)
                    self.assertFalse(enrollment.node_tree_matches(reference, fd))
                    (actual / "bin/node").chmod(0o755)
                    (actual / "extra").write_text("unexpected")
                    self.assertFalse(enrollment.node_tree_matches(reference, fd))
                    (actual / "extra").unlink()
                    (actual / "bin/npm").unlink()
                    (actual / "bin/npm").symlink_to("/etc/passwd")
                    self.assertFalse(enrollment.node_tree_matches(reference, fd))
                    (actual / "bin/npm").unlink()
                    (actual / "bin/npm").symlink_to("node")
                    (actual / "bin/node").unlink()
                    (actual / "bin/node").symlink_to("/etc/passwd")
                    self.assertFalse(enrollment.node_tree_matches(reference, fd))
            finally:
                os.close(fd)

    def test_node_extraction_restores_safe_directory_modes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / enrollment.NODE_ROOT.name
            (source / "bin").mkdir(parents=True)
            (source / "bin/node").write_bytes(b"synthetic")
            source.chmod(0o755)
            (source / "bin").chmod(0o755)
            (source / "bin/node").chmod(0o755)
            (source / "bin/npm").symlink_to("node")
            archive = root / "node.tar.xz"
            with tarfile.open(archive, "w:xz") as bundle:
                bundle.add(source, arcname=source.name)
            stage = root / "stage"
            stage.mkdir(mode=0o700)
            self.assertTrue(enrollment.extract_node_archive(archive, stage))
            candidate = stage / source.name
            for path in (candidate, candidate / "bin", candidate / "bin/node"):
                self.assertEqual(stat.S_IMODE(path.lstat().st_mode), 0o755)
            self.assertEqual(os.readlink(candidate / "bin/npm"), "node")
            self.assertEqual((candidate / "bin/node").read_bytes(), b"synthetic")
            (source / "bin/node").chmod(0o777)
            with tarfile.open(archive, "w:xz") as bundle:
                bundle.add(source, arcname=source.name)
            self.assertFalse(enrollment.extract_node_archive(archive, stage))

    def test_atomic_node_exchange_preserves_original_tree(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first, second = root / "live", root / "stage" / "candidate"
            first.mkdir()
            second.mkdir(parents=True)
            (first / "node").write_text("original")
            (second / "node").write_text("verified")
            enrollment.exchange_node_directories(first, second)
            self.assertEqual((first / "node").read_text(), "verified")
            self.assertEqual((second / "node").read_text(), "original")

    def test_node_repair_refuses_other_diagnostic_and_wrong_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            node = root / "node-v26.10.0-linux-x64"
            stage = root / "stage"
            with patch.object(enrollment, "NODE_ROOT", node), \
                 patch.object(enrollment, "credential_install_preflight", return_value="node_binary_untrusted") as preflight, \
                 patch.object(enrollment, "trusted_directory"), \
                 patch.object(Path, "resolve", return_value=node / "bin/node"), \
                 patch.object(enrollment, "exchange_node_directories") as exchange, \
                 patch.object(enrollment.subprocess, "run", side_effect=lambda *args, **kwargs: (stage / "node.tar.xz").write_bytes(b"wrong")):
                self.assertEqual(enrollment.repair_node_runtime(stage, ID), "blocked")
                self.assertFalse(stage.exists())
                preflight.return_value = "node_version_owner_untrusted"
                self.assertEqual(enrollment.repair_node_runtime(stage, ID), "blocked")
                self.assertTrue(stage.exists())
                exchange.assert_not_called()

    def test_credential_preflight_reports_fixed_stage_without_exception_text(self):
        with patch.object(enrollment, "trusted_directory", side_effect=ValueError("private detail")), \
             patch.object(enrollment, "trusted_bytes") as read:
            self.assertEqual(enrollment.credential_install_preflight(), "runtime_untrusted")
            read.assert_not_called()
        with patch.object(enrollment, "trusted_directory", side_effect=[None, ValueError("private detail")]), \
             patch.object(enrollment.os, "walk", return_value=[]):
            self.assertEqual(enrollment.credential_install_preflight(), "node_untrusted")

    def test_credential_preflight_checks_protected_metadata_without_reading_credentials(self):
        node = Path("/opt/mcp-access-stack/node-v26.10.0-linux-x64/bin/node")
        directory_info = SimpleNamespace(st_mode=0o40755, st_uid=0)
        node_info = SimpleNamespace(st_mode=0o100755, st_uid=0)
        protected_info = SimpleNamespace(st_mode=0o100600, st_uid=0, st_gid=0, st_nlink=1)
        bad_info = SimpleNamespace(st_mode=0o100644, st_uid=0, st_gid=0, st_nlink=1)
        with patch.object(enrollment, "trusted_directory"), \
             patch.object(enrollment.os, "walk", return_value=[]), \
             patch.object(Path, "resolve", return_value=node), \
             patch.object(Path, "exists", return_value=False), \
             patch.object(Path, "is_symlink", return_value=False), \
             patch.object(Path, "lstat") as metadata, \
             patch.object(enrollment, "trusted_bytes") as read:
            for entries, expected in (
                ([node_info, protected_info, protected_info], "host_preconditions_pass"),
                ([node_info, bad_info], "owner_metadata_untrusted"),
                ([node_info, protected_info, bad_info], "key_metadata_untrusted"),
            ):
                metadata.side_effect = [directory_info] * 3 + entries
                self.assertEqual(enrollment.credential_install_preflight(), expected)
            read.assert_not_called()

    def test_credential_node_preflight_distinguishes_fixed_untrusted_paths(self):
        node = Path("/opt/mcp-access-stack/node-v26.10.0-linux-x64/bin/node")
        directory = SimpleNamespace(st_mode=0o40755, st_uid=0)
        binary = SimpleNamespace(st_mode=0o100755, st_uid=0)
        protected = SimpleNamespace(st_mode=0o100600, st_uid=0, st_gid=0, st_nlink=1)
        valid = [directory, directory, directory, binary]
        paths = [node.parent.parent, node.parent, Path("/usr/local/bin"), node]
        cases = (
            (0, SimpleNamespace(st_mode=0o40755, st_uid=1000), "node_version_owner_untrusted"),
            (1, SimpleNamespace(st_mode=0o40755, st_uid=1000), "node_bin_owner_untrusted"),
            (2, SimpleNamespace(st_mode=0o40755, st_uid=1000), "node_link_directory_owner_untrusted"),
            (3, SimpleNamespace(st_mode=0o100755, st_uid=1000), "node_binary_owner_untrusted"),
            (0, SimpleNamespace(st_mode=0o40775, st_uid=0), "node_version_directory_untrusted"),
            (1, SimpleNamespace(st_mode=0o120777, st_uid=0), "node_bin_directory_untrusted"),
            (2, SimpleNamespace(st_mode=0o40777, st_uid=0), "node_link_directory_untrusted"),
            (3, SimpleNamespace(st_mode=0o100644, st_uid=0), "node_binary_untrusted"),
        )
        with patch.object(enrollment, "trusted_directory") as trust, \
             patch.object(enrollment.os, "walk", return_value=[]), \
             patch.object(Path, "lstat", autospec=True) as metadata, \
             patch.object(Path, "resolve", return_value=node) as resolve, \
             patch.object(Path, "exists", return_value=False), \
             patch.object(Path, "is_symlink", return_value=False), \
             patch.object(enrollment, "trusted_bytes") as read:
            for index, info, expected in cases:
                with self.subTest(expected=expected):
                    metadata.reset_mock()
                    resolve.reset_mock()
                    entries = valid.copy()
                    entries[index] = info
                    metadata.side_effect = entries
                    self.assertEqual(enrollment.credential_install_preflight(), expected)
                    self.assertEqual([call.args[0] for call in metadata.call_args_list], paths[:index + 1])
                    resolve.assert_not_called()
            metadata.side_effect = valid
            resolve.return_value = Path("/different/node")
            self.assertEqual(enrollment.credential_install_preflight(), "node_link_untrusted")
            metadata.side_effect = valid + [protected, protected]
            resolve.return_value = node
            self.assertEqual(enrollment.credential_install_preflight(), "host_preconditions_pass")
            trust.assert_any_call(node.parent.parent.parent)
            trust.assert_any_call(Path("/usr/local"))
            read.assert_not_called()

    def test_credential_bootstrap_preserves_inventory_and_never_redispatches(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / "state"
            state.mkdir()
            bundle, config = root / "protected" / "current", root / "config"
            calls = []
            subject = enrollment.Enrollment(state, lambda req: self.fail("inventory staging not allowed"))
            req = {"phase": "bootstrap_credentials", "target": "primary", "operationId": ID,
                   "artifacts": CREDENTIAL_ARTIFACTS}
            def publish(path, data, mode=0o600):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
                path.chmod(mode)
            def install():
                calls.append("bootstrap")
                self.assertTrue((state / "credential-bootstrap.json").is_file())
                self.assertTrue((bundle / enrollment.CREDENTIAL_ENTRY).is_file())
                self.assertEqual((bundle / "package.json").read_bytes(), b'{"type":"module"}\n')
                self.assertFalse((config / "qualification-hmac").exists())
                self.assertFalse((config / "qualification.env").exists())
            with patch.object(enrollment, "CREDENTIAL_ROOT", bundle), patch.object(enrollment, "CREDENTIAL_CONFIG", config), \
                 patch.object(enrollment, "CREDENTIAL_SOCKET", root / "socket"), patch.object(enrollment, "CREDENTIAL_UNIT", root / "unit"), \
                 patch.object(enrollment, "CREDENTIAL_LEGACY_SUDO", root / "legacy-sudo"), \
                 patch.object(enrollment, "CREDENTIAL_TARGETS", {}), patch.object(enrollment, "trusted_directory"), \
                 patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()), \
                 patch.object(enrollment, "publish", side_effect=publish), \
                 patch.object(enrollment, "credential_bootstrap_install", side_effect=install), \
                 patch.object(enrollment, "credential_bootstrap_observed") as observed:
                self.assertEqual(subject.credential_bootstrap(req)["status"], "blocked")
                subject.save({"operationId": enrollment.INVENTORY_ID, "target": "primary", "status": "active",
                              "publicKey": key(b"x"), "peerKeySha256": hashlib.sha256(key(b"y").encode()).hexdigest()})
                original = subject.path.read_bytes()
                inspect = {"phase": "inspect_credentials", "target": "primary", "operationId": ID}
                self.assertEqual(subject.credential_bootstrap(inspect)["status"], "not_found")
                self.assertFalse(bundle.exists())
                self.assertEqual(subject.credential_bootstrap(req)["status"], "bootstrap_installed")
                self.assertEqual(subject.credential_bootstrap(inspect)["status"], "bootstrap_installed")
                self.assertEqual(subject.credential_bootstrap(req)["status"], "bootstrap_installed")
                self.assertEqual(subject.credential_bootstrap({**inspect, "operationId": OTHER})["status"], "operation_conflict")
                observed.side_effect = ValueError("drift")
                self.assertEqual(subject.credential_bootstrap(req)["status"], "outcome_unknown")
                self.assertEqual(calls, ["bootstrap"])
                self.assertEqual(subject.path.read_bytes(), original)

    def test_credential_key_is_wrapped_once_and_never_returned_in_plaintext(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state, config = root / "state", root / "config"
            state.mkdir()
            config.mkdir()
            private = root / "fixture-private.pem"
            subprocess.run(["/usr/bin/openssl", "genpkey", "-algorithm", "RSA",
                            "-pkeyopt", "rsa_keygen_bits:3072", "-out", str(private)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
            public = subprocess.run(["/usr/bin/openssl", "pkey", "-in", str(private), "-pubout", "-outform", "DER"],
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True).stdout
            self.assertEqual(len(public), 422)
            owner = "usr_11111111-1111-4111-8111-111111111111"
            req = {"phase": "provision_credential_key", "target": "primary", "operationId": ID,
                   "ownerUserId": owner, "wrappingKey": base64.b64encode(public).decode()}
            self.assertEqual(enrollment.validate(req), req)
            with self.assertRaises(ValueError):
                enrollment.validate({**req, "hmac": "00" * 32})
            subject = enrollment.Enrollment(state)
            def publish(path, data, mode=0o600):
                path.write_bytes(data)
                path.chmod(mode)
            original_lstat = Path.lstat
            def root_lstat(path):
                info = original_lstat(path)
                if path.parent in (state, config):
                    fields = list(info)
                    fields[4], fields[5] = 0, 0
                    return os.stat_result(fields)
                return info
            with patch.object(Path, "lstat", root_lstat), \
                 patch.object(subject, "credential_bootstrap", return_value={"status": "bootstrap_installed"}), \
                 patch.object(enrollment, "CREDENTIAL_CONFIG", config), patch.object(enrollment, "trusted_directory"), \
                 patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()), \
                 patch.object(enrollment, "publish", side_effect=publish):
                inspect = {**req, "phase": "inspect_credential_key"}
                self.assertEqual(subject.credential_key(inspect)["status"], "not_found")
                self.assertFalse((config / "qualification-hmac").exists())
                receipt = subject.credential_key(req)
                self.assertEqual(receipt["status"], "key_provisioned")
                self.assertEqual(set(receipt), {"operationId", "target", "status", "wrappedKey"})
                raw = subprocess.run(
                    ["/usr/bin/openssl", "pkeyutl", "-decrypt", "-inkey", str(private),
                     "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256", "-pkeyopt", "rsa_mgf1_md:sha256"],
                    input=base64.b64decode(receipt["wrappedKey"]), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True).stdout
                self.assertEqual(len(raw), 32)
                self.assertEqual((config / "qualification-hmac").read_bytes(), raw.hex().encode() + b"\n")
                self.assertNotIn(raw.hex(), json.dumps(receipt))
                self.assertEqual(subject.credential_key(inspect), receipt)
                self.assertEqual(subject.credential_key(req), receipt)
                self.assertEqual(subject.credential_key({**inspect, "operationId": OTHER})["status"], "operation_conflict")
                self.assertEqual(subject.credential_key({**inspect, "ownerUserId": "usr_22222222-2222-4222-8222-222222222222"})["status"], "operation_conflict")
                (config / "qualification-hmac").unlink()
                self.assertEqual(subject.credential_key(req)["status"], "outcome_unknown")
                self.assertFalse((config / "qualification-hmac").exists())

    def test_no_arbitrary_public_key_options(self):
        for invalid in ("restrict," + key(b"x"), key(b"x") + " comment", key(b"x") + "\n", "ssh-ed25519 xxx"):
            with self.assertRaises(ValueError):
                enrollment.public_key(invalid)

    def test_reconciles_same_id_without_repeating_installation(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()):
            calls = []
            def install(phase):
                calls.append(phase)
                if phase == "prepare":
                    return {"status": "prepared", "role": "mcp-access-stack", "publicKey": key(b"x")}
                return {"status": "installed", "capability": "remote_host_admin", "role": "mcp-access-stack"}
            subject = enrollment.Enrollment(Path(directory), lambda req: None, install)
            self.assertEqual(subject.locked(request("inspect"))["status"], "not_found")
            self.assertEqual(subject.locked(request("activate"))["status"], "blocked")
            self.assertEqual(subject.locked(request())["status"], "prepared")
            self.assertEqual(subject.locked(request())["status"], "prepared")
            self.assertEqual(subject.locked(request("inspect"))["publicKey"], key(b"x"))
            self.assertEqual(subject.locked(request("activate"))["status"], "active")
            self.assertEqual(subject.locked(request("activate"))["status"], "active")
            self.assertEqual(subject.locked(request("activate", peer=key(b"z")))["status"], "operation_conflict")
            self.assertEqual(subject.locked(request("inspect", OTHER))["status"], "operation_conflict")
            self.assertEqual(calls, ["prepare", "activate"])

    def test_uncertain_stage_never_replays(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(enrollment, "trusted_bytes", side_effect=lambda path, limit=0: path.read_bytes()):
            calls = []
            def fail(phase):
                calls.append(phase)
                record = json.loads((Path(directory) / "receipt.json").read_text())
                self.assertEqual(record["status"], "preparing")
                raise TimeoutError()
            subject = enrollment.Enrollment(Path(directory), lambda req: None, fail)
            self.assertEqual(subject.locked(request())["status"], "outcome_unknown")
            self.assertEqual(subject.locked(request())["status"], "outcome_unknown")
            self.assertEqual(subject.locked(request("inspect"))["status"], "outcome_unknown")
            self.assertEqual(calls, ["prepare"])

    def test_stage_uses_only_fixed_paths_and_peer_material(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(enrollment, "ROOT", Path(directory)), \
             patch.object(enrollment, "publish") as publish:
            enrollment.stage(request("activate", target="primary"))
            paths = [args[0] for args, _ in publish.call_args_list]
            self.assertEqual(set(paths), {enrollment.ROOT / name for name in enrollment.PINS} |
                             {enrollment.ROOT / "auxiliary-address", enrollment.ROOT / "auxiliary-host.pub"})

if __name__ == "__main__":
    unittest.main()
