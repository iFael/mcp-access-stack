"""Synthetic tests for the closed native host-admin protocol. No SSH or sudo."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("remote_host_admin", Path(__file__).with_name("remote-host-admin.py"))
admin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(admin)

ID = "f66b469e-efcc-4c7b-831a-7c1975c711f3"
OTHER = "d6b2091e-0c7c-4b8b-88a3-b043c8bcd42e"
INVENTORY = {"hostname": "mcp-access-stack-free-2", "memoryBytes": 1024,
             "swapBytes": 0, "rootTotalBytes": 8192, "rootAvailableBytes": 4096}

def request(action="inspect", operation="inventory", target="auxiliary", operation_id=ID):
    return {"workspaceId": "mcp-access-stack", "target": target, "operation": operation,
            "action": action, "operationId": operation_id}

class ProtocolTests(unittest.TestCase):
    def test_closed_requests(self):
        for bad in ({**request(), "command": "id"}, {**request(), "path": "/tmp"},
                    request(target="other"), request(action="submit"),
                    request(operation="ensure_swap_4g", target="primary"),
                    request(operation_id="../escape"), request(operation="shell")):
            with self.assertRaises(ValueError):
                admin.validate(bad)
        self.assertEqual(admin.validate(request()), request())
        self.assertEqual(admin.validate(request("submit", "ensure_swap_4g"))["action"], "submit")


    def test_runtime_maintenance_binds_primary_digest_and_receipt(self):
        inspect = request("inspect", "maintain_oracle_runtime", "primary")
        submit = {**inspect, "action": "submit", "planSha256": "a" * 64}
        details = {"planSha256": "a" * 64, "artifactSha256": "b" * 64,
                   "sourceCommitSha": "1" * 40, "expectedCurrentSha": "2" * 40,
                   "expiresAtUnixSeconds": 1800}
        good = admin.receipt(submit, "succeeded", maintenance={**details, "phase": "prepared"})
        self.assertEqual(admin.validate_receipt(submit, good), good)
        self.assertEqual(admin.validate_receipt(inspect, admin.receipt(inspect, "ready", maintenance=details))["status"], "ready")
        for bad in ({**inspect, "action": "submit"}, {**submit, "target": "auxiliary"},
                    {**submit, "command": "id"}, {**submit, "path": "/tmp/archive"},
                    {**inspect, "planSha256": "a" * 64}):
            with self.assertRaises(ValueError):
                admin.validate(bad)
        for bad in ({**good, "maintenance": {**good["maintenance"], "phase": "paused"}},
                    {**good, "maintenance": {**good["maintenance"], "planSha256": "c" * 64}},
                    {**good, "maintenance": {**good["maintenance"], "snapshotSha256": "d" * 64}}):
            with self.assertRaises(ValueError):
                admin.validate_receipt(submit, bad)

        def no_ssh(_):
            self.fail("primary maintenance must stay in the primary broker")
        observed = admin.broker(submit, "mcp-access-stack", remote=no_ssh, maintenance=lambda _: good)
        self.assertEqual(observed, good)
        with self.assertRaises(ValueError):
            admin.endpoint(submit, "mcp-access-stack-free-2")

    def test_bound_sanitized_receipt(self):
        req = request()
        receipt = admin.receipt(req, "ready", inventory=INVENTORY)
        self.assertEqual(admin.validate_receipt(req, receipt), receipt)
        for bad in ({**receipt, "operationId": OTHER}, {**receipt, "target": "primary"},
                    {**receipt, "stdout": "private"}, {**receipt, "inventory": {**INVENTORY, "hostname": "mcp-access-stack"}},
                    {**receipt, "inventory": {**INVENTORY, "memoryBytes": True}},
                    {**receipt, "inventory": {**INVENTORY, "rootAvailableBytes": 9000}},
                    admin.receipt(req, "succeeded", swapBytes=admin.SWAP_BYTES)):
            with self.assertRaises(ValueError):
                admin.validate_receipt(req, bad)

    def test_fixed_ssh_argv(self):
        args = admin.ssh_arguments("10.0.0.144")
        self.assertEqual(args[0], "/usr/bin/ssh")
        self.assertIn("StrictHostKeyChecking=yes", args)
        self.assertIn("IdentitiesOnly=yes", args)
        self.assertIn("IdentityAgent=none", args)
        self.assertIn("ClearAllForwardings=yes", args)
        self.assertIn("ControlMaster=no", args)
        self.assertEqual(args[-2:], ["mcp-v3-host-admin@10.0.0.144", "mcp-v3-host-admin"])
        for address in ("-oProxyCommand=x", "127.0.0.1", "169.254.169.254", "8.8.8.8", "10.0.0.144;id"):
            with self.assertRaises(ValueError):
                admin.ssh_arguments(address)

    def test_enrolled_host_pin_is_exact(self):
        pin = base64.b64encode(b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + b"x" * 32).decode()
        values = {"target.json": b'{"address":"10.0.0.144"}',
                  "known_hosts": ("10.0.0.144 ssh-ed25519 " + pin + "\n").encode()}
        with patch.object(admin, "trusted_root_file") as trust, \
             patch.object(admin, "bounded_read", side_effect=lambda path, _: values[path.name]), \
             patch.object(admin.pwd, "getpwnam") as account:
            account.return_value.pw_gid = 1234
            self.assertEqual(admin.enrolled_target(), "10.0.0.144")
            self.assertEqual(trust.call_count, 3)
            for bad in ("10.0.0.145 ssh-ed25519 " + pin, "* ssh-ed25519 " + pin,
                        "10.0.0.144 ssh-ed25519 invalid", "10.0.0.144 ssh-ed25519 " + pin + "\nother key"):
                values["known_hosts"] = bad.encode()
                with self.assertRaises(ValueError):
                    admin.enrolled_target()
            trust.side_effect = FileNotFoundError()
            with self.assertRaises(admin.EnrollmentRequired):
                admin.enrolled_target()

    @unittest.skipUnless(Path("/usr/bin/ssh").exists(), "OpenSSH client unavailable")
    def test_openssh_accepts_fixed_options_without_network(self):
        args = admin.ssh_arguments("10.0.0.144")
        result = subprocess.run([args[0], "-G", *args[1:-1]], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True, text=True)
        settings = dict(line.split(" ", 1) for line in result.stdout.splitlines() if " " in line)
        self.assertEqual(settings["stricthostkeychecking"], "true")
        self.assertEqual(settings["hostname"], "10.0.0.144")
        self.assertEqual(settings["identitiesonly"], "yes")
        self.assertEqual(settings["identityagent"], "none")
        self.assertEqual(settings["batchmode"], "yes")

    def test_bounded_transport_output(self):
        req = request()
        expected = admin.receipt(req, "ready", inventory=INVENTORY)
        fixtures = [
            ("import sys; sys.stdin.read(); print(" + repr(json.dumps(expected)) + ")", expected),
            ("import sys; sys.stdin.read(); print('x'*4097)", None),
        ]
        for code, outcome in fixtures:
            with patch.object(admin, "enrolled_target", return_value="10.0.0.144"), \
                 patch.object(admin, "ssh_arguments", return_value=[sys.executable, "-I", "-B", "-c", code]):
                if outcome is None:
                    with self.assertRaises(ValueError):
                        admin.ssh_exchange(req)
                else:
                    self.assertEqual(admin.ssh_exchange(req), outcome)

    def test_enrollment_artifact_pins_and_restricted_shell(self):
        root = Path(__file__).parent.parent
        installer = (root / "deploy/linux/Install-McpV3RemoteHostAdmin.sh").read_text()
        for relative in ("tooling/remote-host-admin.py",
                         "deploy/linux/mcp-v3-remote-host-admin.socket",
                         "deploy/linux/mcp-v3-remote-host-admin@.service",
                         "deploy/linux/mcp-v3-remote-host-admin-shell",
                         "deploy/linux/mcp-v3-remote-host-admin.sudoers"):
            self.assertIn(hashlib.sha256((root / relative).read_bytes()).hexdigest(), installer)
        policy = (root / "deploy/linux/mcp-v3-remote-host-admin.sudoers").read_text().splitlines()
        self.assertEqual([line for line in policy if line and not line.startswith("#")],
                         ["mcp-v3-host-admin ALL=(root) NOPASSWD: NOSETENV: " + " ".join(admin.HELPER_ARGS)])
        wrapper = root / "deploy/linux/mcp-v3-remote-host-admin-shell"
        result = subprocess.run(["/bin/sh", str(wrapper), "-c", "id"], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
        self.assertEqual(result.returncode, 126)
        self.assertEqual(result.stdout, b"")
        unit = (root / "deploy/linux/mcp-v3-remote-host-admin@.service").read_text()
        self.assertIn("NoNewPrivileges=true", unit)
        self.assertIn("CapabilityBoundingSet=\n", unit)
        self.assertIn("User=mcp-v3-host-admin", unit)

    def test_route_is_fixed_and_host_bound(self):
        remote_calls = []
        def remote(req):
            remote_calls.append(req)
            return admin.receipt(req, "ready", inventory=INVENTORY)
        req = request()
        self.assertEqual(admin.broker(req, "mcp-access-stack", remote=remote)["inventory"], INVENTORY)
        self.assertEqual(remote_calls, [req])
        with self.assertRaises(ValueError):
            admin.broker(req, "wrong", remote=remote)
        self.assertEqual(remote_calls, [req])
        local = {**INVENTORY, "hostname": "mcp-access-stack"}
        self.assertEqual(admin.broker(request(target="primary"), "mcp-access-stack",
                         read_inventory=lambda: local, remote=remote)["inventory"], local)
        self.assertEqual(remote_calls, [req])
        with self.assertRaises(ValueError):
            admin.endpoint(request(target="primary"), "mcp-access-stack-free-2")
        with self.assertRaises(ValueError):
            admin.endpoint(req, "mcp-access-stack")

    def test_transport_failure_never_retries(self):
        calls = []
        def broken(req):
            calls.append(req)
            raise TimeoutError()
        req = request("submit", "ensure_swap_4g")
        self.assertEqual(admin.broker(req, "mcp-access-stack", remote=broken)["status"], "outcome_unknown")
        self.assertEqual(calls, [req])

class SwapTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.state.chmod(0o700)
        self.observation = "absent"
        self.calls = 0
        self.subject = admin.SwapOperation(self.state, lambda: self.observation, self.run_swap, lambda: True, lambda: ID)

    def run_swap(self):
        self.calls += 1
        self.observation = "active"
        return {"status": "active", "bytes": admin.SWAP_BYTES}

    def test_persist_before_once_and_reconcile(self):
        req = request("submit", "ensure_swap_4g")
        self.assertEqual(self.subject.execute(req)["status"], "succeeded")
        self.assertEqual(self.subject.execute(req)["status"], "succeeded")
        self.assertEqual(self.subject.execute(request("status", "ensure_swap_4g"))["swapBytes"], admin.SWAP_BYTES)
        self.assertEqual(self.subject.execute(request("submit", "ensure_swap_4g", operation_id=OTHER))["status"], "operation_conflict")
        self.assertEqual(self.calls, 1)
        self.assertEqual(json.loads((self.state / "swap.json").read_text()), {"operationId": ID})

    def test_lost_result_does_not_repeat(self):
        def broken():
            self.calls += 1
            self.assertEqual(json.loads((self.state / "swap.json").read_text()), {"operationId": ID})
            raise TimeoutError()
        self.subject.run = broken
        req = request("submit", "ensure_swap_4g")
        self.assertEqual(self.subject.execute(req)["status"], "outcome_unknown")
        self.assertEqual(self.subject.execute(req)["status"], "outcome_unknown")
        self.assertEqual(self.subject.execute(request("status", "ensure_swap_4g"))["status"], "outcome_unknown")
        self.assertEqual(self.calls, 1)
        self.observation = "active"
        self.assertEqual(self.subject.execute(request("status", "ensure_swap_4g"))["status"], "succeeded")
        self.assertEqual(self.calls, 1)

    def test_partial_and_missing_permission_fail_before_mutation(self):
        req = request("submit", "ensure_swap_4g")
        self.observation = "partial"
        self.assertEqual(self.subject.execute(req)["status"], "blocked")
        self.observation = "absent"
        self.subject.ready = lambda: False
        self.assertEqual(self.subject.execute(req)["status"], "blocked")
        self.assertEqual(self.calls, 0)
        self.assertFalse((self.state / "swap.json").exists())

    def test_new_transport_cannot_use_a_different_operation_id(self):
        self.assertEqual(self.subject.execute(request("submit", "ensure_swap_4g", operation_id=OTHER))["status"], "operation_conflict")
        self.assertEqual(self.subject.execute(request("inspect", "ensure_swap_4g", operation_id=OTHER))["status"], "blocked")
        self.assertFalse((self.state / "swap.json").exists())
        self.assertEqual(self.calls, 0)
        def missing():
            raise admin.EnrollmentRequired()
        self.subject.authorize = missing
        self.assertEqual(self.subject.execute(request("submit", "ensure_swap_4g"))["status"], "enrollment_required")
        self.assertEqual(self.calls, 0)

    def test_status_missing_does_not_create(self):
        self.assertEqual(self.subject.execute(request("status", "ensure_swap_4g"))["status"], "not_found")
        self.assertEqual(self.calls, 0)

    def test_symlink_ledger_refused(self):
        (self.state / "target").write_text('{"operationId":"other"}')
        (self.state / "swap.json").symlink_to(self.state / "target")
        self.assertEqual(self.subject.execute(request("submit", "ensure_swap_4g"))["status"], "outcome_unknown")
        self.assertEqual(self.calls, 0)

if __name__ == "__main__":
    unittest.main()
