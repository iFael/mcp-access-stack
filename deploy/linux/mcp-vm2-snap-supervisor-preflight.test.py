"""Deterministic contract tests; never start systemd, a scope, or Chromium."""
import importlib.util
from pathlib import Path
import sys
import fcntl
import errno
import tempfile
import unittest

path = Path(__file__).with_name("mcp-vm2-snap-supervisor-preflight.py")
spec = importlib.util.spec_from_file_location("vm2_scope_preflight", path)
preflight = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = preflight
spec.loader.exec_module(preflight)


class ScopeProofTests(unittest.TestCase):
    unit = "mcp-vm2-scope-probe-a-" + "0" * 31 + "1.scope"
    prefix = "/user.slice/user-1001.slice/user@1001.service/"

    def make_scope(self, unit=None, inv=b"A" * 16):
        name = unit or self.unit
        return preflight.Scope("/org/freedesktop/systemd1/unit/id", name, inv, self.prefix + name)

    def test_rejects_reused_invocation_before_stop(self):
        original, other = self.make_scope(), self.make_scope(inv=b"B" * 16)
        with self.assertRaisesRegex(preflight.Blocked, "scope_identity_changed"):
            preflight.stop_proven(original, lambda: other, self.fail, lambda: False, lambda: True, lambda f: f())

    def test_launcher_exit_without_cgroup_exit_is_not_reap(self):
        scope = self.make_scope()
        with self.assertRaisesRegex(preflight.Blocked, "scope_exit_unconfirmed"):
            preflight.stop_proven(scope, lambda: scope, lambda _: None, lambda: True, lambda: False, lambda f: f())

    def test_cgroup_exit_without_process_exit_is_not_reap(self):
        scope = self.make_scope()
        with self.assertRaisesRegex(preflight.Blocked, "scope_exit_unconfirmed"):
            preflight.stop_proven(scope, lambda: scope, lambda _: None, lambda: False, lambda: True, lambda f: f())

    def test_only_the_revalidated_scope_is_stopped(self):
        scope = self.make_scope()
        stopped = []
        preflight.stop_proven(scope, lambda: scope, stopped.append, lambda: True, lambda: True, lambda f: f())
        self.assertEqual(stopped, [scope])

    def test_unverified_cgroup_and_names_refused(self):
        scope = self.make_scope()
        self.assertTrue(preflight.scope_allowed(scope, self.unit, 1001))
        self.assertFalse(preflight.scope_allowed(scope, self.unit, 1002))
        self.assertFalse(preflight.scope_allowed(self.make_scope("ssh.service"), "ssh.service", 1001))
        self.assertFalse(preflight.scope_allowed(self.make_scope(inv=b"\0" * 16), self.unit, 1001))

    def test_disposable_lease_excludes_another_file_description(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "lease"
            with path.open("xb") as first:
                with self.assertRaisesRegex(preflight.Blocked, "fixture_lease_not_held"):
                    preflight.require_contended_lock(path)
                fcntl.flock(first, fcntl.LOCK_EX | fcntl.LOCK_NB)
                preflight.require_contended_lock(path)
            with self.assertRaisesRegex(preflight.Blocked, "fixture_lease_not_held"):
                preflight.require_contended_lock(path)

    def test_reports_known_dbus_failure_without_the_raw_message(self):
        class RemoteError(Exception):
            def get_dbus_name(self):
                return "org.freedesktop.DBus.Error.UnknownMethod"
        with self.assertRaisesRegex(preflight.Blocked, "^scope_lookup:dbus_unknown_method$"):
            with preflight.checked("scope_lookup"):
                raise RemoteError("example-sensitive-command-and-path")

    def test_reports_os_failure_and_preserves_explicit_block(self):
        with self.assertRaisesRegex(preflight.Blocked, "^fixture_spawn:os_permission$"):
            with preflight.checked("fixture_spawn"):
                raise OSError(errno.EACCES, "example-sensitive-path")
        with self.assertRaisesRegex(preflight.Blocked, "^scope_identity_changed$"):
            with preflight.checked("scope_lookup"):
                raise preflight.Blocked("scope_identity_changed")

    def test_default_off(self):
        self.assertEqual(preflight.main([]), 2)


if __name__ == "__main__":
    unittest.main()
