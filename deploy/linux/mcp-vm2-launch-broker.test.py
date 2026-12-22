import contextlib
import importlib.util
import os
import pathlib
import shutil
import subprocess
import unittest
from copy import deepcopy
from unittest import mock

_path = pathlib.Path(__file__).with_name("mcp-vm2-launch-broker.py")
_spec = importlib.util.spec_from_file_location("launch_broker", _path)
broker = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(broker)

OP = "00000000-0000-4000-8000-000000000001"
NOW = 1_800_000_000_000
BIND = dict(zip(broker.BINDING, ("auxiliary", 1, "usr_" + OP, "brg_" + OP, "rt_" + OP, "a"*64,
                                "mcp-" + OP, "site", 1, "b"*64, "profile", "c"*40, "d"*64, "e"*64, "f"*64)))
POL = {"enabled": True, "policyRevision": 1, "binding": BIND}


def intent(op=OP, prior=0, index=0):
    return dict(zip(broker.INTENT, (1, op, "relaunch" if prior else "start", 1, BIND, prior,
                                    NOW - 10 if prior else 0, NOW - 1 + index, NOW + 100)))


def genesis():
    return {"schemaVersion": 1, "generation": 0, "phase": "off", "activeOperationId": None,
            "lastIssuedAtMs": 0, "history": {}}


class HostBroker(unittest.TestCase):
    def test_binding_matches_shared_v1_identity_constraints(self):
        self.assertTrue(broker.intent_bytes(intent()).startswith(broker.DOMAIN))
        for key, invalid in (("ownerUserId", "owner"), ("registrationId", "registration"),
                             ("runtimeId", "runtime"), ("mcpClientId", "client"),
                             ("siteId", "Site"), ("profileId", "profile:alias")):
            with self.subTest(key=key), self.assertRaises(broker.Refused):
                broker.intent_bytes({**intent(), "binding": {**BIND, key: invalid}})

    def test_launch_receipt_replay_and_relaunch_require_durable_off(self):
        s = broker.validate_state(genesis())
        effects = []
        save = lambda v: effects.append(("save", deepcopy(v)))
        prove = lambda: effects.append(("off", None))
        dispatch = lambda: effects.append(("dispatch", None))
        clock = lambda: NOW
        v = intent()
        off = broker.status({"operationId": None, "intentSha256": None, "connectionGeneration": 0},
                            POL, s, save, prove, clock)
        self.assertEqual(off["kind"], "host-off")
        claimed = broker.submit(v, broker.intent_bytes(v), POL, s, save, prove, dispatch, clock)
        self.assertEqual([kind for kind, _ in effects], ["off", "off", "save", "dispatch", "save"])
        self.assertEqual(effects[2][1]["phase"], "dispatching")
        self.assertEqual(claimed["kind"], "host-claimed")
        self.assertEqual(claimed, broker.submit(v, broker.intent_bytes(v), POL, s, save, prove, dispatch, clock))
        v2 = intent(OP[:-1] + "2", 1, 1)
        with self.assertRaises(broker.Refused):
            broker.submit(v2, broker.intent_bytes(v2), POL, s, save, prove, dispatch, clock)
        result = broker.status({"operationId": OP, "intentSha256": claimed["intentSha256"], "connectionGeneration": 1},
                               POL, s, save, prove, clock)
        self.assertEqual((result["kind"], result["connectionGeneration"]), ("slot-off", 1))
        broker.submit(v2, broker.intent_bytes(v2), POL, s, save, prove, dispatch, clock)
        self.assertEqual(sum(k == "dispatch" for k, _ in effects), 2)

    def test_failed_dispatch_never_retries_and_disabled_policy_blocks_before_effect(self):
        s=genesis()
        writes=[]
        launched=[]
        v=intent()
        def dispatch():
            launched.append(True)
            raise OSError()
        body=broker.intent_bytes(v)
        with self.assertRaises(broker.Refused):
            broker.submit(v, body, {**POL, "enabled":False}, s, writes.append, lambda: None, dispatch, lambda: NOW)
        self.assertEqual((writes, launched), ([], []))
        with self.assertRaises(broker.Uncertain):
            broker.submit(v, body, POL, s, writes.append, lambda: None, dispatch, lambda: NOW)
        self.assertEqual(s["phase"], "dispatching")
        with self.assertRaises(broker.Uncertain):
            broker.submit(v, body, POL, s, writes.append, lambda: None, dispatch, lambda: NOW)
        self.assertEqual(launched, [True])

    @unittest.skipUnless(shutil.which("openssl") and hasattr(os, "memfd_create"), "requires Linux OpenSSL")
    def test_signature_verification_is_exact_canonical_intent(self):
        # Ephemeral synthetic key never stored, printed, or provisioned.
        p = subprocess.run(["/usr/bin/openssl", "genpkey", "-algorithm", "Ed25519"], check=True,
                           capture_output=True)
        pub = subprocess.run(["/usr/bin/openssl", "pkey", "-pubout", "-outform", "DER"], input=p.stdout,
                             check=True, capture_output=True).stdout
        body = broker.intent_bytes(intent())
        fds = (os.memfd_create("synthetic-key"), os.memfd_create("synthetic-body"))
        try:
            for fd, value in zip(fds, (p.stdout, body)):
                os.write(fd, value)
                os.lseek(fd, 0, os.SEEK_SET)
            sig = subprocess.run(["/usr/bin/openssl", "pkeyutl", "-sign", "-rawin", "-inkey",
                                  f"/proc/self/fd/{fds[0]}", "-in", f"/proc/self/fd/{fds[1]}"],
                                 pass_fds=fds, check=True, capture_output=True).stdout.hex()
            # Runner identity/provisioning is not the cryptographic test. Still run
            # the actual pinned-path OpenSSL command; stub only file-owner checks.
            with mock.patch.object(broker, "trusted_file", lambda _p: contextlib.nullcontext()):
                broker.verify_signature(pub, body, sig)
                with self.assertRaises(broker.Refused):
                    broker.verify_signature(pub, body + b"\n", sig)
        finally:
            for fd in fds:
                os.close(fd)


if __name__ == "__main__":
    unittest.main()
