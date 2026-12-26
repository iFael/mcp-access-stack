"""Synthetic local read authority. No real credentials, service or Worker calls."""
from base64 import urlsafe_b64decode
import json
import os
from pathlib import Path
import socket
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import compact
from vm1_fixture import OLD, ledger
import vm1_ledger
import vm1_reader_probe as probe
from vm1_reader_probe_test import response
import vm1_readback as readback


class Connections(unittest.TestCase):
    def test_local_pair_requires_both_ends_of_the_same_connection(self):
        pid = str(os.getpid())
        with socket.socket() as listener, socket.socket() as client:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            with patch.object(probe, "ENDPOINT", listener.getsockname()):
                self.assertFalse(readback.paired(pid, pid))
                client.connect(listener.getsockname())
                with listener.accept()[0]:
                    self.assertTrue(readback.paired(pid, pid))
                self.assertFalse(readback.paired(pid, pid))

    def test_no_substitute_for_one_established_outbound_session(self):
        items = [("unused", "remote:01BB", 3), ("unused", "remote:01BB", 4)]
        for rows in ([], items, [("unused", "remote:01BC", 6)]):
            with patch.object(readback, "sockets", return_value=rows), \
                    patch.object(readback, "WAIT", 0), self.assertRaises(ValueError):
                readback.connected("123")


class PublicReadTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Path(folder.name) / "ledger"
        ledger(self.db)
        self.writer = sqlite3.connect(self.db)
        self.addCleanup(self.writer.close)
        self.writer.execute("SELECT version FROM schema_migrations").fetchone()
        self.pid = str(os.getpid())
        self.api = self.pid, "a"*32
        self.channel = "9999998", "c"*32
        self.endpoint = self.enterContext(socket.socket())
        self.endpoint.settimeout(1)
        self.endpoint.bind(("127.0.0.1", 0))
        self.endpoint.listen(1)
        self.enterContext(patch.object(probe, "ENDPOINT", self.endpoint.getsockname()))
        self.enterContext(patch.object(probe, "NODE", Path(sys.executable).resolve()))
        self.enterContext(patch.object(probe, "PRIVATE_LEDGER", self.db))
        self.enterContext(patch.object(vm1_ledger, "PRIVATE_LEDGER", self.db))
        self.reader = self.enterContext(patch("vm1_exclusion.active_reader", return_value=self.api))
        self.enterContext(patch.object(readback, "connected", return_value=555))
        self.loop = self.enterContext(patch.object(readback, "paired", return_value=True))
        self.enterContext(patch.object(readback, "WAIT", 0.1))
        self.seen = []
        self.page = dict(runs=[], nextCursor=None, hasMore=False)
        self.reply = lambda: response(compact(self.page))
        self.current = Mock(return_value=True)
        self.remote = Mock(side_effect=lambda **request: dict(self.page))
        self.supply = Mock(return_value=b"x"*32)
        self.proof = readback.Readback(self.supply, self.remote)

    def run_read(self, channel=True):
        def serve():
            try:
                with self.endpoint.accept()[0] as peer:
                    peer.settimeout(2)
                    request = b""
                    while b"\r\n\r\n" not in request and len(request) <= 4096:
                        piece = peer.recv(4096)
                        if not piece:
                            return
                        request += piece
                    self.seen.append(request)
                    peer.sendall(self.reply())
            except OSError:
                pass
        worker = threading.Thread(target=serve)
        worker.start()
        try:
            return self.proof.serving(self.api, self.channel if channel else None, self.current)
        finally:
            worker.join(3)
            self.assertFalse(worker.is_alive())

    def test_one_fresh_bound_query_per_observation(self):
        for _ in range(2):
            self.assertTrue(self.run_read())
            params = self.remote.call_args.kwargs
            self.assertEqual(set(params), {"limit", "cursor"})
            self.assertEqual(params["limit"], 1)
            cursor = params["cursor"]
            decoded = json.loads(urlsafe_b64decode(cursor + "=="))
            self.assertEqual(set(decoded), {"createdAt", "runId"})
            self.assertIn(("GET /internal/v1/runs?limit=1&cursor=" + cursor + " HTTP/1.1\r\n").encode(),
                          self.seen[-1])
            self.assertEqual(self.seen[-1].count(b"Authorization: Bearer "), 1)
            self.assertEqual(self.seen[-1].split(b"\r\n\r\n")[1], b"")
        self.assertEqual(len(set(self.seen)), 2)
        self.assertEqual(self.remote.call_count, 2)
        self.assertEqual(self.supply.call_count, 2)

    def test_authenticated_api_without_channel_does_not_contact_worker(self):
        self.assertTrue(self.run_read(channel=False))
        self.remote.assert_not_called()
        self.loop.assert_not_called()

    def test_startup_waits_for_the_owned_listener_before_opening_the_ledger(self):
        local = probe.owner
        cursor = readback.latest_public
        seen = []
        def startup(process):
            seen.append(1)
            return None if len(seen) == 1 else local(process)
        def after_startup():
            self.assertGreater(len(seen), 1)
            return cursor()
        with patch.object(probe, "owner", side_effect=startup), \
                patch.object(readback, "latest_public", side_effect=after_startup):
            self.assertTrue(self.run_read(channel=False))
        self.assertEqual(self.supply.call_count, 1)

    def test_changed_history_during_wss_call_cannot_prove_success(self):
        def edit(**params):
            self.writer.execute("INSERT INTO workflow_blueprints VALUES('c',1,?,'{}','t')", ("c"*64,))
            self.writer.execute("INSERT INTO release_runs VALUES(?,'c',1,?,'test',?,'failed','two',?,'2026','2026',1)",
                                (str(uuid4()), "c"*64, OLD, "a"*64))
            self.writer.commit()
            return self.page
        self.remote.side_effect = edit
        with self.assertRaises(ValueError):
            self.run_read()
        self.remote.assert_called_once()

    def test_empty_list_cannot_hide_terminal_history(self):
        who = str(uuid4())
        self.writer.execute("INSERT INTO workflow_blueprints VALUES('b',1,?,'{}','t')", ("a"*64,))
        self.writer.execute("INSERT INTO release_runs VALUES(?,'b',1,?,'test',?,'failed','one',?,'2026','2026',1)",
                            (who, "a"*64, OLD, "b"*64))
        self.writer.commit()
        with self.assertRaises(ValueError):
            self.run_read()
        self.remote.assert_not_called()
        self.page["runs"].append(dict(runId=who, status="failed", createdAt="2026", lastSeq=1,
                                      blueprintId="b", blueprintVersion=1, blueprintSha256="a"*64,
                                      targetRelease="test", sourceCommitSha=OLD, updatedAt="2026", steps=[], gates=[]))
        self.assertTrue(self.run_read())
        self.page["runs"][0]["lastSeq"] = True
        with self.assertRaises(ValueError):
            self.run_read()

    def test_mismatch_revocation_or_wrong_socket_never_proves_a_roundtrip(self):
        self.remote.side_effect = lambda **kw: dict(self.page, hasMore=0)
        with self.assertRaises(ValueError):
            self.run_read()
        self.assertEqual(self.remote.call_count, 1)
        self.remote.side_effect = lambda **kw: self.page
        self.loop.return_value = False
        with self.assertRaises(ValueError):
            self.run_read()
        self.loop.return_value = True
        def revoked(**kw):
            self.current.return_value = False
            return self.page
        self.remote.side_effect = revoked
        with self.assertRaises(ValueError):
            self.run_read()
        self.assertEqual(len(self.seen), 3)

    def test_readback_never_reconnects_after_unauthorized_reply(self):
        self.reply = lambda: response(compact(self.page), status=401)
        with self.assertRaises(ValueError):
            self.run_read()
        self.assertEqual(len(self.seen), 1)
        self.remote.assert_not_called()

    def test_wrong_reader_fails_before_authentication(self):
        self.reader.return_value = self.pid, "d"*32
        with self.assertRaises(ValueError):
            self.proof.serving(self.api, self.channel, self.current)
        self.supply.assert_not_called()
        self.remote.assert_not_called()

    def test_unknown_peer_or_changed_session_cannot_complete_the_roundtrip(self):
        for entry in [("../", "c"*32), ("0", "d"*32), ("111", self.api[1]), self.api]:
            with self.subTest(entry=entry), self.assertRaises(ValueError):
                self.proof.serving(self.api, entry, self.current)
            self.supply.assert_not_called()
        with patch.object(readback, "connected", side_effect=[1, 2]), self.assertRaises(ValueError):
            self.run_read()
        self.remote.assert_called_once()

    def test_no_stale_reader_or_second_query_after_a_lost_ack(self):
        self.remote.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            self.run_read()
        self.remote.assert_called_once()
        self.assertEqual(len(self.seen), 1)

    def test_local_sender_denies_header_injection_and_other_destinations(self):
        with self.assertRaises(ValueError):
            self.proof.send_health(self.endpoint, "0"*63+"\n")
        self.supply.assert_not_called()
        left, right = socket.socketpair()
        with left as invalid, right:
            with self.assertRaises(ValueError):
                self.proof.send_health(invalid, "a"*64)
        self.supply.assert_not_called()
        self.supply.return_value = b"x"*32 + b"\r\nInjected: bad"
        with self.assertRaises(ValueError):
            self.run_read(channel=False)
        self.assertFalse(self.seen)

    def test_health_uses_one_existing_kernel_verified_connection(self):
        challenge = "e"*64
        with socket.socket() as client:
            client.connect(probe.ENDPOINT)
            with self.endpoint.accept()[0] as server:
                server.settimeout(2)
                self.assertTrue(probe.accepted(Path("/proc/self"), client, os.getuid()))
                self.proof.send_health(client, challenge)
                client.shutdown(socket.SHUT_WR)
                with server.makefile("rb") as stream:
                    self.assertEqual(stream.read(4097), (
                        b"GET /internal/v1/runtime-health HTTP/1.1\r\nHost: 127.0.0.1:9381\r\n"
                        b"Connection: close\r\nAuthorization: Bearer " + b"x"*32 +
                        b"\r\nX-MCP-Challenge: " + challenge.encode() + b"\r\n\r\n"))
        self.supply.assert_called_once()
        self.remote.assert_not_called()


if __name__ == "__main__":
    unittest.main()
