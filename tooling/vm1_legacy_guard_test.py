"""Only synthetic files, PID 1 readbacks and flag readings. Never set flags."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import digest
import vm1_legacy_guard as guard


class PinnedFiles(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        units = root / "system"
        drop = units / (guard.TEMPLATE + ".d") / guard.DROP.name
        drop.parent.mkdir(mode=0o755, parents=True)
        drop.parent.chmod(0o755)
        extra = root / "transient"
        extra.mkdir()
        helper = root / "helper"
        rule = root / "rule"
        files = {helper: b"legacy", rule: b"required policy",
                 units / guard.TEMPLATE: b"template", drop: guard.BLOCK}
        for path, data in files.items():
            path.write_bytes(data)
            path.chmod(0o755 if path == helper else 0o644)
        self.enterContext(patch.multiple(guard, DIRECTORY=units, HELPER=helper, DROP=drop, RULE=rule,
                                         HELPER_SHA=digest(files[helper]), TEMPLATE_SHA=digest(b"template"),
                                         STATIC_PINS={guard.POLICY: digest(files[rule])},
                                         UNIT_ROOTS=(str(units), str(extra))))
        self.enterContext(patch.object(guard, "protected_directory"))
        self.extra = extra
        self.instance = guard.PREFIX + "a"*64 + ".service"
        self.before = guard._files()

    def test_every_search_root_and_dependency_is_checked(self):
        for directory in (guard.DIRECTORY, self.extra):
            path = directory / self.instance
            path.write_bytes(b"other")
            with self.assertRaises(ValueError):
                guard._files()
            path.unlink()
            override = directory / (self.instance + ".d")
            override.mkdir()
            with self.assertRaises(ValueError):
                guard._files()
            override.rmdir()
            for kind in ("wants", "requires", "upholds"):
                edges = directory / ("other.target." + kind)
                edges.mkdir()
                edge = edges / self.instance
                edge.symlink_to(guard.DIRECTORY / guard.TEMPLATE)
                with self.assertRaises(ValueError):
                    guard._files()
                edge.unlink()
        self.assertEqual(guard._files(), self.before)

    def test_extra_overrides_drift_and_non_private_metadata(self):
        other = guard.DROP.parent / "later.conf"
        other.touch()
        with self.assertRaises(ValueError):
            guard._files()
        other.unlink()
        guard.HELPER.chmod(0o775)
        with self.assertRaises(ValueError):
            guard._files()
        guard.HELPER.chmod(0o755)
        guard.DROP.write_bytes(b"[Unit]\n")
        with self.assertRaises(ValueError):
            guard._files()
        guard.DROP.write_bytes(guard.BLOCK)
        self.assertNotEqual(guard._files(), self.before)
        guard.RULE.unlink()
        guard.RULE.symlink_to(guard.HELPER)
        with self.assertRaises(ValueError):
            guard._files()


class LockReadback(unittest.TestCase):
    def setUp(self):
        self.os = self.enterContext(patch.object(guard, "os"))
        for fn in ("getuid", "geteuid", "getgid", "getegid"):
            getattr(self.os, fn).return_value = 0
        self.os.listxattr.return_value = []
        self.info = self.os.fstat.return_value
        self.info.st_uid, self.info.st_gid = 0, guard.LEGACY_GROUP
        self.info.st_mode, self.info.st_nlink, self.info.st_size = 0o100600, 1, 0
        for key in ("protected_directory", "enrolled_group", "kernel_lock", "inode_flags",
                    "Manager", "_manager", "_files"):
            setattr(self, key, self.enterContext(patch.object(guard, key)))
        self.enrolled_group.return_value = guard.LEGACY_GROUP
        self.kernel_lock.return_value = (9, "stable")
        self.inode_flags.return_value = guard.EXTENTS | guard.IMMUTABLE
        self._files.return_value = ("fixed",)

    def test_both_observations_must_agree(self):
        self.assertEqual(guard.suspended(), ("fixed",))
        self.assertEqual(self.Manager.return_value.settled.call_count, 2)
        for target, change in [(self.kernel_lock, (10, "stable")), (self.kernel_lock, (9, "other")),
                               (self.inode_flags, guard.EXTENTS), (self._files, ("changed",))]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                target.side_effect = [target.return_value, change]
                guard.suspended()
            target.side_effect = None

    def test_root_owned_empty_lock_and_exact_flags_are_required(self):
        for key, bad in [("st_size", 1), ("st_uid", 10), ("st_gid", 0),
                         ("st_nlink", 2), ("st_mode", 0o100644)]:
            with patch.object(self.info, key, bad), self.assertRaises(ValueError):
                guard.suspended()
        for flags in (0, guard.EXTENTS, guard.IMMUTABLE, guard.EXTENTS | 32, guard.EXTENTS | guard.IMMUTABLE | 1):
            self.inode_flags.return_value = flags
            with self.assertRaises(ValueError):
                guard.suspended()
        self._manager.assert_not_called()


class Readback(unittest.TestCase):
    def setUp(self):
        self.paths = " ".join("/" + path for path in guard.UNIT_ROOTS) + "\n"
        self.row = dict(Id=guard.PROBE, Names=guard.PROBE, Type="oneshot", LoadState="loaded",
                        ActiveState="inactive", SubState="dead", UnitFileState="static",
                        FragmentPath=str(guard.DIRECTORY / guard.TEMPLATE), DropInPaths=str(guard.DROP),
                        Transient="no", RefuseManualStart="yes", NeedDaemonReload="no", ExecStart=guard.INERT,
                        MainPID="0", ControlPID="0", Job="", **dict.fromkeys(guard.REVERSE, ""))

    def verify(self, *, paths=None, extra="", **updates):
        body = "".join(k + "=" + v + "\n" for k, v in dict(self.row, **updates).items())
        with patch.object(guard, "_show", side_effect=[paths or self.paths, body + extra]):
            guard._manager()

    def test_exact_idle_template_and_manager_search_path(self):
        self.verify()
        for key in self.row:
            with self.subTest(field=key), self.assertRaises(ValueError):
                self.verify(**{key: self.row[key] + "1"})
        for extra in ("Job=\n", "\n", "ExecStartPost=/other\n", "FutureProperty=\n"):
            with self.assertRaises(ValueError):
                self.verify(extra=extra)
        with self.assertRaises(ValueError):
            self.verify(paths="/tmp " + self.paths)

    def test_no_partial_or_failed_answer(self):
        with patch.object(guard.subprocess, "run") as run:
            for code, out, err in [(1, b"x", b""), (0, b"", b""), (0, b"x", b"error"), (0, b"x"*8193, b"")]:
                run.return_value = guard.subprocess.CompletedProcess([], code, out, err)
                with self.assertRaises(ValueError):
                    guard._manager()


if __name__ == "__main__":
    unittest.main()
