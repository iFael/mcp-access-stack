"""Run as an unprivileged user. All mutable state belongs to each disposable case."""
from contextlib import closing
import importlib.util
import os
from pathlib import Path
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import maintenance_with_sealed_slot as sealed
import vm1_package as sealed_package
from sealed_admin_policy import ControllerPolicy
from sealed_admin_transport import serve_bound_request, serve_request
from vm1_authority import compact, digest
from vm1_coordinator import prepare, reconcile
from vm1_coordinator_admission import report
from vm1_coordinator_admission_test import FIXTURE
from vm1_fixture import API, CHANNEL, NEW, NOW, OLD, REPO, Crash, Host, Packet, pack
from vm1_fixture import migrated, startup_blueprint
from vm1_ledger import check_v5

spec = importlib.util.spec_from_file_location("published", REPO / "tooling/oracle-runtime-maintenance.py")
published = importlib.util.module_from_spec(spec)
spec.loader.exec_module(published)


class Focal(unittest.TestCase):
    """The fifteen previously recorded predicates, reproducible as named cases."""
    def setUp(self):
        self.plan = dict(operationId=str(uuid4()), sourceCommitSha=NEW, expectedCurrentSha=OLD,
                         expiresAtUnixSeconds=NOW + 60, artifactSha256="f" * 64)
        self.raw = compact(self.plan)
        self.pin = digest(self.raw)
        self.packet = Packet(self)
        self.request = dict(action="verify_start", operationId=self.plan["operationId"], planSha256=self.pin)
        self.receipt = dict(operationId=self.plan["operationId"], planSha256=self.pin, phase="sealed_ready")
        self.authorized = True
        self.dispatch = Mock(side_effect=TimeoutError)
        self.claim = Mock(side_effect=self.commit)
        self.policy = ControllerPolicy(controller_uid=os.getuid(), load_receipt=lambda _: dict(self.receipt),
                                       assert_lease=lambda _: self.authorized, claim=self.claim, dispatch=self.dispatch)

    def commit(self, expected, action):
        if expected != self.receipt:
            return False
        self.receipt["phase"] = "start_claimed"
        return True

    def send(self, raw=None):
        return self.packet.send(raw or compact(self.request), self.policy.perform)

    def denied(self, raw=None):
        self.assertEqual(self.send(raw), "blocked")
        self.dispatch.assert_not_called()

    def test_wrong_kernel_uid(self):
        self.packet.uid += 1
        self.denied()

    def test_wrong_kernel_gid(self):
        self.packet.sender_gid += 1
        self.denied()

    def test_packet_credentials_required(self):
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with a, b:
            a.sendall(compact(self.request))
            self.assertEqual(serve_request(b, expected_uid=os.getuid(), expected_gid=os.getgid(),
                                           perform=self.policy.perform), "blocked")
        self.claim.assert_not_called()

    def test_attached_files_and_truncated_messages_refused(self):
        raw = compact(self.request)
        for attached in (False, True):
            a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            with a, b:
                b.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                before = set(os.listdir("/proc/self/fd"))
                rights = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", a.fileno()))]
                a.sendmsg([raw if attached else raw + b" " * 256], rights if attached else [])
                self.assertEqual(serve_request(b, expected_uid=os.getuid(), expected_gid=os.getgid(),
                                               perform=self.policy.perform), "blocked")
                self.assertEqual(set(os.listdir("/proc/self/fd")), before)
        self.claim.assert_not_called()

    def test_kernel_sender_must_agree_with_connection(self):
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with a, b:
            b.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            # A second controller process is not the process that connected.
            program = "import socket,sys; socket.socket(fileno=int(sys.argv[1])).sendall(sys.stdin.buffer.read())"
            subprocess.run([sys.executable, "-I", "-B", "-S", "-c", program, str(a.fileno())],
                           input=compact(self.request), pass_fds=(a.fileno(),), check=True, timeout=5)
            self.assertEqual(serve_request(b, expected_uid=os.getuid(), expected_gid=os.getgid(),
                                           perform=self.policy.perform), "blocked")
        self.claim.assert_not_called()

    def test_legacy_action(self):
        self.request["action"] = "submit"
        self.denied()

    def test_duplicate(self):
        self.denied(b'{"action":"verify_start",' + compact(self.request)[1:])

    def test_wrong_digest(self):
        self.request["planSha256"] = "a" * 64
        self.denied()

    def test_revocation(self):
        self.authorized = False
        self.denied()

    def test_no_dispatch_before_proof(self):
        self.receipt["phase"] = "reserved"
        self.denied()

    def test_lost_ack_once(self):
        self.assertEqual(self.send(), "outcome_unknown")
        self.dispatch.assert_called_once_with("start", "--", "mcp-v3-oracle-sealed-preparer.service")

    def test_replay(self):
        self.send()
        self.assertEqual(self.send(), "blocked")
        self.dispatch.assert_called_once()

    def exact(self, module):
        self.assertEqual(module.parse_approval(self.raw, self.pin, NOW), self.plan)
        with self.assertRaises(ValueError):
            module.parse_approval(self.raw + b"\n", self.pin, NOW)

    def expired(self, module):
        with self.assertRaises(ValueError):
            module.parse_approval(self.raw, self.pin, NOW + 60)

    def test_main_bytes(self):
        self.exact(published)

    def test_main_expiration(self):
        self.expired(published)

    def test_draft_bytes(self):
        self.exact(sealed)

    def test_draft_expiration(self):
        self.expired(sealed)

    def test_unbound_enrollment(self):
        self.assertEqual(sealed.enroll_plan(self.raw, self.pin), {"status": "blocked"})

    def test_unbound_coordinator(self):
        self.assertEqual(sealed.run_with_coordinator(self.plan, self.pin, None, None, None), {"status": "blocked"})

    def test_review_only(self):
        self.assertEqual(report(FIXTURE), dict(decision="review_required", blockers=[], activation_enabled=False))


class Integrated(unittest.TestCase):
    def setUp(self):
        self.h = self.new_host()

    def new_host(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        host = Host(Path(work.name))
        self.addCleanup(host.close)
        return host

    def recover(self):
        return reconcile(self.h, self.h.op, self.h.pin)

    def denied(self, host=None):
        h = host or self.h
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertFalse(h.events)
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def crash(self, point):
        def interrupt(event):
            if event == point:
                raise Crash
        self.h.hook = interrupt
        with self.assertRaises(Crash):
            prepare(self.h)
        self.h.hook = lambda _: None

    def test_prepared_without_activation_and_replay(self):
        h = self.h
        original = h.ledger.read_bytes()
        result = prepare(h)
        self.assertEqual((result["status"], result["phase"]), ("succeeded", "prepared"))
        self.assertEqual(result, h.receipt())
        self.assertEqual(result["pointerIntent"], sealed.pointer_intent(h.plan, h.pin))
        self.assertEqual(result["authority"]["approvalSha256"], digest(h.grant_path.read_bytes()))
        self.assertEqual(result["sealedAdminObservedInvocation"], result["sealedInvocationId"])
        self.assertEqual(result["sealedAdminPhase"], "sealed_stopped")
        self.assertEqual(result["ledgerSha256"], digest(original))
        self.assertEqual(h.ledger.read_bytes(), original)
        backup = h.state / "snapshots" / (h.op + ".sqlite")
        check_v5(backup)
        self.assertEqual(result["snapshotSha256"], digest(backup.read_bytes()))
        self.assertEqual(dict.fromkeys((API, CHANNEL), "inactive"), h.services)
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)
        self.assertFalse(list(h.slot.iterdir()))
        self.assertEqual(prepare(h), result)
        self.assertEqual(self.recover(), result)
        self.assertEqual(h.events, ["start", "stop", "stage", "pause-channel", "pause-api", "prepared"])

    def test_independent_authority(self):
        h = self.h
        for key, value in (("ownerId", "usr_" + str(uuid4())), ("repositoryId", "foreign"),
                           ("ledgerPath", "/other"), ("decisionId", h.op), ("operationId", str(uuid4())),
                           ("expectedCurrentSha", "9" * 40), ("sourceCommitSha", "8" * 40),
                           ("pinsSha256", "e" * 64), ("manifestSha256", "4" * 64)):
            with self.subTest(key=key):
                case = self.new_host()
                case.subject[key] = value
                case.issue()
                self.denied(case)
        h.issue("uc-worker-private-module-assets")
        self.denied()
        h.issue()
        h.grant_path.write_bytes(compact(dict(h.grant, kind="uc-worker-authority-v1")))
        self.denied()
        h.grant_path.unlink()
        self.denied()

    def test_identity_cannot_be_supplied_by_socket(self):
        h = self.h
        h.endpoint.actions = ["submit"]
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertFalse(h.events)
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with a, b:
            called = Mock()
            self.assertEqual(serve_bound_request(a, path=h.root / "s", expected_gid=os.getgid(),
                                                 expected_uid=os.getuid(), perform=called), "blocked")
            called.assert_not_called()

    def test_real_wrong_peer_prevents_dispatch(self):
        self.h.endpoint.uid += 1
        self.h.roles["controller_uid"] = self.h.endpoint.uid
        self.assertEqual(prepare(self.h)["status"], "outcome_unknown")
        self.assertFalse(self.h.events)

    def test_no_legacy_route(self):
        h = self.h
        request = h.request("submit")
        config = h.plan_file
        with patch.object(sealed, "read_maintenance_receipt", return_value=None), \
                patch.object(sealed, "CONFIG", config), patch.object(sealed, "trusted") as trust, \
                patch.object(sealed, "load_approval", return_value=h.plan), \
                patch.object(sealed, "maintenance_unit_state", return_value=("legacy", "inactive")), \
                patch.object(sealed, "unit_command") as call:
            trust.return_value.st_mode = 0o644
            trust.return_value.st_size = len(config.read_bytes())
            self.assertEqual(sealed.broker_request(request)["status"], "blocked")
            call.assert_not_called()
        policy = next((h.root / "pins").glob("*.rules"))
        policy.write_bytes(policy.read_bytes().replace(b"Result.NO", b"Result.YES", 1))
        self.denied()

    def test_authority_file_substitution(self):
        h = self.h
        data = h.decision_path.read_bytes()
        h.decision_path.write_bytes(data + b"\n")
        self.denied()
        h.decision_path.write_bytes(data)
        os.link(h.decision_path, h.root / "alias")
        self.denied()
        h.decision_path.unlink()
        h.decision_path.symlink_to(h.root / "alias")
        self.denied()

    def test_approval_freshness_and_bytes(self):
        h = self.h
        for k, v in (("issuedAt", (NOW + 1) * 1000), ("expiresAt", NOW * 1000),
                     ("expiresAt", True), ("ownerId", "usr_" + str(uuid4())), ("extra", None)):
            with self.subTest(key=k):
                h.grant_path.write_bytes(compact(dict(h.grant, **{k: v})))
                self.denied()
        h.approve()
        h.plan_file.write_bytes(h.plan_file.read_bytes().rstrip())
        self.denied()
        h.plan["expiresAtUnixSeconds"] = NOW + 1801
        h.approve()
        self.denied()

    def test_broken_package_even_with_matching_outer_hash(self):
        h = self.h
        h.candidate["node_modules/ws/package.json"] = b"12\n"
        h.archive.write_bytes(pack(h.candidate))
        h.plan["artifactSha256"] = digest(h.archive.read_bytes())
        h.approve()
        self.denied()

    def test_extra_archive_member(self):
        h = self.h
        h.candidate["../escape"] = b"1"
        h.archive.write_bytes(pack(h.candidate))
        h.plan["artifactSha256"] = digest(h.archive.read_bytes())
        h.approve()
        self.denied()
        self.assertFalse((h.root / "escape").exists())

    def test_digest_and_predecessor(self):
        h = self.h
        h.archive.write_bytes(h.archive.read_bytes() + b"\n")
        self.denied()
        h = self.new_host()
        h.current.unlink()
        h.current.symlink_to("releases/" + NEW)
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertFalse(h.events)

    def test_off_and_jobs_are_required(self):
        h = self.h
        for name in h.controls:
            with self.subTest(name=name):
                old = h.controls[name]
                h.controls[name] = True
                self.denied()
                h.controls[name] = old

    def test_two_supervisors_excluded(self):
        h = self.h
        observed = []
        def second(event):
            if event in ("start", "prepared"):
                observed.append(prepare(h)["status"])
        h.hook = second
        self.assertEqual(prepare(h)["status"], "succeeded")
        self.assertEqual(observed, ["busy", "busy"])

    def test_true_sqlite_writer_excluded_until_verification(self):
        h = self.h
        errors = []
        def writer(event):
            if event == "prepared":
                with closing(sqlite3.connect(h.ledger, timeout=0)) as other:
                    try:
                        other.execute("BEGIN IMMEDIATE")
                    except sqlite3.OperationalError as error:
                        errors.append(error.sqlite_errorcode)
        h.hook = writer
        self.assertEqual(prepare(h)["status"], "succeeded")
        self.assertEqual(errors, [sqlite3.SQLITE_BUSY])
        with closing(sqlite3.connect(h.ledger, timeout=0)) as other:
            other.execute("BEGIN IMMEDIATE")
            other.rollback()

    def test_existing_writer(self):
        h = self.h
        with closing(sqlite3.connect(h.ledger)) as other:
            other.execute("BEGIN IMMEDIATE")
            self.assertIn(prepare(h)["status"], ("blocked", "outcome_unknown"))
            self.assertNotIn("prepared", h.events)
            self.assertEqual(os.readlink(h.current), "releases/" + OLD)
            other.rollback()

    def test_plans_and_incomplete_private_receipts_block_but_other_terminal_history_survives(self):
        for kind in ("edge-code-only", "uc-worker-reservation", "other"):
            for status in ("planned", "failed", "succeeded"):
                with self.subTest(kind=kind, status=status):
                    h = self.new_host()
                    key = digest(b"plan")
                    with closing(sqlite3.connect(h.ledger)) as db:
                        db.execute("INSERT INTO workflow_blueprints VALUES(?,1,?,'{}','before')", (kind, key))
                        db.execute("INSERT INTO release_runs VALUES('r',?,1,?,'test',?,?,'one',?,'a','b',1)",
                                   (kind, key, OLD, status, key))
                        db.commit()
                    before = digest(h.ledger.read_bytes())
                    if status == "planned" or kind == "uc-worker-reservation":
                        self.denied(h)
                        h.close()
                        with self.assertRaises(ValueError):
                            check_v5(h.ledger)
                    else:
                        check_v5(h.ledger)
                        self.assertEqual(prepare(h)["status"], "succeeded")
                    self.assertEqual(digest(h.ledger.read_bytes()), before)

    @staticmethod
    def closed_worker(h, *, conflict=None, workflow=200, prior_id=None):
        # Valid persisted shape of the existing worker.confirmed_no_effect pair.
        blueprint = "uc-worker-reservation"
        definition = compact(dict(gates=[], historicalReference="update-control-deployment.md", id=blueprint,
                                  name="Administrative Worker reservation",
                                  stages=["build_release", "deployment", "homologation"], steps=[], version=1))
        key, receipt = digest(definition), digest(str(workflow).encode())
        run, decision, close_id = (str(uuid4()) for _ in range(3))
        if prior_id is not None:
            decision = prior_id
        actor = "usr_" + str(uuid4())
        times = ("2026-12-11T00:00:00.000Z", "2026-12-11T00:00:01.000Z")
        start = dict(decisionId=decision, digest=receipt, sourceSha=OLD, workflowRun=workflow)
        end = dict(decisionId=close_id, digest=digest(close_id.encode()), evidence="d"*64, receipt=receipt)
        if conflict == "receipt":
            end["receipt"] = "f"*64
        if conflict == "reused":
            end["decisionId"] = decision
        if conflict == "actor":
            actor = "unknown"
        if conflict == "source":
            start["sourceSha"] = NEW
        if conflict == "run":
            start["workflowRun"] = True
        if conflict == "extra":
            end["attempt"] = True
        if conflict == "evidence":
            end["evidence"] = None
        if conflict == "job-size":
            start["workflowRun"] = 2**53
        if conflict == "job-again":
            start["workflowRun"] = 200
        scope = compact([blueprint, sealed.REPOSITORY]).decode()
        with closing(sqlite3.connect(h.ledger)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("INSERT OR IGNORE INTO workflow_blueprints VALUES(?,1,?,?,'before')",
                       (blueprint, key, "{}" if conflict == "definition" else definition.decode()))
            db.execute("INSERT INTO release_runs VALUES(?,?,1,?,?,?,?,?,?,?,?,2)",
                       (run, blueprint, key, "uc-"+receipt, OLD, "succeeded" if conflict == "terminal" else "failed",
                        "uc-worker/"+run, receipt, *times))
            if conflict != "scope":
                db.execute("INSERT INTO release_run_scopes VALUES(?,?)", (run, scope))
            if conflict == "blueprint":
                db.execute("UPDATE release_runs SET blueprint_id='mcp-v3-public-release', "
                           "create_idempotency_key='changed' WHERE run_id=?", (run,))
            if conflict == "seq":
                db.execute("UPDATE release_runs SET last_seq=1 WHERE run_id=?", (run,))
            for i, (action, data) in enumerate((("worker.reserved", start), ("worker.confirmed_no_effect", end)), 1):
                if i == 2 and conflict == "attempt":
                    action = "worker.inherited_attempt"
                raw = compact(data).decode() + (" " if conflict == "bytes" else "")
                if conflict == "duplicate":
                    raw = '{"digest":"unused",' + raw[1:]
                if conflict == "json":
                    raw = "{"
                if conflict == "oversize":
                    raw = " " * 1024 + raw
                when = times[i-1]
                db.execute("INSERT INTO run_events VALUES(?,?,?,?,?,?)",
                           (run, i, str(uuid4()), action, raw, when))
                if i == 2 and conflict == "missing":
                    continue
                if i == 2 and conflict == "other":
                    actor = "usr_" + str(uuid4())
                db.execute("INSERT INTO audit_log VALUES(?,?,?,?,?,?,?)",
                           (str(uuid4()), run, i, actor, action, "{}" if conflict == "audit" else raw,
                            times[0] if conflict == "time" else when))
            if conflict == "event-only":
                db.execute("INSERT INTO run_events VALUES(?,3,?,'worker.inherited_attempt','{}',?)",
                           (run, str(uuid4()), times[1]))
            db.commit()
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        return close_id

    def test_closed_worker_reservations_keep_the_existing_no_effect_history(self):
        h = self.h
        self.closed_worker(h)
        self.closed_worker(h, workflow=201)
        before = h.ledger.read_bytes()
        check_v5(h.ledger)
        self.assertEqual(prepare(h)["status"], "succeeded")
        self.assertEqual(h.ledger.read_bytes(), before)

    def test_unproven_worker_closure_blocks_before_prepare_and_offline(self):
        for reason in ("terminal", "attempt", "missing", "other", "actor", "time", "audit", "scope", "definition",
                       "receipt", "reused", "source", "run", "extra", "bytes", "evidence", "job-size", "seq",
                       "duplicate", "json", "oversize", "event-only", "blueprint", "job-again", "id-again"):
            with self.subTest(reason=reason):
                h = self.new_host()
                previous = self.closed_worker(h) if reason in ("job-again", "id-again") else None
                self.closed_worker(h, workflow=201, conflict=reason, prior_id=previous if reason == "id-again" else None)
                before = h.ledger.read_bytes()
                with self.assertRaises(ValueError):
                    check_v5(h.ledger)
                self.denied(h)
                h.close()
                self.assertEqual(h.ledger.read_bytes(), before)

    def test_incomplete_startup_blueprint_stops_before_verification(self):
        name, version, checksum, definition = startup_blueprint()
        for case, row in (
            ("absent", None),
            ("other name", (name + "-other", version, checksum, definition)),
            ("other version", (name, version + 1, checksum, definition)),
            ("wrong checksum", (name, version, "0" * 64, definition)),
            ("wrong bytes", (name, version, checksum, definition.replace("MCP V3", "MCP V4"))),
            ("truncated", (name, version, checksum, "{}")),
            ("not text", (name, version, checksum, definition.encode())),
        ):
            with self.subTest(case=case):
                with patch("vm1_fixture.ledger", migrated):
                    h = self.new_host()
                if row is not None:
                    with closing(sqlite3.connect(h.ledger)) as db:
                        db.execute("INSERT INTO workflow_blueprints VALUES(?,?,?,?,'fixture')", row)
                        db.commit()
                before = digest(h.ledger.read_bytes())
                self.denied(h)
                h.close()
                with self.assertRaises(ValueError):
                    check_v5(h.ledger)
                self.assertEqual(digest(h.ledger.read_bytes()), before)

    def test_schema_checksums_integrity_fk_and_pending(self):
        for sql in ("DROP TRIGGER release_run_scopes_no_update", "UPDATE schema_migrations SET checksum='bad'",
                    "INSERT INTO schema_migrations VALUES(6,'invalid','invalid')",
                    "INSERT INTO release_run_scopes VALUES ('missing','{}')",
                    "INSERT INTO mutation_receipt_sources VALUES('a','b','c','{}',hex(zeroblob(32)),"
                    "hex(zeroblob(32)),0); INSERT INTO mutation_receipt_authorities VALUES('a','b',hex(zeroblob(32))); INSERT INTO mutation_receipts VALUES('a','b','c',hex(zeroblob(32)),"
                    "X'00',hex(zeroblob(32)),'executing',0)"):
            with self.subTest(sql=sql):
                h = self.new_host()
                with closing(sqlite3.connect(h.ledger)) as db:
                    db.execute("PRAGMA foreign_keys=OFF")
                    db.executescript(sql)
                with self.assertRaises(ValueError):
                    check_v5(h.ledger)
                self.assertIn(prepare(h)["status"], ("blocked", "outcome_unknown"))
                self.assertNotIn("prepared", h.events)

    def test_rollback_required_before_any_verifier_action(self):
        self.h.compatible = False
        self.denied()
        self.assertFalse((self.h.state / "consumed").exists())

    def test_loss_of_rollback_or_health_during_stage_does_not_stop_readers(self):
        for change in ("compatibility", "health"):
            with self.subTest(change=change):
                h = self.new_host()
                def revoke(event):
                    if event == "stage":
                        if change == "compatibility":
                            h.compatible = False
                        else:
                            h.healthy = lambda _: False
                h.hook = revoke
                self.assertEqual(prepare(h)["status"], "blocked")
                self.assertEqual(h.events, ["start", "stop", "stage"])
                self.assertEqual(h.services, {CHANNEL: "active", API: "active"})
                self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_loss_of_rollback_after_channel_stop_spares_the_api(self):
        h = self.h
        def revoke(event):
            if event == "pause-channel":
                h.compatible = False
        h.hook = revoke
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(h.events[-1], "pause-channel")
        self.assertEqual(h.services, {CHANNEL: "inactive", API: "active"})
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_lost_rollback_after_durable_intent_cannot_move_pointer(self):
        from vm1_coordinator import Coordinator
        replace = Coordinator.replace
        for change in ("compatibility", "tree"):
            with self.subTest(change=change):
                h = self.new_host()
                def revoke(c, source, target):
                    if change == "compatibility":
                        h.compatible = False
                    else:
                        (h.runtime / "releases" / OLD / "manifest.json").chmod(0o600)
                    return replace(c, source, target)
                with patch.object(Coordinator, "replace", revoke):
                    self.assertEqual(prepare(h)["status"], "outcome_unknown")
                self.assertIn("pointerIntent", h.receipt())
                self.assertNotIn("prepared", h.events)
                self.assertEqual(os.readlink(h.current), "releases/" + OLD)
                self.assertTrue(h.fenced)

    def test_observation_cannot_claim_success_after_losing_rollback(self):
        h = self.h
        def revoke(event):
            if event == "prepared":
                h.compatible = False
        h.hook = revoke
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)
        self.assertTrue(h.fenced)
        self.assertNotIn("restore-api", h.events)

    def test_expired_before_pause(self):
        h = self.h
        def expire(event):
            if event == "stage":
                h.now += 120
        h.hook = expire
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertEqual(h.events, ["start", "stop", "stage"])

    def test_revoke_after_start_only_cleanup(self):
        h = self.h
        def revoke(event):
            if event == "start":
                h.grant_path.unlink()
        h.hook = revoke
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertEqual(h.events, ["start", "stop"])
        self.assertFalse(list(h.slot.iterdir()))

    def test_revocation_immediately_after_claim(self):
        h = self.h
        def revoke(event):
            if event == "show" and h.receipt().get("sealedAdminPhase") == "start_claimed":
                h.grant_path.unlink(missing_ok=True)
        h.hook = revoke
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(h.receipt()["sealedAdminPhase"], "start_claimed")
        self.assertFalse(h.events)

    def test_expected_47_only_resets(self):
        h = self.h
        h.reject = True
        h.endpoint.actions = ["verify_start", "verify_reset_expected"]
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertEqual(h.events, ["start", "reset-failed"])
        self.assertEqual(h.receipt()["sealedAdminPhase"], "sealed_reset")
        self.assertFalse(list(h.slot.iterdir()))

    def test_lost_ack_proven_by_observer(self):
        h = self.h
        def lose(event):
            if event == "start":
                raise TimeoutError
        h.hook = lose
        self.assertEqual(prepare(h)["status"], "succeeded")
        self.assertEqual(h.events.count("start"), 1)

    def test_boot_change_fences_replay(self):
        h = self.h
        def drift(event):
            if event == "start":
                h.boot = "b" * 32
        h.hook = drift
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.events, ["start"])

    def test_lost_receipt_ack_reconciled_without_start(self):
        h = self.h
        self.crash("start")
        self.assertEqual(h.receipt()["sealedAdminPhase"], "start_claimed")
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        h.grant_path.unlink()
        self.assertEqual(self.recover()["status"], "blocked")
        self.assertEqual(h.events, ["start", "stop"])
        self.assertFalse(list(h.slot.iterdir()))

    def test_revoke_during_prepare_rolls_back(self):
        h = self.h
        def revoke(event):
            if event == "prepared":
                h.grant_path.unlink()
        h.hook = revoke
        original = h.ledger.read_bytes()
        result = prepare(h)
        self.assertEqual((result["status"], result["phase"]), ("failed", "reader_restored"))
        self.assertEqual(h.events[-2:], ["restore-api", "restore-channel"])
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)
        self.assertEqual(original, h.ledger.read_bytes())

    def test_recovery_after_switch_expired_same_id(self):
        h = self.h
        self.crash("prepared")
        h.now += 200
        self.assertEqual(h.receipt()["phase"], "installing")
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)
        self.assertEqual(reconcile(h, h.op, "9" * 64)["status"], "outcome_unknown")
        self.assertEqual(self.recover()["phase"], "reader_restored")
        self.assertEqual(self.recover()["status"], "failed")
        self.assertEqual(h.events[-2:], ["restore-api", "restore-channel"])
        self.assertEqual(h.events.count("restore-api"), 1)
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_recovery_refuses_effect_or_incompatible_binary(self):
        h = self.h
        self.crash("prepared")
        h.compatible = False
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        h.compatible = True
        with closing(sqlite3.connect(h.ledger)) as db:
            db.execute("UPDATE schema_migrations SET applied_at='after'")
            db.commit()
        later = h.ledger.read_bytes()
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.ledger.read_bytes(), later)
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)

    def test_incomplete_terminal_receipt_never_reports_success(self):
        h = self.h
        completed = prepare(h)
        self.assertEqual(completed["status"], "succeeded")
        before = list(h.events)
        for field in ("pointerIntent", "snapshotSha256", "ledgerSha256", "stageFingerprint",
                      "sealedAdminAnchor", "sealedInvocationId", "sealedAdminObservedInvocation",
                      "sealedSlot", "channelWasActive"):
            with self.subTest(field=field):
                incomplete = dict(completed)
                incomplete.pop(field)
                sealed.save_receipt(h.path, incomplete)
                self.assertEqual(self.recover()["status"], "outcome_unknown")
                self.assertEqual(prepare(h)["status"], "outcome_unknown")
                self.assertEqual(h.receipt(), incomplete)
        self.assertEqual(h.events, before)

    def test_incomplete_recovery_proof_never_starts_services(self):
        for field in ("sealedInvocationId", "stageFingerprint", "sealedAdminAnchor", "sealedSlot"):
            with self.subTest(field=field):
                h = self.h = self.new_host()
                self.crash("prepared")
                before = list(h.events)
                incomplete = h.receipt()
                incomplete.pop(field)
                sealed.save_receipt(h.path, incomplete)
                self.assertEqual(self.recover()["status"], "outcome_unknown")
                self.assertEqual(h.receipt(), incomplete)
                self.assertEqual(h.events, before)
                self.assertEqual(os.readlink(h.current), "releases/" + NEW)

    def test_inconsistent_evidence_cannot_certify_a_receipt(self):
        h = self.h
        complete = prepare(h)
        self.assertEqual(complete["status"], "succeeded")
        before = list(h.events)
        last = complete["sealedInvocationId"]
        slot = complete["sealedSlot"]
        for changes in (
            dict(sealedInvocationId=None, sealedAdminObservedInvocation=None),
            dict(sealedAdminAnchor=dict(boot=h.boot, previous=last)),
            dict(sealedAdminAnchor=dict(boot="0" * 32, previous="")),
            dict(channelWasActive=1), dict(rollbackClaim=OLD),
            dict(sealedSlot=dict(slot, files={})),
            dict(sealedSlot=dict(slot, root=["missing"])),
            dict(sealedSlot=dict(slot, files={**slot["files"], "plan.json":slot["files"]["archive.tar.gz"]})),
            dict(pointerIntent=dict(complete["pointerIntent"], operationId=str(uuid4()))),
        ):
            with self.subTest(fields=list(changes)):
                changed = dict(complete, **changes)
                sealed.save_receipt(h.path, changed)
                self.assertEqual(self.recover()["status"], "outcome_unknown")
                self.assertEqual(prepare(h)["status"], "outcome_unknown")
                self.assertEqual(h.receipt(), changed)
        self.assertEqual(h.events, before)

    def test_damaged_prior_receipt_fences_next_operation(self):
        h = self.h
        self.assertEqual(prepare(h)["status"], "succeeded")
        previous, old_path = h.receipt(), h.path
        previous.pop("sealedSlot")
        sealed.save_receipt(old_path, previous)
        h.plan["operationId"] = str(uuid4())
        h.approve()
        before = list(h.events)
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertFalse(h.path.exists())
        self.assertEqual(h.events, before)

    def test_missing_authority_and_unknown_receipt_fields_are_not_replayable(self):
        h = self.h
        original = prepare(h)
        self.assertEqual(original["status"], "succeeded")
        before = list(h.events)
        missing = dict(original)
        missing.pop("authority")
        for changed in (missing, dict(original, unexpected=True)):
            with self.subTest(missing="authority" not in changed):
                sealed.save_receipt(h.path, changed)
                self.assertEqual(prepare(h)["status"], "outcome_unknown")
                self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.events, before)

    def test_changed_boolean_receipt_is_not_overwritten_during_preparation(self):
        h = self.h
        def change(event):
            if event == "stage":
                sealed.save_receipt(h.path, dict(h.receipt(), channelWasActive=1))
        h.hook = change
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertIs(type(h.receipt()["channelWasActive"]), int)
        self.assertEqual(h.events, ["start", "stop", "stage"])
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_preparation_needs_the_same_continuity_in_decision_and_countersignature(self):
        h = self.h
        h.grant["continuitySha256"] = "b"*64
        h.grant_path.write_bytes(compact(h.grant))
        self.assertEqual(prepare(h)["status"], "blocked")
        h.subject.pop("continuitySha256")
        h.issue()
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertFalse(h.events)

    def test_recovery_requires_the_recorded_administrative_decision(self):
        h = self.h
        complete = prepare(h)
        self.assertEqual(complete["status"], "succeeded")
        before = list(h.events)
        for field in ("decisionId", "approvalId", "authorityExpiresAt", "manifestSha256",
                      "previousManifestSha256", "pinsSha256"):
            with self.subTest(field=field):
                authority = dict(complete["authority"])
                authority.pop(field)
                sealed.save_receipt(h.path, dict(complete, authority=authority))
                self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.events, before)

    def test_historical_receipt_remains_readable_but_does_not_match_a_new_preparation(self):
        h = self.h
        old = prepare(h)
        self.assertEqual(old["status"], "succeeded")
        events = list(h.events)
        old["authority"].pop("continuitySha256")
        sealed.save_receipt(h.path, old)
        self.assertEqual(self.recover(), old)
        self.assertEqual(prepare(h)["status"], "operation_conflict")
        self.assertEqual(h.events, events)
        old["authority"]["continuitySha256"] = "missing"
        sealed.save_receipt(h.path, old)
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.events, events)

    def test_clean_slot_does_not_substitute_for_a_valid_reservation(self):
        h = self.h
        self.crash("stage")
        initial = h.receipt()
        before = list(h.events)
        self.assertFalse(list(h.slot.iterdir()))
        for changes in (dict(sealedSlot={}), dict(sealedInvocationId="0" * 32),
                        dict(sealedAdminAnchor=dict(boot=h.boot, previous="malformed"))):
            with self.subTest(fields=list(changes)):
                record = dict(initial, **changes)
                sealed.save_receipt(h.path, record)
                self.assertEqual(self.recover()["status"], "outcome_unknown")
                self.assertEqual(h.receipt(), record)
        self.assertEqual(h.events, before)

    def test_status_does_not_downgrade_a_damaged_sealed_receipt_to_legacy(self):
        h = self.h
        complete = prepare(h)
        self.assertEqual(complete["status"], "succeeded")
        with patch.object(sealed, "STATE", h.state), patch.object(sealed, "trusted", Path.lstat):
            self.assertEqual(sealed.read_maintenance_receipt(h.op), complete)
            for field in ("authority", "sealedSlot", "pointerIntent"):
                with self.subTest(missing=field):
                    changed = dict(complete)
                    changed.pop(field)
                    sealed.save_receipt(h.path, changed)
                    with self.assertRaises(ValueError):
                        sealed.read_maintenance_receipt(h.op)
            legacy = dict(h.plan, planSha256=h.pin, snapshotSha256="5" * 64,
                          status="succeeded", phase="prepared")
            sealed.save_receipt(h.path, legacy)
            self.assertEqual(sealed.read_maintenance_receipt(h.op), legacy)

    def test_oversized_receipt_cannot_replace_last_observation(self):
        h = self.h
        exact = {"padding": "x" * 4081}
        sealed.save_receipt(h.path, exact)
        original = h.path.read_bytes()
        self.assertEqual(len(original), 4096)
        self.assertEqual(sealed.read_pointer_record(h.path), exact)
        with self.assertRaises(ValueError):
            sealed.save_receipt(h.path, {"padding": "x" * 4082})
        with self.assertRaises(ValueError):
            sealed.save_receipt(h.path, {"padding": float("nan")})
        self.assertEqual(h.path.read_bytes(), original)
        self.assertFalse(list(h.state.glob(".receipt-*")))

    def test_snapshot_tamper_holds(self):
        h = self.h
        self.crash("prepared")
        (h.state / "snapshots" / (h.op + ".sqlite")).write_bytes(b"changed")
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertFalse(any(name.startswith("restore") for name in h.events))

    def test_post_switch_recovery_does_not_claim_without_original_intent(self):
        h = self.h
        self.crash("prepared")
        before = list(h.events)
        receipt = h.receipt()
        del receipt["pointerIntent"]
        sealed.save_receipt(h.path, receipt)
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.receipt(), receipt)
        self.assertEqual(h.events, before)
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)

    def test_recovery_after_boot_change_preserves_uncertainty(self):
        h = self.h
        self.crash("prepared")
        before, receipt = list(h.events), h.receipt()
        h.boot = "b" * 32
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.receipt(), receipt)
        self.assertEqual(h.events, before)
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)

    def test_reader_restored_requires_durable_api_claim_after_snapshot(self):
        h = self.h
        self.crash("prepared")
        restored = self.recover()
        self.assertEqual(restored["phase"], "reader_restored")
        self.assertEqual(restored["apiRestoreClaim"], OLD)
        before = list(h.events)
        restored.pop("apiRestoreClaim")
        sealed.save_receipt(h.path, restored)
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(h.events, before)

    def test_unclaimed_channel_start_does_not_confirm_rollback(self):
        h = self.h
        self.crash("prepared")
        def changed_services(event):
            if event == "restore-api":
                h.services[CHANNEL] = "active"
        h.hook = changed_services
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertNotIn("channelRestoreClaim", h.receipt())
        self.assertNotIn("restore-channel", h.events)
        self.assertEqual(h.events.count("restore-api"), 1)

    def test_blocked_receipt_cannot_close_unobserved_claim(self):
        h = self.h
        self.crash("start")
        ambiguous = h.receipt()
        self.assertEqual(ambiguous["sealedAdminPhase"], "start_claimed")
        ambiguous["status"] = "blocked"
        sealed.save_receipt(h.path, ambiguous)
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(h.events, ["start"])

    def test_ambiguous_receipt_fences_new_operation(self):
        h = self.h
        self.crash("prepared")
        h.plan["operationId"] = str(uuid4())
        h.approve()
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertEqual(h.events.count("start"), 1)

    def test_receipt_directory_listing_error_is_not_an_empty_history(self):
        h = self.h
        self.crash("stage")
        old_receipt, before = h.path, list(h.events)
        h.plan["operationId"] = str(uuid4())
        h.approve()
        scandir = os.scandir

        def unavailable(path):
            if path == h.state:
                raise PermissionError("cannot inspect pending receipts")
            return scandir(path)

        with patch.object(os, "scandir", unavailable):
            self.assertIn(prepare(h)["status"], ("blocked", "outcome_unknown"))
        self.assertEqual(h.events, before)
        self.assertFalse(h.path.exists())
        self.assertTrue(old_receipt.exists())

    def test_no_pause_consent(self):
        self.h.plan.pop("pauseChannel")
        self.h.approve()
        self.denied()


    def test_forbidden_role_overlap(self):
        h = self.h
        for key in ("producer_uid", "read_uid", "release_uid", "authority_uid", "producer_gids"):
            old = h.roles[key]
            h.roles[key] = [h.endpoint.group] if key == "producer_gids" else h.endpoint.uid
            self.denied()
            h.roles[key] = old

    def test_conflicting_binding_never_returns_prepared(self):
        h = self.h
        self.assertEqual(prepare(h)["status"], "succeeded")
        h.issue()
        self.assertEqual(prepare(h)["status"], "operation_conflict")
        self.assertEqual(h.events.count("start"), 1)

    def test_reused_decision_cannot_authorize_new_id(self):
        h = self.h
        old = h.subject["decisionId"]
        h.reject = True
        h.endpoint.actions = ["verify_start", "verify_reset_expected"]
        self.assertEqual(prepare(h)["status"], "blocked")
        h.plan["operationId"] = str(uuid4())
        h.approve()
        h.subject["decisionId"] = old
        h.decision_path = h.decisions / (old + ".json")
        h.issue()
        self.assertEqual(prepare(h)["status"], "operation_conflict")
        self.assertEqual(h.events.count("start"), 1)

    def test_claimed_stop_reconciles_after_loss(self):
        h = self.h
        self.crash("stop")
        self.assertEqual(h.receipt()["sealedAdminPhase"], "stop_claimed")
        self.assertEqual(self.recover()["status"], "blocked")
        self.assertEqual(h.events, ["start", "stop"])
        self.assertFalse(list(h.slot.iterdir()))

    def test_cleaned_slot_recovery_does_not_resume_candidate(self):
        h = self.h
        self.crash("stage")
        self.assertEqual(self.recover()["status"], "blocked")
        self.assertEqual(h.events, ["start", "stop", "stage"])

    def test_stale_invocation_fences_unknown(self):
        h = self.h
        h.invocation = "9" * 32
        def same(event):
            if event == "start":
                h.invocation = "9" * 32
        h.hook = same
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.events, ["start"])

    def test_lost_maintenance_lock_blocks_pause(self):
        h = self.h
        def change(event):
            if event == "stage":
                lock = h.state / "maintenance.lock"
                lock.rename(h.root / "original")
                lock.touch(mode=0o600)
        h.hook = change
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(h.events, ["start", "stop", "stage"])

    def test_administrative_receipt_drift_cannot_be_overwritten(self):
        h = self.h
        def change(event):
            if event == "start":
                sealed.save_receipt(h.path, dict(h.receipt(), planSha256="7" * 64))
        h.hook = change
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(h.receipt()["planSha256"], "7" * 64)
        self.assertEqual(h.events, ["start"])

    def test_recovery_observes_the_lock_it_actually_acquired(self):
        h = self.h
        self.crash("prepared")
        previous, before = h.receipt(), list(h.events)
        lock = h.state / "maintenance.lock"
        flock = sealed.fcntl.flock

        def rename_after_lock(fd, flags):
            flock(fd, flags)
            lock.rename(h.root / "old-lock")
            lock.touch(mode=0o600)

        with patch.object(sealed.fcntl, "flock", rename_after_lock):
            self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.events, before)
        self.assertEqual(h.receipt(), previous)
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)

    def test_service_restoration_ack_loss(self):
        h = self.h
        self.crash("prepared")
        def crash_return(event):
            if event == "restore-api":
                raise Crash
        h.hook = crash_return
        with self.assertRaises(Crash):
            self.recover()
        h.hook = lambda _: None
        self.assertEqual(self.recover()["phase"], "reader_restored")
        self.assertEqual(h.events.count("restore-api"), 1)
        self.assertEqual(h.events[-1], "restore-channel")

    def test_no_repeat_uncertain_restore(self):
        h = self.h
        self.crash("prepared")
        with patch.object(h, "start_previous_api", side_effect=TimeoutError) as start:
            self.assertEqual(self.recover()["status"], "outcome_unknown")
            self.assertEqual(self.recover()["status"], "outcome_unknown")
            start.assert_called_once()
        self.assertNotIn("restore-channel", h.events)

    def test_inactive_channel_stays_inactive_on_snapshot_failure(self):
        h = self.h
        h.services[CHANNEL] = "inactive"
        with patch("vm1_ledger.verified_snapshot", side_effect=OSError):
            self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertEqual(h.events[-2:], ["pause-api", "restore-api"])
        self.assertEqual(h.services[CHANNEL], "inactive")

    def test_pinned_rollback_tree_must_still_match(self):
        h = self.h
        self.crash("prepared")
        runtime = h.runtime / "releases" / OLD / "services/oracle-release-orchestrator/dist/server.js"
        runtime.write_bytes(b"changed")
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)

    def test_archive_drift_after_stage(self):
        h = self.h
        def change(event):
            if event == "pause-api":
                h.archive.write_bytes(b"changed")
        h.hook = change
        self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertNotIn("prepared", h.events)
        self.assertEqual(h.events[-2:], ["restore-api", "restore-channel"])

    def test_borrowed_stage_proof_does_not_pause(self):
        h = self.h
        real = h.qualify_stage
        def borrowed(intent, manifest):
            return dict(real(intent, manifest), operationId=str(uuid4()))
        h.qualify_stage = borrowed
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertNotIn("pause-api", h.events)
        self.assertEqual(self.recover()["status"], "blocked")

    def test_failed_peer_is_cleaned_without_start(self):
        h = self.h
        h.endpoint.actions = ["submit"]
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertEqual(self.recover()["status"], "blocked")
        self.assertFalse(h.events)
        self.assertFalse(list(h.slot.iterdir()))

    def test_drift_after_persisted_intent_prevents_switch(self):
        h = self.h
        from vm1_coordinator import Coordinator
        replace = Coordinator.replace
        def drift(c, source, target):
            h.grant_path.unlink()
            return replace(c, source, target)
        with patch.object(Coordinator, "replace", drift):
            self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertEqual(h.receipt()["pointerIntent"], sealed.pointer_intent(h.plan, h.pin))
        self.assertNotIn("prepared", h.events)
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_prepared_release_stays_fenced_across_a_reboot(self):
        self.assertEqual(prepare(self.h)["phase"], "prepared")
        self.assertTrue(self.h.units_fenced())

    def test_crash_after_switch_stays_fenced_until_recovery(self):
        h = self.h
        self.crash("prepared")
        self.assertTrue(h.units_fenced())
        self.assertEqual(self.recover()["phase"], "reader_restored")
        self.assertFalse(h.units_fenced())
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_unconfirmed_fence_never_switches(self):
        h = self.h
        def broken(event):
            if event == "fence":
                raise RuntimeError("fence")
        h.hook = broken
        self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)
        self.assertFalse((h.runtime / "releases" / NEW).exists())

    def test_wrong_group_on_pending_link_never_reaches_current(self):
        h = self.h
        moves = []
        lstat, replace = Path.lstat, os.replace

        def metadata(path):
            row = lstat(path)
            if path.name.startswith(".qualified-current-"):
                data = list(row)
                data[stat.ST_GID] = os.getegid() + 1
                return os.stat_result(data)
            return row

        def publish(path, destination):
            if destination == h.current:
                moves.append(path)
            return replace(path, destination)

        with patch.object(Path, "lstat", metadata), patch.object(os, "replace", publish):
            result = prepare(h)
        self.assertFalse(moves)
        self.assertEqual(result["phase"], "reader_restored")
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)
        self.assertFalse(list(h.runtime.glob(".qualified-current-*")))

    def test_pending_link_retargeted_during_final_grant_check_is_never_published(self):
        h = self.h
        original = h.authority.current
        moves = []
        replace = os.replace

        def corrupt(authority, plan, binding):
            ok = original(plan, binding)
            for path in h.runtime.glob(".qualified-current-*"):
                path.unlink()
                path.symlink_to("releases/" + OLD)
            return ok

        def publish(path, destination):
            if destination == h.current:
                moves.append(path)
            return replace(path, destination)

        with patch.object(type(h.authority), "current", corrupt), patch.object(os, "replace", publish):
            result = prepare(h)
        self.assertFalse(moves)
        self.assertEqual(result["phase"], "reader_restored")
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_fence_lost_while_checking_the_grant_prevents_pointer_change(self):
        h = self.h
        original = h.authority.current
        moves = []
        replace = os.replace

        def observe_replace(source, destination):
            if destination == h.current:
                moves.append(os.readlink(source))
            return replace(source, destination)

        def last_check(authority, plan, binding):
            self.assertIs(authority, h.authority)
            valid = original(plan, binding)
            if h.fenced and "pointerIntent" in h.receipt():
                h.fenced = False
            return valid

        with patch.object(type(h.authority), "current", last_check), patch.object(os, "replace", observe_replace):
            self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertEqual(moves, [])
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_rollback_withdrawn_during_final_grant_read_prevents_switch(self):
        h = self.h
        original = h.authority.current
        def last_check(authority, plan, binding):
            valid = original(plan, binding)
            if h.fenced and "pointerIntent" in h.receipt():
                h.compatible = False
            return valid
        with patch.object(type(h.authority), "current", last_check):
            self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertNotIn("prepared", h.events)
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_prepared_observation_cannot_outlive_the_fence(self):
        h = self.h

        def interrupt(event):
            if event == "prepared":
                h.fenced = False

        h.hook = interrupt
        self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertIn("prepared", h.events)
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)
        self.assertEqual(h.receipt()["status"], "failed")

    def test_prepared_observation_must_still_match_the_release_and_pointer(self):
        for change in ("permissions", "pointer", "snapshot"):
            with self.subTest(change=change):
                h = self.new_host()

                def interrupt(event):
                    if event != "prepared":
                        return
                    if change == "permissions":
                        (h.runtime / "releases" / NEW / "manifest.json").chmod(0o600)
                    elif change == "pointer":
                        h.current.unlink()
                        h.current.symlink_to("releases/" + OLD)
                    else:
                        (h.state / "snapshots" / (h.op + ".sqlite")).unlink()

                h.hook = interrupt
                result = prepare(h)
                self.assertIn("prepared", h.events)
                if change == "snapshot":
                    self.assertEqual(result["status"], "outcome_unknown")
                    self.assertTrue(h.units_fenced())
                else:
                    self.assertEqual(result["phase"], "reader_restored")
                    self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_service_started_during_final_observation_cannot_prove_prepared(self):
        h = self.h

        def interrupt(event):
            if event == "prepared":
                h.services[API] = "active"

        h.hook = interrupt
        self.assertEqual(prepare(h)["status"], "outcome_unknown")
        self.assertTrue(h.units_fenced())
        self.assertNotIn("restore-api", h.events)

    def test_release_modes_ignore_the_supervisor_umask(self):
        previous = os.umask(0o077)
        try:
            self.assertEqual(prepare(self.h)["phase"], "prepared")
        finally:
            os.umask(previous)
        release = self.h.runtime / "releases" / NEW
        for path in (release, *release.rglob("*")):
            self.assertEqual(path.stat().st_mode & 0o777, 0o755 if path.is_dir() else 0o644, path)

    def test_failed_preparation_leaves_nothing_behind(self):
        releases = self.h.runtime / "releases"
        calls = []
        def guard():
            calls.append(None)
            if len(calls) > 1:
                raise ValueError("authority expired")
        with self.assertRaises(ValueError):
            sealed_package.prepare_files(releases / NEW, self.h.candidate, guard)
        self.assertEqual([p.name for p in releases.iterdir()], [OLD])
        sealed_package.prepare_files(releases / NEW, self.h.candidate, lambda: None)
        sealed_package.verify_tree(releases / NEW, NEW, digest(self.h.candidate["manifest.json"]))

    def test_publication_never_replaces_an_empty_concurrent_directory(self):
        h = self.h
        release = h.runtime / "releases" / NEW
        exists = os.path.lexists
        observed = []

        def collision():
            if any(p.name.startswith(".preparing-") for p in release.parent.iterdir()):
                release.mkdir()
                observed.append(release.stat().st_ino)

        # Even a stale negative lookup cannot authorize replacing an entry.
        with patch.object(os.path, "lexists", lambda p: False if p == release else exists(p)):
            with self.assertRaises((FileExistsError, ValueError)):
                sealed_package.prepare_files(release, h.candidate, collision)
        self.assertEqual(observed, [release.stat().st_ino])
        self.assertFalse(list(release.iterdir()))
        self.assertEqual({p.name for p in release.parent.iterdir()}, {OLD, NEW})

    def test_existing_release_is_reused_only_when_verified(self):
        h = self.h
        release = h.runtime / "releases" / NEW
        sealed_package.prepare_files(release, h.candidate, lambda: None)
        self.assertEqual(prepare(h)["phase"], "prepared")
        case = self.new_host()
        (case.runtime / "releases" / NEW).mkdir(mode=0o755)
        self.assertEqual(prepare(case)["phase"], "reader_restored")
        self.assertEqual(os.readlink(case.current), "releases/" + OLD)

    def test_reused_release_needs_the_published_modes(self):
        h = self.h
        release = h.runtime / "releases" / NEW
        sealed_package.prepare_files(release, h.candidate, lambda: None)
        release.chmod(0o700)
        self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_manifest_verification_requires_published_modes_on_every_entry(self):
        h = self.h
        release = h.runtime / "releases" / NEW
        sealed_package.prepare_files(release, h.candidate, lambda: None)
        manifest_pin = digest(h.candidate["manifest.json"])
        dist = release / "services/oracle-release-orchestrator/dist"
        for path, mode in ((release, 0o700), (dist, 0o750), (dist / "server.js", 0o600),
                           (dist / "server.js", 0o755), (release / "manifest.json", 0o640)):
            with self.subTest(path=path.relative_to(release), mode=oct(mode)):
                original = path.stat().st_mode & 0o777
                path.chmod(mode)
                try:
                    with self.assertRaises(ValueError):
                        sealed_package.verify_tree(release, NEW, manifest_pin)
                finally:
                    path.chmod(original)
        sealed_package.verify_tree(release, NEW, manifest_pin)

    def test_partial_recursive_glob_cannot_approve_a_private_file(self):
        h = self.h
        release = h.runtime / "releases" / NEW
        sealed_package.prepare_files(release, h.candidate, lambda: None)
        (release / "services/oracle-release-orchestrator/dist/server.js").chmod(0o600)
        # A recursive glob may silently skip directories when enumeration fails.
        with patch.object(Path, "rglob", return_value=iter(())):
            self.assertEqual(prepare(h)["phase"], "reader_restored")
        self.assertNotIn("prepared", h.events)
        self.assertEqual(os.readlink(h.current), "releases/" + OLD)

    def test_private_previous_release_blocks_before_stopping_services(self):
        previous = self.h.runtime / "releases" / OLD
        (previous / "services/oracle-release-orchestrator/dist/server.js").chmod(0o600)
        self.denied()

    def test_private_previous_release_blocks_recovery_before_unfencing(self):
        h = self.h
        self.crash("prepared")
        (h.runtime / "releases" / OLD / "manifest.json").chmod(0o600)
        before = list(h.events)
        self.assertEqual(self.recover()["status"], "outcome_unknown")
        self.assertEqual(h.events, before)
        self.assertTrue(h.units_fenced())
        self.assertEqual(os.readlink(h.current), "releases/" + NEW)

    def test_archived_receipt_cannot_repeat_effects(self):
        h = self.h
        self.assertEqual(prepare(h)["phase"], "prepared")
        # An operator restores the predecessor and archives the only receipt
        # while the grant is still valid.
        h.current.unlink()
        h.current.symlink_to("releases/" + OLD)
        h.services = dict.fromkeys(h.services, "active")
        h.fenced = False
        h.path.rename(h.root / "incident.json")
        before = list(h.events)
        self.assertEqual(prepare(h)["status"], "blocked")
        self.assertEqual(h.events, before)


if __name__ == "__main__":
    unittest.main()
