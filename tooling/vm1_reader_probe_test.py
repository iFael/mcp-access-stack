"""No service, secret or host state. The listener and its client are test-owned."""
from contextlib import closing
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import compact
import vm1_reader_probe as probe


SOURCE, MANIFEST, API = "1"*40, "2"*64, "3"*32


def reply(nonce, **changes):
    row = dict(challenge=nonce, sourceCommit=SOURCE, manifestSha256=MANIFEST, invocationId=API,
               schema=5, planning="off", control="off", trustedExecution="off", workerReservation="absent")
    row.update(changes)
    return compact(row)


def response(content, status=200, cache="no-store", extra=b""):
    return (f"HTTP/1.1 {status} Test\r\nContent-Type: application/json; charset=utf-8\r\n"
            f"Cache-Control: {cache}\r\nContent-Length: {len(content)}\r\n".encode() + extra + b"\r\n" + content)


class ProbeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.file = Path(temp.name) / "db"
        self.file.touch(mode=0o600)
        self.hold = self.file.open("rb")
        self.addCleanup(self.hold.close)
        self.sidecars = []
        for suffix in ("-wal", "-shm"):
            extra = self.file.with_name(self.file.name + suffix)
            extra.touch(mode=0o600)
            file = extra.open("rb")
            self.sidecars.append(file)
            self.addCleanup(file.close)
        self.server = socket.socket()
        self.addCleanup(self.server.close)
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(1)
        self.server.settimeout(2)
        self.pid = str(os.getpid())
        self.sent = []
        self.answer = lambda nonce: response(reply(nonce))
        self.stable = True
        self.after = lambda: None
        self.enterContext(patch.object(probe, "PRIVATE_LEDGER", self.file))
        self.enterContext(patch.object(probe, "NODE", Path(sys.executable).resolve()))
        self.enterContext(patch.object(probe, "ENDPOINT", self.server.getsockname()))

    def send(self, peer, nonce):
        self.sent.append(nonce)
        self.assertRegex(nonce, r"^[0-9a-f]{64}$")
        peer.sendall(nonce.encode("ascii"))

    def current(self):
        return self.stable

    def run_probe(self, pid=None):
        def serve():
            try:
                with self.server.accept()[0] as peer:
                    peer.settimeout(2)
                    data = peer.recv(64, socket.MSG_WAITALL)
                    if data:
                        self.after()
                        peer.sendall(self.answer(data.decode()))
            except OSError:
                pass

        thread = threading.Thread(target=serve)
        thread.start()
        try:
            return probe.verify(pid or self.pid, API, SOURCE, MANIFEST, self.current, self.send)
        finally:
            thread.join(3)
            self.assertFalse(thread.is_alive())

    def test_fresh_health_over_an_owned_connection(self):
        self.assertTrue(self.run_probe())
        self.assertTrue(self.run_probe())
        self.assertEqual(len(set(self.sent)), 2)
        self.assertEqual(self.file.read_bytes(), b"")

    def test_wrong_process_cannot_receive_a_request(self):
        with patch.object(probe, "WAIT", 0.06):
            with patch.object(probe, "NODE", self.file):
                self.assertFalse(probe.verify(self.pid, API, SOURCE, MANIFEST, self.current, self.send))
            self.hold.close()
            self.assertFalse(probe.verify(self.pid, API, SOURCE, MANIFEST, self.current, self.send))
        self.assertEqual(self.sent, [])

    def test_matching_paths_without_live_sidecar_descriptors_do_not_authorize(self):
        for extra in self.sidecars:
            with self.subTest(suffix=Path(extra.name).name):
                extra.close()
                with patch.object(probe, "WAIT", 0.06):
                    self.assertFalse(probe.verify(self.pid, API, SOURCE, MANIFEST, self.current, self.send))
                held = open(extra.name, "rb")
                self.addCleanup(held.close)
        self.assertEqual(self.sent, [])

    def test_sidecar_replaced_while_waiting_invalidates_the_read(self):
        def replace():
            path = Path(self.sidecars[1].name)
            path.rename(path.with_name("prior"))
            path.touch(mode=0o600)
        self.after = replace
        self.assertFalse(self.run_probe())
        self.assertEqual(len(self.sent), 1)

    def test_startup_waits_for_the_database_without_request_replay(self):
        self.hold.close()
        def ready():
            self.hold = self.file.open("rb")
        thread = threading.Timer(0.1, ready)
        thread.start()
        try:
            self.assertTrue(self.run_probe())
            self.assertEqual(len(self.sent), 1)
        finally:
            thread.join()
            self.hold.close()

    def test_pending_revocation_prevents_authentication(self):
        with patch.object(self, "current", side_effect=[True, True, False]):
            self.assertFalse(self.run_probe())
        self.assertEqual(self.sent, [])

    def test_unowned_peer_cannot_receive_a_request(self):
        with patch.object(probe, "accepted", return_value=False), patch.object(probe, "WAIT", 0.08):
            self.assertFalse(self.run_probe())
        self.assertEqual(self.sent, [])

    def test_changed_process_or_ledger_fails_the_entire_readback(self):
        self.after = lambda: setattr(self, "stable", False)
        self.assertFalse(self.run_probe())
        self.stable = True
        def swap():
            self.file.rename(self.file.with_name("old"))
            self.file.touch(mode=0o600)
        self.after = swap
        self.assertFalse(self.run_probe())
        self.assertEqual(len(self.sent), 2)

    def test_redirect_wrong_proof_duplicate_or_failure_is_never_retried(self):
        for make in (lambda n: response(reply(n), 302, extra=b"Location: /elsewhere\r\n"),
                     lambda n: response(reply(n), 503), lambda n: response(reply(n), cache="public"),
                     lambda n: response(reply(n), extra=b"Content-Length: 4\r\n"),
                     lambda n: response(reply(n), extra=b"Content-Encoding: gzip\r\n"),
                     lambda n: response(reply(n)[:-1] + b',"schema":5}'),
                     lambda n: response(b"x"*2049), lambda n: response(reply("f"*64))):
            self.answer = make
            count = len(self.sent)
            self.assertFalse(self.run_probe())
            self.assertEqual(len(self.sent), count + 1)
        for key, value in (("schema", 5.0), ("schema", 6), ("control", "on"),
                           ("planning", "on"), ("trustedExecution", "on"),
                           ("sourceCommit", "9"*40), ("manifestSha256", "0"*64),
                           ("invocationId", "7"*32), ("workerReservation", "present"), ("extra", False)):
            with self.subTest(key=key):
                self.answer = lambda n: response(reply(n, **{key: value}))
                self.assertFalse(self.run_probe())

    def test_no_authority_no_connection(self):
        self.stable = False
        with patch.object(probe.socket, "socket", side_effect=AssertionError):
            self.assertFalse(probe.verify(self.pid, API, SOURCE, MANIFEST, self.current, self.send))
            self.stable = True
            for pid in ("0", "1", "../../bad", "١", self.pid + "\n"):
                self.assertFalse(probe.verify(pid, API, SOURCE, MANIFEST, self.current, self.send))
        self.assertEqual(self.sent, [])


if __name__ == "__main__":
    unittest.main()
