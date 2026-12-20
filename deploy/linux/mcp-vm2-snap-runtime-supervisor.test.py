"""Tests for the resident supervisor's filesystem/OS boundary. No snap or real unit."""
import fcntl
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

FILE = Path(__file__).with_name("mcp-vm2-snap-runtime-supervisor.py")
spec = importlib.util.spec_from_file_location("vm2_snap_runtime_supervisor", FILE)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class SupervisorTest(unittest.TestCase):
    def test_durable_marker_survives_unknown_exit_and_refuses_next_attempt(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "slot.lock").touch(mode=0o600)
            with mod.SlotLease(root, os.geteuid()) as lease:
                self.assertTrue((root / "inflight.json").is_file())
                self.assertTrue(lease.current())
                with (root / "slot.lock").open("rb") as second:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(second, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertTrue((root / "inflight.json").is_file())
            with self.assertRaises(mod.Refused):
                with mod.SlotLease(root, os.geteuid()):
                    self.fail("unknown earlier attempt must block")

    def test_only_positive_reaped_cleanup_clears_own_marker(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "slot.lock").touch(mode=0o600)
            with mod.SlotLease(root, os.geteuid()) as lease:
                lease.confirm_reaped()
                self.assertFalse((root / "inflight.json").exists())
            with mod.SlotLease(root, os.geteuid()) as lease:
                previous = root / "prior"
                (root / "inflight.json").rename(previous)
                (root / "inflight.json").write_text("{}")
                self.assertFalse(lease.current())
                with self.assertRaises(mod.Refused):
                    lease.confirm_reaped()
                self.assertTrue((root / "inflight.json").exists())

    def test_existing_lock_must_be_regular_private_single_link(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            target = root / "unchanged"
            target.write_text("untouched")
            (root / "slot.lock").symlink_to(target)
            with self.assertRaises(OSError):
                with mod.SlotLease(root, os.geteuid()):
                    self.fail("must block")
            self.assertFalse((root / "inflight.json").exists())
            self.assertEqual(target.read_text(), "untouched")

    def test_reap_does_not_promote_a_single_scope_or_lost_parent_to_quiescence(self):
        from unittest.mock import patch
        selected = mod.SelectedScope({}, None, 11, 1234, {"revision": "3620"}, Path("/home/vm2/profile"), 1)
        selected.os = {"pid_exited": lambda _: True, "group_empty": lambda *_: True}
        selected.fd = 3
        selected.directory = 4
        selected.scope = ("private", "name", b"invocation", "/cg")
        selected.current_parent = Mock(return_value=True)
        with patch.object(mod, "descendants", return_value={os.getpid(), 42}):
            self.assertFalse(selected.quiescent())
        with patch.object(mod, "descendants", return_value={os.getpid()}):
            self.assertTrue(selected.quiescent())
            selected.current_parent.return_value = False
            with self.assertRaises(mod.Refused):
                selected.quiescent()

    def test_reap_only_exact_pidfd_members_and_reject_changed_birth_before_signalling(self):
        from contextlib import nullcontext
        from unittest.mock import patch
        selected = mod.SelectedScope({}, None, 11, 1234, {"revision": "3620"}, Path("/home/vm2/profile"), 1)
        selected.os = {"pid_exited": lambda _: False, "proc_cgroup": lambda _: "/scope"}
        selected.scope = ("private", "name", b"invocation", "/scope")
        selected.directory = 4
        selected.location = Path("/sys/fs/cgroup/scope")
        selected.current_parent = Mock(return_value=True)
        selected.exclusive_members = Mock(return_value={42})
        with (patch.object(mod, "birth", side_effect=[b"old", b"new"]),
              patch.object(mod, "same_user", return_value=True), patch.object(mod, "named", return_value=True),
              patch.object(mod.os, "pidfd_open", return_value=7), patch.object(mod, "closing_fd", nullcontext),
              patch.object(mod.signal, "pidfd_send_signal") as send):
            with self.assertRaises(mod.Refused):
                selected.signal_members(mod.signal.SIGTERM)
            send.assert_not_called()
        with (patch.object(mod, "birth", return_value=b"same"),
              patch.object(mod, "same_user", return_value=True), patch.object(mod, "named", return_value=True),
              patch.object(mod.os, "pidfd_open", return_value=7), patch.object(mod, "closing_fd", nullcontext),
              patch.object(mod.signal, "pidfd_send_signal") as send):
            selected.signal_members(mod.signal.SIGTERM)
            send.assert_called_once_with(7, mod.signal.SIGTERM)

    def test_failed_attempt_quiescence_keeps_marker(self):
        mixed = Mock(side_effect=mod.Refused("unknown_or_extra_scope"))
        with self.assertRaises(mod.Refused):
            mod.confirm_attempt_reap(lambda: False, mixed, lambda predicate, _: predicate())
        mixed.assert_called_once_with(mod.signal.SIGTERM)

    def test_exact_browser_scope_and_no_argument_or_scope_fallbacks(self):
        uid = 1234
        name = "snap.chromium.chromium-8afc7e43-1deb-43a4-86cd-26ddfe01ea70.scope"
        prefix = f"/user.slice/user-{uid}.slice/user@{uid}.service/app.slice/"
        self.assertTrue(mod.scope_selected(prefix + name, name, uid))
        self.assertFalse(mod.scope_selected(prefix + name, name, uid + 1))
        self.assertFalse(mod.scope_selected(prefix + "manual.scope", "manual.scope", uid))
        self.assertFalse(mod.scope_selected(prefix + "../" + name, name, uid))
        profile = Path("/home/vm2/snap/chromium/common/profile with-space")
        valid = b"chrome\x00--user-data-dir=" + os.fsencode(profile) + b"\x00"
        self.assertTrue(mod.browser_arguments(valid, profile))
        self.assertFalse(mod.browser_arguments(valid + b"--user-data-dir=/other\x00", profile))
        self.assertFalse(mod.browser_arguments(valid + b"--no-sandbox\x00", profile))
        self.assertFalse(mod.browser_arguments(valid + b"--type=renderer\x00", profile))

    def test_no_observation_never_clears_and_observation_dies_before_ack(self):
        lease = Mock()
        lease.current.return_value = True
        get = Mock(return_value=None)
        report = Mock()
        messages = iter([b"observe\n"])
        mod.supervise(lease, lambda _: next(messages), report, get, lambda _: False, lambda _: None)
        report.assert_called_once_with("leased")
        lease.confirm_reaped.assert_not_called()
        selected = Mock()
        messages = iter([b"observe\n", b"retire\n"])
        report.reset_mock()
        mod.supervise(lease, lambda _: next(messages), report, lambda: selected, lambda _: True, lambda _: None)
        self.assertEqual([call.args[0] for call in report.call_args_list], ["leased", "observed"])
        lease.confirm_reaped.assert_called_once()
        selected.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
