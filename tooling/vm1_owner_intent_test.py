"""Offline GitHub projection and runner checks. No deployments or real authorities."""
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import textwrap
import unittest

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from maintenance_with_sealed_slot import PRIVATE_LEDGER
from vm1_authority import compact, digest
from vm1_membership import BINDING
from vm1_membership_test import Window, uid
from vm1_owner_intent import Intent, observe, WORKFLOW, WORKFLOW_SHA256


ROOT = Path(__file__).resolve().parents[1]
BASE = "https://github.com/iFael/mcp-access-stack/actions/runs/"
RUN = 12345678901
HEAD = "a"*40


def utc(ms):
    return datetime.fromtimestamp(ms // 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def runner(intent):
    return dict(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REPOSITORY="iFael/mcp-access-stack",
                GITHUB_REPOSITORY_ID="1379020190", GITHUB_REPOSITORY_OWNER="iFael",
                GITHUB_REPOSITORY_OWNER_ID="185357494", GITHUB_ACTOR="iFael", GITHUB_ACTOR_ID="185357494",
                GITHUB_TRIGGERING_ACTOR="iFael", GITHUB_REF="refs/heads/main", GITHUB_REF_TYPE="branch",
                GITHUB_REF_PROTECTED="true", GITHUB_RUN_ATTEMPT="1", GITHUB_SHA=HEAD, GITHUB_WORKFLOW_SHA=HEAD,
                GITHUB_WORKFLOW_REF="iFael/mcp-access-stack/"+WORKFLOW+"@refs/heads/main",
                GITHUB_RUN_ID=str(RUN), EXPECTED_MAIN_SHA=HEAD, INTENT_SHA256=intent)


def execute(environment):
    text = (ROOT / WORKFLOW).read_text()
    script = textwrap.dedent(text.split("python3 -I -B -S - <<'PY'\n")[1].split("\n          PY\n")[0])
    with TemporaryDirectory() as folder:
        path = Path(folder) / "output"
        result = subprocess.run([sys.executable, "-I", "-B", "-S", "-"], input=script, cwd=folder,
                                env=dict(environment, GITHUB_OUTPUT=str(path)), text=True, timeout=8,
                                capture_output=True)
        return result.returncode, path.read_text() if path.exists() else "", result.stdout, result.stderr


class Proof(unittest.TestCase):
    def setUp(self):
        w = self.w = Window()
        r = w.record
        r.update(issuedAt=w.now-90_000, expiresAt=w.now+100_000)
        plan = compact(dict({k: r[k] for k in ("operationId", "expectedCurrentSha", "sourceCommitSha",
                                                "artifactSha256")}, pauseChannel=True,
                            expiresAtUnixSeconds=r["expiresAt"]//1000))
        r["planSha256"] = digest(plan)
        self.intent = Intent(plan, compact(r), uid(), w.policy["writerLeaseId"], "8"*64, "9"*64, None)
        self.n = self.intent.commitment(w.now)
        self.workflow = (ROOT / WORKFLOW).read_bytes()
        self.mark = self.intent.marker(RUN, w.now)
        self.run = dict(id=RUN, name="VM1 owner observation (no deployment)",
                        workflowPath=WORKFLOW, event="workflow_dispatch", status="completed",
                        conclusion="success", headBranch="main", headSha=HEAD, runNumber=3, runAttempt=1,
                        createdAt=utc(w.now-60_000), updatedAt=utc(w.now-10_000), url=BASE+str(RUN))
        self.ci = dict(self.run, id=RUN-2, runNumber=2, name="CI", event="push", workflowPath=".github/workflows/ci.yml",
                       createdAt=utc(w.now-600_000), updatedAt=utc(w.now-200_000), url=BASE+str(RUN-2))
        self.jobs = [
            dict(id=j, name=name, status="completed", conclusion="success", failedSteps=[],
                 startedAt=utc(w.now-start), completedAt=utc(w.now-end), url=f"{BASE}{RUN}/job/{j}")
            for j, name, start, end in [(81, "verify-vm1-intent", 55_000, 39_000), (82, self.mark, 38_000, 10_000)]
        ]
        self.ref = dict(ref="refs/heads/main", type="commit", sha=HEAD)
        self.history = []
        self.change = lambda: None
        self.clock = lambda: w.now
        self.checks = dict(owner="iFael", repository="mcp-access-stack", commitSha=HEAD, passed=True,
                           allCompleted=True, truncated=False, failingCount=0, pendingCount=0)

    def read(self, *, kind, owner, repository, perPage, **params):
        self.assertEqual((owner, repository, perPage), ("iFael", "mcp-access-stack", 100))
        self.history.append(kind)
        if kind == "refs":
            self.assertEqual(params, dict(refType="heads", prefix="main"))
            items = [self.ref]
        elif kind == "run_jobs":
            self.assertEqual(params, dict(runId=RUN))
            items = self.jobs
        else:
            self.assertEqual(kind, "workflow_runs")
            ci = params["workflow"] == "ci.yml"
            self.assertEqual(params, dict(workflow="ci.yml" if ci else "vm1-owner-intent.yml", headSha=HEAD,
                                          event="push" if ci else "workflow_dispatch", branch="main"))
            items = [self.ci if ci else self.run]
        reply = dict(kind=kind, page=1, items=deepcopy(items))
        if kind == "run_jobs":
            self.change()
        return reply

    def check(self, **params):
        self.assertEqual(params, dict(owner="iFael", repository="mcp-access-stack", commitSha=HEAD))
        return deepcopy(self.checks)

    def observe(self, **changes):
        args = dict(intent=self.intent, run_id=RUN, workflow=self.workflow, github_read=self.read,
                    github_get_commit_checks=self.check, now_ms=self.clock,
                    get_current_user=lambda: self.w.user, get_repository=self.w.repository)
        return observe(**{**args, **changes})

    def test_dispatch_uses_observed_run_name_not_the_workflow_label(self):
        self.assertIn("run-name: " + self.run["name"], self.workflow.decode().splitlines())
        self.assertFalse(self.observe()["authorizes"])
        for name in ("VM1 owner observation", "VM1 owner observation (no deployment) ", "CI"):
            self.run["name"] = name
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.observe()

    def test_two_jobs_bind_exact_bytes_without_approval(self):
        self.assertEqual(WORKFLOW_SHA256, sha256(self.workflow).hexdigest())
        result = self.observe()
        self.assertEqual(result, dict(kind="vm1-owner-observation-v1", mainSha=HEAD, intentSha256=self.n,
                                      runId=RUN, marker=self.mark, authorizes=False))
        self.assertEqual(self.history.count("refs"), 2)
        self.assertGreaterEqual(self.history.count("workflow_runs"), 3)
        self.assertEqual(self.history.count("run_jobs"), 1)
        self.assertEqual(execute(runner(self.n)), (0, "digest="+self.mark.removeprefix("vm1-intent-")+"\n", "", ""))
        self.assertEqual(self.observe(), result)  # Re-reading is not a new decision or consumption.

    def test_runner_has_no_other_authority(self):
        raw = self.workflow.decode()
        for unsafe in ("secrets.", "github.token", "uses:", "environment:", "write-all", "id-token:",
                       "pull_request:", "push:", "continue-on-error", "workflow_call:", "always()"):
            self.assertNotIn(unsafe, raw.lower())
        self.assertIn("permissions: {}", raw)
        self.assertIn("name: vm1-intent-${{ needs.verify.outputs.digest }}", raw)
        self.assertIn("needs: verify", raw)
        self.assertNotIn("${{", raw.split("python3 -I -B -S -")[1].split("\n          PY\n")[0])

    def test_script_rejects_other_origins_and_unsafe_inputs(self):
        good = runner(self.n)
        bad = [(k, "") for k in good] + [(k, v+"x") for k, v in good.items()]
        bad += [("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_RUN_ID", "01"), ("GITHUB_RUN_ID", "9007199254740992"),
                ("GITHUB_ACTOR_ID", "185357495"), ("GITHUB_REF_PROTECTED", "false"),
                ("EXPECTED_MAIN_SHA", "b"*40), ("INTENT_SHA256", "0"*64),
                ("INTENT_SHA256", "A"*64), ("INTENT_SHA256", self.n+"\n"),
                ("INTENT_SHA256", "\n::warning::bad"), ("INTENT_SHA256", "$(exit 0)")]
        for key, value in bad:
            with self.subTest(key=key, value=value):
                code, output, stdout, stderr = execute({**good, key:value})
                self.assertNotEqual(code, 0)
                self.assertEqual((output, stdout, stderr), ("", "", ""))

    def test_plan_and_scope_are_not_interchangeable(self):
        for bad in [dict(plan=self.intent.plan+b"\n"), dict(challenge="0"*64), dict(decision_id=uid()),
                    dict(lease_id=uid()), dict(supervisor_sha256="3"*64), dict(challenge="a"*64),
                    dict(handover=b"{}"), dict(decision_id=self.w.record["operationId"])]:
            with self.subTest(keys=bad.keys()), self.assertRaises(ValueError):
                self.observe(intent=replace(self.intent, **bad))
        r = self.w.record
        for field, wrong in dict(kind="fake", action="deploy", issuedAt=True, expiresAt=self.w.now,
                                 issuer="https://elsewhere.example", bootId="0"*32, subject=self.w.owner,
                                 expectedCurrentSha="9"*40, previousManifestSha256="1"*64, repositoryId="other",
                                 stageSha256="4"*64, rolesSha256="3"*64, rehearsalSha256="9"*64,
                                 manifestSha256="a"*64, pinsSha256="4"*64, ownerId="usr_"+uid(),
                                 operationId=uid(), unexpected=True).items():
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.observe(intent=replace(self.intent, membership=compact({**r, field:wrong})))
        for action in ("activate", "revert"):
            intent = replace(self.intent, membership=compact(dict(r, action=action)))
            with self.assertRaises(ValueError):
                intent.commitment(self.w.now)
            with self.assertRaises(ValueError):
                replace(intent, plan=None).commitment(self.w.now)

    def test_handover_uses_fresh_window_and_exact_approved_receipt_scope(self):
        # Preparation has expired. Only independent later decisions bind the receipt.
        now = self.w.now + 900_000
        hashes = {self.n}
        for action in ("activate", "revert"):
            r = dict(self.w.record, action=action, issuedAt=now-10_000, expiresAt=now+90_000)
            scope = dict({k: r[k] for k in BINDING}, purpose=f"uc-vm1-sealed-{action}-v1",
                         ledgerPath=str(PRIVATE_LEDGER), ledgerSha256="6"*64, snapshotSha256="a"*64,
                         receiptSha256="9"*64, boot=r["bootId"])
            bound = replace(self.intent, membership=compact(r), plan=None, handover=compact(scope))
            hashes.add(bound.commitment(now))
            for field, wrong in dict(boot="9"*32, purpose="uc-vm1-sealed-prepare-v1", ownerId="usr_"+uid(),
                                     receiptSha256="0"*64, ledgerPath="/other", artifactSha256="d"*64,
                                     operationId=uid(), planSha256="a"*64, extra=True).items():
                with self.subTest(field=field), self.assertRaises(ValueError):
                    replace(bound, handover=compact({**scope,field:wrong})).commitment(now)
            self.assertNotEqual(replace(bound, handover=compact(dict(scope, receiptSha256="8"*64))).commitment(now),
                                bound.commitment(now))
            with self.assertRaises(ValueError):
                replace(bound, plan=self.intent.plan).commitment(now)
        self.assertEqual(len(hashes), 3)
        with self.assertRaises(ValueError):
            self.intent.commitment(now)

    def test_wrong_run_jobs_and_ci(self):
        for row, updates in [
            (self.run, dict(id=RUN+1, name="CI", workflowPath="other", event="push", url=BASE+"42",
                            status="queued", conclusion="skipped", headBranch="candidate", headSha="b"*40,
                            runAttempt=True, runNumber=0, createdAt=utc(self.w.now-110_000),
                            updatedAt=utc(self.w.now+1000))),
            (self.ci, dict(runAttempt=2, conclusion="failure", event="pull_request", headSha="c"*40,
                           updatedAt=utc(self.w.now))),
            (self.jobs[0], dict(url=BASE+"42/job/81", id=True, status="pending", conclusion="skipped",
                                completedAt=utc(self.w.now-29_000), failedSteps=["failed"])),
            (self.jobs[1], dict(name="vm1-intent-"+"a"*64, conclusion="failure", completedAt="???", id=81)),
            (self.ref, dict(type="tag", sha="d"*40)),
            (self.checks, dict(passed=1, truncated=True, allCompleted=False, failingCount=1, pendingCount=1))]:
            for field, wrong in updates.items():
                with self.subTest(field=field, wrong=wrong), self.assertRaises(ValueError):
                    old = row[field]
                    try:
                        row[field] = wrong
                        self.observe()
                    finally:
                        row[field] = old

    def test_identity_and_membership_are_live_on_both_sides(self):
        for change in (lambda: self.w.user.update(id="usr_"+uid()),
                       lambda: self.w.repo.update(role="member"),
                       lambda: self.w.repo.update(id="unrelated"),
                       lambda: self.w.repo.update(name="other")):
            self.setUp()
            self.change = change
            with self.assertRaises(ValueError):
                self.observe()
        self.setUp()
        wrong = dict(self.w.user, id="usr_"+uid())
        with self.assertRaises(ValueError):
            self.observe(get_current_user=lambda: wrong)
        self.assertFalse(self.history)
        reads = iter([self.w.user, wrong, self.w.user, self.w.user])
        with self.assertRaises(ValueError):
            self.observe(get_current_user=lambda: next(reads))

    def test_readback_changes_missing_and_extra_evidence(self):
        for change in (lambda: self.run.update(runAttempt=2), lambda: self.ref.update(sha="9"*40),
                       lambda: self.checks.update(passed=False), lambda: self.run.update(runNumber=5),
                       lambda: setattr(self.w, "now", self.w.now+120_000),
                       lambda: setattr(self.w, "now", self.w.now-1000)):
            self.setUp()
            self.change = change
            with self.assertRaises(ValueError):
                self.observe()
        self.setUp()
        for kwargs in [dict(workflow=self.workflow+b"\n"), dict(run_id=True),
                       dict(github_read=lambda **p: dict(self.read(**p), nextPage=2)),
                       dict(github_read=lambda **p: dict(self.read(**p), truncated=True)),
                       dict(github_read=lambda **p: None), dict(github_get_commit_checks=lambda **p: {})]:
            with self.assertRaises(ValueError):
                self.observe(**kwargs)
        self.jobs.append(self.jobs[0])
        with self.assertRaises(ValueError):
            self.observe()
        self.jobs = self.jobs[:1]
        with self.assertRaises(ValueError):
            self.observe()


if __name__ == "__main__":
    unittest.main()
