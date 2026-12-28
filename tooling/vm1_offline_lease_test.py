"""Unprivileged Linux tests with disposable v5 files and real kernel leases."""
from contextlib import closing, contextmanager
import ctypes
import fcntl
import mmap
import os
from pathlib import Path
import signal
import socket
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import offline_ledger_stamp
from vm1_fixture import ledger
from vm1_ledger import OfflineLedger, _Lock, check_v5
from vm1_offline_lease import OfflineLeaseTrial, _direct_mount


class OfflineLeaseTests(unittest.TestCase):
    def setUp(self):
        self.assertNotEqual(os.getuid(), 0)
        # A mapped overlay file can pin only its lower file. Keep the
        # unprivileged fixture on a direct tmpfs mount, even in containers.
        folder = self.enterContext(tempfile.TemporaryDirectory(dir="/dev/shm"))
        self.path = Path(folder) / "orchestrator.sqlite"
        self.snapshot = Path(folder) / "snapshot.sqlite"
        ledger(self.path)
        self.stamp = offline_ledger_stamp(self.path)
        self.addCleanup(signal.signal, signal.SIGIO, signal.signal(signal.SIGIO, signal.SIG_IGN))
        self.db = self.enterContext(closing(OfflineLeaseTrial(self.path)))

    @contextmanager
    def queued(self):
        left, right = socket.socketpair()
        with left, right:
            with self.path.open("r+b") as source:
                self.assertEqual(socket.send_fds(left, [b"x"], [source.fileno()]), 1)
            yield
            packet, handles, *_ = socket.recv_fds(right, 1, 1)
            self.assertEqual((packet, len(handles)), (b"x", 1))
            with os.fdopen(handles[0], "r+b") as stream:
                self.assertTrue(os.path.samestat(os.fstat(stream.fileno()), self.path.lstat()))

    def test_ordinary_hash_backup_and_schema_opens_keep_the_original_ofd(self):
        self.db.acquire()
        first = self.db.fd
        self.assertEqual(self.db.hash(), self.db.digest)
        self.db.snapshot(self.snapshot)
        self.assertEqual(self.db.fd, first)
        self.assertEqual(fcntl.fcntl(first, fcntl.F_GETLEASE), fcntl.F_UNLCK)
        check_v5(self.snapshot)
        with closing(sqlite3.connect(self.path, timeout=0)) as other:
            with self.assertRaisesRegex(sqlite3.OperationalError, "locked"):
                other.execute("BEGIN IMMEDIATE")
        self.assertEqual(offline_ledger_stamp(self.path), self.stamp)
        self.db.guard()
        self.db.close()
        with self.assertRaises(ValueError):
            self.db.acquire()

    def test_undelivered_rights_block_even_when_sqlite_lock_is_available(self):
        with self.queued():
            with closing(OfflineLedger(self.path)) as ordinary:
                ordinary.acquire()
                ordinary.guard()
            with self.assertRaises(BlockingIOError):
                self.db.acquire()
            self.assertIsNone(self.db.fd)
        with self.assertRaises(ValueError):
            self.db.acquire()
        self.assertEqual(offline_ledger_stamp(self.path), self.stamp)

    def test_a_new_queue_after_acquisition_prevents_snapshot_and_ends_trial(self):
        self.db.acquire()
        with self.queued(), self.assertRaises(BlockingIOError):
            self.db.snapshot(self.snapshot)
        self.assertFalse(self.snapshot.exists())
        with self.assertRaises(ValueError):
            self.db.hash()

    def test_require_a_direct_matching_mount_even_if_lease_succeeds(self):
        row = b"42 12 8:1 / / rw - ext4 /dev/vda1 rw"
        memory = row.replace(b"ext4", b"tmpfs")
        _direct_mount(b"42", b"8:1", [row], fixture=False)
        _direct_mount(b"42", b"8:1", [memory], fixture=True)
        for rows in ([], [row, row], [row.replace(b"8:1", b"8:2")],
                     [row.replace(b"42 ", b"421 ")], [row.replace(b"ext4", b"overlay")], [memory]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                _direct_mount(b"42", b"8:1", rows, fixture=False)

    def test_mappings_without_remaining_descriptors_also_block(self):
        # Python's mmap may retain a duplicate descriptor. Use mmap(2) directly.
        libc = ctypes.CDLL(None, use_errno=True)
        libc.mmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int,
                              ctypes.c_int, ctypes.c_long)
        libc.mmap.restype = ctypes.c_void_p
        libc.munmap.argtypes = (ctypes.c_void_p, ctypes.c_size_t)
        for mode, sharing, rights in (("rb", mmap.MAP_PRIVATE, mmap.PROT_READ),
                                      ("r+b", mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)):
            with self.subTest(mode=mode), closing(OfflineLeaseTrial(self.path)) as trial:
                with self.path.open(mode) as source:
                    address = libc.mmap(None, 4096, rights, sharing, source.fileno(), 0)
                self.assertNotEqual(address, ctypes.c_void_p(-1).value)
                try:
                    with self.assertRaises(BlockingIOError):
                        trial.acquire()
                finally:
                    self.assertEqual(libc.munmap(address, 4096), 0)

    def test_new_read_only_description_blocks(self):
        self.db.acquire()
        with self.path.open("rb"), self.assertRaises(BlockingIOError):
            self.db.guard()
        with self.assertRaises(ValueError):
            self.db.guard()

    def test_partial_ofd_unlock_is_not_repaired(self):
        self.db.acquire()
        unlock = _Lock(fcntl.F_UNLCK, os.SEEK_SET, 0x40000000, 1, 0)
        fcntl.fcntl(self.db.fd, getattr(fcntl, "F_OFD_SETLK", 37), bytes(unlock))
        with self.assertRaises(ValueError):
            self.db.guard()
        with self.path.open("r+b") as other:
            lock = _Lock(fcntl.F_WRLCK, os.SEEK_SET, 0x40000000, 1, 0)
            fcntl.fcntl(other.fileno(), getattr(fcntl, "F_OFD_SETLK", 37), bytes(lock))

    def test_never_adopt_or_remove_an_existing_lease(self):
        self.db.acquire()
        fd = self.db.fd
        fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
        try:
            with self.assertRaises(ValueError):
                self.db.guard()
            self.assertEqual(fcntl.fcntl(fd, fcntl.F_GETLEASE), fcntl.F_WRLCK)
        finally:
            fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_UNLCK)

    def test_breaking_write_lease_can_report_unlocked_but_still_blocks(self):
        self.db.acquire()
        fd = self.db.fd
        fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
        try:
            with self.assertRaises(BlockingIOError):
                os.close(os.open(self.path, os.O_RDWR | os.O_NONBLOCK))
            self.assertEqual(fcntl.fcntl(fd, fcntl.F_GETLEASE), fcntl.F_UNLCK)
            with self.assertRaises(ValueError):
                self.db.guard()
            self.assertIn("BREAKING", Path("/proc/self/fdinfo", str(fd)).read_text())
        finally:
            fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_UNLCK)

    def test_attempt_on_another_thread_also_ends_the_original_trial(self):
        self.db.acquire()
        failures = []

        def wrong_thread():
            try:
                self.db.guard()
            except ValueError:
                failures.append(True)

        worker = threading.Thread(target=wrong_thread)
        worker.start()
        worker.join()
        self.assertEqual(failures, [True])
        with self.assertRaises(ValueError):
            self.db.guard()

    def test_actual_break_during_census_invalidates_even_a_refused_open(self):
        self.db.acquire()
        seen = []
        real = OfflineLedger.guard

        def contend(db):
            real(db)
            seen.append(fcntl.fcntl(db.fd, fcntl.F_GETLEASE))
            with self.assertRaises(BlockingIOError):
                os.close(os.open(self.path, os.O_RDONLY | os.O_NONBLOCK))
            seen.append(fcntl.fcntl(db.fd, fcntl.F_GETLEASE))

        with patch.object(OfflineLedger, "guard", contend), self.assertRaises(ValueError):
            self.db.guard()
        self.assertEqual(seen, [fcntl.F_WRLCK, fcntl.F_RDLCK])
        self.assertEqual(fcntl.fcntl(self.db.fd, fcntl.F_GETLEASE), fcntl.F_UNLCK)
        with self.assertRaises(ValueError):
            self.db.guard()

    def test_no_process_signal_changes(self):
        signal.signal(signal.SIGIO, signal.SIG_DFL)
        with self.assertRaises(ValueError):
            self.db.acquire()
        self.assertEqual(signal.getsignal(signal.SIGIO), signal.SIG_DFL)
        self.assertIsNone(self.db.fd)

    def test_a_copy_of_the_same_description_does_not_conflict_with_a_lease(self):
        # This deliberately violates the custody requirement on a disposable
        # file. Passing the kernel probe alone cannot establish exclusive use.
        self.db.acquire()
        left, right = socket.socketpair()
        with left, right:
            self.assertEqual(socket.send_fds(left, [b"x"], [self.db.fd]), 1)
            self.db.guard()
            _, handles, *_ = socket.recv_fds(right, 1, 1)
            with os.fdopen(handles[0], "r+b") as copy:
                self.assertEqual(os.lseek(copy.fileno(), 7, os.SEEK_SET), 7)
                self.assertEqual(os.lseek(self.db.fd, 0, os.SEEK_CUR), 7)

    def test_a_successful_sample_cannot_block_a_future_open(self):
        self.db.acquire()
        self.db.guard()
        with self.path.open("r+b") as other:
            self.assertTrue(other.writable())
        self.assertEqual(offline_ledger_stamp(self.path), self.stamp)


if __name__ == "__main__":
    unittest.main()
