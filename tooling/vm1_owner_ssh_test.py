"""Synthetic SSH process manager, a private Unix socket and anonymous pipes."""
from contextlib import contextmanager
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import compact, digest
from vm1_connector_peer import _proposal
import vm1_first_update_test as fixture
from vm1_owner_ssh import ssh_recipient

MANAGER = """
import json, os, signal, socket, sys
sys.path.insert(0, sys.argv[1])
from vm1_owner_ssh import relay_ssh_output
path, owner, selection = json.loads(sys.stdin.buffer.readline())
child = os.fork()
if child:
    os.close(1)
    print(child, file=sys.stderr, flush=True)
    sys.stdin.buffer.read(1)
    if not os.waitpid(child, os.WNOHANG)[0]:
        os.kill(child, signal.SIGKILL)
        os.waitpid(child, 0)
    os._exit(0)
try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as private:
        private.connect(path)
        relay_ssh_output(private, owner=owner, uid=os.getuid(), gid=os.getgid(), selection=selection)
except (OSError, ValueError):
    os._exit(1)
os._exit(0)
"""


@contextmanager
def delivery(scope, mode, withdraw=None, *, selection=False):
    with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
        path = Path(directory).resolve() / "private"
        listener.bind(str(path))
        path.chmod(0o660 if mode == "socket" else 0o600)
        if mode == "folder":
            path.parent.chmod(0o750)
        listener.listen(1)
        listener.setblocking(False)
        extra = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        if mode == "other sender":
            extra.connect(str(path))
        with extra, subprocess.Popen([sys.executable, "-IBS", "-c", MANAGER, str(Path(__file__).resolve().parent)],
                              env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as peer:
            sessionfd = os.pidfd_open(peer.pid)
            try:
                owner = "usr_" + fixture.uid() if mode == "owner" else scope["ownerId"]
                peer.stdin.write(compact([str(path), owner, selection != (mode == "crossed")]) + b"\n")
                peer.stdin.flush()
                assert select.select([peer.stderr], [], [], 3)[0]
                child = int(peer.stderr.readline())
                childfd = os.pidfd_open(child)
                try:
                    assert select.select([listener], [], [], 3)[0]
                    offer = ssh_recipient(scope, listener=listener,
                        session=peer.pid, sessionfd=childfd if mode == "session pin" else sessionfd,
                        child=child, childfd=sessionfd if mode == "child pin" else childfd,
                        uid=os.getuid() + (mode == "uid"), gid=os.getgid() + (mode == "gid"), selection=selection)
                    if withdraw is not None:
                        # Lose the parent's original handle while both processes
                        # remain alive. The borrowed descriptor number is reused.
                        withdraw.append(lambda: os.dup2(childfd, sessionfd, inheritable=False))
                    yield offer, peer.stdout
                finally:
                    os.close(childfd)
            finally:
                peer.stdin.close()
                os.close(sessionfd)
                assert peer.wait(3) == 0


@unittest.skipUnless(os.getuid() and os.getgid(), "requires an unprivileged user")
class SshRecipient(unittest.TestCase):
    def test_no_authority_in_the_data_path(self):
        for action in ("prepare", "activate", "revert"):
            scope = dict(fixture.ConnectorPeer().scope(), action=action)
            proposal = _proposal(scope) + "." + fixture.uid()
            pin = digest(compact(list(scope.values())))
            with self.subTest(action=action), delivery(scope, "ok") as (offer, output):
                closed = []
                with offer as (connect, live):
                    channel = SimpleNamespace(pending=select.poll(), close=lambda: closed.append(True))
                    self.assertFalse(select.select([output], [], [], 0)[0])
                    self.assertIs(connect(lambda send: send(proposal, pin) or channel), channel)
                    self.assertTrue(select.select([output], [], [], 2)[0])
                    self.assertEqual(os.read(output.fileno(), 393), compact([proposal, pin]) + b"\n")
                    self.assertTrue(live())
                self.assertEqual(closed, [True])
                self.assertTrue(select.select([output], [], [], 2)[0])
                self.assertEqual(output.read(1), b"")

    def test_expiry_ends_delivery_even_when_ssh_is_alive(self):
        scope = fixture.ConnectorPeer().scope()
        with delivery(scope, "expire") as (offer, output):
            scope["expiresAt"] = time.time_ns() // 1_000_000 + 1000
            proposal = _proposal(scope) + "." + fixture.uid()
            pin = digest(compact(list(scope.values())))
            with offer as (connect, live):
                channel = SimpleNamespace(pending=select.poll(), close=lambda: None)
                connect(lambda send: send(proposal, pin) or channel)
                self.assertTrue(select.select([output], [], [], 2)[0])
                self.assertEqual(os.read(output.fileno(), 393), compact([proposal, pin]) + b"\n")
                self.assertTrue(channel.pending.poll(2500))
                with self.assertRaises(ValueError):
                    live()

    def test_session_handle_changed_while_waiting(self):
        scope = fixture.ConnectorPeer().scope()
        withdraw = []
        with delivery(scope, "ok", withdraw) as (offer, output):
            with offer as (connect, live):
                def waiting(send):
                    withdraw[0]()
                    send(_proposal(scope) + "." + fixture.uid(), digest(compact(list(scope.values()))))
                    return SimpleNamespace(pending=select.poll(), close=lambda: None)

                with self.assertRaises(ValueError):
                    connect(waiting)
                with self.assertRaises(ValueError):
                    live()
            self.assertTrue(select.select([output], [], [], 2)[0])
            self.assertEqual(output.read(1), b"")

    def test_selection_discloses_only_pinned_scope_and_retains_the_session(self):
        scope = fixture.ConnectorPeer().scope()
        pin = digest(compact(list(scope.values())))
        expect = compact(["vm1-seen-v1", scope["operationId"], scope["action"], scope["mainSha"],
                          pin, scope["expiresAt"]]) + b"\n"
        withdraw = []
        with delivery(scope, "ok", withdraw, selection=True) as (offer, output):
            with offer as (watch, live):
                pending = select.poll()
                watch(pending)
                self.assertTrue(select.select([output], [], [], 2)[0])
                self.assertEqual(os.read(output.fileno(), 393), expect)
                self.assertFalse(pending.poll(0))
                self.assertTrue(live())
                withdraw[0]()
                with self.assertRaises(ValueError):
                    live()
                with self.assertRaises(ValueError):
                    live()
            self.assertTrue(select.select([output], [], [], 2)[0])
            self.assertEqual(output.read(1), b"")

    def test_selection_cannot_replace_delivery_in_either_direction(self):
        for selection in (True, False):
            scope = fixture.ConnectorPeer().scope()
            with self.subTest(selection=selection), delivery(scope, "crossed", selection=selection) as (offer, output):
                with self.assertRaises(ValueError), offer:
                    self.fail("accepted the wrong SSH recipient role")
                self.assertTrue(select.select([output], [], [], 2)[0])
                self.assertEqual(output.read(1), b"")

    def test_refuses_before_offer(self):
        for mode in ("session pin", "child pin", "other sender", "socket", "folder", "owner", "uid", "gid"):
            with self.subTest(mode=mode), delivery(fixture.ConnectorPeer().scope(), mode) as (offer, _):
                with self.assertRaises(ValueError), offer:
                    self.fail("accepted mismatched SSH custody")


if __name__ == "__main__":
    unittest.main()
