"""Synthetic owner enrollment capsule tests; never SSH or run root installers."""
import base64
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("enrollment", Path(__file__).with_name("remote-host-enrollment.py"))
enrollment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(enrollment)
ROOT = Path(__file__).parent.parent
ID = "d6b2091e-0c7c-4b8b-88a3-b043c8bcd42e"
OTHER = "f66b469e-efcc-4c7b-831a-7c1975c711f3"
def key(byte):
    return "ssh-ed25519 " + base64.b64encode(b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + byte * 32).decode()
ARTIFACTS = {name: base64.b64encode((ROOT / name).read_bytes()).decode() for name in enrollment.PINS}

def request(phase="prepare", operation_id=ID, target="primary", peer=key(b"y")):
    value = {"phase": phase, "target": target, "operationId": operation_id}
    if phase != "inspect":
        value["artifacts"] = ARTIFACTS
    if phase == "activate":
        value["peerKey"] = peer
    return value

class Tests(unittest.TestCase):
    def test_exact_release_payloads_and_target(self):
        self.assertEqual(enrollment.validate(request()), request())
        for bad in ({**request(), "command": "id"}, {**request(), "path": "/tmp"},
                    request(target="other"), request(operation_id="../escape"),
                    {**request(), "artifacts": {**ARTIFACTS, "tooling/remote-host-admin.py": "eA=="}},
                    {**request(), "artifacts": {**ARTIFACTS, "../escape": "eA=="}},
                    request("activate", peer="ssh-rsa x")):
            with self.assertRaises(ValueError):
                enrollment.validate(bad)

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
        with patch.object(enrollment, "publish") as publish:
            enrollment.stage(request("activate", target="primary"))
            paths = [args[0] for args, _ in publish.call_args_list]
            self.assertEqual(set(paths), {enrollment.ROOT / name for name in enrollment.PINS} |
                             {enrollment.ROOT / "auxiliary-address", enrollment.ROOT / "auxiliary-host.pub"})

if __name__ == "__main__":
    unittest.main()
