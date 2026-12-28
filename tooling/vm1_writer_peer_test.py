"""Local Linux metadata and refusal tests. No system service, grant or kernel mark."""
import array
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from uuid import uuid4
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from sealed_admin_transport import CREDENTIALS
from sealed_slot import fingerprint
from vm1_authority import compact, digest, document
from vm1_provision import QUIET
from vm1_writer_guard import WriterGuard, _DONE, _HELD, _put, pipe_identity
from vm1_writer_peer import MaintenancePeer, _link, _pidfd, _visible_lock, _watch


# The child creates both ends so SO_PEERCRED points to the child, not
# the process that launches the test. No listener or filesystem socket.
CHILD = """
import array, fcntl, os, socket, sys
control = socket.socket(fileno=int(sys.argv[1]))
fd = os.open(sys.argv[2], os.O_RDWR | os.O_CLOEXEC)
left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
control.sendmsg([str(fd).encode()], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [left.fileno()]))])
left.close()
while cmd := control.recv(32):
    if cmd == b'hold':
        os.set_inheritable(fd, False)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    elif cmd == b'unlock':
        fcntl.flock(fd, fcntl.LOCK_UN)
    elif cmd == b'shared':
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    elif cmd == b'inherit':
        os.set_inheritable(fd, True)
    elif cmd == b'duplicate':
        alias = os.dup(fd)
    elif cmd == b'unique':
        os.close(alias)
    elif cmd == b'packet':
        right.send(b'ignored')
    elif cmd == b'disconnect':
        right.close()
    else:
        raise ValueError
    control.send(b'ok')
"""


class PeerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name, "private.lock")
        self.path.touch(mode=0o600)
        self.control, other = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.addCleanup(self.control.close)
        self.control.settimeout(5)
        with other:
            self.child = subprocess.Popen(
                [sys.executable, "-I", "-B", "-S", "-c", CHILD, str(other.fileno()), str(self.path)],
                pass_fds=(other.fileno(),), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            )
        self.addCleanup(self.stop)
        self.pid = self.child.pid
        self.pidfd = os.pidfd_open(self.pid)
        self.addCleanup(os.close, self.pidfd)
        raw, controls, flags, _ = self.control.recvmsg(32, socket.CMSG_SPACE(4), socket.MSG_CMSG_CLOEXEC)
        self.fd = int(raw)
        self.assertFalse(flags & ~socket.MSG_CMSG_CLOEXEC)
        right, = controls
        self.assertEqual(right[:2], (socket.SOL_SOCKET, socket.SCM_RIGHTS))
        passed, = array.array("i", right[2])
        self.peer = socket.socket(fileno=passed)
        self.addCleanup(self.peer.close)
        self.peer.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        self.peer.setblocking(False)
        self.reader, self.writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        self.addCleanup(os.close, self.reader)
        self.addCleanup(self.withdraw)

    def withdraw(self):
        if self.writer is not None:
            os.close(self.writer)
            self.writer = None

    def stop(self):
        self.control.close()
        self.assertEqual(self.child.wait(timeout=5), 0)

    def command(self, cmd):
        self.control.sendall(cmd)
        self.assertEqual(self.control.recv(2), b"ok")

    def link(self):
        return _link(self.peer, self.pidfd, self.pid)

    def test_wrong_local_sender_closes_guard_and_only_its_descriptors(self):
        one, other = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        reader = os.dup(self.reader)
        with one, other:
            with self.assertRaises(ValueError):
                WriterGuard(one, pid=self.pid, withdrawal=reader, operation=str(uuid4()), boot="a"*32,
                            lease=str(uuid4()), policy="c"*64)
            self.assertEqual(one.fileno(), -1)
            with self.assertRaises(OSError):
                os.fstat(reader)
            self.assertTrue(pipe_identity(self.reader))

    def test_withdrawal_requires_anonymous_private_nonblocking_reader(self):
        pin = pipe_identity(self.reader)
        for fd in (False, 0, self.writer, self.pidfd):
            with self.assertRaises(ValueError):
                pipe_identity(fd)
        os.set_inheritable(self.reader, True)
        with self.assertRaises(ValueError):
            pipe_identity(self.reader)
        os.set_inheritable(self.reader, False)
        os.set_blocking(self.reader, True)
        with self.assertRaises(ValueError):
            pipe_identity(self.reader)
        os.set_blocking(self.reader, False)
        self.assertEqual(pipe_identity(self.reader), pin)

    def test_actual_sender_pidfd_and_no_duplicate_retained(self):
        baseline = set(os.listdir("/proc/self/fd"))
        for _ in range(8):
            sender, stamp, _ = self.link()
            self.assertEqual(CREDENTIALS.unpack(sender), (self.pid, os.getuid(), os.getgid()))
            self.assertEqual(stamp, _pidfd(self.pidfd, self.pid))
        self.assertEqual(set(os.listdir("/proc/self/fd")), baseline)
        for invalid in (True, -1, 0, 1, os.getpid(), self.pid + 1):
            with self.assertRaises(ValueError):
                _pidfd(self.pidfd, invalid)
        with self.assertRaises(ValueError):
            _pidfd(self.reader, self.pid)
        os.set_inheritable(self.pidfd, True)
        with self.assertRaises(ValueError):
            self.link()

    def test_kernel_socket_role_and_flags(self):
        self.link()
        local, other = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with local, other:
            local.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            local.setblocking(False)
            with self.assertRaises(ValueError):
                _link(local, self.pidfd, self.pid)
        self.peer.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 0)
        with self.assertRaises(ValueError):
            self.link()
        self.peer.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        os.set_blocking(self.peer.fileno(), True)
        with self.assertRaises(ValueError):
            self.link()
        self.peer.setblocking(False)
        self.peer.set_inheritable(True)
        with self.assertRaises(ValueError):
            self.link()

    def test_watch_withdrawal_peer_and_process_death(self):
        pending = select.poll()
        _watch(pending, self.peer, self.pidfd, self.reader)
        self.assertFalse(pending.poll(0))
        self.command(b"packet")
        self.assertEqual(pending.poll(500), [(self.peer.fileno(), select.POLLIN)])
        self.assertEqual(self.peer.recv(32), b"ignored")
        self.withdraw()
        self.assertEqual(pending.poll(500), [(self.reader, select.POLLHUP)])
        pending.unregister(self.reader)
        self.command(b"disconnect")
        self.assertTrue(dict(pending.poll(500))[self.peer.fileno()] & select.POLLHUP)
        pending.unregister(self.peer)
        self.stop()
        self.assertTrue(dict(pending.poll(500))[self.pidfd] & select.POLLIN)
        with self.assertRaises(ValueError):
            _pidfd(self.pidfd, self.pid)

    def test_wrong_withdrawal_and_closed_state_are_terminal(self):
        self.link()
        identity = pipe_identity(self.reader)
        # Even when running in a privileged container this is an invalid
        # withdrawal (the write end). No host inspection is reached.
        record = MaintenancePeer.__new__(MaintenancePeer)
        with self.assertRaises(ValueError):
            record.__init__(self.peer, pid=self.pid, pidfd=self.pidfd, withdrawal=self.writer)
        self.assertTrue(record.closed)
        record.withdrawal = self.reader
        with self.assertRaises(ValueError):
            record.check()
        with self.assertRaises(ValueError):
            record.watch(select.poll())
        self.assertEqual(pipe_identity(self.reader), identity)
        self.link()

    def test_unprivileged_peer_does_not_supply_an_authority(self):
        if os.getuid() == 0:
            self.skipTest("ordinary user only")
        self.link()
        self.command(b"hold")
        with self.assertRaises(ValueError):
            MaintenancePeer(self.peer, pid=self.pid, pidfd=self.pidfd, withdrawal=self.reader)
        self.assertFalse(os.get_inheritable(self.reader))

    def test_exact_flock_metadata_never_keeps_the_lock_alive(self):
        with self.assertRaises(ValueError):
            _visible_lock(self.pid, self.path)
        self.command(b"hold")
        pin = _visible_lock(self.pid, self.path)
        self.assertEqual(pin, digest(compact(["vm1-retained-maintenance-v1", self.pid,
                                             self.fd, fingerprint(self.path.lstat())])))
        for cmd in (b"unlock", b"inherit", b"shared", b"duplicate"):
            self.command(cmd)
            with self.assertRaises(ValueError):
                _visible_lock(self.pid, self.path)
            if cmd == b"duplicate":
                self.command(b"unique")
            self.command(b"hold")
            # Reacquisition can produce the same sample. Continuity must
            # come from the trusted supervisor and separate kernel policy.
            self.assertEqual(_visible_lock(self.pid, self.path), pin)
        self.stop()
        with self.path.open("r+b") as owner:
            fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_full_rescan_on_a_disappearing_descriptor(self):
        self.command(b"hold")
        pin = _visible_lock(self.pid, self.path)
        self.command(b"duplicate")
        original = os.scandir
        visits = []

        @contextmanager
        def interleaved(path):
            with original(path) as entries:
                rows = list(entries)
                visits.append(path)
                if len(visits) == 1:
                    self.command(b"unique")
                yield rows

        # Control just the timing. All descriptors and metadata are real.
        with patch("vm1_writer_peer.os.scandir", interleaved):
            self.assertEqual(_visible_lock(self.pid, self.path), pin)
        self.assertEqual(len(visits), 2)

    def test_incomplete_census_is_bounded_and_always_rejected(self):
        self.command(b"hold")
        original = os.scandir
        observed = []

        @contextmanager
        def changing(path):
            self.command(b"duplicate")
            with original(path) as entries:
                rows = list(entries)
                self.command(b"unique")
                observed.append(path)
                yield rows

        with patch("vm1_writer_peer.os.scandir", changing):
            with self.assertRaises(ValueError):
                _visible_lock(self.pid, self.path)
        self.assertEqual(len(observed), 3)

    def test_path_replacement_and_hardlink_are_not_the_original_lock(self):
        self.command(b"hold")
        other = self.path.with_suffix(".old")
        os.link(self.path, other)
        with self.assertRaises(ValueError):
            _visible_lock(self.pid, self.path)
        self.path.unlink()
        self.path.touch(mode=0o600)
        with self.assertRaises(ValueError):
            _visible_lock(self.pid, self.path)


    def reload(self, fault=None):
        """Exercise framing, deadlines and interruption without admission.

        Only in this test, both protocol endpoints are threads of this
        ordinary user. The child holds a real lock. A pipe represents the
        mark. PID 1, jobs, boot and root identity are synthetic.
        """
        self.command(b"hold")
        client, server = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        for channel in client, server:
            self.addCleanup(channel.close)
            channel.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            channel.setblocking(False)
        mark, trigger = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        self.addCleanup(os.close, mark)
        self.addCleanup(os.close, trigger)
        sender = client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size)
        guard = WriterGuard.__new__(WriterGuard)
        guard.peer, guard.sender = client, sender
        guard.closed = guard.busy = False
        guard.withdrawal, guard.handle = os.dup(self.reader), os.dup(self.pidfd)
        self.addCleanup(guard.close)
        guard.owner = os.getpid(), threading.current_thread()
        guard.pipe = pipe_identity(guard.withdrawal)
        guard.seen, guard.reloads, guard.pending = set(), set(), select.poll()
        guard.scope = dict(operationId=str(uuid4()), bootId="1"*32, writerLeaseId=str(uuid4()), policySha256="a"*64)
        guard.last = time.time_ns() // 1_000_000
        peer = MaintenancePeer.__new__(MaintenancePeer)
        peer.peer, peer.sender, peer.pidfd, peer.withdrawal = server, sender, self.pidfd, self.reader
        peer.closed = peer.holding = False
        peer.reloads = set()
        peer._sample = lambda: (_visible_lock(self.pid, self.path),)
        peer.pin = peer._sample()
        args = dict(binding=str(uuid4()), effect="fence", expires_at=guard.last + 4000)
        calls, jobs, refs, errors = [], [], [mark], []
        exited = threading.Event()
        withdrawn = []
        clock = time.clock_gettime_ns
        offset = 0

        def mock_references(fd):
            if fd != mark:
                raise ValueError
            return sum(os.path.samestat(os.fstat(item), os.fstat(mark)) for item in refs)

        def read_jobs(*query):
            jobs.append(query)
            if fault == "job_before" or (fault == "job_after" and len(jobs) == 2):
                return 0, "99 vm1-lab-gate-api.service start waiting"
            return 0, ""

        def watch(pending):
            pending.register(self.reader, select.POLLIN)
            return 1000

        def withdraw():
            withdrawn.append(True)
            server.close()

        def response(channel, packet):
            if packet["kind"] == _HELD and fault == "wrong_ticket":
                packet["requestSha256"] = "0"*64
            if packet["kind"] == _DONE and fault == "lost_ack":
                raise BrokenPipeError
            _put(channel, packet)

        def hold():
            peer.owner = os.getpid(), threading.current_thread()
            try:
                if not select.select([server], [], [], 3)[0]:
                    raise TimeoutError
                if fault == "replay":
                    peer.reloads.add(document(server.recv(1024, socket.MSG_PEEK))["challenge"])
                bound = dict(args)
                if fault == "wrong_phase":
                    bound["binding"] = str(uuid4())
                peer.hold_reload(**bound, mark=mark, watch=watch, read_jobs=read_jobs,
                                 scope=guard.scope.copy(), withdraw=withdraw,
                                 custody_units=("vm1-lab-keeper.service", "vm1-lab-gate-api.service",
                                                "vm1-lab-gate-channel.service"))
            except BaseException as exc:
                errors.append(exc)
            finally:
                exited.set()

        def manager(*command):
            nonlocal offset
            calls.append(command)
            if fault == "withdraw":
                self.withdraw()
            elif fault == "open":
                os.write(trigger, b"x")
                self.assertTrue(exited.wait(2))
            elif fault == "probe":
                client.send(compact(dict(kind="vm1-writer-probe-v1", sequence=1, challenge="a"*64)))
                self.assertTrue(exited.wait(2))
            elif fault == "nested":
                guard.observe(challenge="b"*64)
            elif fault == "duplicate":
                refs.append(os.dup(mark))
                self.addCleanup(os.close, refs[-1])
            elif fault == "lost_lock":
                self.command(b"unlock")
            elif fault == "disconnected":
                client.shutdown(socket.SHUT_RDWR)
            elif fault == "supervisor_exit":
                self.stop()
            elif fault == "interrupted":
                raise InterruptedError
            elif fault == "timeout":
                offset = 1_500_000_000  # later than the watch's tighter 1 s ceiling
            elif fault == "failed_manager":
                return False, ""
            return 0, ""

        with patch("vm1_writer_guard.ReaderUnits.boot_id", return_value=guard.scope["bootId"]), \
                patch("vm1_writer_peer._put", response), patch("vm1_writer_peer._references", mock_references), \
                patch("vm1_writer_guard.time.clock_gettime_ns", lambda source: clock(source) + offset):
            guard.watch(guard.pending)
            side = threading.Thread(target=hold, daemon=True)
            side.start()
            try:
                def run():
                    return guard.serialized_reload(**args, maintenance=peer.pin[-1], manager=manager)
                if fault is None:
                    self.assertEqual(run(), (0, ""))
                    self.assertTrue(guard.check())
                else:
                    with self.assertRaises((OSError, ValueError)):
                        run()
                    self.assertTrue(guard.closed)
                    with self.assertRaises(ValueError):
                        run()
            finally:
                side.join(5)
            self.assertFalse(side.is_alive())
            self.assertEqual(peer.closed, fault is not None, errors)
            self.assertEqual(withdrawn, [] if fault is None else [True])
            self.assertEqual(len(errors), int(fault is not None), errors)
            if errors:
                self.assertIsInstance(errors[0], (OSError, ValueError))
            early = ("job_before", "replay", "wrong_phase", "wrong_ticket")
            self.assertEqual(calls, [] if fault in early else [("daemon-reload",)])
            self.assertEqual(guard.seen, set())
            if fault is None or fault == "job_after":
                self.assertEqual(len(jobs), 2)
            for query in jobs:
                self.assertEqual(query, (*QUIET[1], "vm1-lab-keeper.service",
                                         "vm1-lab-gate-api.service", "vm1-lab-gate-channel.service"))

    def test_reload_on_existing_socket(self):
        self.reload()

    def test_reload_rejects_wrong_phase_or_replay(self):
        for reason in ("wrong_phase", "replay"):
            with self.subTest(reason=reason):
                self.reload(reason)

    def test_reload_rejects_job_before_and_after(self):
        for reason in ("job_before", "job_after"):
            with self.subTest(reason=reason):
                self.reload(reason)

    def test_reload_no_competing_observation_or_open(self):
        for reason in ("probe", "nested", "open"):
            with self.subTest(reason=reason):
                self.reload(reason)

    def test_reload_lost_or_duplicated_custody(self):
        for reason in ("duplicate", "lost_lock"):
            with self.subTest(reason=reason):
                self.reload(reason)

    def test_reload_ack_loss_and_disconnect(self):
        for reason in ("lost_ack", "wrong_ticket", "disconnected", "supervisor_exit"):
            with self.subTest(reason=reason):
                self.reload(reason)

    def test_reload_interrupted_expired_or_failed(self):
        for reason in ("interrupted", "timeout", "failed_manager", "withdraw"):
            with self.subTest(reason=reason):
                self.reload(reason)


if __name__ == "__main__":
    unittest.main()
