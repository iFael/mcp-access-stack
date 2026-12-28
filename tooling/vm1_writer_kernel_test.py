"""Ordinary Linux-user refusal tests only. No fanotify setup or release claim."""
from contextlib import contextmanager
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import unittest
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_writer_guard import WriterGuard, pipe_identity
from vm1_writer_kernel import LedgerBarrier, PinnedTask


@contextmanager
def child_task():
    with subprocess.Popen([sys.executable, "-I", "-B", "-S", "-c",
                           "import sys; sys.stdin.buffer.read()"], stdin=subprocess.PIPE,
                          close_fds=True) as p:
        task = PinnedTask(p.pid)
        try:
            yield p, task
        finally:
            if not p.stdin.closed:
                p.stdin.close()
            p.wait(timeout=5)
            task.close()


class Refusals(unittest.TestCase):
    def test_pipe_and_writer_death(self):
        r, w = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        self.addCleanup(os.close, r)
        try:
            self.assertEqual(pipe_identity(r), (os.fstat(r).st_dev, os.fstat(r).st_ino))
            for other in (None, True, -1, w):
                with self.assertRaises(ValueError):
                    pipe_identity(other)
            os.set_inheritable(r, True)
            with self.assertRaises(ValueError):
                pipe_identity(r)
            os.set_inheritable(r, False)
            os.set_blocking(r, True)
            with self.assertRaises(ValueError):
                pipe_identity(r)
            os.set_blocking(r, False)
            pending = select.poll()
            pending.register(r, select.POLLIN)
            self.assertEqual(pending.poll(0), [])
        finally:
            os.close(w)
        self.assertEqual(pending.poll(50), [(r, select.POLLHUP)])

    def test_wrong_local_peer_rejected(self):
        with child_task() as (p, _):
            for style in (socket.SOCK_STREAM, socket.SOCK_SEQPACKET):
                peer, other = socket.socketpair(socket.AF_UNIX, style)
                with peer, other:
                    r, w = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
                    try:
                        with self.assertRaises(ValueError):
                            WriterGuard(peer, pid=p.pid, withdrawal=r, operation=str(uuid4()),
                                        boot="a"*32, lease=str(uuid4()), policy="b"*64)
                        self.assertEqual(peer.fileno(), -1)
                    finally:
                        os.close(w)

    def test_no_self_pinning(self):
        for pid in (True, 1, 0, -1, os.getpid(), 2**31):
            with self.assertRaises(ValueError):
                PinnedTask(pid)

    def test_new_opens_refused_on_parent_loss(self):
        # Exercise only the refusal before any mark lookup. The object has
        # no group descriptor and cannot possibly authorize a real open.
        with child_task() as (p, task):
            self.assertTrue(task.alive())
            p.stdin.close()
            p.wait(timeout=5)
            self.assertFalse(task.alive())
            b = object.__new__(LedgerBarrier)
            b.ready, b.broken, b.parent, b.launch = True, False, task, None
            self.assertIs(b._permit(p.pid, -1), False)
            self.assertTrue(b.broken)
            self.assertIsNone(b.parent)
            b.release()
            for action in (lambda: b.bind(task), lambda: b.allow_next_api(1), b.retained):
                with self.assertRaises(ValueError):
                    action()
            self.assertTrue(b.broken)

    def test_no_runtime_initialization_by_ordinary_user(self):
        if os.geteuid() == 0:
            self.skipTest("Run as an ordinary Linux user")
        with self.assertRaises(ValueError):
            LedgerBarrier(reader_uid=62379)


if __name__ == "__main__":
    unittest.main()
