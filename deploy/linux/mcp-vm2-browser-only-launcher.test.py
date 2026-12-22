"""Wrapper filesystem/FD contract tests only; no real unit, credential, or Gateway."""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

FILE = Path(__file__).with_name("mcp-vm2-browser-only-launcher.py")
SPEC = importlib.util.spec_from_file_location("wrapper", FILE)
wrap = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(wrap)


class WrapperTest(unittest.TestCase):
    def test_shared_gate_is_required_before_current_and_through_cleanup(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            lock = base / "maintenance.lock"
            select = Mock(return_value=base / "selected")
            spawn = Mock(return_value=Mock())
            reap = Mock()
            def installer_denied(*_):
                with lock.open("rb") as competing:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(competing.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            select.side_effect = lambda *_: installer_denied() or base / "selected"
            reap.side_effect = installer_denied
            with patch.object(wrap, "SYSTEM_OWNER", os.getuid()), patch.multiple(
                wrap, trusted=Mock(), select_release=select, start_gateway=spawn, reap_and_prove=reap,
            ):
                with self.assertRaises(wrap.Refused):
                    wrap.execute(base, os.getegid(), "unused", lambda: False)
                select.assert_not_called()
                lock.touch(mode=0o440)
                lock.chmod(0o440)
                with lock.open("rb") as installer:
                    fcntl.flock(installer.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    with self.assertRaises(wrap.Refused):
                        wrap.execute(base, os.getegid(), "unused", lambda: False)
                select.assert_not_called()
                wrap.execute(base, os.getegid(), "unused", lambda: False)
                select.assert_called_once()
                spawn.assert_called_once()
                reap.assert_called_once()
                with lock.open("rb") as installer:
                    fcntl.flock(installer.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_release_resolves_only_canonical_immutable_inventory(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            source = "a" * 40
            name = "release-" + source + "-" + "b" * 64
            release = base / "releases" / name
            entry = release / wrap.ENTRY
            entry.parent.mkdir(parents=True)
            entry.write_bytes(b"not executed")
            entry.chmod(0o444)
            inventory = release / wrap.INVENTORY
            inventory.write_text(json.dumps({
                "schemaVersion": 4, "kind": "browser-only-worker-ci-fixture",
                "vm2Runtime": "off-only-no-authority", "sourceCommit": source,
                "files": {wrap.ENTRY: hashlib.sha256(entry.read_bytes()).hexdigest()},
            }))
            inventory.chmod(0o444)
            current = base / "current"
            current.symlink_to("releases/" + name)
            def fixture_tree(path, **options):
                # /tmp is intentionally not a production trust ancestor.
                if path == base / "releases" or path == release:
                    return path.lstat()
                info = path.lstat()
                wrap.need(info.st_uid == os.getuid() and stat.S_ISREG(info.st_mode))
                if options.get("sealed"):
                    wrap.need(stat.S_IMODE(info.st_mode) == 0o444)
                return info
            with patch.object(wrap, "SYSTEM_OWNER", os.getuid()), patch.object(wrap, "trusted", fixture_tree):
                self.assertEqual(wrap.select_release(base), release)
                entry.chmod(0o644)
                with self.assertRaises(wrap.Refused):
                    wrap.select_release(base)
                entry.chmod(0o444)
                current.unlink()
                current.symlink_to(release)
                with self.assertRaises(wrap.Refused):
                    wrap.select_release(base)

    def test_fd_three_is_the_inherited_locked_description(self):
        with tempfile.TemporaryDirectory() as temporary:
            lock = Path(temporary) / "maintenance.lock"
            lock.touch(mode=0o440)
            lock.chmod(0o440)  # executor umask may remove the group's read bit
            local = """
import fcntl, importlib.util, os, pathlib, subprocess, sys
spec = importlib.util.spec_from_file_location("wrapper", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.SYSTEM_OWNER = os.getuid()
module.trusted = lambda *a, **kw: None
with module.maintenance(pathlib.Path(sys.argv[2]).parent, os.getegid()) as fd:
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-c",
         "import os; t=open('/proc/self/fdinfo/3').read(); assert 'FLOCK' in t and 'READ' in t; assert os.fstat(3).st_nlink==1"],
        pass_fds=(fd,), check=True,
    )
"""
            subprocess.run([sys.executable, "-I", "-B", "-c", local,
                str(FILE), str(lock)], check=True)

    def test_scope_unknown_retains_lease_without_term_or_restart_until_proof(self):
        gateway = Mock()
        gateway.poll.return_value = 1
        gateway.returncode = 1
        check = Mock(side_effect=[False, False, True])
        sleep = Mock()
        with patch.multiple(wrap, prove_quiescent=check, pause=sleep, blocked=Mock()):
            self.assertEqual(wrap.reap_and_prove(gateway, Path("/verified/release"), "not-used", Mock()), 1)
        self.assertEqual(check.call_count, 3)
        self.assertEqual(sleep.call_count, 2)
        gateway.terminate.assert_not_called()
        gateway.kill.assert_not_called()

    def test_shutdown_signals_only_exact_child_once_not_a_unit_or_group(self):
        gateway = Mock(pid=12345, returncode=0)
        gateway.poll.side_effect = [None, None, None, 0]
        with patch.object(wrap.os, "pidfd_open", return_value=77) as pidfd, patch.object(
            wrap.signal, "pidfd_send_signal"
        ) as send, patch.object(wrap.os, "close") as close, patch.object(
            wrap.time, "sleep"
        ), patch.object(wrap, "prove_quiescent", return_value=True):
            self.assertEqual(wrap.reap_and_prove(gateway, Path("/verified/release"), "unused", lambda: True), 0)
        pidfd.assert_called_once_with(12345)
        send.assert_called_once_with(77, wrap.signal.SIGTERM)
        close.assert_called_once_with(77)
        gateway.kill.assert_not_called()
        gateway.terminate.assert_not_called()

    def test_live_env_passes_only_exact_systemd_credentials_directory(self):
        fixed = "/run/credentials/mcp-vm2-browser-only.service"
        with patch.object(wrap.os, "get_inheritable", return_value=False), patch.object(
            wrap.subprocess, "Popen"
        ) as child:
            for proc_env in ({}, {"CREDENTIALS_DIRECTORY": "/tmp/wrong"}, {"CREDENTIALS_DIRECTORY": fixed + "/"}):
                with self.subTest(proc_env=proc_env), patch.dict(wrap.os.environ, proc_env, clear=True):
                    with self.assertRaises(wrap.Refused):
                        wrap.start_gateway(Path("/verified/release"), 3)
                child.assert_not_called()
            with patch.dict(wrap.os.environ, {
                "CREDENTIALS_DIRECTORY": fixed, "UNRELATED_VALUE": "must_not_pass", "NODE_OPTIONS": "--not-allowed"
            }, clear=True):
                wrap.start_gateway(Path("/verified/release"), 3)
        child.assert_called_once()
        self.assertEqual(child.call_args.kwargs["env"], {**wrap.SAFE, "CREDENTIALS_DIRECTORY": fixed})
        self.assertEqual(child.call_args.kwargs["pass_fds"], (3,))

    def test_live_desktop_input_requires_exact_opt_in(self):
        fixed = "/run/credentials/mcp-vm2-browser-only.service"
        flag = "MCP_VM2_DESKTOP_INPUT_ENABLED"
        for supplied in (None, "false", "True", "1", "true ", "true"):
            with self.subTest(supplied=supplied):
                env = {"CREDENTIALS_DIRECTORY": fixed, "NODE_OPTIONS": "--not-allowed"}
                if supplied is not None:
                    env[flag] = supplied
                with patch.dict(wrap.os.environ, env, clear=True), patch.object(
                    wrap.os, "get_inheritable", return_value=False
                ), patch.object(wrap.subprocess, "Popen") as child:
                    wrap.start_gateway(Path("/verified/release"), 3)
                expected = {**wrap.SAFE, "CREDENTIALS_DIRECTORY": fixed}
                if supplied == "true":
                    expected[flag] = "true"
                self.assertEqual(child.call_args.kwargs["env"], expected)

    def test_off_proof_does_not_inherit_credential_directory(self):
        with patch.dict(wrap.os.environ, {
            "CREDENTIALS_DIRECTORY": "/run/credentials/mcp-vm2-browser-only.service",
            "MCP_VM2_DESKTOP_INPUT_ENABLED": "true",
        },
                        clear=True), patch.object(wrap, "only_wrapper", return_value=True), patch.object(
            wrap.subprocess, "run", return_value=Mock(returncode=0, stdout=b"VM2_BROWSER_ONLY_VERIFIED_OFF\n")
        ) as proof:
            self.assertTrue(wrap.prove_quiescent(Path("/verified/release"), "owner-test"))
        self.assertEqual(proof.call_args.kwargs["env"], {**wrap.SAFE, "MCP_VM2_OWNER_SCOPE": "owner-test"})

    def test_template_is_inert_until_separately_provisioned_no_automatic_rearm(self):
        template = FILE.with_name("mcp-vm2-browser-only.service.in").read_text()
        for needed in [
            "User=mcp-vm2-browser-only", "Group=mcp-vm2-browser-only",
            "/usr/bin/python3 -I -B /opt/mcp-vm2-browser-only/bootstrap/mcp-vm2-browser-only-launcher.py",
            "KillMode=process", "Restart=no", "SendSIGKILL=no", "TimeoutStopSec=infinity",
            "RuntimeDirectoryMode=0700", "LoadCredential=vm2-enrollment:",
            "LoadCredential=vm2-ed25519-pkcs8:", "LoadCredential=vm2-ingress-token:",
        ]:
            self.assertIn(needed, template)
        self.assertNotIn("[Install]", template)
        self.assertNotIn("/current/", "\n".join(line for line in template.splitlines() if not line.startswith("#")))


if __name__ == "__main__":
    unittest.main()
