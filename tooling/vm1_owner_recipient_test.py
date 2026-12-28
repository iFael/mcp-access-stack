"""Linux-only tests with an unprivileged sender, no SSH account or network."""
from contextlib import contextmanager
import os
from pathlib import Path
import select
import socket
import sys
from types import SimpleNamespace
import unittest

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import compact, digest
from vm1_connector_peer import _proposal
import vm1_first_update_test as fixture
from vm1_owner_recipient import supervised_recipient


@contextmanager
def sender(scope, mode):
    raw, out = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    info = os.fstat(raw)
    claim = dict(kind="vm1-recipient-v1", ownerId=scope["ownerId"], operationId=scope["operationId"],
                 action=scope["action"], mainSha=scope["mainSha"], pipe=[info.st_dev, info.st_ino])
    if mode in claim:
        claim[mode] = {"ownerId": "usr_" + fixture.uid(), "operationId": fixture.uid(), "mainSha": "d"*40,
                       "action": "revert", "pipe": [info.st_dev, info.st_ino+1]}[mode]
    if mode == "extra":
        claim["authorizes"] = False
    command, control = socket.socketpair()
    status, notice = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    status.setblocking(False)
    status.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, int(mode != "anonymous"))
    pid = os.fork()
    if not pid:
        command.close()
        status.close()
        os.close(out)
        if mode not in ("wrong sender", "absent"):
            notice.send(compact(claim))
        if mode == "duplicate":
            notice.send(compact(claim))
        control.send(b".")
        if control.recv(1) == b"!":
            notice.send(b"!")
            control.recv(1)
        os._exit(0)
    control.close()
    if mode == "wrong sender":
        notice.send(compact(claim))
    notice.close()
    pinned = os.pidfd_open(os.getpid() if mode == "wrong pin" else pid)
    with command, status, os.fdopen(raw, "rb", buffering=0) as reader, os.fdopen(out, "wb", buffering=0) as writer:
        try:
            command.settimeout(2)
            assert command.recv(1) == b"."
            context = supervised_recipient(scope, writer=writer, status=status, pid=pid, pidfd=pinned,
                                           uid=os.getuid() + (mode == "wrong uid"), gid=os.getgid())
            yield context, reader, command, pinned
        finally:
            command.close()
            os.close(pinned)
            assert os.waitpid(pid, 0) == (pid, 0)


@unittest.skipUnless(os.getuid() and os.getgid(), "requires unprivileged sender")
class Recipient(unittest.TestCase):
    def test_refuses_wrong_assignment_before_delivery(self):
        for mode in ("ownerId", "operationId", "action", "mainSha", "pipe", "extra", "duplicate",
                     "anonymous", "wrong pin", "wrong sender", "wrong uid", "absent"):
            scope = fixture.ConnectorPeer().scope()
            with self.subTest(mode=mode), sender(scope, mode) as (context, reader, _, _):
                with self.assertRaises(ValueError), context:
                    self.fail("accepted an unbound recipient")
                self.assertEqual(reader.read(1), b"")

    def test_loss_while_idle_even_with_duplicate_pipe_reader(self):
        for mode in ("signal", "exit", "relay lost", "again", "join failed", "done"):
            scope = fixture.ConnectorPeer().scope()
            proposal = _proposal(scope) + "." + fixture.uid()
            pin = digest(compact(list(scope.values())))
            with self.subTest(mode=mode), sender(scope, mode) as (context, reader, command, pinned):
                closed = []
                with context as (connect, live):
                    self.assertTrue(live())
                    if mode == "join failed":
                        with self.assertRaises(ValueError):
                            connect(lambda send: self.fail_join())
                    else:
                        channel = SimpleNamespace(pending=select.poll(), close=lambda: closed.append("closed"))
                        connect(lambda send: send(proposal, pin) or channel)
                        self.assertEqual(reader.read(4096), compact([proposal, pin]) + b"\n")
                        if mode == "again":
                            with self.assertRaises(ValueError):
                                connect(lambda _: self.fail("second join"))
                        elif mode == "relay lost":
                            read, write = socket.socketpair()
                            self.addCleanup(read.close)
                            channel.pending.register(read, select.POLLIN | select.POLLRDHUP)
                            write.close()
                            self.assertTrue(channel.pending.poll(1000))
                        elif mode == "done":
                            self.assertTrue(live())
                        else:
                            command.send(b"!" if mode == "signal" else b".")
                            self.assertTrue(channel.pending.poll(2000))
                            self.assertEqual(bool(select.select([pinned], [], [], 2 if mode == "exit" else 0)[0]),
                                             mode == "exit")
                            self.assertIsNone(reader.read(1))
                    if mode != "done":
                        with self.assertRaises(ValueError):
                            live()
                self.assertEqual(closed, [] if mode == "join failed" else ["closed"])
                self.assertEqual(reader.read(1), b"")
                with self.assertRaises(ValueError):
                    live()

    def fail_join(self):
        raise ValueError("no rendezvous")


if __name__ == "__main__":
    unittest.main()
