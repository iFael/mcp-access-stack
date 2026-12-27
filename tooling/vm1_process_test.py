"""Kernel-style reader fixtures with disposable files. No live service or credentials."""
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import API, CHANNEL
from vm1_authority import digest
from vm1_fixture import OLD, package
from vm1_package import prepare_files, verify_tree
import vm1_process as process
import vm1_exclusion as exclusion


class ClockTests(unittest.TestCase):
    def test_start_ticks_do_not_depend_on_spaces_or_parentheses_in_process_name(self):
        with tempfile.TemporaryDirectory() as folder:
            proc = Path(folder)
            (proc / "stat").write_text("2345 (test) user ) name) S " + "0 " * 18 + "100 0 0 0\n")
            with patch.object(time, "time_ns", return_value=7_000_000_000), \
                    patch.object(time, "clock_gettime_ns", return_value=6_000_000_000), \
                    patch.object(os, "sysconf", return_value=100):
                self.assertEqual(process.started(proc), 2_000_000_000)
                (proc / "stat").write_text("2345 (test) S " + "0 " * 18 + "601 0 0 0\n")
                with self.assertRaises(ValueError):
                    process.started(proc)


class ReaderTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = root = Path(temp.name)
        self.reservation = root / "worker-reservation"
        self.enterContext(patch.object(exclusion, "RESERVATION", self.reservation))
        self.runtime = root / "runtime"
        (self.runtime / "releases").mkdir(parents=True)
        self.tree = self.runtime / "releases" / OLD
        data = package(OLD)
        prepare_files(self.tree, data, lambda: None)
        self.manifest = digest(data["manifest.json"])
        self.current = self.runtime / "current"
        self.current.symlink_to("releases/" + OLD)
        self.node = root / "node"
        self.node.write_bytes(b"inert")
        self.enterContext(patch.object(process, "RUNTIME", self.runtime))
        self.enterContext(patch.object(process, "NODE", self.node))
        self.proc = root / "proc"
        self.proc.mkdir()
        self.pid = str(os.getpid())
        self.enterContext(patch.object(process, "PROC", self.proc))
        self.roles = dict(controller_uid=101, controller_gid=109, authority_uid=102,
                          producer_uid=103, producer_gids=[104], release_uid=105,
                          stage_uid=106, stage_gid=107, read_uid=62379)
        self.rows = (("active", False, False, self.pid, "1"*32), ("inactive", True, True, "0", ""))
        self.reader = self.proc / self.pid
        self.reader.mkdir()
        self.reader.joinpath("root").symlink_to("/")
        self.reader.joinpath("cwd").symlink_to("/")
        self.reader.joinpath("exe").symlink_to(self.node)
        self.unit(API, 62379)
        self.enterContext(patch.object(process, "started", return_value=time.time_ns()+10**9))
        self.calls = []

    def unit(self, unit, user):
        status = {"Uid": " ".join([str(user)]*4), "Gid": " ".join([str(user)]*4),
                  "Groups": str(user), "NoNewPrivs": "1", "CapEff": "0"*16, "CapBnd": "0"*16}
        (self.reader / "status").write_text("".join(k+":\t"+v+"\n" for k, v in status.items()))
        (self.reader / "cgroup").write_text("0::/system.slice/"+unit+"\n")
        script = "server.js" if unit == API else "oracle-channel-connector-server.js"
        entry = self.current / "services/oracle-release-orchestrator/dist" / script
        (self.reader / "cmdline").write_bytes(b"node\0"+os.fsencode(entry)+b"\0")

    def check(self, during=lambda: None):
        def read():
            self.calls.append("observed")
            during()
            return True
        return process.observe(self.rows, self.roles, OLD, self.manifest, read)

    def refused(self):
        with self.assertRaises((ValueError, OSError)):
            self.check()
        self.assertFalse(self.calls)

    def test_reader_identity_includes_pending_and_replaced_reservations(self):
        self.reservation.mkdir()
        binding = self.reservation / exclusion.BINDING
        binding.symlink_to("absent")
        self.refused()
        binding.unlink()
        def move():
            self.reservation.rename(self.base / "moved")
            self.reservation.mkdir()
        with self.assertRaises(ValueError):
            self.check(move)
        self.assertEqual(self.calls, ["observed"])

    def test_process_and_reader_tree_are_bound_to_one_observation(self):
        self.assertTrue(self.check())
        self.assertEqual(self.calls, ["observed"])

    def test_persistent_condition_on_active_reader_is_never_a_normal_readback(self):
        guarded = (("active", True, True, self.pid, "1"*32), self.rows[1])
        def read():
            self.calls.append(1)
            return True
        with self.assertRaises(ValueError):
            process.observe(guarded, self.roles, OLD, self.manifest, read)
        with self.assertRaises(ValueError):
            process.observe(guarded, self.roles, OLD, self.manifest, read, stopping=object())
        with self.assertRaises(ValueError):
            process.observe(guarded, self.roles, OLD, self.manifest, read, stopping=object(), origin=True)
        self.assertFalse(self.calls)
        with patch("vm1_reader_units.reversal_rows", side_effect=[guarded, self.rows]), self.assertRaises(ValueError):
            process.observe(guarded, self.roles, OLD, self.manifest, read, stopping=object())
        self.assertEqual(self.calls, [1])

    def test_original_group_exception_never_waives_launch_order(self):
        with patch.object(process, "started", return_value=self.current.lstat().st_ctime_ns), \
                self.assertRaises(ValueError):
            process.observe(self.rows, self.roles, OLD, self.manifest, lambda: self.calls.append(1), origin=True)
        self.assertFalse(self.calls)

    def test_named_acl_cannot_hide_behind_safe_mode_bits(self):
        for target in (self.tree, self.tree / "manifest.json", self.tree / "node_modules",
                       self.tree / "node_modules/ws/package.json"):
            with self.subTest(target=target):
                def acl(path, **kwargs):
                    return ["system.posix_acl_access"] if path == target else []
                with patch.object(os, "listxattr", acl), self.assertRaises(ValueError):
                    verify_tree(self.tree, OLD, self.manifest)

    def test_untraversable_parent_blocks_before_readers_are_stopped(self):
        path = self.runtime / "releases"
        path.chmod(0o755)
        process.traversable(path)
        path.chmod(0o750)
        with self.assertRaises(ValueError):
            process.traversable(path)

    def test_execution_in_another_root_or_directory_is_rejected(self):
        for name in ("cwd", "root"):
            link = self.reader / name
            link.unlink()
            link.symlink_to(self.runtime)
            self.refused()
            link.unlink()
            link.symlink_to("/")

    def test_noncanonical_or_shared_invocation_is_rejected(self):
        api, stopped = self.rows
        for pid in ("1", "0"+self.pid):
            self.rows = (api[:3]+(pid, api[4]), stopped)
            self.refused()
        self.rows = (api, api)
        self.refused()

    def test_process_cannot_inherit_a_replaced_pointer_even_for_the_same_commit(self):
        def replace():
            new = self.current.with_name("new")
            new.symlink_to(os.readlink(self.current))
            os.replace(new, self.current)
        with self.assertRaises(ValueError):
            self.check(replace)
        self.assertEqual(self.calls, ["observed"])

    def test_pid_with_old_program_cannot_borrow_files_created_later(self):
        with patch.object(process, "started", return_value=self.current.lstat().st_ctime_ns-1):
            self.refused()
        file = self.tree / "node_modules/ws/package.json"
        before = file.lstat().st_ctime_ns
        with self.assertRaises(ValueError):
            verify_tree(self.tree, OLD, self.manifest, before=before)

    def test_altered_launch_identity_blocks_before_readback(self):
        for field, original, value in (
                ("cgroup", API.encode(), CHANNEL.encode()), ("cmdline", b"node\0", b"node\0--eval\0"),
                ("cmdline", b"server.js", b"other.js"), ("status", b"62379 62379", b"62379 54321"),
                ("status", b"Groups:\t62379", b"Groups:\t62379 106"),
                ("status", b"CapBnd:\t0", b"CapBnd:\t1"), ("status", b"NoNewPrivs:\t1", b"NoNewPrivs:\t0")):
            with self.subTest(field=field, value=value):
                path = self.reader / field
                data = path.read_bytes()
                self.assertIn(original, data)
                path.write_bytes(data.replace(original, value))
                self.refused()
                path.write_bytes(data)

    def test_loss_of_group_separation_or_exec_change_cannot_prove_success(self):
        self.roles["controller_gid"] = self.roles["read_uid"]
        self.refused()
        self.roles["controller_gid"] = 109
        def change():
            (self.reader / "exe").unlink()
            (self.reader / "exe").symlink_to(sys.executable)
        with self.assertRaises(ValueError):
            self.check(change)
        self.assertEqual(self.calls, ["observed"])

    def test_mismatched_uid_or_cross_service_identity(self):
        self.unit(API, 43000)
        self.refused()
        self.unit(CHANNEL, 62379)
        self.refused()

    def test_inactive_or_stopped_api_never_invokes_the_check(self):
        self.rows = (("inactive", False, False, "0", ""), self.rows[1])
        self.refused()

    def test_bad_manifest_or_failed_observer_never_proves_a_reader(self):
        with self.assertRaises(ValueError):
            process.observe(self.rows, self.roles, OLD, self.manifest, lambda: 1)
        self.manifest = "0"*64
        self.refused()


if __name__ == "__main__":
    unittest.main()
