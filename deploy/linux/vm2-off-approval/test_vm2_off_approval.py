"""Targeted safety tests: pure fixtures, no credential or network access."""
import base64
import copy
import datetime as dt
import hashlib
import io
import json
import os
import unittest
from unittest.mock import patch
import zipfile

import vm2_off_approval as a


SHA = "a" * 40
RUN = 50970452804
ART = 17507430905
CID = 50961297305
PROD_WF = 20957424
DEP = 8747446297
RULE = 77679767
DELIVERY = 3860988684337676288
BORN = "2026-12-22T04:15:59Z"
NOW = dt.datetime(2026, 12, 22, 4, 20, tzinfo=dt.timezone.utc)
EXP = "2026-12-23T03:00:00Z"
G = "64d2bdec-fdbe-11f1-95bb-032f98ab7b2d"
D = dict(run=RUN, attempt=1, sha=SHA, deployment=DEP, delivery_id=str(DELIVERY),
         delivery_guid=G, delivered_at=BORN)


def gh_file(raw):
    return {"type": "file", "encoding": "base64", "size": len(raw),
            "sha": hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest(),
            "content": base64.b64encode(raw).decode()}


def payload():
    packed = b"fixture archive; not executable"
    name = f"mcp-vm2-browser-only-off-{SHA}.tar.gz"
    manifest = dict(schemaVersion=1, kind="mcp-vm2-browser-only-off", target="auxiliary",
                    runtime="browser-only-node-linux-x64", activation="off", sourceCommit=SHA,
                    archiveName=name, archiveLength=len(packed), archiveSha256=a.digest(packed))
    manifest = (json.dumps(manifest, separators=(",", ":")) + "\n").encode()
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        z.writestr("mcp-vm2-browser-only-off.manifest.json", manifest)
        z.writestr(name, packed)
    return b.getvalue(), {"manifest_sha": a.digest(manifest), "tar_sha": a.digest(packed),
                          "tar_bytes": len(packed)}


def run(rid, path, wid, *, attempt=1, status="completed", conclusion="success"):
    return dict(id=rid, path=path, workflow_id=wid, head_sha=SHA, head_branch="main", event="push",
                status=status, conclusion=conclusion, run_attempt=attempt,
                repository={"id": a.REPO}, head_repository={"id": a.REPO})


class Fixture:
    def __init__(self):
        self.blob, self.bytes = payload()
        wf, ciwf = gh_file(b"protected VM2 workflow\n"), gh_file(b"canonical CI\n")
        self.policy = dict(enabled=True, rule_id=RULE, workflow_blob=wf["sha"], ci_blob=ciwf["sha"])
        cid = run(CID, a.CI_PATH, a.CI_ID, attempt=2)
        cid2 = {**cid, "path": a.CI_PATH + "@main"}
        self.approvals = f"/actions/runs/{RUN}/approvals"
        self.pending = f"/actions/runs/{RUN}/pending_deployments"
        self.ci = f"/actions/runs/{CID}/attempts/2"
        envroute = "/environments/" + a.ENVIRONMENT
        self.rule = envroute + "/deployment_protection_rules"
        self.rpath = f"/actions/runs/{RUN}"
        self.jp = self.rpath + "/attempts/1/jobs?per_page=10"
        self.unsigned = self.rpath + "/artifacts?per_page=2"
        r = dict(id=ART, name="mcp-vm2-browser-only-off-unsigned-" + SHA,
                 digest="sha256:" + a.digest(self.blob), size_in_bytes=len(self.blob),
                 expired=False, expires_at=EXP,
                 workflow_run={"repository_id": a.REPO, "head_repository_id": a.REPO, "id": RUN,
                               "head_sha": SHA, "head_branch": "main"})
        jobs = []
        for k, n in enumerate(("preflight", "bundle", "authorize_attestation", "attest"), start=1):
            waiting = n == "attest"
            jobs.append(dict(id=k, name=n, run_id=RUN, run_attempt=1, head_sha=SHA,
                             status="waiting" if waiting else "completed",
                             conclusion=None if waiting else "success"))
        self.repo_responses = {
            "/branches/main": {"protected": True, "commit": {"sha": SHA}},
            f"/contents/{a.WORKFLOW}?ref={SHA}": wf,
            f"/contents/{a.CI_PATH}?ref={SHA}": ciwf,
            envroute: {"id": a.ENV, "name": a.ENVIRONMENT, "can_admins_bypass": False,
                       "deployment_branch_policy": {"custom_branch_policies": True, "protected_branches": False},
                       "protection_rules": [{"type": "branch_policy"}]},
            envroute + "/deployment-branch-policies": {"total_count": 1, "branch_policies": [
                {"id": a.BRANCH_POLICY, "name": "main", "type": "branch"}]},
            self.rule: {"total_count": 1, "custom_deployment_protection_rules": [
                {"id": RULE, "enabled": True, "app": {"id": a.APP, "slug": a.SLUG}}]},
            "/actions/workflows/vm2-browser-only-off.yml": {"id": PROD_WF, "state": "active", "path": a.WORKFLOW},
            self.rpath: run(RUN, a.WORKFLOW, PROD_WF, status="waiting", conclusion=None),
            self.jp: {"total_count": 4, "jobs": jobs},
            self.pending: [{"environment": {"id": a.ENV, "name": a.ENVIRONMENT},
                            "reviewers": [], "wait_timer": 0}],
            self.approvals: [],
            f"/deployments?sha={SHA}&environment={a.ENVIRONMENT}&per_page=2": [
                {"id": DEP, "sha": SHA, "ref": "main", "environment": a.ENVIRONMENT, "task": "deploy"}],
            f"/actions/workflows/{a.CI_ID}/runs?branch=main&event=push&head_sha={SHA}&per_page=2":
                {"total_count": 1, "workflow_runs": [cid]},
            self.ci: cid2,
            self.unsigned: {"total_count": 1, "artifacts": [r]},
            f"/actions/artifacts/{ART}": copy.deepcopy(r),
        }
        row = dict(repository_id=a.REPO, installation_id=a.INSTALLATION, event="deployment_protection_rule",
                   action="requested", status_code=204, redelivery=False, id=DELIVERY, guid=G,
                   delivered_at=BORN)
        body = dict(environment=a.ENVIRONMENT, action="requested", event="push", ref="refs/heads/main",
                    sha=SHA, repository={"id": a.REPO, "full_name": a.REPOSITORY},
                    installation={"id": a.INSTALLATION}, deployment={"id": DEP},
                    deployment_callback_url=a.API + a.callback_path(RUN))
        detail = {**row, "url": a.HOOK, "request": {"payload": body}}
        self.app_responses = {
            "/app": {"id": a.APP, "slug": a.SLUG, "owner": {"login": "iFael"},
                     "permissions": a.APP_SCOPE, "events": ["deployment_protection_rule"]},
            "/app/hook/config": {"url": a.HOOK, "content_type": "json", "insecure_ssl": "0"},
            "/app/hook/deliveries?per_page=30": [row],
            f"/app/hook/deliveries/{DELIVERY}": detail,
        }
        self.calls = []
        self.fail_post = False
        self.log = FakeJournal()

    def app(self, path):
        return copy.deepcopy(self.app_responses[path])

    def repo(self, path, token=None):
        if token is not None:
            assert token == "read fixture"
        return copy.deepcopy(self.repo_responses[path])

    def mint(self, scope):
        self.calls.append(("mint", scope))
        return "read fixture" if scope == a.READ else "write fixture"

    def artifact(self, artifact, token):
        assert artifact == ART and token == "read fixture"
        self.calls.append(("artifact", artifact))
        return self.blob

    def approve(self, run_id, comment, token):
        assert run_id == RUN and token == "write fixture"
        assert len(self.log.data) == 1 and self.log.data[0]["state"] == "dispatching"
        self.calls.append(("post", comment))
        if self.fail_post:
            raise TimeoutError("fixture: could have reached GitHub")
        self.repo_responses[self.approvals] = [self.bot(comment)]

    @staticmethod
    def bot(comment):
        return {"state": "approved", "comment": comment,
                "user": {"id": a.BOT, "login": a.BOT_LOGIN, "type": "Bot"},
                "environments": [{"id": a.ENV, "name": a.ENVIRONMENT}]}

    def execute(self):
        return a.process(self, self.log, self.policy, lambda: self.policy)


class FakeJournal:
    def __init__(self):
        self.data = []

    key = staticmethod(a.Journal.key)

    def records(self):
        return copy.deepcopy(self.data)

    def write(self, r, update=False):
        assert len(self.data) == int(update)
        self.data = [copy.deepcopy(r)]


class AuthorityTests(unittest.TestCase):
    def setUp(self):
        clock = patch.object(a, "utcnow", return_value=NOW)
        clock.start()
        self.addCleanup(clock.stop)

    def test_example_off_and_malformed_enabled_closed(self):
        from pathlib import Path
        raw = Path(__file__).with_name("approval.example.json").read_bytes()
        self.assertIs(a.config(raw)["enabled"], False)
        with self.assertRaises(a.Blocked):
            a.config(raw.replace(b"false", b"true"))
        with self.assertRaises(a.Blocked):
            a.config(raw.replace(b'"enabled": false', b'"enabled": true, "enabled": false'))

    def test_repository_ci_matches_the_reviewed_off_baseline(self):
        # Early warning only. The installed policy and its confirmed chain
        # independently enforce the actual floor and any later additions.
        from pathlib import Path
        current = (Path(__file__).resolve().parents[3] / a.CI_PATH).read_bytes()
        reviewed = (b"          python3 -I -B deploy/linux/mcp-vm2-launch-broker.test.py"
                    b" -k kernel_witness -k broker_off_probe_sandbox\n")
        start = current.index(a.CI_LAUNCHER_TEST) + len(a.CI_LAUNCHER_TEST)
        end = current.index(a.CI_SUPERVISOR_TEST)
        baseline = current[:start] + reviewed + current[end:]
        self.assertEqual(a.digest(baseline), "efee0d89832e46ec796618717ffc224c959e51047ae68419ab14d908304c390c",
                         "CI changed outside the approved slot. Check AUTHORITY-CI-PIN.md before merging.")
        self.assertTrue(a.compatible_ci_additions(baseline, current),
                        "CI removed a reviewed test or added an unsupported command.")

    def test_validated_one_callback_and_exact_receipt(self):
        f = Fixture()
        self.assertEqual(f.execute()["status"], "approved")
        self.assertEqual(f.log.data[0]["state"], "confirmed")
        self.assertEqual(f.log.data[0]["delivery_id"], str(DELIVERY))
        comment = (f"mcp-vm2-off-approval:v1:run-{RUN}:attempt-1:sha-{SHA}:env-{a.ENV}:rule-{RULE}:"
                   f"ci-{CID}:ciattempt-2:artifact-{ART}:zip-{a.digest(f.blob)}:"
                   f'manifest-{f.bytes["manifest_sha"]}:tar-{f.bytes["tar_sha"]}:tarbytes-{f.bytes["tar_bytes"]}')
        self.assertEqual(f.calls, [("mint", a.READ), ("artifact", ART), ("mint", a.WRITE), ("post", comment)])
        self.assertEqual(f.execute()["status"], "idle")
        self.assertEqual(sum(c[0] == "post" for c in f.calls), 1)

    def additive_fixture(self):
        f = Fixture()
        baseline = (b"name: canonical CI\n" + a.CI_STEP + b"        run: |\n"
                    + b"          set -euo pipefail\n" + a.CI_LAUNCHER_TEST
                    + a.CI_SUPERVISOR_TEST + b"\n" + a.CI_NEXT_STEP)
        test = b"          python3 -I -B deploy/linux/mcp-vm2-launch-broker.test.py -k kernel_witness -k broker_off_probe_sandbox\n"
        current = baseline.replace(a.CI_SUPERVISOR_TEST, test + a.CI_SUPERVISOR_TEST)
        f.policy["ci_blob"] = gh_file(baseline)["sha"]
        f.repo_responses[f"/git/blobs/{f.policy['ci_blob']}"] = gh_file(baseline)
        f.repo_responses[f"/contents/{a.CI_PATH}?ref={SHA}"] = gh_file(current)
        return f, baseline, current, test

    def test_additive_ci_effective_pin_preserves_policy_and_callback(self):
        f, baseline, current, _ = self.additive_fixture()
        self.assertEqual(a.effective_ci_blob(f, SHA, f.policy["ci_blob"]),
                         {"ci_blob": gh_file(current)["sha"], "ci_bytes_sha": a.digest(current)})
        self.assertEqual(f.execute()["status"], "approved")
        self.assertEqual(f.policy["ci_blob"], gh_file(baseline)["sha"])
        self.assertEqual(sum(c[0] == "post" for c in f.calls), 1)

    def test_additive_ci_rejects_deletions_reordering_injection_and_privileges(self):
        _, baseline, current, test = self.additive_fixture()
        cases = (
            current.replace(a.CI_LAUNCHER_TEST, b""),
            current.replace(a.CI_LAUNCHER_TEST + test, test + a.CI_LAUNCHER_TEST),
            current.replace(test, test.rstrip(b"\n") + b" ; true\n"),
            current.replace(test, test.replace(b"python3", b"sudo python3")),
            current.replace(test, test.replace(b"-k kernel_witness", b"-k $(id)")),
            current.replace(test, test.replace(b"kernel_witness", b"${{ github.actor }}")),
            current.replace(test, test.replace(b"broker.test.py", b"arbitrary.test.py")),
            current.replace(test, test + test),
            current + test,
            current.replace(test, b"        permissions: write-all\n" + test),
            current.replace(test, b"        env: {LD_PRELOAD: /tmp/entry}\n" + test),
            current.replace(test, b"          # ignored by YAML?\n" + test),
            current.replace(test, b"".join(test.replace(b"kernel_witness", f"case{i}".encode()) for i in range(9))),
        )
        for bad in cases:
            with self.subTest(current=bad):
                self.assertFalse(a.compatible_ci_additions(baseline, bad))
        for ambiguous in (a.CI_STEP + baseline, baseline + a.CI_NEXT_STEP,
                          baseline + a.CI_LAUNCHER_TEST, baseline + a.CI_SUPERVISOR_TEST):
            self.assertFalse(a.compatible_ci_additions(ambiguous, ambiguous.replace(
                a.CI_SUPERVISOR_TEST, test + a.CI_SUPERVISOR_TEST, 1)))

    def test_additive_ci_rejects_forged_blob_and_snapshot_drift(self):
        f, baseline, current, test = self.additive_fixture()
        path = f"/git/blobs/{f.policy['ci_blob']}"
        f.repo_responses[path]["content"] = gh_file(current)["content"]
        f.repo_responses[path]["size"] = len(current)
        with self.assertRaisesRegex(a.Blocked, "workflow_blob_bytes"):
            f.execute()
        self.assertNotIn(("mint", a.WRITE), f.calls)
        f, baseline, current, test = self.additive_fixture()
        orig = f.artifact
        def change(*args):
            changed = current.replace(test, test.replace(b"kernel_witness", b"kernel_second"))
            f.repo_responses[f"/contents/{a.CI_PATH}?ref={SHA}"] = gh_file(changed)
            return orig(*args)
        f.artifact = change
        with self.assertRaisesRegex(a.Blocked, "pre_callback_state_drift"):
            f.execute()
        self.assertNotIn(("mint", a.WRITE), f.calls)

    def test_ci_ratchet_advances_only_confirmed_and_refuses_removed_test(self):
        f, baseline, current, test = self.additive_fixture()
        floor = f.policy["ci_blob"]
        f.fail_post = True
        with self.assertRaises(TimeoutError):
            f.execute()
        pending = f.log.data[0]
        self.assertEqual(pending["state"], "dispatching")
        self.assertEqual(a.confirmed_ci_anchor(f, [pending], floor), (floor, None))
        for state in ("not_sent", "not_approved"):
            self.assertEqual(a.confirmed_ci_anchor(f, [{**pending, "state": state}], floor), (floor, None))
        f.repo_responses[f.approvals] = [f.bot(pending["comment"])]
        self.assertTrue(f.execute()["reconciled"])
        confirmed = f.log.data[0]
        anchor = a.confirmed_ci_anchor(f, [confirmed], floor)
        self.assertEqual(anchor, (gh_file(current)["sha"], current))
        self.assertEqual(f.policy["ci_blob"], floor)
        # Main may no longer remove an addition already successfully admitted.
        nextsha = "b" * 40
        path = f"/contents/{a.CI_PATH}?ref={nextsha}"
        f.repo_responses[path] = gh_file(baseline)
        with self.assertRaisesRegex(a.Blocked, "workflow_pin"):
            a.effective_ci_blob(f, nextsha, *anchor)
        next_test = test.replace(b"kernel_witness", b"kernel_second")
        next_ci = current.replace(a.CI_SUPERVISOR_TEST, next_test + a.CI_SUPERVISOR_TEST)
        f.repo_responses[path] = gh_file(next_ci)
        self.assertEqual(a.effective_ci_blob(f, nextsha, *anchor)["ci_blob"], gh_file(next_ci)["sha"])
        self.assertEqual(sum(c[0] == "post" for c in f.calls), 1)

    def test_ci_ratchet_durable_chain_rejects_fork_disconnect_or_forged_bytes(self):
        f, baseline, current, test = self.additive_fixture()
        f.execute()
        first = f.log.data[0]
        floor = f.policy["ci_blob"]
        nextsha = "b" * 40
        next_ci = current.replace(a.CI_SUPERVISOR_TEST, test.replace(b"kernel_witness", b"kernel_second")
                                  + a.CI_SUPERVISOR_TEST)
        f.repo_responses[f"/contents/{a.CI_PATH}?ref={nextsha}"] = gh_file(next_ci)
        second = {**first, "run": RUN + 1, "sha": nextsha,
                  "comment": f"{a.MARKER}:run-{RUN + 1}:attempt-1:sha-{nextsha}:env-{a.ENV}:rule-{RULE}:fixture",
                  "ci_compat": {"floor": floor, "prior": gh_file(current)["sha"],
                                "current": gh_file(next_ci)["sha"], "sha256": a.digest(next_ci)}}
        # Filesystem inventory is unordered; chain has an exact predecessor.
        self.assertEqual(a.confirmed_ci_anchor(f, [second, first], floor), (gh_file(next_ci)["sha"], next_ci))
        for altered in (
            {**second, "ci_compat": {**second["ci_compat"], "prior": floor}},
            {**second, "ci_compat": {**second["ci_compat"], "prior": "d" * 40}},
            {**second, "ci_compat": {**second["ci_compat"], "sha256": "f" * 64}},
            {**second, "comment": first["comment"]},
        ):
            with self.subTest(altered=altered):
                with self.assertRaises(a.Blocked):
                    a.confirmed_ci_anchor(f, [first, altered], floor)

    def test_invalid_data_does_not_mint_write_scope(self):
        cases = [
            ("active rule", lambda f: f.repo_responses[f.rule]["custom_deployment_protection_rules"][0].update(enabled=False)),
            ("branch policy", lambda f: f.repo_responses["/branches/main"].update(protected=False)),
            ("workflow pin", lambda f: f.repo_responses[f"/contents/{a.WORKFLOW}?ref={SHA}"].update(sha="c" * 40)),
            ("pending job", lambda f: f.repo_responses[f.jp]["jobs"][-1].update(status="in_progress")),
            ("exact CI", lambda f: f.repo_responses[f.ci].update(run_attempt=3)),
            ("unique artifact", lambda f: f.repo_responses[f.unsigned].update(total_count=2)),
            ("zip bytes", lambda f: setattr(f, "blob", f.blob[:-1] + b"\xff")),
        ]
        for name, corrupt in cases:
            with self.subTest(name=name):
                f = Fixture()
                corrupt(f)
                with self.assertRaises(a.Blocked):
                    f.execute()
                self.assertNotIn(("mint", a.WRITE), f.calls)
                self.assertEqual(f.log.data, [])

    def test_recheck_refuses_changed_ci_after_download(self):
        f = Fixture()
        orig = f.artifact

        def change(*args):
            f.repo_responses[f.ci]["conclusion"] = "failure"
            return orig(*args)

        f.artifact = change
        with self.assertRaisesRegex(a.Blocked, "ci_attempt_success"):
            f.execute()
        self.assertNotIn(("mint", a.WRITE), f.calls)

    def test_mismatched_callback_or_worker_gets_no_write(self):
        f = Fixture()
        r = f.app_responses[f"/app/hook/deliveries/{DELIVERY}"]
        r["request"]["payload"]["deployment_callback_url"] = a.API + ".bad.invalid" + a.callback_path(RUN)
        with self.assertRaisesRegex(a.Blocked, "delivery_target"):
            f.execute()
        self.assertEqual(f.calls, [])
        r["url"] = "https://unrelated.invalid/"
        self.assertEqual(f.execute()["status"], "idle")
        self.assertEqual(f.calls, [])

    def test_timeout_never_reposts_and_reconciles_only_matching_bot(self):
        f = Fixture()
        f.fail_post = True
        with self.assertRaises(TimeoutError):
            f.execute()
        self.assertEqual(f.log.data[0]["state"], "dispatching")
        with self.assertRaisesRegex(a.Blocked, "no_retry"):
            f.execute()
        receipt = f.bot(f.log.data[0]["comment"])
        receipt["user"]["id"] = a.APP  # An App ID is not a Bot user ID.
        f.repo_responses[f.approvals] = [receipt]
        with self.assertRaisesRegex(a.Blocked, "no_retry"):
            f.execute()
        receipt["user"]["id"] = a.BOT
        f.repo_responses[f.approvals].append(copy.deepcopy(receipt))
        with self.assertRaisesRegex(a.Blocked, "no_retry"):
            f.execute()
        f.repo_responses[f.approvals] = [receipt]
        self.assertTrue(f.execute()["reconciled"])
        self.assertEqual(f.log.data[0]["state"], "confirmed")
        self.assertEqual(sum(c[0] == "post" for c in f.calls), 1)

    def test_cancelled_unapproved_gets_tombstone_without_repost(self):
        f = Fixture()
        f.fail_post = True
        with self.assertRaises(TimeoutError):
            f.execute()
        f.repo_responses[f.rpath].update(status="completed", conclusion="cancelled")
        bad = f.bot("wrong receipt")
        f.repo_responses[f.approvals] = [bad]
        with self.assertRaisesRegex(a.Blocked, "no_retry"):
            f.execute()
        f.repo_responses[f.approvals] = []
        self.assertTrue(f.execute()["reconciled"])
        self.assertEqual(f.log.data[0]["state"], "not_approved")
        self.assertEqual(f.execute()["status"], "idle")
        self.assertEqual(sum(c[0] == "post" for c in f.calls), 1)

    def test_drift_after_journal_is_never_dispatched(self):
        f = Fixture()
        write = f.log.write

        def change(record, update=False):
            write(record, update)
            if not update:
                f.repo_responses["/branches/main"]["commit"]["sha"] = "d" * 40

        f.log.write = change
        with self.assertRaisesRegex(a.Blocked, "main_branch"):
            f.execute()
        self.assertEqual(f.log.data[0]["state"], "not_sent")
        self.assertFalse(any(c[0] == "post" for c in f.calls))
        self.assertEqual(f.execute()["status"], "idle")

    def test_expired_pending_delivery_is_reported_without_write_token(self):
        f = Fixture()
        with patch.object(a, "utcnow", return_value=NOW + dt.timedelta(minutes=20)):
            with self.assertRaisesRegex(a.Blocked, "expired_delivery_job_waiting"):
                f.execute()
        self.assertEqual(f.calls, [("mint", a.READ)])

    @unittest.skipUnless(os.name == "posix", "requires POSIX directory descriptors and fsync")
    def test_durable_interrupted_confirmation_is_recoverable(self):
        from pathlib import Path
        import tempfile

        f = Fixture()
        record = {**D, "state": "dispatching", "comment": f"{a.MARKER}:run-{RUN}:attempt-1:fixture"}
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                j = a.Journal(fd)
                initial_tmp = folder / (j.key(record) + ".init")
                which = os.open(initial_tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(which, "wb") as raw:
                    raw.write(b'{"partial"')
                self.assertEqual(j.records(), [])
                self.assertFalse(initial_tmp.exists())
                j.write(record)
                with self.assertRaises(FileExistsError):
                    j.write(record)
                confirmed_tmp = folder / (j.key(record) + ".tmp")
                which = os.open(confirmed_tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(which, "wb") as raw:
                    raw.write(b'{"incomplete"')
                    raw.flush()
                    os.fsync(raw.fileno())
                self.assertEqual(j.records(), [record])
                f.repo_responses[f.approvals] = [f.bot(record["comment"])]
                a.reconcile(f, "read fixture", j, record)
                self.assertEqual(j.records(), [{**record, "state": "confirmed"}])
                self.assertFalse(confirmed_tmp.exists())
                self.assertEqual(f.calls, [])
            finally:
                os.close(fd)


if __name__ == "__main__":
    unittest.main()
