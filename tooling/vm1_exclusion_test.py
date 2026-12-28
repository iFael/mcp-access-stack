"""Disposable process, file and mapping checks. Never inspect the machine's other tasks."""
from contextlib import contextmanager
import os
from pathlib import Path
import subprocess
import threading
import sys
import tempfile
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import require
import vm1_exclusion as exclusion
import vm1_ledger as ledger
from vm1_fixture import ledger as database


class RetainedLockTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.lock = self.root / "maintenance.lock"
        self.lock.touch(mode=0o600)
        self.enterContext(patch.object(exclusion, "STATE", self.root))
        self.enterContext(patch.object(exclusion, "protected_directory"))
        self.enterContext(patch.object(exclusion, "verify_proc"))

    def test_only_an_existing_private_single_link_lock_is_eligible(self):
        self.lock.unlink()
        with self.assertRaises(FileNotFoundError), exclusion.retain_maintenance():
            self.fail()
        self.assertFalse(self.lock.exists())
        self.lock.touch(mode=0o644)
        self.lock.chmod(0o644)
        with self.assertRaises(ValueError), exclusion.retain_maintenance():
            self.fail()
        self.lock.chmod(0o600)
        (self.root / "other").hardlink_to(self.lock)
        with self.assertRaises(ValueError), exclusion.retain_maintenance():
            self.fail()

    def test_guarded_handoff_keeps_the_admin_handle_and_checks_both_boundaries(self):
        with exclusion.maintenance_file(self.root, existing=True) as handle:
            start = exclusion.kernel_lock(self.lock)
            with patch("vm1_legacy_guard.suspended", return_value=("original",)) as observe:
                with exclusion.guarded_maintenance(handle) as lease:
                    observe.assert_called_once_with()
                    with lease.borrow(self.root) as borrowed:
                        self.assertIs(borrowed, handle)
                self.assertEqual(observe.call_count, 2)
            self.assertEqual(exclusion.kernel_lock(self.lock), start)
            with self.assertRaises(ValueError):
                lease.check(self.root)
            with self.assertRaises(ValueError), exclusion.guarded_maintenance(handle.fileno()):
                self.fail()
            with patch("vm1_legacy_guard.suspended", side_effect=ValueError):
                with self.assertRaises(ValueError), exclusion.guarded_maintenance(handle):
                    self.fail()

    def test_busy_refuses_without_invalidating_the_original_holder(self):
        with exclusion.retain_maintenance() as lease:
            with self.assertRaises(BlockingIOError), exclusion.retain_maintenance():
                self.fail()
            lease.check(self.root)

    @contextmanager
    def invalidation(self):
        with self.assertRaises(ValueError), exclusion.retain_maintenance() as lease:
            yield lease
            with self.assertRaises(ValueError):
                lease.check(self.root)
            # Even a swallowed failure invalidates the outer context.

    def test_new_action_cannot_substitute_another_operation_or_writer_lease(self):
        with self.invalidation() as lease:
            lease.check(self.root, pin="a"*64)
            lease.check(self.root, pin="a"*64)
            with self.assertRaises(ValueError):
                lease.check(self.root, pin="b"*64)

    def test_changes_or_ambiguous_legacy_observations_invalidate_all_actions(self):
        for change in (("replacement",), OSError(), None):
            with self.subTest(change=change), self.invalidation() as lease:
                with patch("vm1_legacy_guard.suspended", side_effect=[("original",), ("original",), change]):
                    lease.check_legacy()
                    lease.check_legacy()
                    with self.assertRaises((ValueError, OSError)):
                        lease.check_legacy()

    def test_no_nested_borrow_or_alias(self):
        with self.invalidation() as lease:
            with self.assertRaises(ValueError), lease.borrow(self.root):
                with self.assertRaises(ValueError), lease.borrow(self.root):
                    self.fail()
        with self.invalidation() as lease:
            with self.assertRaises(ValueError), lease.borrow(self.root.parent):
                self.fail()

    def test_descriptor_duplication_poisons_the_window(self):
        with self.invalidation() as lease:
            with os.fdopen(os.dup(exclusion.kernel_lock(self.lock)[0]), "rb"):
                with self.assertRaises(ValueError):
                    lease.check(self.root)

    def test_not_transferable_to_another_thread(self):
        result = []
        def borrow():
            try:
                with lease.borrow(self.root):
                    result.append("used")
            except ValueError:
                result.append("rejected")
        with self.invalidation() as lease:
            worker = threading.Thread(target=borrow)
            worker.start()
            worker.join(5)
            self.assertEqual(result, ["rejected"])

    def test_swap_during_borrow_invalidates_the_window(self):
        with self.invalidation() as lease:
            with self.assertRaises(ValueError), lease.borrow(self.root):
                self.lock.rename(self.root / "old")
                self.lock.touch(mode=0o600)


class ExclusionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.proc = self.root / "proc"
        self.proc.mkdir()
        self.enterContext(patch.object(exclusion, "PROC", self.proc))
        self.enterContext(patch.object(exclusion, "verify_proc"))
        self.db = self.root / "orchestrator.sqlite"
        self.files = [self.root / (self.db.name + suffix) for suffix in ("", "-wal", "-shm")]
        for path in self.files:
            path.write_bytes(b"x" * 4096)
            path.chmod(0o600)
        self.rows = ledger.online_files(self.db)
        self.me = str(os.getpid())
        (self.proc / self.me).symlink_to(Path("/proc") / self.me)
        self.reservation = self.root / "worker-reservation"
        self.enterContext(patch.object(exclusion, "RESERVATION", self.reservation))
        self.slot = self.reservation / exclusion.BINDING

    def test_reservation_slot_matches_startup_reader(self):
        source = (Path(__file__).resolve().parents[1] /
                  "services/oracle-release-orchestrator/src/worker-reservation.ts").read_text()
        self.assertIn('const directory="/etc/mcp-access-stack/update-control/worker-reservation"', source)
        self.assertIn('const slot="' + exclusion.BINDING.removesuffix(".json") + '"', source)
        self.assertTrue(exclusion.BINDING.endswith(".json"))

    def test_pending_worker_authority_is_never_read_or_consumed(self):
        with patch.object(exclusion, "protected_directory", lambda p: require(p.is_dir() and not p.is_symlink())):
            exclusion.no_worker_decision()
            self.reservation.mkdir()
            exclusion.no_worker_decision()
            for create in (lambda: self.slot.touch(), lambda: self.slot.symlink_to("absent"),
                           lambda: os.mkfifo(self.slot)):
                create()
                before = self.slot.lstat()
                with self.assertRaises(ValueError):
                    exclusion.no_worker_decision()
                self.assertEqual(before, self.slot.lstat())
                self.slot.unlink()
            self.reservation.rmdir()
            self.reservation.symlink_to(self.root)
            with self.assertRaises(ValueError):
                exclusion.no_worker_decision()

    def test_detached_binding_blocks_even_after_removal_from_the_startup_view(self):
        held = self.root / "worker-reservation-held"
        with patch.object(exclusion, "protected_directory", lambda p: require(p.is_dir() and not p.is_symlink())):
            self.reservation.mkdir()
            self.slot.write_bytes(b"unread")
            self.reservation.rename(held)
            self.reservation.mkdir()
            with self.assertRaises(ValueError):
                exclusion.no_worker_decision()
            self.assertEqual((held / exclusion.BINDING).read_bytes(), b"unread")
            (held / exclusion.BINDING).unlink()
            with self.assertRaises(ValueError):
                exclusion.no_worker_decision()
            held.rmdir()
            held.symlink_to("missing")
            with self.assertRaises(ValueError):
                exclusion.no_worker_decision()
            held.unlink()
            exclusion.no_worker_decision()

    def test_startup_directory_replaced_during_permission_check_blocks(self):
        self.reservation.mkdir()
        def check(path):
            require(path.is_dir() and not path.is_symlink())
            if path == self.reservation:
                path.rename(self.root / "other")
                path.mkdir()
        with patch.object(exclusion, "protected_directory", side_effect=check), self.assertRaises(ValueError):
            exclusion.no_worker_decision()

    def test_same_empty_names_in_a_different_mount_do_not_qualify(self):
        self.reservation.mkdir()
        reader = self.root / "other"
        projected = reader / "root" / self.reservation.relative_to("/")
        projected.mkdir(parents=True)
        with self.assertRaises(ValueError):
            exclusion.reader_worker_view(reader)
        (projected / exclusion.BINDING).symlink_to("missing")
        with self.assertRaises(ValueError):
            exclusion.reader_worker_view(reader)

    def test_reader_view_cannot_change_during_descriptor_scan(self):
        self.reservation.mkdir()
        def replace(*args, **kwargs):
            self.reservation.rename(self.root / "unrelated")
            self.reservation.mkdir()
        with patch.object(exclusion, "running_api", return_value=(self.me, "a"*32)), \
                patch("vm1_reader_probe.owner", return_value=self.rows), \
                patch.object(exclusion, "exclusive", side_effect=replace), self.assertRaises(ValueError):
            exclusion.active_reader(self.rows)

    @contextmanager
    def peer(self, program, path):
        worker = subprocess.Popen((sys.executable, "-I", "-B", "-c",
                                   program + "\nprint('ready',flush=True)\ninput()", str(path)),
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env={})
        with worker:
            link = self.proc / str(worker.pid)
            try:
                self.assertEqual(worker.stdout.readline(), "ready\n")
                link.symlink_to(Path("/proc") / str(worker.pid))
                yield
            finally:
                link.unlink(missing_ok=True)
                worker.communicate("\n", timeout=5)

    def test_only_the_expected_reader_may_have_any_live_inode(self):
        handles = [self.enterContext(path.open("rb")) for path in self.files]
        exclusion.exclusive(self.rows, reader=self.me)
        for file in self.files:
            with self.subTest(file=file.name), self.peer("import sys\nf=open(sys.argv[1],'rb')", file):
                with self.assertRaises(ValueError):
                    exclusion.exclusive(self.rows, reader=self.me)
        self.assertTrue(all(not f.closed for f in handles))

    def test_even_a_mapping_without_an_open_descriptor_blocks_offline_use(self):
        # MAP_PRIVATE without a writable descriptor still proves another user.
        with self.db.open("r+b") as handle:
            fd = handle.fileno()
            exclusion.exclusive(self.rows[:1], locked=fd)
            program = ("import sys,mmap,os\nfd=os.open(sys.argv[1],os.O_RDONLY)\n"
                       "m=mmap.mmap(fd,0,access=mmap.ACCESS_COPY)\n"
                       "os.closerange(3,1024)\nassert m[0]==120")
            with self.peer(program, self.db), self.assertRaises(ValueError):
                exclusion.exclusive(self.rows[:1], locked=fd)

    def test_process_or_invocation_changes_during_exclusion(self):
        with patch.object(exclusion, "running_api", side_effect=[(self.me, "a"*32), (self.me, "b"*32)]), \
                patch("vm1_reader_probe.owner", return_value=self.rows), self.assertRaises(ValueError):
            exclusion.active_reader(self.rows)

    def test_return_never_inherits_a_generic_running_api_observation(self):
        with patch.object(exclusion, "running_api", return_value=(self.me, "a"*32)) as generic:
            with self.assertRaises(ValueError):
                exclusion.active_reader(self.rows, stopping=object())
            generic.assert_not_called()

    def test_stop_requires_same_invocation_and_actual_exclusive_descriptor_owner(self):
        import vm1_reader_probe as probe
        def identity(key):
            return (("active", True, True, self.me, key*32), ("inactive", True, True, "0", ""))
        guard = object()
        with patch.object(probe, "PRIVATE_LEDGER", self.db), patch.object(probe, "NODE", Path(sys.executable)), \
                patch("vm1_reader_units.reversal_rows", return_value=identity("b")) as pair:
            with self.db.open("rb"), self.assertRaises(ValueError):
                exclusion.active_reader(self.rows, stopping=guard)
            with self.db.open("rb"), self.files[1].open("rb"), self.files[2].open("rb"):
                self.assertEqual(exclusion.active_reader(self.rows, stopping=guard), (self.me, "b"*32))
                pair.assert_called_with(guard)
                pair.side_effect = [identity("b"), identity("c")]
                with self.assertRaises(ValueError):
                    exclusion.active_reader(self.rows, stopping=guard)

    def test_missing_open_sidecar_never_proves_reader_identity(self):
        import vm1_reader_probe as probe
        with patch.object(exclusion, "running_api", return_value=(self.me, "a"*32)), \
                patch.object(probe, "PRIVATE_LEDGER", self.db), patch.object(probe, "NODE", Path(sys.executable)):
            with self.db.open("rb"), self.assertRaises(ValueError):
                exclusion.active_reader(self.rows)
            with self.db.open("rb"), self.files[1].open("rb"), self.files[2].open("rb"):
                self.assertEqual(exclusion.active_reader(self.rows), (self.me, "a"*32))

    def test_offline_exempts_only_the_supervisors_exact_lock_descriptor(self):
        with self.db.open("r+b") as handle:
            exclusion.exclusive(self.rows[:1], locked=handle.fileno())
            with self.db.open("rb"), self.assertRaises(ValueError):
                exclusion.exclusive(self.rows[:1], locked=handle.fileno())
            with self.peer("import sys\nf=open(sys.argv[1],'r+b')", self.db):
                with self.assertRaises(ValueError):
                    exclusion.exclusive(self.rows[:1], locked=handle.fileno())
        with self.assertRaises((OSError, ValueError)):
            exclusion.exclusive(self.rows[:1], locked=-1)

    def test_unreadable_or_partial_visibility_never_means_exclusion(self):
        with self.assertRaises(PermissionError), patch.object(exclusion, "verify_proc", side_effect=PermissionError):
            exclusion.exclusive(self.rows, reader=self.me)
        bad = self.proc / "3456" / "task" / "3456"
        bad.mkdir(parents=True)
        (bad / "fd").mkdir()
        (bad / "maps").write_bytes(b"not a kernel mapping\n")
        with self.assertRaises(ValueError):
            exclusion.exclusive(self.rows, reader=self.me)
        (bad / "maps").unlink()
        with self.assertRaises((ValueError, FileNotFoundError)):
            exclusion.exclusive(self.rows, reader=self.me)

    def test_an_unshared_thread_file_table_is_not_skipped(self):
        leader = self.proc / "23456" / "task" / "23456"
        (leader / "fd").mkdir(parents=True)
        (leader / "maps").touch()
        task = self.proc / "23456" / "task" / "23457"
        task.mkdir(parents=True)
        (task / "maps").touch()
        (task / "fd").mkdir()
        exclusion.exclusive(self.rows, reader=self.me)
        (task / "fd" / "42").symlink_to(self.db)
        with self.assertRaises(ValueError):
            exclusion.exclusive(self.rows, reader=self.me)


class ProtectedLedgerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "orchestrator.sqlite"
        database(self.path)
        self.enterContext(patch.object(ledger, "PRIVATE_LEDGER", self.path))

    def online(self):
        writer = ledger.sqlite3.connect(self.path)
        self.addCleanup(writer.close)
        writer.execute("SELECT * FROM schema_migrations").fetchone()
        return ledger.online_files(self.path)

    def test_preflight_requires_live_reader_before_opening_sqlite(self):
        self.online()
        with patch.object(exclusion, "active_reader", side_effect=ValueError), \
                patch.object(ledger.sqlite3, "connect") as connect:
            with self.assertRaises(ValueError):
                ledger.preflight_ledger(self.path)
            connect.assert_not_called()

    def test_reversal_uses_the_same_stop_context_on_both_sides_of_the_query(self):
        rows = self.online()
        guard = object()
        with patch.object(exclusion, "active_reader", side_effect=[("222", "a"*32), ("222", "b"*32)]) as check:
            with self.assertRaises(ValueError):
                ledger.preflight_ledger(self.path, stopping=guard)
        self.assertEqual(check.call_count, 2)
        for args, kwargs in check.call_args_list:
            self.assertEqual(args, (rows,))
            self.assertEqual(kwargs, {"stopping": guard})

    def test_preflight_loses_its_reader_during_read_only_transaction(self):
        rows = self.online()
        with patch.object(exclusion, "active_reader", side_effect=[("222", "a"*32), ("222", "b"*32)]) as check:
            with self.assertRaises(ValueError):
                ledger.preflight_ledger(self.path)
            self.assertEqual(check.call_count, 2)
            check.assert_called_with(rows)

    def test_online_reader_cannot_mutate_sidecars_or_create_even_a_temporary_file(self):
        rows = self.online()
        files = [self.path.with_name(self.path.name+s) for s in ("", "-wal", "-shm")]
        marker = self.path.with_name("scratch")
        parent = threading.get_native_id()
        def stamp():
            return [(p.stat().st_ctime_ns, p.stat().st_mtime_ns, p.read_bytes()) for p in files]
        before = stamp()
        verify = ledger.verify_schema
        observed = []

        def probe(db):
            observed.append(threading.get_native_id())
            self.assertEqual(db.execute("PRAGMA query_only").fetchone(), (1,))
            self.assertEqual(db.execute("PRAGMA temp_store").fetchone(), (2,))
            for p in files:
                with self.assertRaises(PermissionError):
                    p.open("r+b").close()
                with self.assertRaises(PermissionError):
                    p.chmod(0o600)
                with p.open("rb") as f, self.assertRaises(PermissionError):
                    os.fchown(f.fileno(), os.getuid(), os.getgid())
            with self.assertRaises(PermissionError):
                marker.touch(exist_ok=False)
            verify(db)

        reader = ("222", "a"*32)
        with patch.object(exclusion, "active_reader", return_value=reader) as live, \
                patch.object(ledger, "verify_schema", probe):
            ledger.preflight_ledger(self.path)
            self.assertEqual(ledger.latest_public(), (reader, []))
            self.assertEqual(live.call_count, 4)
            live.assert_called_with(rows)
        self.assertEqual(len(observed), 2)
        self.assertNotIn(parent, observed)
        self.assertEqual(before, stamp())
        marker.touch(exist_ok=False)  # No filter inherited by the parent.

    def test_missing_filter_does_not_fall_back_to_a_normal_connection(self):
        self.online()
        with patch.object(exclusion, "active_reader", return_value=("222", "a"*32)), \
                patch.object(ledger.ctypes, "CDLL", side_effect=OSError("private cause")), \
                patch.object(ledger.sqlite3, "connect") as connect:
            for read in (lambda: ledger.preflight_ledger(self.path), ledger.latest_public):
                with self.assertRaisesRegex(ValueError, "^live ledger inspection unavailable$"):
                    read()
            connect.assert_not_called()

    def test_external_sidecar_change_with_same_owner_and_inode_is_not_a_stable_read(self):
        self.online()
        count = 0
        def live(rows):
            nonlocal count
            count += 1
            if count == 2:
                os.utime(str(self.path)+"-wal", ns=(1, 1))
            return "222", "a"*32
        with patch.object(exclusion, "active_reader", side_effect=live):
            with self.assertRaises(ValueError):
                ledger.preflight_ledger(self.path)
        self.assertEqual(count, 2)

    def test_new_opener_after_offline_lock_blocks_hash_and_snapshot(self):
        db = ledger.OfflineLedger(self.path)
        self.addCleanup(db.close)
        with patch.object(exclusion, "exclusive") as verify:
            db.acquire()
            verify.assert_called_with([db.stamp], locked=db.fd)
            verify.side_effect = PermissionError
            destination = self.path.with_name("snapshot")
            for check in (db.guard, db.hash, lambda: db.snapshot(destination)):
                with self.assertRaises(PermissionError):
                    check()
            self.assertFalse(destination.exists())

    def test_offline_refusal_releases_the_original_lock(self):
        db = ledger.OfflineLedger(self.path)
        self.addCleanup(db.close)
        with patch.object(exclusion, "exclusive", side_effect=ValueError):
            with self.assertRaises(ValueError):
                db.acquire()
        self.assertIsNone(db.fd)


if __name__ == "__main__":
    unittest.main()
