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
import unittest
from uuid import uuid4
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from sealed_admin_transport import CREDENTIALS
from sealed_slot import fingerprint
from vm1_authority import compact, digest
from vm1_writer_guard import WriterGuard, pipe_identity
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


if __name__ == "__main__":
    unittest.main()
