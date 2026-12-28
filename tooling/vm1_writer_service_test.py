"""Ordinary Linux process tests only. No grants, server startup, mark, systemd or root."""
import array
import fcntl
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_writer_service import (
    _commit, _paused, _receive, _send, _selected_fd, _visible_lock, _PAUSED, CREDENTIALS, LIVE_MS,
    PinnedTask, RetainedWriter, boottime, pipe_identity,
)
from sealed_slot import fingerprint
from vm1_writer_custody import _regular_files

FLAGS = os.O_NONBLOCK | os.O_CLOEXEC
IDENTITY = CREDENTIALS.pack(os.getpid(), os.getuid(), os.getgid())


class Transport(unittest.TestCase):
    def setUp(self):
        self.left, self.right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.addCleanup(self.left.close)
        self.addCleanup(self.right.close)
        self.right.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)

    def test_only_anonymous_withdrawal_reader_moves_and_hup_propagates(self):
        r, w = os.pipe2(FLAGS)
        try:
            _send(self.left, {"test": "reader"}, r)
            body, fd = _receive(self.right, IDENTITY, True)
            self.addCleanup(os.close, fd)
            self.assertEqual(body, {"test": "reader"})
            self.assertNotEqual(fd, r)
            self.assertEqual(pipe_identity(fd), pipe_identity(r))
            self.assertFalse(os.get_inheritable(fd))
            pending = select.poll()
            pending.register(fd, select.POLLIN)
            self.assertFalse(pending.poll(0))
        finally:
            os.close(r)
            os.close(w)
        self.assertEqual(pending.poll(100), [(fd, select.POLLHUP)])

    def test_reject_wrong_subject_extra_fds_and_truncation_without_fd_leak(self):
        r, w = os.pipe2(FLAGS)
        self.addCleanup(os.close, r)
        self.addCleanup(os.close, w)
        before = set(os.listdir("/proc/self/fd"))
        cases = [(b"{}", [r], True, CREDENTIALS.pack(os.getpid()+1, os.getuid(), os.getgid())),
                 (b"{}", [r], False, IDENTITY), (b"{}", [], True, IDENTITY),
                 (b"{}", [w], True, IDENTITY), (b"{}", [r,r], True, IDENTITY),
                 (b"{}", [r]*10, True, IDENTITY), (b"x"*1600, [r], True, IDENTITY),
                 (b'{"a":1,"a":1}', [r], True, IDENTITY)]
        for data, fds, need, credentials in cases:
            control = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))] if fds else []
            self.left.sendmsg([data], control)
            with self.assertRaises(ValueError):
                _receive(self.right, credentials, need)
            self.assertEqual(set(os.listdir("/proc/self/fd")), before)

    def test_pause_requires_authentic_receipt_and_closed_empty_pipe(self):
        binding, challenge = str(uuid4()), "e"*64
        row = dict(kind=_PAUSED, bindingId=binding, challenge=challenge)
        r, w = os.pipe2(FLAGS)
        self.addCleanup(os.close, r)
        try:
            with self.assertRaises(ValueError):
                _paused(row, binding, challenge, r, boottime())
        finally:
            os.close(w)
        for changes in [dict(bindingId=str(uuid4())), dict(challenge="d"*64), dict(other=True)]:
            with self.assertRaises(ValueError):
                _paused(dict(row, **changes), binding, challenge, r, boottime())
        with self.assertRaises(ValueError):
            _paused(row, binding, challenge, r, boottime() - LIVE_MS*1_000_000)
        _send(self.left, row)
        result, attached = _receive(self.right, IDENTITY, False)
        self.assertIsNone(attached)
        _paused(result, binding, challenge, r, boottime())
        r2, w2 = os.pipe2(FLAGS)
        self.addCleanup(os.close, r2)
        os.write(w2, b"x")
        os.close(w2)
        with self.assertRaises(ValueError):
            _paused(result, binding, challenge, r2, boottime())

    def test_dead_guardian_ends_unopened_session_and_socket(self):
        # There is no maintenance context, so even a mistaken liveness
        # result cannot cross the admission check in this negative test.
        with subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", "import sys;sys.stdin.read()"],
                              stdin=subprocess.PIPE, close_fds=True) as child:
            task = PinnedTask(child.pid)
            self.addCleanup(task.close)
            client = object.__new__(RetainedWriter)
            client.peer, client.task, client.owner = self.left, task, (os.getpid(), threading.current_thread())
            client.closed, client.phase = False, None
            pending = select.poll()
            client._register(pending)
            child.stdin.close()
            child.wait(timeout=4)
            self.assertTrue(dict(pending.poll(100))[task.fd] & select.POLLIN)
            for _ in range(2):
                with self.assertRaises(ValueError):
                    client.check()
            self.assertTrue(client.closed)
            self.assertEqual(self.left.fileno(), -1)
            self.assertEqual(self.right.recv(1), b"")


class MaintenanceMetadata(unittest.TestCase):
    def test_real_flock_does_not_survive_selected_process_death(self):
        code = """
import sys,os,fcntl
fd=os.open(sys.argv[1],os.O_RDWR|os.O_CLOEXEC)
for line in sys.stdin:
    if line.strip()=='release':fcntl.flock(fd,fcntl.LOCK_UN)
    elif line.strip()=='inherit':os.set_inheritable(fd,True)
    elif line.strip()=='duplicate':other=os.dup(fd)
    elif line.strip()=='unique':os.close(other)
    else:
        os.set_inheritable(fd,False)
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
    print(fd,flush=True)
"""
        with tempfile.TemporaryDirectory() as path:
            target = Path(path, "private.lock")
            target.touch(mode=0o600)
            with subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", code, str(target)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                  close_fds=True) as child:
                def command(value):
                    child.stdin.write(value+"\n")
                    child.stdin.flush()
                    return int(child.stdout.readline())
                try:
                    fd = command("hold")
                    task = PinnedTask(child.pid)
                    self.addCleanup(task.close)
                    self.assertEqual(_selected_fd(task, target), fd)
                    self.assertEqual(command("duplicate"), fd)
                    with self.assertRaises(ValueError):
                        _selected_fd(task, target)
                    visits = []
                    def inspect(entry, info):
                        if not os.path.samestat(info, target.lstat()):
                            return False
                        visits.append(int(entry.name))
                        if len(visits) == 1:
                            self.assertEqual(command("unique"), fd)
                        return True
                    self.assertEqual(_regular_files(task, task.path / "fd", inspect), [fd])
                    self.assertEqual(visits, [fd, fd])
                    self.assertEqual(command("duplicate"), fd)
                    reused = []
                    def replace_after_stat(entry, info):
                        if int(entry.name) == fd or not os.path.samestat(info, target.lstat()):
                            return False
                        reused.append(int(entry.name))
                        if len(reused) == 1:
                            self.assertEqual(command("unique"), fd)
                            try:
                                os.readlink(entry.path)
                            except FileNotFoundError:
                                self.assertEqual(command("duplicate"), fd)
                                raise
                        return os.path.samestat(info, target.lstat())
                    with self.assertRaises(ValueError):
                        _regular_files(task, task.path / "fd", replace_after_stat)
                    self.assertEqual(len(reused), 2)
                    self.assertEqual(reused[0], reused[1])
                    self.assertEqual(command("unique"), fd)
                    self.assertEqual(_selected_fd(task, target), fd)
                    pin = _visible_lock(child.pid, fd, target)
                    self.assertEqual(pin, _commit(child.pid, fd, fingerprint(target.lstat())))
                    for cmd in ("inherit", "release"):
                        self.assertEqual(command(cmd), fd)
                        with self.assertRaises(ValueError):
                            _visible_lock(child.pid, fd, target)
                    self.assertEqual(command("hold"), fd)
                    self.assertEqual(_visible_lock(child.pid, fd, target), pin)
                    # Metadata samples cannot prove no unlock between samples.
                finally:
                    child.stdin.close()
                    child.wait(timeout=4)
            with target.open("r+b") as stream:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_file_substitution_rejected_despite_valid_old_lock(self):
        with tempfile.TemporaryDirectory() as path:
            target = Path(path, "private.lock")
            target.touch(mode=0o600)
            with target.open("r+b") as stream:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                target.rename(target.with_suffix(".old"))
                target.touch(mode=0o600)
                with self.assertRaises(ValueError):
                    _visible_lock(os.getpid(), stream.fileno(), target)


if __name__ == "__main__":
    unittest.main()
