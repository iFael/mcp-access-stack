"""Exercise the fixed privileged dispatcher without running host mutations."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("dispatcher", Path(__file__).with_name("credential-service-dispatcher.py"))
dispatcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dispatcher)
ID = "123e4567-e89b-42d3-a456-426614174000"
REQUEST = {"action": "install", "operationId": ID, "expectedUnitSha256": dispatcher.PIN}

class Tests(unittest.TestCase):
    def test_only_fixed_actions_and_binding(self):
        calls = []
        for invalid in ({**REQUEST, "action": "shell"}, {**REQUEST, "path": "/tmp/x"},
                        {**REQUEST, "operationId": "../escape"}, {**REQUEST, "expectedUnitSha256": "0" * 64}):
            with self.assertRaises(ValueError):
                dispatcher.dispatch(invalid, calls.append)
        self.assertEqual(calls, [])

    def test_receipt_bound_to_operation(self):
        for action, status in (("install", "installed"), ("start", "active")):
            calls = []
            def run(selected):
                calls.append(selected)
                return json.dumps({"scope": "credential-qualification", "status": status}).encode()
            self.assertEqual(dispatcher.dispatch({**REQUEST, "action": action}, run),
                             {"scope": "credential-qualification", "status": status, "operationId": ID})
            self.assertEqual(calls, [action])

    def test_refuses_unexpected_receipt(self):
        for raw in (b'{"scope":"credential-qualification","status":"active"}',
                    b'{"scope":"credential-qualification","status":"installed","extra":"fixture"}',
                    b"x" * 513):
            with self.assertRaises(ValueError):
                dispatcher.dispatch(REQUEST, lambda _: raw)

    def test_helper_invocation_is_fixed(self):
        with patch.object(dispatcher, "verify_helper") as verify, patch.object(dispatcher.subprocess, "run") as run:
            run.return_value.stdout = b"fixture"
            self.assertEqual(dispatcher.run_helper("install"), b"fixture")
            verify.assert_called_once_with()
            self.assertEqual(run.call_args.args[0], [str(dispatcher.HELPER), "install"])
            self.assertEqual(run.call_args.kwargs["cwd"], "/")
            self.assertEqual(run.call_args.kwargs["env"], dispatcher.ENV)
            self.assertTrue(run.call_args.kwargs["check"])

    def test_peer_identity_is_kernel_supplied(self):
        left, right = socket.socketpair()
        with left, right:
            self.assertEqual(dispatcher.peer_uid(left.fileno()), os.getuid())

if __name__ == "__main__":
    unittest.main()
