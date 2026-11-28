"""Unit tests: synthetic files and commands, no host mutation or sudo."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("host_admin", Path(__file__).with_name("oracle-host-admin.py"))
admin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(admin)


class SwapTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        for name in ("etc", "proc", "var", "var/lib"):
            (self.root / name).mkdir(mode=0o700)
        self.original = b"# preserve existing mount\n/dev/sda1 / ext4 defaults 0 1\n\n"
        (self.root / "etc/fstab").write_bytes(self.original)
        (self.root / "proc/swaps").write_text("Filename Type Size Used Priority\n")
        self.calls = []
        self.small = patch.object(admin, "SIZE", 4096)
        self.small.start()
        self.addCleanup(self.small.stop)
        self.subject = admin.SwapAdmin(self.root, self.run_command, os.getuid(), lambda: admin.HOST)

    def run_command(self, args):
        self.calls.append(args[0])
        if args[0] == "/usr/bin/findmnt":
            return "ext4\n"
        if args[0] == "/usr/sbin/mkswap":
            return ""
        if args[0] == "/usr/sbin/swapon":
            (self.root / "proc/swaps").write_text("Filename Type Size Used Priority\n/swapfile file 4 0 -2\n")
            return ""
        raise AssertionError(args)

    def test_create_and_reconcile_without_second_mutation(self):
        self.assertEqual(self.subject.ensure(), {"status": "active", "bytes": 4096})
        self.assertEqual((self.root / "etc/fstab").read_bytes(), self.original + admin.ENTRY.encode() + b"\n")
        self.assertEqual((self.root / "swapfile").stat().st_size, 4096)
        self.assertEqual((self.root / "swapfile").stat().st_mode & 0o777, 0o600)
        calls = list(self.calls)
        self.assertEqual(self.subject.ensure()["status"], "active")
        self.assertEqual(self.calls, calls)

    def test_wrong_host_refused(self):
        self.subject.hostname = lambda: "mcp-access-stack"
        with self.assertRaisesRegex(admin.Blocked, "wrong_host"):
            self.subject.ensure()
        self.assertFalse(self.calls)
        self.assertFalse((self.root / "swapfile").exists())

    def test_existing_swap_not_overwritten(self):
        f = self.root / "swapfile"
        f.write_bytes(b"keep")
        f.chmod(0o600)
        with self.assertRaises(admin.Blocked):
            self.subject.ensure()
        self.assertEqual(f.read_bytes(), b"keep")
        self.assertFalse(self.calls)

    def test_symlink_refused(self):
        (self.root / "swapfile").symlink_to(self.root / "etc/fstab")
        with self.assertRaisesRegex(admin.Blocked, "untrusted_file"):
            self.subject.ensure()
        self.assertEqual((self.root / "etc/fstab").read_bytes(), self.original)

    def test_existing_fstab_entry_refused(self):
        (self.root / "etc/fstab").write_bytes(self.original + b"/dev/sdb none swap sw 0 0\n")
        with self.assertRaisesRegex(admin.Blocked, "existing_or_partial_swap"):
            self.subject.ensure()
        self.assertFalse(self.calls)

    def test_partial_failure_never_reformats(self):
        def fail(args):
            if args[0] == "/usr/sbin/swapon":
                raise subprocess.CalledProcessError(1, args)
            return self.run_command(args)
        self.subject.run = fail
        with self.assertRaises(subprocess.CalledProcessError):
            self.subject.ensure()
        self.assertTrue(self.subject.mutated)
        self.assertEqual((self.root / "etc/fstab").read_bytes(), self.original)
        with self.assertRaisesRegex(admin.Blocked, "existing_or_partial_swap"):
            self.subject.ensure()
        self.assertEqual(self.calls.count("/usr/sbin/mkswap"), 1)

    def test_fstab_drift_preserved(self):
        def drift(args):
            result = self.run_command(args)
            if args[0] == "/usr/sbin/swapon":
                (self.root / "etc/fstab").write_bytes(self.original + b"# concurrent edit\n")
            return result
        self.subject.run = drift
        with self.assertRaisesRegex(admin.Blocked, "fstab_changed"):
            self.subject.ensure()
        self.assertTrue(self.subject.mutated)
        self.assertEqual((self.root / "etc/fstab").read_bytes(), self.original + b"# concurrent edit\n")

    def test_untrusted_parent_refused(self):
        (self.root / "etc").chmod(0o777)
        with self.assertRaisesRegex(admin.Blocked, "untrusted_directory"):
            self.subject.ensure()
        self.assertFalse(self.calls)

    def test_policy_exact_command(self):
        policy = Path(__file__).parent.parent / "deploy/linux/mcp-v3-oracle-admin.sudoers"
        rules = [line for line in policy.read_text().splitlines() if line and not line.startswith("#")]
        self.assertEqual(rules, ["ocarun ALL=(root) NOPASSWD: NOSETENV: /usr/bin/python3 -I /usr/local/libexec/mcp-v3-oracle-admin.py ensure-swap-4g"])


if __name__ == "__main__":
    unittest.main()
