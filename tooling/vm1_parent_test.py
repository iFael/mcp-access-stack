"""No listeners, grants, services or identities are installed by these tests."""
from pathlib import Path
import socket
import stat
import sys
from types import SimpleNamespace as NS
import unittest
from unittest.mock import Mock, patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from vm1_host import LinuxHost
from vm1_membership import continuity
from vm1_membership_test import Window
from vm1_parent import accounts, endpoint_stamp, independent_host
from vm1_provision import LEGACY_RELEASE
from vm1_readback import Readback
from vm1_supervisor import PrivateEndpoint


class ParentTests(unittest.TestCase):
    def setUp(self):
        self.w = w = Window()
        self.listener = Mock()
        self.endpoint = PrivateEndpoint(self.listener, Path("/run/private/control"), 45007, 45008)
        self.back = Readback(Mock(), Mock())
        self.maintenance = Mock()
        self.host = h = independent_host(w.authority, self.endpoint, w.roles, w.stage, w.sources, self.back,
                                        maintenance=self.maintenance)
        self.observer = h.observer
        self.api = ("443", "a"*32)
        self.channel = ("444", "b"*32)
        self.previous, self.target = LEGACY_RELEASE[0], w.binding["sourceCommitSha"]
        h.boot_id = lambda: w.boot
        h._request = ("prepare",)
        self.c = h._bound = NS(host=h, lease=lambda args: True, binding=w.binding, intent={"scope": "unit"},
                               previous=self.previous, target=self.target, pointer=lambda: self.previous)
        self.rows = (("active", False, False, *self.api), ("active", False, False, *self.channel))
        h._units = NS(_pair=lambda **_: self.rows, scope=(w.binding["operationId"], w.binding["planSha256"], w.boot))
        for fn in ("accounts", "endpoint_stamp", "protected_directory", "plain_access"):
            p = patch("vm1_parent." + fn)
            setattr(self, fn.split(".")[-1], p.start())
            self.addCleanup(p.stop)
        self.endpoint_stamp.return_value = (11, 12)

    def test_observer_is_linked_to_its_own_parent(self):
        h = self.host
        self.assertIsInstance(h, LinuxHost)
        self.assertTrue(self.observer.isolated(h.authority.owner, h.roles))
        self.assertEqual(h.effective_controls(), self.w.controls)
        self.maintenance.check_legacy.assert_called_once_with()
        member = self.observer.membership
        self.maintenance.check.assert_called_with(h.lock_root, pin=continuity(member.row, member.lease))
        h.observer = object()
        with self.assertRaises(ValueError):
            self.observer.effective_controls()

    def test_lock_recheck_must_not_return_expired_writer_controls(self):
        def delay(*_, **kw):
            self.w.now += 5000
        self.maintenance.check.side_effect = delay
        with self.assertRaises(ValueError):
            self.observer.effective_controls()

    def test_no_synthetic_readback_or_default_authority(self):
        w = self.w
        for sources, back in [(None, self.back), (w.sources, Mock(spec=Readback))]:
            with self.assertRaises(ValueError):
                independent_host(w.authority, self.endpoint, w.roles, w.stage, sources, back, maintenance=self.maintenance)

    def test_inflight_private_socket_or_role_drift(self):
        h = self.host
        self.observer.isolated(self.w.owner, h.roles)
        for owner, roles in (("another", h.roles), (self.w.owner, dict(h.roles, controller_uid=44000))):
            with self.assertRaises(ValueError):
                self.observer.isolated(owner, roles)
        self.endpoint_stamp.return_value = (11, 13)
        with self.assertRaises(ValueError):
            self.observer.isolated(self.w.owner, h.roles)

    def test_no_pending_job_or_unscoped_control_read(self):
        self.maintenance.check_legacy.side_effect = ValueError
        with self.assertRaises(ValueError):
            self.host.effective_controls()
        self.maintenance.check_legacy.side_effect = None
        for request in (None, ("activate", "wrong", "wrong"), ("prepare", "extra")):
            self.host._request = request
            with self.assertRaises(ValueError):
                self.host.effective_controls()

    def test_rollback_pins_both_predecessor_and_exclusion(self):
        self.assertTrue(self.observer.rollback_compatible(self.previous))
        with self.assertRaises(ValueError):
            self.observer.rollback_compatible(self.target)
        self.w.controls["otherWriters"] = "unknown"
        with self.assertRaises(ValueError):
            self.observer.rollback_compatible(self.previous)

    def test_previous_and_new_reader_and_initially_stopped_channel(self):
        with patch.object(self.back, "serving", side_effect=lambda api, channel, current: current()) as serve:
            self.assertTrue(self.observer.healthy(self.previous))
            self.assertEqual(serve.call_args.args[:2], (self.api, self.channel))
            self.c.pointer = lambda: self.target
            self.assertTrue(self.observer.serving(self.target, self.api[1], self.channel[1]))
            with self.assertRaises(ValueError):
                self.observer.healthy(self.target)
            self.rows = (self.rows[0], ("inactive", True, True, "0", ""))
            self.assertTrue(self.observer.serving(self.target, self.api[1], ""))
            self.assertEqual(serve.call_args.args[:2], (self.api, None))

    def test_wrong_source_or_invocation_cannot_read(self):
        with patch.object(self.back, "serving") as serve:
            for args in ((self.target, self.api[1], self.channel[1]), (self.previous, "a", self.channel[1]),
                         (self.previous, self.api[1], ""), (self.previous, None, None)):
                with self.subTest(args=args), self.assertRaises(ValueError):
                    self.observer.serving(*args)
            serve.assert_not_called()

    def test_read_must_recheck_lease_pointer_boot_membership_and_invocations(self):
        for drift in (lambda: setattr(self.c, "lease", lambda args: False),
                      lambda: setattr(self.c, "pointer", lambda: self.target),
                      lambda: setattr(self.w, "boot", "e"*32), lambda: self.w.admin.update(status="revoked"),
                      lambda: setattr(self, "rows", (self.rows[0], ("active", False, False, "792", "f"*32)))):
            def forget(*args):
                drift()
                return True
            with self.subTest(drift=drift), patch.object(self.back, "serving", side_effect=forget) as read:
                with self.assertRaises(ValueError):
                    self.observer.healthy(self.previous)
                read.assert_called_once()
                self.w.boot = self.host._units.scope[2]
                self.c.lease = lambda args: True
                self.c.pointer = lambda: self.previous
                self.w.admin["status"] = "active"

    def test_readback_must_return_exact_success(self):
        with patch.object(self.back, "serving", return_value=1), self.assertRaises(ValueError):
            self.observer.healthy(self.previous)

    def test_unhealthy_target_proves_ownership_without_sending_credentials(self):
        self.c.pointer = lambda: self.target
        with patch("vm1_parent.online_files", return_value=[1]), \
                patch("vm1_parent.active_reader", return_value=self.api) as owner:
            self.assertTrue(self.observer.owns_reader(self.target, self.api[1], self.channel[1]))
            owner.return_value = ("9", self.api[1])
            with self.assertRaises(ValueError):
                self.observer.owns_reader(self.target, self.api[1], self.channel[1])
        self.back._supply.assert_not_called()
        self.back._list_runs.assert_not_called()

    def test_health_sender_requires_the_current_target_and_handover(self):
        peer = object()
        with patch.object(self.back, "send_health") as send:
            with self.assertRaises(ValueError):
                self.observer.send_health(peer, "b"*64)
            self.c.pointer = lambda: self.target
            with self.assertRaises(ValueError):
                self.observer.send_health(peer, "b"*64)
            self.host._handover = NS(c=self.c)
            self.observer.send_health(peer, "b"*64)
            send.assert_called_once_with(peer, "b"*64)

    def test_role_lookup_checks_supplementary_groups_and_privileged_membership(self):
        w = self.w
        ids = {45001: 45001, 45002: 45003, 45005: 45005, 45006: 45009, 45008: 45007}
        users = {k: NS(pw_uid=k, pw_gid=g, pw_name=str(k)) for k, g in ids.items()}
        with patch("vm1_parent.pwd.getpwuid", side_effect=users.__getitem__), \
                patch("vm1_parent.os.getgrouplist", side_effect=lambda n, g: [g]) as groups, \
                patch("vm1_parent.enrolled_group", return_value=986):
            accounts(w.roles)
            for who, extra in ((45002, 45007), (45008, 986), (45001, 45009), (45005, 0), (45006, 1)):
                groups.side_effect = lambda n, g: [g, extra] if n == str(who) else [g]
                with self.subTest(who=who), self.assertRaises(ValueError):
                    accounts(w.roles)

    def test_listener_cannot_be_inheritable_unbounded_or_replaced(self):
        listener = self.listener
        listener.family = socket.AF_UNIX
        listener.getsockopt.side_effect = lambda _, key: {socket.SO_TYPE: socket.SOCK_SEQPACKET,
                                                          socket.SO_ACCEPTCONN: 1,
                                                          socket.SO_PASSCRED: 1}[key]
        listener.getsockname.return_value = str(self.endpoint.path)
        listener.gettimeout.return_value = 20
        listener.get_inheritable.return_value = False
        info = NS(st_uid=0, st_gid=45007, st_mode=stat.S_IFSOCK|0o660, st_nlink=1,
                  st_dev=22, st_ino=23, st_size=0, st_ctime_ns=18, st_mtime_ns=19)
        with patch.object(Path, "lstat", return_value=info):
            self.assertTrue(endpoint_stamp(self.endpoint))
            for fn, bad in (("gettimeout", None), ("get_inheritable", True), ("getsockname", "/tmp/other")):
                with patch.object(listener, fn, return_value=bad), self.assertRaises(ValueError):
                    endpoint_stamp(self.endpoint)
            prior = listener.getsockopt.side_effect
            listener.getsockopt.side_effect = lambda level, key: 0 if key == socket.SO_PASSCRED else prior(level, key)
            with self.assertRaises(ValueError):
                endpoint_stamp(self.endpoint)
            with self.assertRaises(ValueError):
                self.endpoint.receive(Mock())
            listener.accept.assert_not_called()
            listener.getsockopt.side_effect = prior
            info.st_mode |= 0o004
            with self.assertRaises(ValueError):
                endpoint_stamp(self.endpoint)


if __name__ == "__main__":
    unittest.main()
