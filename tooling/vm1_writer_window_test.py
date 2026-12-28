"""Unprivileged parent checks with a disposable withdrawal descriptor."""
from dataclasses import replace
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import time
import threading
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import require
from vm1_writer_guard import pipe_identity
from vm1_membership_test import Window, uid
from vm1_writer_window import WriterWindow


class Guard:
    def __init__(self, case, w):
        self.w = w
        self.withdrawal, self.writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        case.addCleanup(self.close)
        self.pin = pipe_identity(self.withdrawal)
        self.pending = select.poll()
        self.pending.register(self.withdrawal, select.POLLIN)
        self.payload = dict(kind="vm1-writer-guard-v1", bootId=w.boot, operationId=w.record["operationId"],
                            writerLeaseId=w.policy["writerLeaseId"], policySha256="7"*64)
        self.scope = {k:v for k,v in self.payload.items() if k != "kind"}
        self.requests = []
        self.modify = lambda row: None

    def check(self):
        require(pipe_identity(self.withdrawal) == self.pin and not self.pending.poll(0))
        return True

    def watch(self, pending):
        self.check()
        pending.register(self.withdrawal, select.POLLIN)
        self.check()

    def revoke(self):
        if self.writer is not None:
            os.close(self.writer)
            self.writer = None

    def close(self):
        self.revoke()
        os.close(self.withdrawal)

    def observe(self, *, challenge):
        self.requests.append(challenge)
        row = dict(self.payload, challenge=challenge, issuedAt=self.w.now, expiresAt=self.w.now + 4000)
        self.modify(row)
        return row


class WriterWindowTests(unittest.TestCase):
    def setup_guard(self, **args):
        w = Window()
        g = Guard(self, w)
        proof = w.proof
        def measure(*, challenge):
            self.calls += 1
            return proof(challenge=challenge)
        self.calls = 0
        self.guard, self.w = g, w
        values = dict(authority=w.authority, guard=g, lease_id=g.payload["writerLeaseId"],
                      policy=g.payload["policySha256"], measure=measure)
        self.window = WriterWindow(**dict(values, **args))
        w.sources = replace(w.sources, exclusion=self.window.observe)
        w.open()
        return w, g

    def test_reload_respects_the_phase_and_retains_the_original_lock(self):
        from vm1_exclusion import RetainedMaintenance

        class Peer(Guard):
            def serialized_reload(self, *, binding, maintenance, effect, expires_at, manager):
                seen.append((binding, effect, expires_at))
                return manager("daemon-reload")

        for fault in ("none", "scope", "changed_lock", "withdrawn"):
            with self.subTest(fault=fault):
                w = Window()
                peer = Peer(self, w)
                window = WriterWindow(authority=w.authority, guard=peer, lease_id=w.policy["writerLeaseId"],
                                      policy=peer.payload["policySha256"], measure=w.proof)
                expected = w.record["operationId"], w.record["planSha256"], w.boot
                binding, deadline = uid(), w.now + 2000
                lock = object.__new__(RetainedMaintenance)
                seen = []
                with (patch("vm1_writer_guard.WriterGuard", Peer), patch.object(RetainedMaintenance, "check"),
                      patch.object(RetainedMaintenance, "check_legacy"),
                      patch("vm1_exclusion.kernel_lock", return_value=(9, (1, 2, 3))) as held):
                    call = window.bind_reload(retained=lock, binding=binding, expires_at=deadline)
                    if fault == "changed_lock":
                        held.return_value = (10, (1, 2, 3))
                    if fault == "withdrawn":
                        peer.revoke()
                    scope = (*expected[:2], "e"*32) if fault == "scope" else expected

                    def run(*command):
                        self.assertEqual(command, ("daemon-reload",))
                        return 0, ""

                    if fault == "none":
                        self.assertEqual(call(scope, "fence", run), (0, ""))
                        self.assertEqual(seen, [(binding, "fence", deadline)])
                    else:
                        with self.assertRaises(ValueError):
                            call(scope, "fence", run)
                        self.assertEqual(seen, [])
                        with self.assertRaises(ValueError):
                            window.check()

    def test_same_lease_and_membership_with_shorter_deadline(self):
        w, g = self.setup_guard()
        self.assertEqual(w.observe(), w.controls)
        self.assertEqual(w.member.exclusion_until, w.now + 4000)
        w.now += 4000
        with self.assertRaises(ValueError):
            w.member.check_exclusion()
        self.assertEqual(w.observe(), w.controls)
        self.assertEqual(self.calls, 2)
        self.assertEqual(len(set(g.requests)), 2)
        self.assertEqual(set(g.requests), w.challenges)

    def test_a_guard_is_not_evidence_of_legacy_channel_or_denials(self):
        for section in ("controls", "legacy", "channel", "denials"):
            for key in Window().policy[section]:
                with self.subTest(section=section,key=key):
                    w, g = self.setup_guard()
                    old = w.policy[section].pop(key)
                    with self.assertRaises(ValueError):
                        w.observe()
                    w.policy[section][key] = old
                    self.assert_lost()

    def assert_lost(self):
        n = self.calls
        with self.assertRaises(ValueError):
            self.window.check()
        with self.assertRaises(ValueError):
            self.w.observe()
        self.assertEqual(self.calls, n)

    def test_loss_between_and_inside_observations(self):
        for mode in ("already", "guard", "policy", "data", "restore", "late", "changed"):
            with self.subTest(mode=mode):
                w, g = self.setup_guard()
                w.observe()
                if mode == "already":
                    g.revoke()
                elif mode == "guard":
                    g.modify = lambda row: g.revoke()
                elif mode == "policy":
                    w.update = lambda k: g.revoke() if k == "policy" else None
                elif mode == "data":
                    os.write(g.writer, b"!")
                elif mode == "restore":
                    g.revoke()
                    old = g.withdrawal
                    r, g.writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
                    os.dup2(r, old, inheritable=False)
                    os.close(r)
                elif mode == "late":
                    w.update = lambda k: setattr(w,"now",w.now+4000) if k == "policy" else None
                else:
                    w.update = lambda k: setattr(w,"extra",b"\n") if k == "policy" else None
                with self.assertRaises(ValueError):
                    w.observe()
                self.assert_lost()

    def test_each_guard_field_and_type_is_validated_before_other_proofs(self):
        for change in (dict(operationId=uid()), dict(bootId="3"*32), dict(policySha256="8"*64),
                       dict(writerLeaseId=uid()), dict(challenge="7"*64), dict(kind="other"),
                       dict(authorizes=True), dict(issuedAt=2_000_000_000_001), dict(issuedAt=1_999_999_999_999),
                       dict(expiresAt=2_000_000_000_000), dict(expiresAt=2_000_000_010_001),
                       dict(issuedAt=True), dict(expiresAt=2_000_000_005_000.0)):
            with self.subTest(change=change):
                w, g = self.setup_guard()
                g.modify = lambda row: row.update(change)
                with self.assertRaises(ValueError):
                    w.observe()
                self.assertEqual(self.calls, 0)
                self.assert_lost()

    def test_wall_or_boot_clock_discontinuity(self):
        for mode in ("wall", "boot", "jump", "suspend"):
            with self.subTest(mode=mode):
                ns = [1_000_000_000]
                with patch("vm1_writer_window.time.clock_gettime_ns", side_effect=lambda _: ns[0]):
                    w, g = self.setup_guard()
                    w.observe()
                    if mode == "wall":
                        w.now -= 1
                    elif mode == "boot":
                        ns[0] -= 1
                    else:
                        w.update = lambda k: ns.__setitem__(0, ns[0] + 5_000_000_000) if k == "policy" else None
                        if mode == "jump":
                            g.modify = lambda row: setattr(w, "now", w.now + 4000)
                    with self.assertRaises(ValueError):
                        self.window.observe(challenge="1"*64)
                    self.assert_lost()

    def test_bad_request_reuse_or_shared_parent_is_terminal(self):
        for mode in ("invalid", "repeated", "thread", "recursive", "inheritable", "blocking"):
            with self.subTest(mode=mode):
                w, g = self.setup_guard()
                w.observe()
                if mode == "thread":
                    errors = []
                    def attempt():
                        try:
                            self.window.check()
                        except ValueError:
                            errors.append(1)
                    child = threading.Thread(target=attempt)
                    child.start()
                    child.join(1)
                    self.assertEqual(errors, [1])
                else:
                    if mode == "recursive":
                        def reenter(row):
                            with self.assertRaises(ValueError):
                                self.window.observe(challenge="a"*64)
                        g.modify = reenter
                    if mode == "blocking":
                        os.set_blocking(g.withdrawal, True)
                    if mode == "inheritable":
                        os.set_inheritable(g.withdrawal, True)
                    value = {"invalid": "0"*64, "repeated": g.requests[0]}.get(mode, "1"*64)
                    with self.assertRaises(ValueError):
                        self.window.observe(challenge=value)
                self.assert_lost()

    def test_phase_observers_and_delivery_require_the_same_guard(self):
        from vm1_first_update_test import FirstAttempt
        from vm1_first_witness_test import DeliveryTests
        for action in ("prepare", "activate", "revert"):
            for mode in ("intact", "before", "during", "after"):
                with self.subTest(phase=action, loss=mode), FirstAttempt().ready(action) as c:
                    g = Guard(self, c.w)
                    window = WriterWindow(authority=c.auth, guard=g, lease_id=c.intent.lease_id,
                                          policy=g.payload["policySha256"], measure=c.w.sources.exclusion)
                    c.w.sources = replace(c.w.sources, exclusion=window.observe)
                    def live():
                        window.check()
                        return True
                    def review(request):
                        case = DeliveryTests()
                        item = case.trial(c, request)
                        pair = case.approved(c, request)
                        if mode == "before":
                            g.revoke()
                        if mode == "during":
                            c.w.update = lambda event: g.revoke() if event == "policy" else None
                        return item.publish(*pair, live=live)
                    observed = []
                    def run():
                        with FirstAttempt().begin(c, sign=review) as phase:
                            self.assertFalse(phase.report()["authorizes"])
                            observed.append(True)
                            if mode == "after":
                                g.revoke()
                                from vm1_first_update_test import claim
                                with patch.object(c, "review", return_value=phase):
                                    _, record = claim(c)
                                phase.check_claimed(record)
                    if mode == "intact":
                        run()
                    else:
                        with self.assertRaises(ValueError):
                            run()
                        with self.assertRaises(ValueError):
                            window.check()
                    successful = mode in ("intact", "after")
                    self.assertEqual(len(observed), int(successful))
                    self.assertEqual([p.exists() for p in c.targets], [successful]*2)
                    self.assertEqual(len(c.requests), 1)

    def test_private_wait_handles_closure_without_polling_until_timeout(self):
        w, g = self.setup_guard()
        pending = select.poll()
        self.window.watch(pending)
        self.assertEqual(pending.poll(0), [])
        g.revoke()
        self.assertEqual(pending.poll(300), [(g.withdrawal, select.POLLHUP)])
        with self.assertRaises(ValueError):
            self.window.check()
        self.assert_lost()


class RendezvousTests(unittest.TestCase):
    def live(self):
        from vm1_first_update_test import ConnectorPeer
        scope = ConnectorPeer().scope()
        w = Window()
        scope.update(ownerId=w.owner, operationId=w.record["operationId"])
        w.now = time.time_ns()//1_000_000
        w.record.update(issuedAt=scope["issuedAt"], expiresAt=scope["expiresAt"])
        guard = Guard(self, w)
        window = WriterWindow(authority=w.authority, guard=guard, lease_id=w.policy["writerLeaseId"],
                              policy=guard.payload["policySha256"], measure=w.proof)
        return window, scope, guard

    def test_single_private_scope_and_monotonic_steps(self):
        for mode in ("order", "omit", "reenter", "consume", "abort", "fork", "second", "scope", "lease"):
            with self.subTest(mode=mode):
                win, s, g = self.live()
                step = win.bind_relay(s)
                pending = select.poll()
                step("offer", s, select.poll())
                if mode == "order":
                    call = lambda: step("deliver", s)
                elif mode == "omit":
                    call = lambda: step("arm", s)
                elif mode == "reenter":
                    def reenter(poll):
                        with self.assertRaises(ValueError):
                            step("arm", s, poll)
                    g.watch = reenter
                    call = lambda: step("arm", s, pending)
                elif mode == "consume":
                    step("arm", s, pending)
                    step("deliver", s)
                    step("sent", s)
                    call = lambda: step("deliver", s)
                elif mode == "abort":
                    step("abort", s)
                    call = win.check
                elif mode == "fork":
                    call = lambda: step("arm", dict(s, challengeSha256="8"*64), pending)
                elif mode == "second":
                    call = lambda: win.bind_relay(s)
                else:
                    if mode == "scope":
                        s["intentSha256"] = "3"*64
                    else:
                        g.scope.update(writerLeaseId=uid())
                    call = lambda: step("arm", s, pending)
                with self.assertRaises(ValueError):
                    call()
                with self.assertRaises(ValueError):
                    win.check()

    def test_scope_cannot_be_transplanted(self):
        for field, v in (("repositoryId", uid()), ("ownerId", "usr_"+uid()), ("operationId", uid()),
                         ("action", "revert"), ("issuedAt", -1), ("expiresAt", 1),
                         ("mainSha", "9"*40), ("originSha", "1"*40)):
            with self.subTest(field=field):
                win, s, _ = self.live()
                s[field] = s[field]+v if type(v) is int else v
                with self.assertRaises(ValueError):
                    win.bind_relay(s)
                with self.assertRaises(ValueError):
                    win.check()

    @unittest.skipUnless(os.getuid() and os.getgid(), "private unprivileged peer required")
    def test_loss_wakes_in_flight_wait_and_idle_early(self):
        from vm1_first_update_test import ARM_RELAY
        from vm1_connector_peer import join
        for mode in ("before", "wrong_uid", "silent", "grant", "inflight", "idle", "ok"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as d, socket.socket(socket.AF_UNIX) as so:
                win, s, g = self.live()
                relay = win.bind_relay(s)
                address = str(Path(d) / "peer")
                so.bind(address)
                so.listen(1)
                so.settimeout(4)
                with subprocess.Popen([sys.executable, "-I", "-B", "-S", "-c", ARM_RELAY, address, mode]) as proc:
                    alarm = threading.Timer(0.080, g.revoke)
                    pidfd = os.pidfd_open(proc.pid)
                    try:
                        with so.accept()[0] as peer:
                            if mode == "before":
                                g.revoke()
                            if mode == "silent":
                                alarm.start()
                            started = time.monotonic_ns()
                            deliveries = []

                            def deliver(packet, pin):
                                deliveries.append(pin)
                                if mode == "inflight":
                                    g.revoke()

                            def attempt():
                                channel = join(s, peer, pid=proc.pid, uid=os.getuid() + (mode == "wrong_uid"),
                                               gid=os.getgid(), pidfd=pidfd, deliver=deliver, lifetime=relay,
                                               deadline_ns=started+3_000_000_000)
                                try:
                                    if mode == "idle":
                                        alarm.start()
                                        channel.idle(2000)
                                    else:
                                        channel.idle(5)
                                    win.check()
                                finally:
                                    channel.close()

                            if mode == "ok":
                                attempt()
                            else:
                                with self.assertRaises(ValueError):
                                    attempt()
                                with self.assertRaises(ValueError):
                                    win.check()
                            self.assertEqual(len(deliveries), int(mode in ("inflight", "idle", "ok")))
                            self.assertLess(time.monotonic_ns()-started, 1_500_000_000)
                    finally:
                        os.close(pidfd)
                        alarm.cancel()
                        if alarm.ident is not None:
                            alarm.join(1)
                        self.assertEqual(proc.wait(4), 0)


if __name__ == "__main__":
    unittest.main()
