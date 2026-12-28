"""Synthetic identities and disposable trees. Never change local login or service accounts."""
from pathlib import Path
import os
import stat
import struct
import sys
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import vm1_identities as roles
import vm1_role_checks as checks
import vm1_layout_test as fixture


class IdentityPolicy(unittest.TestCase):
    def test_acl_unknown_format_and_numbers(self):
        sample = lambda tag, uid: struct.pack("<IHHI", 2, tag, 4, uid)
        checks._acl(sample(2, 123))
        for raw in (b"bad", sample(8, 874), sample(2, 870), sample(99, 1), sample(1, 0)[:-1]):
            with self.assertRaises(ValueError):
                checks._acl(raw)

    def test_foreign_authority_or_uid_never_reused(self):
        for name in ("getpwnam", "getpwuid", "getgrnam", "getgrgid"):
            with patch.object(checks.pwd, "getpwnam", side_effect=KeyError), \
                    patch.object(checks.pwd, "getpwuid", side_effect=KeyError), \
                    patch.object(checks.grp, "getgrnam", side_effect=KeyError), \
                    patch.object(checks.grp, "getgrgid", side_effect=KeyError):
                getattr(checks.pwd if name.startswith("getpw") else checks.grp, name).side_effect = None
                with self.assertRaises(ValueError):
                    checks.names(False)

    def test_sudo_exit_code_alone_cannot_prove_denial(self):
        def sample(args):
            if args[0] == "/usr/bin/passwd":
                return args[-1] + " L"
            return f"User {args[-1]} is not allowed to run sudo on {checks.socket.gethostname()}.\n"
        with patch.object(checks, "_status", side_effect=sample):
            checks.locked()
        for wrong in ("", "denied", "L", "ALL"):
            def replace(args):
                return wrong if args[0] == "/usr/bin/sudo" else sample(args)
            with patch.object(checks, "_status", side_effect=replace), self.assertRaises(ValueError):
                checks.locked()

    def test_selected_numeric_ownership_or_default_acl_is_rejected(self):
        for uid, gid in [(0, 870), (874, 1)]:
            row = os.stat_result((stat.S_IFREG, 1, 1, 1, uid, gid, 0, 0, 0, 0))
            with self.assertRaises(ValueError):
                checks._ownership("unopened", row)
        row = os.stat_result((stat.S_IFDIR, 1, 1, 1, 1, 1, 0, 0, 0, 0))
        acl = struct.pack("<IHHI", 2, 2, 4, 873)
        with patch.object(os, "getxattr", side_effect=[acl[:4], acl]), self.assertRaises(ValueError):
            checks._ownership("unopened", row)


class RoleTests(unittest.TestCase):
    def setUp(self):
        self.assertNotEqual(os.geteuid(), 0)
        fixture_case = fixture.Layout()
        self.addCleanup(fixture_case.doCleanups)
        fixture_case.setUp()
        layout = fixture_case.p
        self.layout = layout
        self.root = layout.tx.root
        self.etc, self.runroot = self.root / "etc", self.root / "run"
        self.runroot.mkdir(mode=0o755, exist_ok=True)
        self.etc.chmod(0o755)
        self.runroot.chmod(0o755)
        self.userdb = self.etc / "userdb"
        self.scratch = self.runroot / "mcp-vm1-private-stage"
        self.lock = self.etc / ".pwd.lock"
        self.lock.touch(mode=0o600)
        self.enterContext(patch.object(checks, "platform", return_value="fixture"))
        self.names = self.enterContext(patch.object(checks, "names"))
        self.enterContext(patch.object(checks, "idle"))
        self.find = self.enterContext(patch.object(checks, "inventory"))
        self.enterContext(patch.object(roles, "STAGE_OWNER", (os.geteuid(),os.getegid())))
        self.policy = self.enterContext(patch.object(checks, "locked"))
        self.assertEqual(layout.run("prepare", layout.run("inspect")[1])[0], "prepared_inactive")
        self.old = layout._observe()
        self.tx = roles._Accounts(layout)

    def prepare(self):
        status, plan = self.tx.run("inspect")
        self.assertEqual(status, "absent")
        self.assertFalse(self.userdb.exists())
        result, receipt = self.tx.run("prepare", plan)
        self.assertEqual(result, "roles_inactive")
        self.assertNotEqual(receipt, plan)
        self.assertEqual(self.tx.run("inspect"), ("present", None))
        self.assertEqual(self.old, self.layout._observe())
        return plan, receipt

    def test_exact_account_set_and_private_scratch_then_safe_withdrawal(self):
        plan, receipt = self.prepare()
        self.assertEqual(len(list(self.userdb.iterdir())), 20)
        for name, uid in checks.ROLES:
            for ext in (".user", ".group"):
                row = self.userdb / (name + ext)
                self.assertEqual(stat.S_IMODE(row.lstat().st_mode), 0o644)
                self.assertEqual(os.readlink(self.userdb / (str(uid)+ext)), row.name)
                if ext == ".user":
                    self.assertIn(b'"locked":true', row.read_bytes())
                    self.assertIn(b'"/usr/sbin/nologin"', row.read_bytes())
        self.assertEqual(stat.S_IMODE(self.scratch.lstat().st_mode), 0o700)
        self.assertFalse(list(self.scratch.iterdir()))
        self.policy.assert_called()
        self.find.assert_called()
        for action, token in (("prepare",plan), ("withdraw",plan), ("withdraw","a"*64)):
            with self.assertRaises(ValueError):
                self.tx.run(action,token)
        self.assertEqual(self.tx.run("withdraw",receipt), ("roles_withdrawn",None))
        self.assertFalse(self.userdb.exists() or self.scratch.exists())
        self.assertTrue(self.lock.exists())
        self.assertEqual(self.old,self.layout._observe())

    def test_existing_directory_and_dangling_alias_are_never_adopted(self):
        _, plan = self.tx.run("inspect")
        for path in (self.scratch, self.userdb, self.tx.staging):
            path.mkdir()
            with self.assertRaises(ValueError):
                self.tx.run("prepare", plan)
            self.assertTrue(path.is_dir())
            path.rmdir()
            path.symlink_to("missing")
            with self.assertRaises((ValueError, OSError)):
                self.tx.run("inspect")
            self.assertTrue(path.is_symlink())
            path.unlink()

    def test_lost_publish_response_never_becomes_a_replay_or_deletion_ticket(self):
        _, plan = self.tx.run("inspect")
        publish = roles.publish_directory
        def lost(source, target):
            publish(source, target)
            raise OSError("completion unavailable")
        with patch.object(roles, "publish_directory", side_effect=lost), self.assertRaises(OSError):
            self.tx.run("prepare", plan)
        self.assertTrue(self.userdb.is_dir())
        self.assertFalse(self.scratch.exists())
        for action, token in (("inspect", None), ("prepare", plan), ("withdraw", plan)):
            with self.assertRaises((OSError, ValueError)):
                self.tx.run(action, token)
            self.assertEqual(len(list(self.userdb.iterdir())),20)

    def test_duplicate_path_during_publication_is_not_overwritten_or_removed(self):
        _, plan = self.tx.run("inspect")
        publish = roles.publish_directory
        def race(source, target):
            target.mkdir()
            (target / "reserved").write_bytes(b"unrelated")
            publish(source, target)
        with patch.object(roles, "publish_directory", side_effect=race), self.assertRaises(FileExistsError):
            self.tx.run("prepare", plan)
        self.assertEqual((self.userdb / "reserved").read_bytes(), b"unrelated")
        self.assertTrue(self.tx.staging.is_dir())
        self.assertFalse(self.scratch.exists())
        with self.assertRaises(ValueError):
            self.tx.run("inspect")

    def test_withdrawal_cannot_roll_back_beyond_the_inactive_role_step(self):
        plan, receipt = self.prepare()
        proof = self.layout.program.read_bytes()
        self.assertEqual(self.tx.run("withdraw", receipt), ("roles_withdrawn",None))
        with self.assertRaises(ValueError):
            self.tx.run("prepare", plan)
        self.assertEqual(self.layout.program.read_bytes(),proof)
        self.assertEqual(self.layout._observe(),self.old)

    def test_collision_or_live_identity_stops_before_publication(self):
        for guard in (self.find,self.names):
            _,plan = self.tx.run("inspect")
            guard.side_effect = ValueError
            with self.assertRaises(ValueError):
                self.tx.run("prepare", plan)
            self.assertFalse(self.scratch.exists() or self.userdb.exists() or self.tx.staging.exists())
            guard.side_effect = None

    def test_discarded_account_lock_stops_before_creating_a_name(self):
        _, plan = self.tx.run("inspect")
        # Closing even an unrelated descriptor to this inode drops all
        # traditional POSIX locks held by the process on it.
        def close_alias(*args):
            os.close(os.open(self.lock, os.O_RDONLY))
        self.find.side_effect = close_alias
        with self.assertRaises(ValueError):
            self.tx.run("prepare", plan)
        self.assertFalse(self.userdb.exists() or self.scratch.exists() or self.tx.staging.exists())

    def test_changed_account_or_used_scratch_blocks_withdrawal(self):
        _,receipt = self.prepare()
        item = self.scratch / "evidence"
        item.write_bytes(b"keep")
        with self.assertRaises(ValueError):
            self.tx.run("withdraw",receipt)
        self.assertEqual(item.read_bytes(),b"keep")
        item.unlink()
        with self.assertRaises(ValueError):
            self.tx.run("withdraw",receipt)
        group = self.userdb / (checks.ROLES[0][0]+".group")
        group.write_bytes(b"keep")
        with self.assertRaises(ValueError):
            self.tx.run("inspect")
        self.assertEqual(group.read_bytes(),b"keep")

    def test_denied_readback_retires_only_our_pristine_new_tree(self):
        _,plan = self.tx.run("inspect")
        self.policy.side_effect = ValueError
        with self.assertRaises(ValueError):
            self.tx.run("prepare",plan)
        self.assertFalse(self.userdb.exists() or self.scratch.exists() or self.tx.staging.exists())
        self.assertEqual(self.old,self.layout._observe())


if __name__ == "__main__":
    unittest.main()
