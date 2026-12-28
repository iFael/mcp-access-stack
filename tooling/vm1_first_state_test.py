"""The disabled first-update observer only reads the test's disposable Linux state."""
from contextlib import contextmanager
from dataclasses import replace
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import pointer_maintenance_lock, save_receipt
from vm1_authority import compact, digest
from vm1_coordinator import Coordinator
from vm1_first_update_test import Case, HEAD, activated, next_phase, prepared, uid
from vm1_host import LinuxHost
from vm1_preparer_bundle import SUPERVISOR
from vm1_provision import LEGACY_RELEASE, ORIGINAL_POINTER
import vm1_first_state as local


def challenge():
    return digest(os.urandom(32))


def descriptor(path):
    fd, = [int(i) for i in os.listdir("/proc/self/fd")
           if os.path.exists("/proc/self/fd/" + i) and os.path.samefile("/proc/self/fd/" + i, path)]
    return fd


@contextmanager
def machine(action="prepare"):
    case = Case()
    plan, binding = case.auth.resolve()
    if action != "prepare":
        record = prepared(case)
        next_phase(case, record, "activate")
        if action == "revert":
            next_phase(case, activated(case, record), "revert")
    with locked_machine(case, action, plan, binding) as running:
        yield running


@contextmanager
def locked_machine(case, action, plan, binding):
    with tempfile.TemporaryDirectory() as tmp:
        outer, runtime = Path(tmp) / "state", Path(tmp) / "runtime"
        host = LinuxHost(case.auth, None, case.w.roles, case.w.stage, None)
        host.outer = host.lock_root = outer
        host.state, host.runtime = outer / "sealed", runtime
        outer.mkdir(mode=0o750)
        outer.chmod(0o750)
        host.state.mkdir(mode=0o700)
        runtime.mkdir(mode=0o700)
        c = host._bound = Coordinator(host, plan, binding)
        c.current.symlink_to("releases/" + case.history["currentSha"])
        host._request = ("prepare",) if action == "prepare" else (action, case.op, binding["planSha256"])
        legacy = outer / (uid() + ".json")
        save_receipt(legacy, dict(operationId=legacy.stem, planSha256="1"*64,
                     expectedCurrentSha="0"*40, sourceCommitSha=LEGACY_RELEASE[0], artifactSha256="a"*64,
                     snapshotSha256="b"*64, pauseChannel=True, channelWasActive=True,
                     expiresAtUnixSeconds=1700000000, status="succeeded", phase="prepared"))
        if action != "prepare":
            save_receipt(c.path, case.history["record"])
            stamp = case.history["recordedAt"] * 1_000_000
            os.utime(c.path, ns=(stamp, stamp))
            folder = host.state / "consumed"
            folder.mkdir(mode=0o700)
            for name in case.history["consumed"]:
                (folder / name).touch(mode=0o600)
        case.host, case.c, case.legacy, case.calls = host, c, legacy, []
        case.mutate = lambda reply: None

        def attest(*, challenge):
            case.calls.append(challenge)
            reply = {k: case.history[k] for k in ("bootId", "stageSha256", "supervisorSha256", "rehearsalSha256",
                     "originalPointer", "uninterrupted", "rollbackVerified")}
            reply.update(operationId=case.op, action=action, writerLeaseId=case.intent.lease_id, challenge=challenge)
            case.mutate(reply)
            return reply

        # Simulated platform and uid. The file descriptors, kernel lock, metadata,
        # protected ledger markers and on-disk receipt reader are real.
        with patch.object(local, "STATE", outer), patch.object(local, "RUNTIME", runtime), \
                patch.object(local, "LEGACY_GROUP", os.getegid()), patch("vm1_exclusion.verify_proc"), \
                patch.object(LinuxHost, "_platform", return_value=os.getegid()), \
                patch.object(LinuxHost, "boot_id", return_value=case.w.boot), \
                pointer_maintenance_lock(outer):
            host._baseline = host._history()
            c.lease = lambda scope: scope == c.intent
            case.attest = attest
            case.fd = descriptor(outer / "maintenance.lock")
            case.take = local.locked_snapshot(host, attest)
            yield case


class LockedHost(unittest.TestCase):
    def test_offline_only_and_all_phases_have_the_exact_qualifier_shape(self):
        self.assertNotIn("vm1_first_state", SUPERVISOR)
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), machine(action) as case:
                value = challenge()
                self.assertEqual(case.take(challenge=value), dict(case.history, challenge=value))
                self.assertEqual(case.calls, [value])
                report = case.review(snapshot=case.take)
                self.assertFalse(report["authorizes"])
                self.assertGreater(len(set(case.calls)), 3)

    def test_open_file_matching_path_is_not_a_kernel_lock(self):
        for mode in ("unlocked", "shared", "duplicate", "inheritable"):
            with self.subTest(mode=mode), machine() as case:
                fd = case.fd
                extra = None
                try:
                    if mode == "unlocked":
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    elif mode == "shared":
                        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    elif mode == "duplicate":
                        extra = os.dup(fd)
                    else:
                        os.set_inheritable(fd, True)
                    with self.assertRaises(ValueError):
                        case.take(challenge=challenge())
                    self.assertFalse(case.calls)
                finally:
                    if extra is not None:
                        os.close(extra)

    def test_replayed_challenge_or_lease_failure_permanently_closes_observer(self):
        for reason in ("replay", "unlocked", "coordinator", "history", "boot", "lease", "scope"):
            with self.subTest(reason=reason), machine() as case:
                initial = challenge()
                case.take(challenge=initial)
                def change(reply):
                    if reason == "unlocked":
                        fcntl.flock(case.fd, fcntl.LOCK_UN)
                    if reason == "coordinator":
                        case.c.lease = lambda _: False
                    if reason == "history":
                        case.legacy.unlink()
                    if reason == "boot":
                        reply["bootId"] = "7" * 32
                    if reason == "lease":
                        reply["writerLeaseId"] = uid()
                    if reason == "scope":
                        case.host._request = ("activate",)
                case.mutate = change
                with self.assertRaises(ValueError):
                    case.take(challenge=initial if reason == "replay" else challenge())
                case.mutate = lambda _: None
                with self.assertRaises(ValueError):
                    case.take(challenge=challenge())

    def test_attestor_cannot_supply_kernel_facts_or_claim_partial_proof(self):
        for key, value in (("locked", True), ("consumed", []), ("record", None), ("legacyVerified", True),
                           ("rollbackVerified", 1), ("uninterrupted", False), ("originalPointer", "c"*64),
                           ("operationId", uid()), ("action", "revert"), ("stageSha256", "d"*64),
                           ("challenge", challenge()), ("rehearsalSha256", "0"*64)):
            with self.subTest(key=key), machine() as case:
                case.mutate = lambda reply: reply.update({key: value})
                with self.assertRaises(ValueError):
                    case.take(challenge=challenge())

    def test_mutation_during_attestation_is_not_a_stable_pair_of_reads(self):
        for what in ("receipt", "alias", "link", "marker", "missing", "extra", "unrelated", "directory"):
            with self.subTest(what=what), machine("activate") as case:
                c = case.c
                def mutate(_):
                    marker = c.host.state / "consumed" / case.op
                    if what == "receipt":
                        save_receipt(c.path, case.history["record"])
                    elif what == "alias":
                        os.link(c.path, c.path.with_suffix(".old"))
                    elif what == "link":
                        c.current.unlink()
                        c.current.symlink_to("releases/" + HEAD)
                    elif what == "marker":
                        marker.unlink()
                        marker.touch(mode=0o600)
                    elif what == "missing":
                        marker.unlink()
                    elif what == "extra":
                        (marker.parent / uid()).touch(mode=0o600)
                    elif what == "unrelated":
                        (c.host.state / (uid() + ".json")).touch()
                    else:
                        marker.parent.chmod(0o750)
                case.mutate = mutate
                with self.assertRaises(ValueError):
                    case.take(challenge=challenge())

    def test_preserved_inodes_are_not_replaceable_between_challenges(self):
        for kind in ("pointer", "marker"):
            with self.subTest(kind=kind), machine("activate") as case:
                case.take(challenge=challenge())
                marker = case.host.state / "consumed" / case.op
                p = marker if kind == "marker" else case.c.current
                p.rename(p.with_suffix(".old"))
                if kind == "pointer":
                    p.symlink_to("releases/" + HEAD)
                else:
                    p.touch(mode=0o600)
                    p.with_suffix(".old").unlink()
                with self.assertRaises(ValueError):
                    case.take(challenge=challenge())

    def test_failed_nested_observation_is_terminal_even_when_caught_by_attestor(self):
        for other in (False, True):
            with self.subTest(other_thread=other), machine() as case:
                failures = []

                def nested():
                    try:
                        case.take(challenge=challenge())
                    except ValueError:
                        failures.append(True)

                def interrupt(_):
                    if other:
                        thread = threading.Thread(target=nested)
                        thread.start()
                        thread.join(timeout=3)
                        self.assertFalse(thread.is_alive())
                    else:
                        nested()

                case.mutate = interrupt
                with self.assertRaises(ValueError):
                    case.take(challenge=challenge())
                self.assertEqual(failures, [True])
                self.assertEqual(len(case.calls), 1)
                case.mutate = lambda _: None
                with self.assertRaises(ValueError):
                    case.take(challenge=challenge())

    def test_deadline_includes_external_witness_and_both_samples(self):
        for end in (0, 10_000_000_001, 20_000_000_000):
            with self.subTest(end=end), machine() as case:
                with patch.object(time, "clock_gettime_ns", side_effect=[1, end]):
                    with self.assertRaises(ValueError):
                        case.take(challenge=challenge())
                with self.assertRaises(ValueError):
                    case.take(challenge=challenge())

    def test_transaction_subject_and_predecessor_must_be_exact_in_every_phase(self):
        for action in ("prepare", "activate", "revert"):
            for what in ("owner", "binding", "plans", "absent", "duplicate"):
                with self.subTest(action=action, what=what), machine(action) as case:
                    if what == "owner":
                        case.host.authority = replace(case.auth, owner="usr_" + uid())
                    elif what == "binding":
                        case.c.binding["pinsSha256"] = "d" * 64
                    elif what == "plans":
                        case.c.plan["operationId"] = uid()
                    elif what == "absent":
                        case.legacy.unlink()
                    else:
                        path = case.legacy.with_name(uid() + ".json")
                        save_receipt(path, dict(json.loads(case.legacy.read_bytes()), operationId=path.stem))
                    case.host._baseline = case.host._history()
                    with self.assertRaises(ValueError):
                        take = local.locked_snapshot(case.host, case.attest)
                        take(challenge=challenge())
                    self.assertFalse(case.calls)

    def test_invalid_record_and_missing_evidence_never_create_a_receipt(self):
        with machine() as case:
            self.assertFalse(case.c.path.exists())
            case.mutate = lambda reply: reply.pop("supervisorSha256")
            with self.assertRaises(ValueError):
                case.take(challenge=challenge())
            self.assertFalse(case.c.path.exists())
            self.assertFalse((case.host.state / "consumed").exists())
        with machine("activate") as case:
            case.c.path.write_bytes(compact(case.history["record"]) + b" \n")
            with self.assertRaises(ValueError):
                case.take(challenge=challenge())


if __name__ == "__main__":
    unittest.main()
