"""Offline tests of the manual witness and disabled host path. No provider access."""
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from concurrent.futures import Future, ThreadPoolExecutor
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import PRIVATE_LEDGER, PURPOSE
from vm1_authority import ADMIN, compact, digest, protected_bytes
import vm1_first_files as files
from maintenance_with_sealed_slot import pointer_intent, read_pointer_record, save_receipt, validate_checkpoint
from sealed_slot import ARCHIVE, PLAN, plan_bytes
from vm1_coordinator import Coordinator
from vm1_handover import approve_scope, consumed, resolve
import vm1_first_update as first
import vm1_connector_peer as connector
from vm1_membership import BINDING, continuity
from vm1_membership_test import Window, uid
from vm1_first_channel import LocalOwnerChannel, LocalOwnerStream
import vm1_owner_intent_test as observation
from vm1_preparer_bundle import SUPERVISOR
from vm1_provision import LEGACY_RELEASE, ORIGINAL_POINTER

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / first.PATH
RUN, HEAD = observation.RUN, observation.HEAD
OBSERVATION = 52058944109


def script(env):
    workflow = TEMPLATE.read_text()
    code = textwrap.dedent(workflow.split("python3 -I -B -S - <<'PY'\n")[1].split("\n          PY\n")[0])
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "output"
        result = subprocess.run([sys.executable, "-I", "-B", "-S", "-"], input=code, cwd=folder,
                                env=dict(env, GITHUB_OUTPUT=str(path)), text=True, timeout=8, capture_output=True)
        return result.returncode, path.read_text() if path.exists() else "", result.stdout, result.stderr


class ManualWitness(unittest.TestCase):
    def test_exact_manual_workflow_is_isolated_from_the_host(self):
        self.assertEqual(first.PATH, ".github/workflows/vm1-first-owner.yml")
        self.assertTrue(stat.S_ISREG(TEMPLATE.lstat().st_mode))
        self.assertFalse((ROOT / "tooling/vm1-first-owner.yml.in").exists())
        self.assertNotIn("vm1_first_update", SUPERVISOR)
        self.assertNotIn("vm1_first_files", SUPERVISOR)
        self.assertNotIn("vm1_first_session", SUPERVISOR)
        self.assertNotIn("vm1_first_channel", SUPERVISOR)
        self.assertNotIn("vm1_owner_intent", SUPERVISOR)
        self.assertEqual(digest(TEMPLATE.read_bytes()), first.TEMPLATE_SHA256)
        text = TEMPLATE.read_text()
        self.assertIn("\non:\n  workflow_dispatch:\n    inputs:\n", text)
        self.assertIn("permissions: {}", text.splitlines())
        self.assertIn("        default: no-action", text.splitlines())
        self.assertIn("run-name: VM1 first $" + "{{ inputs.phase }} $" + "{{ inputs.intent_sha256 }}",
                      text.splitlines())
        for forbidden in ("uses:", "secrets.", "environment:", "pull_request", "workflow_call", "id-token:",
                          "self-hosted", "checkout", "github.token", "write-all", "workflow_run:", "push:"):
            self.assertNotIn(forbidden, text)
        for item in (ROOT / ".github/workflows").iterdir():
            if item != TEMPLATE and item.suffix in (".yml", ".yaml"):
                self.assertNotIn("vm1-first-owner", item.read_text())

    def test_disjoint_phases_and_bound_owner(self):
        token = "5"*64
        env = dict(observation.runner(token), PHASE="prepare",
                   GITHUB_WORKFLOW_REF=f"iFael/mcp-access-stack/{first.PATH}@refs/heads/main")
        for phase in ("prepare", "activate", "revert"):
            with self.subTest(phase=phase):
                expected = first.marker(RUN, phase, HEAD, token)
                self.assertTrue(expected.startswith("vm1-first-"))
                self.assertEqual(script(dict(env, PHASE=phase)),
                                 (0, "digest=" + expected.removeprefix("vm1-first-") + "\n", "", ""))
        for key, bad in (("PHASE", "no-action"), ("PHASE", "observe"), ("PHASE", "activate\n"),
                         ("GITHUB_ACTOR_ID", "1"), ("GITHUB_TRIGGERING_ACTOR", "other"),
                         ("GITHUB_REPOSITORY_ID", "0"), ("GITHUB_REPOSITORY_OWNER_ID", "1"),
                         ("GITHUB_WORKFLOW_SHA", "c"*40), ("GITHUB_REF_PROTECTED", "false"),
                         ("GITHUB_REF", "refs/tags/main"), ("GITHUB_RUN_ATTEMPT", "2"),
                         ("GITHUB_WORKFLOW_REF", observation.runner(token)["GITHUB_WORKFLOW_REF"]),
                         ("GITHUB_RUN_ID", str(OBSERVATION)), ("INTENT_SHA256", "0"*64),
                         ("EXPECTED_MAIN_SHA", HEAD.upper()), ("GITHUB_EVENT_NAME", "push")):
            with self.subTest(key=key, value=bad):
                self.assertEqual(script(dict(env, **{key: bad})), (1, "", "", ""))


class Case:
    def __init__(self):
        self.obs = o = observation.Proof()
        o.setUp()
        self.w = w = o.w
        o.checks.update(totalCount=2, returnedCount=2, successfulCount=2, checks=[
            dict(id=j, name=name, status="completed", conclusion="success",
                 detailsUrl=f"{o.ci['url']}/job/{j}", startedAt="2033-05-18T03:24:10.000Z",
                 completedAt="2033-05-18T03:29:00.000Z")
            for j, name in ((31, "check"), (32, "main-linux-runtime"))])
        row = w.record
        self.op = row["operationId"]
        self.pin = continuity(row, o.intent.lease_id)
        self.auth = replace(w.authority, read=self.read)
        self.files = {self.auth.decisions / (self.op + ".json"): o.intent.plan}
        self.history = dict(locked=True, uninterrupted=True, rollbackVerified=True, legacyVerified=True,
                            operationIds=(), consumed=frozenset(), record=None, recordedAt=None,
                            originalPointer=ORIGINAL_POINTER, currentSha=LEGACY_RELEASE[0],
                            rehearsalSha256=row["rehearsalSha256"], bootId=w.boot,
                            supervisorSha256=o.intent.supervisor_sha256, stageSha256=w.stage)
        self.events = []
        self.on_read = lambda event: None
        self.extra = []
        self.dispatch(o.intent, RUN)

    def read(self, path):
        if path == self.auth.administration / "membership.json":
            return self.w.read(path)
        if path not in self.files:
            raise FileNotFoundError
        return self.files[path]

    def snapshot(self, *, challenge):
        assert challenge not in self.w.challenges
        self.w.challenges.add(challenge)
        return dict(deepcopy(self.history), challenge=challenge)

    def dispatch(self, intent, rid):
        w, o, r = self.w, self.obs, self.w.record
        self.intent = intent
        self.rid = rid
        self.action = a = r["action"]
        start, end = r["issuedAt"], r["expiresAt"]
        if a == "prepare":
            fields = dict({k: r[k] for k in BINDING}, ledgerPath=str(PRIVATE_LEDGER), purpose=PURPOSE,
                          continuitySha256=self.pin)
        else:
            fields = approve_scope(self.history["record"], a)
        self.decision = dict(fields, decisionId=intent.decision_id, issuedAt=start, expiresAt=end)
        self.decision_path = self.auth.decisions / (intent.decision_id + ".json")
        raw = self.files[self.decision_path] = compact(self.decision)
        self.value = first.commitment(intent, raw, w.now)
        self.mark = first.marker(rid, a, HEAD, self.value)
        self.run = dict(o.run, id=rid, workflowPath=first.PATH, name=f"VM1 first {a} {self.value}",
                        url=observation.BASE+str(rid), createdAt=observation.utc(w.now-60_000),
                        updatedAt=observation.utc(w.now-10_000))
        self.jobs = [dict(job, name=name, url=f"{observation.BASE}{rid}/job/{job['id']}",
                          startedAt=observation.utc(w.now-s), completedAt=observation.utc(w.now-e))
                     for job, name, s, e in zip(o.jobs, ("verify-vm1-intent", self.mark),
                                                (55_000, 38_000), (39_000, 10_000))]
        self.approval = uid()
        self.active = self.auth.administration / "active.json"
        self.side = self.auth.administration / ("first-"+self.approval+".json")
        grant = dict(fields, decisionId=intent.decision_id, approvalId=self.approval,
                     issuedAt=w.now-5000, expiresAt=end, decisionSha256=digest(raw))
        if a == "prepare":
            grant.pop("purpose")
        grant["kind"] = ADMIN if a == "prepare" else f"vm1-independent-{a}-v1"
        self.files[self.active] = compact(grant)
        self.proof = dict(kind=first.DOMAIN, operationId=self.op, action=a, mainSha=HEAD,
                          originalPointer=ORIGINAL_POINTER, continuitySha256=self.pin,
                          supervisorSha256=intent.supervisor_sha256, challengeSha256=digest(intent.challenge.encode()),
                          decisionId=intent.decision_id, decisionSha256=digest(raw),
                          approvalId=self.approval, approvalSha256=digest(self.files[self.active]),
                          runId=rid, marker=self.mark, intentSha256=self.value,
                          receiptSha256=fields.get("receiptSha256"), approvedAt=grant["issuedAt"])
        self.files[self.side] = compact(self.proof)

    def github(self, *, kind, owner, repository, perPage, **params):
        assert (owner, repository, perPage) == ("iFael", "mcp-access-stack", 100)
        self.events.append(kind)
        if kind == "refs":
            assert params == dict(refType="heads", prefix="main")
            items = [self.obs.ref]
        elif kind == "run_jobs":
            assert params == dict(runId=self.rid)
            items = self.jobs
        else:
            assert kind == "workflow_runs"
            ci = params["workflow"] == "ci.yml"
            assert params == dict(event="push" if ci else "workflow_dispatch", headSha=HEAD, branch="main",
                                  workflow="ci.yml" if ci else "vm1-first-owner.yml")
            items = [self.obs.ci] if ci else [self.run, *self.extra]
        reply = dict(kind=kind, page=1, items=deepcopy(items))
        self.on_read(kind)
        return reply

    def review(self, *, keep=False, **changes):
        args = dict(intent=self.intent, run_id=self.rid, workflow=TEMPLATE.read_bytes(), authority=self.auth,
                    sources=self.w.sources, roles=self.w.roles, boot=self.w.boot, stage=self.w.stage,
                    supervisor=self.intent.supervisor_sha256, snapshot=self.snapshot,
                    github_read=self.github, github_get_commit_checks=self.obs.check)
        verify = first._inspect if keep else first.qualify
        if self.auth.read == self.read:
            # Pure state-machine tests use the existing in-memory authority.
            with patch.object(first, "watch_for", return_value=lambda: None):
                return verify(**dict(args, **changes))
        return verify(**dict(args, **changes))


class Preparation(unittest.TestCase):
    def test_new_evidence_required_and_no_authorization(self):
        c = Case()
        self.assertNotEqual(c.obs.n, c.value)
        self.assertNotEqual(c.obs.mark, c.mark)
        c.w.sources = replace(c.w.sources, administrator=lambda: self.fail("no simulated Worker session"))
        before = deepcopy((c.files, c.history))
        self.assertEqual(c.review(), dict(action="prepare", runId=RUN, mainSha=HEAD,
                                          intentSha256=c.value, authorizes=False))
        self.assertEqual(before, (c.files, c.history))
        self.assertEqual(c.events.count("run_jobs"), 2)
        self.assertGreaterEqual(len(c.w.challenges), 4)

    def test_observation_never_becomes_a_decision(self):
        c = Case()
        with self.assertRaises(ValueError):
            c.review(run_id=OBSERVATION)
        with self.assertRaises(ValueError):
            c.review(workflow=c.obs.workflow)
        with self.assertRaises(ValueError):
            c.review(workflow=TEMPLATE.read_bytes()+b"\n")
        c.run = c.obs.run
        c.jobs = c.obs.jobs
        with self.assertRaises(ValueError):
            c.review()

    def test_live_approval_revocation_and_owner_loss(self):
        for event in ("owner", "role", "grant", "side", "modified", "decision", "plan", "membership",
                      "approval-date", "rehearsal", "challenge", "exclusion", "boot", "authority", "lease"):
            c = Case()

            def mutate(kind):
                if kind != "run_jobs" or c.events.count(kind) != 1:
                    return
                if event == "owner":
                    c.w.user["id"] = "usr_"+uid()
                elif event == "role":
                    c.w.repo["role"] = "editor"
                elif event == "membership":
                    c.w.extra = b"\n"
                elif event == "modified":
                    c.files[c.side] += b"\n"
                elif event == "approval-date":
                    c.w.now += 100_000
                elif event == "exclusion":
                    c.w.policy["controls"]["otherWriters"] = "allowed"
                elif event == "challenge":
                    c.w.policy["challenge"] = "0"*64
                elif event == "lease":
                    c.w.policy["writerLeaseId"] = uid()
                elif event == "rehearsal":
                    c.w.policy["rehearsalSha256"] = "1"*64
                elif event == "boot":
                    c.history["bootId"] = "1"*32
                elif event == "authority":
                    c.history["locked"] = False
                else:
                    path = {"grant": c.active, "side": c.side, "decision": c.decision_path,
                            "plan": c.auth.decisions / (c.op+".json")}[event]
                    del c.files[path]

            c.on_read = mutate
            with self.subTest(lost=event), self.assertRaises(ValueError):
                c.review()

    def test_exclusive_proof_surrounds_every_observation(self):
        for key in ("writerLeaseId", "denials", "legacy", "channel", "controls", "rehearsalSha256"):
            c = Case()
            c.w.policy.pop(key)
            with self.subTest(missing=key), self.assertRaises(ValueError):
                c.review()
        for event in ("user", "policy", "repository"):
            c = Case()
            def lose(event_name):
                if event_name == event:
                    c.files.pop(c.active, None)
            c.w.update = lose
            with self.subTest(event=event), self.assertRaises(ValueError):
                c.review()
        c = Case()
        c.w.controls["schema"] = 5.0
        with self.assertRaises(ValueError):
            c.review()

    def test_no_other_origin_replay_or_partial_host_evidence(self):
        for key, value in (("consumed", frozenset([uid()])), ("operationIds", (uid(),)), ("record", {}),
                           ("locked", 1), ("uninterrupted", False), ("rollbackVerified", False),
                           ("originalPointer", "b"*64), ("currentSha", HEAD), ("legacyVerified", False),
                           ("rehearsalSha256", "1"*64), ("supervisorSha256", "2"*64), ("stageSha256", "2"*64)):
            c = Case()
            c.history[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                c.review()
            self.assertEqual(c.events, [])
        c = Case()
        for args in (dict(boot="3"*32), dict(supervisor="9"*64), dict(stage="1"*64),
                     dict(roles=dict(c.w.roles, producer_uid=c.w.roles["controller_uid"])),
                     dict(intent=replace(c.intent, lease_id=uid())),
                     dict(intent=replace(c.intent, challenge="a"*64)),
                     dict(authority=replace(c.auth, ledger=Path("/elsewhere")))):
            with self.subTest(field=tuple(args)), self.assertRaises(ValueError):
                c.review(**args)

    def test_grant_is_bound_to_dispatch_and_follows_it(self):
        for key, value in (("marker", "x"), ("intentSha256", "0"*64), ("approvedAt", True),
                           ("runId", RUN+8), ("action", "activate"), ("decisionId", uid()),
                           ("receiptSha256", "3"*64), ("approvalSha256", "8"*64), ("extra", True)):
            c = Case()
            c.files[c.side] = compact(dict(c.proof, **{key: value}))
            with self.subTest(key=key), self.assertRaises(ValueError):
                c.review()
        c = Case()
        c.run["updatedAt"] = observation.utc(c.proof["approvedAt"])
        with self.assertRaises(ValueError):
            c.review()

    def test_latest_exact_dispatch_ci_and_jobs(self):
        for code in ("rerun", "duplicate", "attempt", "workflow", "sha", "job", "truncated", "late",
                     "actor-proof", "empty", "ref", "before", "future", "swap", "wrong_marker", "partial"):
            c = Case()
            if code == "rerun":
                c.run["runAttempt"] = 2
            elif code == "duplicate":
                c.extra = [dict(c.run, id=RUN-1, runNumber=1)]
            elif code == "attempt":
                c.obs.ci["runAttempt"] = True
            elif code == "workflow":
                c.run["workflowPath"] = observation.WORKFLOW
            elif code == "sha":
                c.run["headSha"] = "b"*40
            elif code == "job":
                c.jobs[-1]["conclusion"] = "skipped"
            elif code == "truncated":
                c.obs.checks["truncated"] = True
            elif code == "late":
                c.obs.ci["updatedAt"] = c.run["createdAt"]
            elif code == "actor-proof":
                c.jobs[0]["name"] = "approve"
            elif code == "empty":
                c.jobs.clear()
            elif code == "ref":
                c.obs.ref["sha"] = "1"*40
            elif code == "before":
                c.run["createdAt"] = observation.utc(c.decision["issuedAt"])
            elif code == "future":
                c.run["updatedAt"] = observation.utc(c.w.now+1000)
            elif code == "swap":
                c.on_read = lambda event: c.run.update(runNumber=6) if event == "run_jobs" else None
            elif code == "wrong_marker":
                c.jobs[-1]["name"] = c.obs.mark
            else:
                c.extra = [dict(c.run, id=RUN-j, name=str(j), runNumber=1) for j in range(1, 100)]
            with self.subTest(reason=code), self.assertRaises(ValueError):
                c.review()


def prepared(c):
    plan, binding = c.auth.resolve()
    intent = pointer_intent(plan, binding["planSha256"])

    def entry(inode, mode):
        return [1, inode, mode, os.geteuid(), os.getegid()]

    slot = dict(root=entry(1, stat.S_IFDIR | 0o700), files={
        ARCHIVE: [entry(2, stat.S_IFREG | 0o444), intent["artifactSha256"]],
        PLAN: [entry(3, stat.S_IFREG | 0o444), digest(plan_bytes(intent))]})
    record = dict(plan, planSha256=binding["planSha256"], authority=binding, pointerIntent=intent,
                  status="succeeded", phase="prepared", sealedSlot=slot, channelWasActive=True,
                  sealedAdminAnchor=dict(boot=c.w.boot, previous=""), sealedAdminPhase="sealed_stopped",
                  sealedInvocationId="a"*32, sealedAdminObservedInvocation="a"*32,
                  stageFingerprint="2"*64, ledgerSha256="d"*64, snapshotSha256="e"*64)
    validate_checkpoint(record)
    return record


def next_phase(c, record, action):
    validate_checkpoint(record)
    ids = {c.op, record["authority"]["decisionId"], record["authority"]["approvalId"]}
    if "activate" in record:
        ids.update((record["activate"]["decisionId"], record["activate"]["approvalId"]))
    c.history.update(record=record, recordedAt=c.w.now, consumed=frozenset(ids),
                     operationIds=(c.op,), currentSha=HEAD)
    c.w.now += 210_000
    c.w.record.update(action=action, issuedAt=c.w.now-90_000, expiresAt=c.w.now+100_000)
    intent = replace(c.intent, plan=None, membership=compact(c.w.record), decision_id=uid(),
                     challenge=digest(uid().encode()), handover=compact(approve_scope(record, action)))
    c.dispatch(intent, c.rid+1)


def activated(c, record, phase="verified"):
    proof = resolve(c.auth, record, "activate")
    if phase == "verified":
        proof.update(api="b"*32, channel="c"*32)
    updated = dict(record, activate=dict(proof, phase=phase))
    validate_checkpoint(updated)
    return updated


class Handover(unittest.TestCase):
    def test_three_fresh_owner_and_admin_decisions(self):
        c = Case()
        results = [c.review()]
        r = prepared(c)
        next_phase(c, r, "activate")
        results.append(c.review())
        next_phase(c, activated(c, r), "revert")
        results.append(c.review())
        self.assertEqual([i["action"] for i in results], ["prepare", "activate", "revert"])
        self.assertEqual(len({i["runId"] for i in results}), 3)
        self.assertEqual(len({i["intentSha256"] for i in results}), 3)
        self.assertFalse(any(i["authorizes"] for i in results))

    def test_reversal_before_start_and_after_interrupted_activation(self):
        for started in (False, True):
            c = Case()
            r = prepared(c)
            if started:
                next_phase(c, r, "activate")
                r = activated(c, r, "start_api")
            next_phase(c, r, "revert")
            self.assertFalse(c.review()["authorizes"])

    def test_real_consumption_survives_archiving(self):
        c = Case()
        plan, binding = c.auth.resolve()
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder)
            host = SimpleNamespace(state=state, runtime=state, artifacts=state, authority=c.auth)
            coordinator = Coordinator(host, plan, binding)
            self.assertFalse(c.review()["authorizes"])
            coordinator.consume()
            save_receipt(coordinator.path, prepared(c))
            validate_checkpoint(read_pointer_record(coordinator.path))
            coordinator.path.rename(state / "archived")
            ids = frozenset(path.name for path in coordinator.consumed())
            consumed(state / "consumed", ids)
            c.history["consumed"] = ids
            with self.assertRaises(ValueError):
                c.review()
            with self.assertRaises(FileExistsError):
                coordinator.consume()

    def test_missing_or_inconsistent_predecessor(self):
        for key in ("counterproof", "extra", "lost", "new_boot", "continuity", "snapshot", "ledger",
                    "operation", "old_pointer", "future", "changed", "same_run", "alternate_flow"):
            c = Case()
            side, grant = c.side, c.proof
            r = prepared(c)
            next_phase(c, r, "activate")
            if key == "counterproof":
                del c.files[side]
            elif key == "extra":
                c.history["consumed"] |= {uid()}
            elif key == "lost":
                c.history["consumed"] -= {c.op}
            elif key == "new_boot":
                r["sealedAdminAnchor"]["boot"] = "a"*32
            elif key == "continuity":
                r["authority"]["continuitySha256"] = "a"*64
            elif key in ("snapshot", "ledger"):
                r[key+"Sha256"] = "7"*64
            elif key == "operation":
                c.history["operationIds"] = (c.op, uid())
            elif key == "old_pointer":
                c.history["currentSha"] = LEGACY_RELEASE[0]
            elif key == "future":
                c.history["recordedAt"] = c.w.now
            elif key == "changed":
                c.on_read = lambda event: r.update(stageFingerprint="6"*64) if event == "run_jobs" else None
            elif key == "same_run":
                c.files[side] = compact(dict(grant, runId=c.rid,
                    marker=first.marker(c.rid, "prepare", HEAD, grant["intentSha256"])))
            else:
                c.files[side] = compact(dict(grant, kind="vm1-owner-observation-v1"))
            with self.subTest(key=key), self.assertRaises(ValueError):
                c.review()

    def test_cannot_activate_again_or_ignore_recorded_activation_on_revert(self):
        c = Case()
        r = prepared(c)
        next_phase(c, r, "activate")
        used = activated(c, r)
        next_phase(c, used, "activate")
        with self.assertRaises(ValueError):
            c.review()
        next_phase(c, used, "revert")
        c.history["record"] = r
        with self.assertRaises(ValueError):
            c.review()


class ProviderFailure(unittest.TestCase):
    def test_complete_consistent_checks_are_required(self):
        for code in ("empty", "more", "pending", "wrong-run", "missing", "changed", "count-bool", "renamed"):
            c = Case()
            report = c.obs.checks
            check, other = report["checks"]
            if code == "empty":
                report.update(checks=[], totalCount=0, returnedCount=0, successfulCount=0)
            elif code == "more":
                report["totalCount"] = 3
            elif code == "pending":
                other.update(status="running", conclusion=None)
            elif code == "wrong-run":
                check["detailsUrl"] = f"{observation.BASE}{RUN}/job/{check['id']}"
            elif code == "missing":
                del report["successfulCount"]
            elif code == "changed":
                c.on_read = lambda event: other.update(name="other") if event == "run_jobs" else None
            elif code == "count-bool":
                report["returnedCount"] = True
            else:
                check["name"] = "other"
            with self.subTest(code=code), self.assertRaises(ValueError):
                c.review()

    def test_no_raw_transport_error(self):
        def unavailable(**kwargs):
            raise RuntimeError("sensitive test failure")
        c = Case()
        for callback in ("github_get_commit_checks", "github_read", "snapshot"):
            with self.subTest(callback=callback), self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                c.review(**{callback: unavailable})


def preparing(c, record):
    reserved = dict(c.auth.resolve()[0], planSha256=record["planSha256"], authority=record["authority"],
                    channelWasActive=True, phase="reserved", status="running")
    yield reserved
    staged = dict(reserved, sealedSlot=record["sealedSlot"])
    yield staged
    anchored = dict(staged, sealedAdminAnchor=record["sealedAdminAnchor"])
    for step in ("sealed_ready", "start_claimed"):
        yield dict(anchored, sealedAdminPhase=step)
    signal = dict(anchored, sealedAdminObservedInvocation=record["sealedInvocationId"])
    for step in ("sealed_exited", "stop_claimed", "sealed_stopped"):
        yield dict(signal, sealedAdminPhase=step)
    cleaned = dict(signal, sealedAdminPhase="sealed_stopped", sealedInvocationId=record["sealedInvocationId"])
    yield cleaned
    checked = dict(cleaned, stageFingerprint=record["stageFingerprint"])
    for step in ("reserved", "pausing", "paused"):
        yield dict(checked, phase=step)
    saved = dict(checked, ledgerSha256=record["ledgerSha256"], snapshotSha256=record["snapshotSha256"])
    for step in ("snapshot_verified", "installing"):
        yield dict(saved, phase=step)


def claim(c, *, advance=True):
    phase = c.review(keep=True)
    c.history.update(consumed=c.history["consumed"] | {c.op, c.intent.decision_id, c.approval},
                     operationIds=(c.op,))
    if c.action == "prepare":
        record = prepared(c)
        record.update(status="running", phase="installing")
        c.history.update(recordedAt=c.w.now)
        if advance:
            for evidence in preparing(c, record):
                c.history["record"] = evidence
                phase.check_claimed(evidence)
    else:
        record = deepcopy(c.history["record"])
        phase.check_claimed(record)
        proof = resolve(c.auth, record, c.action)
        record[c.action] = dict(proof, phase="release_api" if c.action == "activate" else "fence")
    validate_checkpoint(record)
    c.history.update(record=deepcopy(record), recordedAt=c.w.now)
    return phase, record


class LiveClaim(unittest.TestCase):
    def test_loss_after_consumption_is_final_for_that_window(self):
        for loss in ("admin", "owner", "lease", "origin", "rollback", "history", "lock", "current",
                     "receipt", "role", "run", "boot", "deadline", "tamper"):
            c = Case()
            phase, record = claim(c)
            self.assertIsNone(phase.check_claimed(record))
            before = deepcopy((c.files, c.history, c.w.user, c.w.policy, c.w.repo, c.run, c.w.now))
            if loss == "admin":
                del c.files[c.active]
            if loss == "owner":
                c.w.user["id"] = "usr_"+uid()
            if loss == "lease":
                c.w.policy["writerLeaseId"] = uid()
            if loss == "origin":
                c.history["originalPointer"] = "1"*64
            if loss == "rollback":
                c.history["rollbackVerified"] = False
            if loss == "history":
                c.history["consumed"] -= {c.approval}
            if loss == "lock":
                c.history["locked"] = False
            if loss == "current":
                c.history["currentSha"] = "e"*40
            if loss == "receipt":
                c.history["record"]["stageFingerprint"] = "f"*64
            if loss == "role":
                c.w.repo["role"] = "member"
            if loss == "run":
                c.run["runAttempt"] = 2
            if loss == "boot":
                c.history["bootId"] = "1"*32
            if loss == "deadline":
                c.w.now += 200_000
            if loss == "tamper":
                c.files[c.side] += b"\n"
            with self.subTest(loss=loss), self.assertRaises(ValueError):
                phase.check_claimed(record)
            c.files, c.history, c.w.user, c.w.policy, c.w.repo, c.run, c.w.now = before
            with self.subTest(restored=loss), self.assertRaises(ValueError):
                phase.check_claimed(record)
            with self.assertRaises(ValueError):
                c.review(keep=True)

    def test_claimed_handover_and_terminal_cannot_be_reused(self):
        c = Case()
        phase, record = claim(c)
        phase.check_claimed(record)
        c.history["currentSha"] = HEAD
        phase.check_claimed(record)
        r = dict(record, status="succeeded", phase="prepared")
        c.history["record"] = r
        phase.check_claimed(r)
        with self.assertRaises(ValueError):
            phase.check_claimed(r)
        for action in ("activate", "revert"):
            next_phase(c, r, action)
            window, running = claim(c)
            window.check_claimed(running)
            for step in (["switch", "release_api"] if action == "revert" else []) + [
                    "start_api", "release_channel", "start_channel"]:
                if step == "release_api":
                    c.history["currentSha"] = LEGACY_RELEASE[0]
                row = dict(running[action], phase=step)
                if step in ("release_channel", "start_channel"):
                    row["api"] = "a"*32
                c.history["record"] = dict(running, **{action: row})
                window.check_claimed(c.history["record"])
            r = dict(running, **{action: dict(running[action], phase="verified", api="a"*32, channel="b"*32)})
            c.history["record"] = r
            window.check_claimed(r)
            with self.assertRaises(ValueError):
                window.check_claimed(r)

    def test_claim_must_belong_to_the_reviewed_window(self):
        for action in ("prepare", "activate", "revert"):
            c = Case()
            if action != "prepare":
                next_phase(c, prepared(c), action)
            phase, record = claim(c)
            binding = record["authority" if action == "prepare" else action]
            binding["decisionSha256"] = "e"*64
            c.history["record"] = deepcopy(record)
            with self.subTest(action=action), self.assertRaises(ValueError):
                phase.check_claimed(record)

    def test_exact_marker_pair_before_first_handover_write_then_no_regression(self):
        for action in ("activate", "revert"):
            c = Case()
            r = prepared(c)
            next_phase(c, r, action)
            initial = c.history["recordedAt"]
            phase, active = claim(c)
            c.history.update(record=r, recordedAt=initial)
            phase.check_claimed(r)
            c.history.update(record=active, recordedAt=c.w.now)
            phase.check_claimed(active)
            c.history.update(record=r, recordedAt=initial)
            with self.subTest(action=action), self.assertRaises(ValueError):
                phase.check_claimed(r)

    def test_pointer_cannot_switch_back_or_change_within_a_check(self):
        c = Case()
        phase, record = claim(c)
        c.history["currentSha"] = HEAD
        phase.check_claimed(record)
        c.history["currentSha"] = LEGACY_RELEASE[0]
        with self.assertRaises(ValueError):
            phase.check_claimed(record)
        c = Case()
        phase, record = claim(c)
        c.on_read = lambda event: c.history.update(currentSha=HEAD) if event == "run_jobs" else None
        with self.assertRaises(ValueError):
            phase.check_claimed(record)

    def test_phase_cannot_regress_after_start(self):
        c = Case()
        next_phase(c, prepared(c), "activate")
        phase, record = claim(c)
        phase.check_claimed(record)
        record["activate"]["phase"] = "start_api"
        c.history["record"] = record
        phase.check_claimed(record)
        record["activate"]["phase"] = "release_api"
        with self.assertRaises(ValueError):
            phase.check_claimed(record)

    def test_plan_deadline_and_recorded_evidence_cannot_drift(self):
        for change in ("expires", "channel", "snapshot", "ledger", "pointer", "verifier"):
            c = Case()
            phase, record = claim(c)
            phase.check_claimed(record)
            if change == "expires":
                record["expiresAtUnixSeconds"] += 1
            if change == "channel":
                record["channelWasActive"] = False
            if change == "snapshot":
                record["snapshotSha256"] = "c"*64
            if change == "ledger":
                record["ledgerSha256"] = "a"*64
            if change == "pointer":
                del record["pointerIntent"]
            if change == "verifier":
                record["sealedInvocationId"] = record["sealedAdminObservedInvocation"] = "f"*32
            c.history["record"] = deepcopy(record)
            with self.subTest(change=change), self.assertRaises(ValueError):
                phase.check_claimed(record)

    def test_slot_is_transient_only_after_a_matching_reservation(self):
        for mode in ("missing", "wrong", "extra", "rewind", "drop", "skipped"):
            c = Case()
            phase, record = claim(c, advance=False)
            reserved, staged, ready, start, *_ = preparing(c, record)
            with self.assertRaises(ValueError):
                validate_checkpoint(staged)

            def feed(r):
                c.history["record"] = deepcopy(r)
                phase.check_claimed(r)

            if mode != "missing":
                feed(reserved)
            if mode == "wrong":
                staged["sealedSlot"]["files"][ARCHIVE][1] = "5"*64
            if mode == "extra":
                staged["unexpected"] = True
            if mode in ("wrong", "extra", "missing"):
                with self.subTest(mode=mode), self.assertRaises(ValueError):
                    feed(staged)
                continue
            feed(staged)
            if mode == "rewind":
                feed(ready)
                feed(start)
            with self.subTest(mode=mode), self.assertRaises(ValueError):
                feed(dict(rewind=ready, drop=reserved, skipped=record)[mode])

    def test_handover_cannot_jump_directly_to_verified(self):
        for action in ("activate", "revert"):
            c = Case()
            next_phase(c, prepared(c), action)
            phase, record = claim(c)
            phase.check_claimed(record)
            record[action].update(phase="verified", api="b"*32, channel="c"*32)
            c.history["record"] = record
            if action == "revert":
                c.history["currentSha"] = LEGACY_RELEASE[0]
            with self.subTest(action=action), self.assertRaises(ValueError):
                phase.check_claimed(record)


class FileRevocation(unittest.TestCase):
    @contextmanager
    def files(self, action="prepare"):
        c = Case()
        if action != "prepare":
            previous = prepared(c)
            next_phase(c, previous, "activate")
            if action == "revert":
                next_phase(c, activated(c, previous), "revert")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            docs = {**c.files, c.auth.administration / "membership.json": c.intent.membership}
            decisions, admin = root / "decisions", root / "administration"
            for directory in (decisions, admin):
                directory.mkdir(mode=0o700)
            for path, raw in docs.items():
                dest = root / path.parent.name / path.name
                dest.write_bytes(raw)
                dest.chmod(0o600)

            def directory_check(path):
                self.assertIn(path, (decisions, admin))
                info = path.lstat()
                self.assertTrue(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
                                and stat.S_IMODE(info.st_mode) == 0o700)

            def read(path):
                return protected_bytes(path, directory=directory_check)

            c.auth = replace(c.auth, decisions=decisions, administration=admin, read=read)
            # Only the temporary test roots and UID differ. Watch real Linux events.
            with patch.object(files, "protected_directory", directory_check), patch.object(files, "protected_bytes", read):
                yield c

    @contextmanager
    def observed(self, action="prepare"):
        with self.files(action) as c, files.watch_decisions(c.auth) as guarded:
            c.auth = guarded
            yield c

    @contextmanager
    def invalidated(self, action="prepare"):
        finished = False
        with self.assertRaises(ValueError), self.observed(action) as c:
            yield c
            finished = True
        self.assertTrue(finished, "expected a second refusal on context exit")

    def test_unwatched_untrusted_and_rebound_reader_rejected(self):
        with self.files() as c:
            with self.assertRaises(ValueError):
                c.review()
            with self.assertRaises(ValueError), files.watch_decisions(replace(c.auth, read=lambda p: b"")):
                self.fail("accepted untrusted reader")
            with files.watch_decisions(c.auth) as guarded:
                c.auth = replace(guarded, administration=guarded.administration.parent / "other")
                with self.assertRaises(ValueError):
                    c.review()

    def test_unchanged_files_and_context_exit(self):
        with self.observed() as c:
            self.assertFalse(c.review()["authorizes"])
            phase, record = claim(c)
            phase.check_claimed(record)
        with self.assertRaises(ValueError):
            phase.check_claimed(record)

    def test_transient_admin_revocation_is_permanent(self):
        for action in ("prepare", "activate", "revert"):
            for change in ("recreate", "move", "rewrite", "metadata"):
                with self.subTest(action=action, change=change), self.invalidated(action) as c:
                    phase, record = claim(c)
                    phase.check_claimed(record)
                    path = c.auth.administration / "active.json"
                    original = path.read_bytes()
                    if change == "move":
                        path.rename(path.with_suffix(".old")).rename(path)
                    elif change == "metadata":
                        path.chmod(0o400)
                        path.chmod(0o600)
                    else:
                        if change == "recreate":
                            path.unlink()
                        else:
                            path.write_bytes(b"{}")
                        path.write_bytes(original)
                        path.chmod(0o600)
                    self.assertEqual(path.read_bytes(), original)
                    for _ in range(2):
                        with self.assertRaises(ValueError):
                            phase.check_claimed(record)
                    with self.assertRaises(ValueError):
                        c.auth.read(path)

    def test_other_watched_evidence_and_directory_replacement(self):
        for change in ("plan", "membership", "counterproof", "decision", "directory", "new"):
            with self.subTest(change=change), self.invalidated() as c:
                root = c.auth.administration
                paths = dict(plan=c.auth.decisions / (c.op+".json"), membership=root / "membership.json",
                             counterproof=root / c.side.name, decision=c.auth.decisions / c.decision_path.name,
                             directory=root)

                def transient(event):
                    if event == "run_jobs":
                        if change == "new":
                            (root / "extra").touch()
                            (root / "extra").unlink()
                        else:
                            p = paths[change]
                            p.rename(p.with_suffix(".old")).rename(p)

                c.on_read = transient
                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                    c.review()

    def test_close_without_a_write_is_still_observed_and_exit_checks_the_queue(self):
        with self.invalidated() as c:
            self.assertFalse(c.review()["authorizes"])
            path = c.auth.administration / "active.json"
            with path.open("r+b"):
                pass

    def test_monitor_setup_failure_has_no_fallback(self):
        with self.files() as c, patch.object(files, "_subscribe", side_effect=OSError("fixture")):
            for _ in range(3):
                before = set(os.listdir("/proc/self/fd"))
                with self.assertRaises(OSError), files.watch_decisions(c.auth):
                    self.fail("missing observer")
                self.assertEqual(set(os.listdir("/proc/self/fd")), before)


class TestSession:
    """Issuer stand-in. Capture what crossed the boundary and only answer fresh challenges."""
    def __init__(self, c, scope):
        self.c, self.scope = c, scope
        self.identifier = uid()
        self.probes = []
        self.rewrite = lambda reply: reply
        self.closed = False

    def check(self, *, challenge, sequence, deadline_ns):
        assert not self.closed and len(challenge) == 64 and challenge not in self.probes
        self.probes.append(challenge)
        assert sequence == len(self.probes)
        fields = ("kind", "repositoryId", "ownerId", "operationId", "action", "originSha", "mainSha",
                  "intentSha256", "challengeSha256", "issuedAt", "expiresAt")
        assert self.scope.keys() == set(fields)
        pin = digest(compact([self.scope[key] for key in fields]))
        return self.rewrite(dict(kind="vm1-first-session-check-v2", observationId=self.identifier,
                                 scopeSha256=pin, challenge=challenge, sequence=sequence,
                                 issuedAt=self.c.w.now, sessionExpiresAt=self.scope["expiresAt"],
                                 active=True, authorizes=False))

    def close(self):
        self.closed = True


# Disposable stand-in for a trusted local relay, never an OAuth client.
RELAY = """
import json, os, socket, sys, uuid
addr, mode, start, transport = sys.argv[1:]
stream = transport == "stream"
peer = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM if stream else socket.SOCK_SEQPACKET)
peer.settimeout(5)
peer.connect(addr)
identifier = str(uuid.uuid4())
while raw := peer.recv(1024):
    if stream:
        while not raw.endswith(b"\\n"):
            more = peer.recv(1024)
            assert more
            raw += more
    p = json.loads(raw)
    assert set(p) == {"kind", "scopeSha256", "challenge", "sequence"}
    assert p["kind"] == "vm1-first-probe-v2"
    if mode == "silent":
        assert not peer.recv(1)
        break
    if mode == "drop":
        break
    if mode == "exit" and p["sequence"] == 2:
        os._exit(0)
    p.update(kind="vm1-first-session-check-v2", observationId=identifier,
             issuedAt=int(start), sessionExpiresAt=int(start)+10000, active=True, authorizes=False)
    if mode == "grant":
        p["authorizes"] = True
    answer = json.dumps(p, separators=(",", ":")).encode()
    if stream:
        answer += b"\\n"
    if mode in ("split", "split-fork", "truncated"):
        peer.sendall(answer[:16])
        if mode == "truncated":
            break
        answer = answer[16:]
    if mode in ("fork", "split-fork"):
        child = os.fork()
        if not child:
            peer.send(answer)
            os._exit(0)
        assert os.waitpid(child, 0)[1] == 0
    else:
        if mode == "large":
            answer += b" " * 2048
        if mode == "double":
            answer += answer
        peer.send(answer)
        if stream and mode == "large":
            # Closing a stream with unread bytes can reset the sender.
            try:
                assert not peer.recv(1)
            except ConnectionResetError:
                pass
            break
"""


@unittest.skipUnless(os.getuid() and os.getgid(), "requires unprivileged local peer")
class LocalChannel(unittest.TestCase):
    endpoint = LocalOwnerChannel
    transport = "packet"

    @contextmanager
    def session(self, mode):
        w = Window()
        kind = socket.SOCK_STREAM if self.transport == "stream" else socket.SOCK_SEQPACKET
        with tempfile.TemporaryDirectory() as folder, socket.socket(socket.AF_UNIX, kind) as server:
            address = str(Path(folder) / "peer")
            server.bind(address)
            server.settimeout(5)
            server.listen(1)
            with subprocess.Popen([sys.executable, "-I", "-B", "-S", "-c", RELAY,
                                   address, mode, str(w.now), self.transport]) as relay:
                with server.accept()[0] as peer:
                    def start(scope):
                        return self.endpoint(scope, peer, pid=relay.pid, uid=os.getuid(),
                                             gid=os.getgid() + int(mode == "wrong-group"))
                    member = first.Membership(w.authority, w.sources)
                    review = dict(intentSha256="1"*64, challengeSha256="2"*64)
                    session = first.OwnerSession(start, member, review)
                    try:
                        yield session
                    finally:
                        session.close()
                self.assertEqual(relay.wait(timeout=5), 0)

    def test_bound_replies_and_relay_exit(self):
        with self.session("exit") as session:
            self.assertIsNone(session.check())
            self.assertTrue(session.binding)
            with self.assertRaises(ValueError):
                session.check()
            self.assertTrue(session.closed)

    def test_rejects_wrong_identity_inherited_socket_and_invalid_replies(self):
        with self.assertRaises(ValueError), self.session("wrong-group"):
            self.fail("wrong relay")
        for mode in ("drop", "fork", "grant", "large"):
            with self.subTest(mode=mode), self.session(mode) as session:
                with self.assertRaises(ValueError):
                    session.check()
                with self.assertRaises(ValueError):
                    session.check()
                self.assertEqual(session.sequence, 1)
                self.assertTrue(session.closed)

    def test_silent_peer_exhausts_one_budget(self):
        with self.session("silent") as session, patch("vm1_first_session.LIVE_MS", 80):
            started = time.monotonic()
            with self.assertRaises(ValueError):
                session.check()
            self.assertLess(time.monotonic() - started, 2)
            self.assertEqual(session.channel.peer.fileno(), -1)
            self.assertIsNone(session.channel.handle)

    def test_pending_witness_detects_loss_without_waiting_for_the_result(self):
        with self.session("ok") as session:
            session.check()
            pending = Future()
            session.channel.peer.shutdown(socket.SHUT_RDWR)
            with self.assertRaises(ValueError):
                session.wait_for_witness(pending)
            self.assertTrue(session.closed)
            self.assertFalse(pending.done())
            pending.set_result(42)
            with self.assertRaises(ValueError):
                session.check()


class LocalStream(LocalChannel):
    endpoint = LocalOwnerStream
    transport = "stream"

    def test_fragmented_stream(self):
        with self.session("split") as session:
            session.check()
            session.check()
            self.assertEqual(session.sequence, 2)
        for mode in ("split-fork", "truncated", "double"):
            with self.subTest(mode=mode), self.session(mode) as session:
                with self.assertRaises(ValueError):
                    session.check()
                self.assertTrue(session.closed)


ARM_RELAY = """
import json, os, socket, sys, uuid
addr, mode = sys.argv[1:]
peer = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
peer.settimeout(4)
peer.connect(addr)
raw = peer.recv(1024)
if not raw:
    sys.exit()
while not raw.endswith(b"\\n"):
    part = peer.recv(1024)
    assert part
    raw += part
arm = json.loads(raw)
assert list(arm) == ["kind", "scopeSha256", "expiresAt"] and arm["kind"] == "vm1-first-arm-v1"
if mode == "silent":
    assert not peer.recv(1)
    sys.exit()
answer = dict(kind="vm1-first-waiting-v1", scopeSha256=arm["scopeSha256"], expiresAt=arm["expiresAt"],
              attemptId=str(uuid.uuid4()), authorizes=False)
if mode == "grant":
    answer["authorizes"] = 0
if mode == "extra":
    answer["route"] = 1
if mode == "pin":
    answer["scopeSha256"] = "a"*64
if mode == "attempt":
    answer["attemptId"] = "."
if mode == "expiry":
    answer["expiresAt"] -= 1
data = json.dumps(answer, separators=(",", ":")).encode() + b"\\n"
peer.sendall(data[:9])
if mode == "fork":
    pid = os.fork()
    if not pid:
        peer.sendall(data[9:])
        os._exit(0)
    assert os.waitpid(pid, 0)[1] == 0
else:
    peer.sendall(data[9:])
assert not peer.recv(1)
"""


@unittest.skipUnless(os.getuid() and os.getgid(), "requires unprivileged local peer")
class ConnectorPeer(unittest.TestCase):
    def scope(self):
        from maintenance_with_sealed_slot import REPOSITORY
        now = time.time_ns()//1_000_000
        return dict(kind="vm1-first-session-v2", repositoryId=REPOSITORY, ownerId="usr_" + uid(),
                    operationId=uid(), action="prepare", originSha=LEGACY_RELEASE[0], mainSha="a"*40,
                    intentSha256="b"*64, challengeSha256="d"*64, issuedAt=now-500, expiresAt=now+60000)

    def exchange(self, scope, mode, deliver):
        with tempfile.TemporaryDirectory() as folder, socket.socket(socket.AF_UNIX) as server:
            address = str(Path(folder) / "peer")
            server.bind(address)
            server.settimeout(5)
            server.listen(1)
            with subprocess.Popen([sys.executable, "-I", "-B", "-S", "-c", ARM_RELAY, address, mode]) as child:
                worker = os.pidfd_open(os.getpid() if mode == "other" else child.pid)
                try:
                    with server.accept()[0] as peer:
                        deadline = time.monotonic_ns() + (60_000_000 if mode == "silent" else 3_000_000_000)
                        channel = connector.join(scope, peer, pid=child.pid, uid=os.getuid(), gid=os.getgid(),
                                                 pidfd=worker, deliver=deliver, deadline_ns=deadline)
                        try:
                            self.assertEqual(channel.pin, digest(compact(list(scope.values()))))
                            self.assertTrue(channel.handle is not None)
                        finally:
                            channel.close()
                finally:
                    os.close(worker)
                    self.assertEqual(child.wait(6), 0)

    def test_delivers_only_the_bound_proposal_after_the_ack(self):
        for action in ("prepare", "activate", "revert"):
            scope = dict(self.scope(), action=action)
            sent = []
            self.exchange(scope, "ok", lambda *args: sent.append(args))
            (header, pin), = sent
            self.assertNotIn(scope["ownerId"], header)
            self.assertNotIn(scope["repositoryId"], header)
            self.assertEqual(header.split(".")[:-1], ["first-v2", scope["operationId"], action, "a"*40, "b"*64,
                                                       "d"*64, str(scope["issuedAt"]), str(scope["expiresAt"])])
            self.assertEqual(pin, digest(compact(list(scope.values()))))

    def test_one_way_delivery_uses_one_private_record_after_waiting(self):
        for action in ("prepare", "activate", "revert"):
            scope = dict(self.scope(), action=action)
            raw, output = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
            with os.fdopen(raw, "rb", buffering=0) as reader, os.fdopen(output, "wb", buffering=0) as writer:
                with connector.private_delivery(scope, authenticated_owner=scope["ownerId"], writer=writer) as send:
                    self.assertIsNone(reader.read(1))
                    self.exchange(scope, "ok", send)
                    wire = reader.read(4096)
                    proposal, pin = json.loads(wire)
                    self.assertEqual(wire, compact([proposal, pin]) + b"\n")
                    self.assertEqual(pin, digest(compact(list(scope.values()))))
                    self.assertEqual(proposal.rsplit(".", 1)[0], connector._proposal(scope))
                    self.assertNotIn(scope["ownerId"].encode(), wire)
                    self.assertIsNone(reader.read(1))
                    with self.assertRaises(ValueError):
                        send(proposal, pin)
                    self.assertEqual(reader.read(1), b"")

    def test_private_pipe_is_exclusive_and_prebound(self):
        for mode in ("wrong-owner", "pending", "inherited", "blocking", "stale", "pin", "attempt", "closed"):
            scope = self.scope()
            raw, output = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
            with self.subTest(mode=mode), os.fdopen(raw, "rb", buffering=0) as reader, \
                    os.fdopen(output, "wb", buffering=0) as writer:
                recipient = "usr_" + uid() if mode == "wrong-owner" else scope["ownerId"]
                proposal = connector._proposal(scope) + "." + uid()
                pin = digest(compact(list(scope.values())))
                with self.assertRaises(ValueError):
                    with connector.private_delivery(scope, authenticated_owner=recipient, writer=writer) as send:
                        if mode == "pending":
                            os.write(output, b"x")
                        if mode == "inherited":
                            os.set_inheritable(output, True)
                        if mode == "blocking":
                            os.set_blocking(output, True)
                        if mode == "stale":
                            scope["ownerId"] = "usr_" + uid()
                        if mode == "closed":
                            reader.close()
                        send(proposal + ("." if mode == "attempt" else ""), "0"*64 if mode == "pin" else pin)
                self.assertTrue(writer.closed)
                if not reader.closed:
                    self.assertEqual(reader.read(4096), b"x" if mode == "pending" else b"")

    def test_cannot_use_different_process_even_with_identical_credentials(self):
        for mode in ("other", "fork", "pin", "expiry", "extra", "attempt", "silent", "grant"):
            sent = []
            with self.subTest(mode=mode), self.assertRaises(ValueError):
                self.exchange(self.scope(), mode, lambda *args: sent.append(args))
            self.assertEqual(sent, [])

    def test_closed_on_an_unexpected_return_or_expired_scope(self):
        with self.assertRaises(ValueError):
            self.exchange(self.scope(), "ok", lambda *args: True)
        for update in [dict(operationId=connector.PILOT), dict(mainSha=LEGACY_RELEASE[0]),
                       dict(ownerId="owner"), dict(action="observe"), dict(expiresAt=1),
                       dict(intentSha256="0"*64), dict(challengeSha256="a.b")]:
            sent = []
            with self.subTest(update=update), self.assertRaises(ValueError):
                self.exchange(dict(self.scope(), **update), "ok", lambda *args: sent.append(args))
            self.assertEqual(sent, [])


class FirstAttempt(unittest.TestCase):
    @contextmanager
    def ready(self, action="prepare"):
        with FileRevocation().files(action) as c:
            c.approved_at = c.w.now
            c.w.now -= 70_000
            admin = c.auth.administration
            c.targets = (admin / c.side.name, admin / c.active.name)
            for path in c.targets:
                path.unlink()
            c.requests = []
            yield c

    @staticmethod
    def install_once(dest, payload):
        # An anonymous inode has no previous link. Close the only writable
        # handle before the linkat that makes its complete contents visible.
        with os.fdopen(os.open(dest.parent.parent, os.O_TMPFILE | os.O_RDWR, 0o600), "wb") as stage:
            stage.write(payload)
            stage.flush()
            os.fsync(stage.fileno())
            read_fd = os.open(f"/proc/self/fd/{stage.fileno()}", os.O_RDONLY)
        with os.fdopen(read_fd, "rb") as source:
            assert os.fstat(source.fileno()).st_nlink == 0
            directory = os.open(dest.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
            try:
                os.link(f"/proc/self/fd/{read_fd}", dest.name, dst_dir_fd=directory, follow_symlinks=True)
                assert os.fstat(source.fileno()).st_nlink == 1
                os.fsync(directory)
            finally:
                os.close(directory)

    def publish(self, c, review, *, stale=False, order=(0, 1), rename=False):
        self.assertEqual(set(review), {"action", "mainSha", "intentSha256", "challengeSha256"})
        self.assertEqual((review["action"], review["mainSha"]), (c.action, HEAD))
        self.assertNotEqual(review["intentSha256"], c.value)
        c.requests.append(review)
        c.w.now = c.approved_at
        if not stale:
            value = review["intentSha256"]
            label = first.marker(c.rid, c.action, HEAD, value)
            c.run["name"] = f"VM1 first {c.action} {value}"
            c.jobs[-1]["name"] = label
            c.proof.update(intentSha256=value, challengeSha256=review["challengeSha256"], marker=label)
        payload = (compact(c.proof), c.files[c.active])
        for index in order:
            dest = c.targets[index]
            if rename:
                stage = dest.parent.parent / "stage"
                stage.write_bytes(payload[index])
                stage.chmod(0o600)
                stage.rename(dest)
            else:
                self.install_once(dest, payload[index])
        return c.rid

    @contextmanager
    def begin(self, c, sign=None, *, defer=False, **kwargs):
        def start(scope):
            c.session = TestSession(c, scope)
            return c.session

        args = dict(approval_id=c.approval, decision_id=c.intent.decision_id, lease_id=c.intent.lease_id,
                    owner_session=start,
                    supervisor=c.intent.supervisor_sha256, handover=c.intent.handover, authority=c.auth,
                    witness=sign or (lambda review: self.publish(c, review)), workflow=TEMPLATE.read_bytes(),
                    sources=c.w.sources, roles=c.w.roles, boot=c.w.boot, stage=c.w.stage,
                    github_read=c.github, github_get_commit_checks=c.obs.check)
        with first.open_attempt(**dict(args, **kwargs)) as observe:
            c.observe = observe
            yield observe if defer else observe(snapshot=c.snapshot)

    def test_pending_witness_keeps_one_session_without_reissuing_the_request(self):
        with self.ready("prepare") as c:
            pending = Future()
            calls = []

            def witness(review):
                calls.append(review)

                def idle(timeout_ms):
                    self.assertTrue(0 < timeout_ms <= 2000)
                    if len(c.session.probes) == 4:
                        pending.set_result(self.publish(c, review))
                c.session.idle = idle
                return pending

            with self.begin(c, sign=witness) as phase:
                self.assertTrue(pending.done())
                self.assertEqual(len(calls), 1)
                self.assertEqual(c.requests, calls)
                self.assertGreater(len(c.session.probes), 4)
                self.assertFalse(phase.report()["authorizes"])

    def test_failed_confirmation_during_witness_wait_ends_the_attempt(self):
        for reason in ("logout", "error", "cancelled", "expired"):
            with self.subTest(reason=reason), self.ready("prepare") as c:
                pending = Future()

                def witness(review):
                    def idle(timeout_ms):
                        if reason == "logout":
                            c.session.rewrite = lambda reply: dict(reply, active=False)
                        if reason == "error":
                            pending.set_exception(RuntimeError("private"))
                        if reason == "cancelled":
                            pending.cancel()
                        if reason == "expired":
                            c.w.now = c.session.scope["expiresAt"]
                    c.session.idle = idle
                    return pending

                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c, sign=witness):
                    self.fail("unexpected")
                self.assertTrue(c.session.closed)
                self.assertEqual(c.requests, [])

    def test_single_attempt_from_before_dispatch_to_claim_for_each_phase(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                with self.begin(c) as phase:
                    self.assertFalse(phase.report()["authorizes"])
                    self.assertEqual(phase.report()["intentSha256"], c.requests[0]["intentSha256"])
                    self.assertEqual(len(c.requests), 1)
                    with patch.object(c, "review", return_value=phase):
                        _, record = claim(c)
                    phase.check_claimed(record)
                with self.assertRaises(ValueError):
                    phase.check_claimed(record)

    def test_owner_session_bound_before_signing_and_terminated_at_exit(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                def sign(review):
                    self.assertTrue(c.session.probes)
                    self.assertEqual(c.session.scope, dict(
                        kind="vm1-first-session-v2", repositoryId=c.w.repo["id"], ownerId=c.w.owner,
                        operationId=c.op, action=action, originSha=LEGACY_RELEASE[0],
                        issuedAt=c.w.record["issuedAt"], expiresAt=c.w.record["expiresAt"], **{
                            k: review[k] for k in ("mainSha", "intentSha256", "challengeSha256")}))
                    return self.publish(c, review)

                with self.begin(c, sign) as phase:
                    self.assertFalse(c.session.closed)
                    self.assertGreater(len(c.session.probes), 2)
                    self.assertFalse(phase.report()["authorizes"])
                self.assertTrue(c.session.closed)

    def test_lost_confirmation_stops_before_dispatch_or_after_signing(self):
        with self.ready() as c:
            with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c, owner_session=None):
                self.fail("no owner session")
            self.assertFalse(c.requests)
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                def sign(review):
                    c.session.rewrite = lambda reply: dict(reply, active=False)
                    return self.publish(c, review)
                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c, sign):
                    self.fail("revoked")
                self.assertTrue(c.session.closed)
                self.assertFalse(c.events)

    def test_old_issuer_cannot_confirm_client_liveness(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                def sign(review):
                    c.session.rewrite = lambda reply: dict(reply, kind="vm1-first-session-check-v1")
                    return self.publish(c, review)
                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c, sign):
                    self.fail("owner client presence not checked")
                self.assertTrue(c.session.closed)
                self.assertFalse(c.events)

    def test_provider_waits_keep_probing_between_the_two_complete_reads(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                pending = []

                def defer(fn):
                    def read(**kwargs):
                        task = Future()
                        initial = len(c.session.probes)
                        pending.append(task)
                        reply = fn(**kwargs)

                        def idle(ms):
                            self.assertTrue(0 < ms <= 2000)
                            c.w.now += ms
                            if len(c.session.probes) > initial:
                                task.set_result(reply)
                        c.session.idle = idle
                        return task
                    return read

                with self.begin(c, github_read=defer(c.github), github_get_commit_checks=defer(c.obs.check)) as phase:
                    self.assertFalse(phase.report()["authorizes"])
                    self.assertEqual(len(pending), 10)
                    self.assertTrue(all(item.done() for item in pending))
                    self.assertEqual(len(c.requests), 1)

    def test_owner_or_file_loss_during_provider_wait_ends_that_attempt(self):
        for fault in ("owner", "file", "expiry", "error", "cancel", "transport", "repeat"):
            with self.subTest(fault=fault), self.ready() as c:
                task = Future()
                starts = []

                def read(**params):
                    starts.append(params["kind"])

                    def idle(ms):
                        if fault == "owner":
                            c.session.rewrite = lambda reply: dict(reply, active=False)
                        elif fault == "file":
                            c.targets[-1].unlink()
                        elif fault == "expiry":
                            c.w.now = c.w.record["expiresAt"]
                        elif fault == "error":
                            task.set_exception(RuntimeError("private"))
                        elif fault == "cancel":
                            task.cancel()
                        elif fault == "transport":
                            raise OSError("private")
                        else:
                            task.set_result(c.github(**params))
                    c.session.idle = idle
                    return task

                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c, github_read=read):
                    self.fail("interrupted operation")
                self.assertEqual(starts, ["refs", "workflow_runs"] if fault == "repeat" else ["refs"])
                self.assertTrue(c.session.closed)
                if fault in ("owner", "file", "expiry", "transport"):
                    self.assertFalse(task.done())

    def test_slow_final_probe_cannot_outlive_the_observed_exclusion(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                def slow(reply):
                    c.w.now += 5000
                    return reply

                def arm(event):
                    if event == "policy":
                        c.session.rewrite = slow

                c.w.update = arm
                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c):
                    self.fail("an expired exclusion was accepted")
                self.assertTrue(c.session.closed)

    def test_session_revocation_during_checks_is_terminal(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                def disturb(kind):
                    c.session.rewrite = lambda _: (_ for _ in ()).throw(RuntimeError("private"))
                c.on_read = disturb
                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c):
                    self.fail("interrupted")
                self.assertTrue(c.session.closed)

    def test_a_caught_snapshot_failure_still_prevents_a_clean_exit(self):
        with self.ready() as c:
            with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c, defer=True) as observe:
                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                    observe(snapshot=lambda **kw: dict(c.snapshot(**kw), uninterrupted=False))
            self.assertTrue(c.session.closed)

    def test_declines_if_confirmation_is_lost_before_exit(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c) as phase:
                    self.assertFalse(phase.report()["authorizes"])
                    c.session.rewrite = lambda reply: dict(reply, active=False)
                self.assertTrue(c.session.closed)

    def test_no_more_probes_when_expired_or_interrupted(self):
        for reason in ("late", "clock", "expiry", "nested", "unavailable"):
            with self.subTest(reason=reason), self.ready() as c, self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                with self.begin(c) as phase:
                    session = phase._window.session
                    before = len(c.session.probes)

                    def disturb(reply):
                        if reason == "late":
                            c.w.now += 10_000
                        if reason == "clock":
                            c.w.now -= 1
                        if reason == "unavailable":
                            raise RuntimeError("private")
                        if reason == "nested":
                            with self.assertRaises(ValueError):
                                session.check()
                        return reply

                    if reason == "expiry":
                        c.w.now = c.w.record["expiresAt"]
                    c.session.rewrite = disturb
                    with self.assertRaises(ValueError):
                        session.check()
                    with self.assertRaises(ValueError):
                        session.check()
                    self.assertEqual(len(c.session.probes), before + int(reason != "expiry"))

    def test_direct_session_check_cannot_change_thread(self):
        with self.ready() as c, self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c) as phase:
            session = phase._window.session
            probes = len(c.session.probes)
            with ThreadPoolExecutor(max_workers=1) as pool, self.assertRaises(ValueError):
                pool.submit(session.check).result()
            self.assertEqual(len(c.session.probes), probes)

    def test_interrupted_claim_cannot_exit_cleanly(self):
        with self.ready() as c, self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c) as phase:
            with patch.object(c, "review", return_value=phase):
                _, record = claim(c)
            with patch.object(phase._window, "check", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                phase.check_claimed(record)

    def test_nested_claim_cannot_hide_a_session_loss(self):
        with self.ready() as c, self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c) as phase:
            with patch.object(c, "review", return_value=phase):
                _, record = claim(c)

            def nested(reply):
                with self.assertRaises(ValueError):
                    phase.check_claimed(record)
                return reply

            c.session.rewrite = nested
            with self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                phase.check_claimed(record)
            c.session.rewrite = lambda reply: reply

    def test_replay_wrong_session_or_expiry_cannot_resume_after_claim(self):
        for action in ("prepare", "activate", "revert"):
            for change in (dict(observationId=uid()), dict(sessionExpiresAt=1), dict(sequence=1),
                           dict(challenge="a"*64), dict(active=1), dict(issuedAt=0), dict(authorizes=True),
                           dict(scopeSha256="b"*64), dict(unknown=False), dict(active=False)):
                with (self.subTest(action=action, field=list(change)), self.ready(action) as c,
                      self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c) as phase):
                    with patch.object(c, "review", return_value=phase):
                        _, record = claim(c)
                    c.session.rewrite = lambda reply: dict(reply, **change)
                    with self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                        phase.check_claimed(record)
                    c.session.rewrite = lambda reply: reply
                    with self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                        phase.check_claimed(record)

    def test_restored_grant_cannot_enter_another_attempt_before_claim(self):
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                with self.assertRaises(ValueError), self.begin(c):
                    active = c.targets[1]
                    active.rename(active.with_suffix(".retired")).rename(active)
                # The old bytes are all present, but a new watcher must not accept them.
                with self.assertRaises(ValueError), self.begin(c):
                    self.fail("previous grant admitted")
                self.assertEqual(len(c.requests), 1)
                for path in c.targets:
                    path.unlink()
                # Even a complete replay of an atomic publication has the wrong challenge.
                c.w.now -= 70_000
                with self.assertRaises(ValueError), self.begin(c, lambda r: self.publish(c, r, stale=True)):
                    self.fail("replayed approvals admitted")
                self.assertEqual(len(c.requests), 2)
                for key in ("challengeSha256", "intentSha256"):
                    self.assertNotEqual(c.requests[0][key], c.requests[1][key])

    def test_refuse_interrupted_or_out_of_order_deposit(self):
        for order in ((), (0,), (1,), (1, 0), (0, 0, 1), (0, 1, 1), (0, 1, 0)):
            with self.subTest(order=order), self.ready() as c, self.assertRaises(ValueError):
                with self.begin(c, lambda r: self.publish(c, r, order=order)):
                    self.fail("unexpected publication")

    def test_moves_are_not_evidence_of_single_publication(self):
        # Some kernels coalesce consecutive MOVED_TO events for the same
        # target, even with distinct move cookies. Reject even one move.
        for order in ((0, 1), (0, 0, 1), (0, 1, 1)):
            with self.subTest(order=order), self.ready() as c, self.assertRaises(ValueError):
                with self.begin(c, lambda r: self.publish(c, r, order=order, rename=True)):
                    self.fail("replaceable deposit admitted")

    def test_publication_cannot_replace_an_existing_name(self):
        with self.ready() as c:
            dest = c.targets[0]
            self.install_once(dest, b"initial")
            with self.assertRaises(FileExistsError):
                self.install_once(dest, b"second")
            self.assertEqual((dest.read_bytes(), dest.stat().st_nlink), (b"initial", 1))

    def test_removing_then_recreating_the_same_name_invalidates_the_grant(self):
        for index in (0, 1):
            with self.subTest(index=index), self.ready() as c, self.assertRaises(ValueError):
                def sign(review):
                    rid = self.publish(c, review)
                    path = c.targets[index]
                    payload = path.read_bytes()
                    path.unlink()
                    self.install_once(path, payload)
                    return rid
                with self.begin(c, sign):
                    self.fail("restored grant admitted")

    def test_no_blind_interval_at_administrator_confirmation(self):
        for mutation in ("plan", "membership", "approval", "counterproof", "extra", "authority"):
            with self.subTest(mutation=mutation), self.ready() as c, self.assertRaises(ValueError):
                def sign(review):
                    rid = self.publish(c, review)
                    path = dict(plan=c.auth.decisions / (c.op + ".json"), membership=c.auth.administration / "membership.json",
                                approval=c.targets[1], counterproof=c.targets[0], extra=c.auth.administration / "other",
                                authority=c.auth.administration)[mutation]
                    if mutation == "extra":
                        path.touch()
                        path.unlink()
                    else:
                        path.rename(path.with_suffix(".moved")).rename(path)
                    return rid
                with self.begin(c, sign):
                    self.fail("revoked before verification")

    def test_check_after_lock_is_single_use_even_on_failure(self):
        for bad in (False, True):
            with self.subTest(bad=bad), self.ready() as c:
                if bad:
                    replace_snapshot = c.snapshot
                    c.snapshot = lambda **kw: dict(replace_snapshot(**kw), locked=False)
                    with self.assertRaises(ValueError), self.begin(c):
                        self.fail("unlocked snapshot admitted")
                    c.snapshot = replace_snapshot
                else:
                    with self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c):
                        with self.assertRaises(ValueError):
                            c.observe(snapshot=c.snapshot)
                with self.assertRaises(ValueError):
                    c.observe(snapshot=c.snapshot)

    def test_wrong_thread_cannot_return_the_unused_observer(self):
        with self.ready() as c, self.assertRaisesRegex(ValueError, first.UNAVAILABLE), self.begin(c, defer=True) as observe:
            with ThreadPoolExecutor(max_workers=1) as pool, self.assertRaises(ValueError):
                pool.submit(observe, snapshot=c.snapshot).result()
            with self.assertRaises(ValueError):
                observe(snapshot=c.snapshot)

    def test_observation_cannot_move_to_another_thread(self):
        with self.assertRaises(ValueError), self.ready() as c, self.begin(c) as phase, ThreadPoolExecutor(max_workers=1) as pool:
            def attempt():
                return phase._window.check_files()
            with self.assertRaises(ValueError):
                pool.submit(attempt).result()
            with self.assertRaises(ValueError):
                phase._window.check_files()

    def test_no_dispatch_after_owner_change(self):
        with self.ready() as c:
            c.w.repo["role"] = "viewer"
            with self.assertRaises(ValueError), self.begin(c):
                self.fail("owner changed")
            self.assertFalse(c.requests)

    def test_run_must_be_newer_than_the_attempt(self):
        with self.ready() as c:
            c.w.now = c.approved_at - 59_000
            with self.assertRaises(ValueError), self.begin(c):
                self.fail("accepted action before challenge")
            self.assertEqual(len(c.requests), 1)

    def test_no_dispatch_if_membership_expires_during_owner_check(self):
        with self.ready() as c:
            c.w.update = lambda event: setattr(c.w, "now", c.w.record["expiresAt"]) if event == "repository" else None
            with self.assertRaises(ValueError), self.begin(c):
                self.fail("expired dispatch")
            self.assertFalse(c.requests)

    def test_invalid_publication_events(self):
        head = files._EVENT
        names = ("proof", "active.json")

        def event(name, *, watch=10, mask=files.CREATE, cookie=0):
            return head.pack(watch, mask, cookie, 16) + name.encode().ljust(16, b"\0")

        proof, active = event("proof"), event("active.json")
        files._published(proof + active, 10, names)
        for earlier in (proof[:-1], proof + proof, proof[:6], event("proof", mask=files.MOVED_TO, cookie=7),
                        event("proof", cookie=8), event("proof", watch=11),
                        event("proof", mask=files.MOVED_TO), head.pack(-1, 0x4000, 0, 0)):
            with self.assertRaises(ValueError):
                files._published(earlier + active, 10, names)
        with self.assertRaises(ValueError):
            files._published(proof + active + b"x", 10, names)

    def test_no_dispatch_on_invalid_inputs_and_no_authority_in_an_observation(self):
        for field, wrong in (("approval_id", "../other"), ("decision_id", "../other"), ("workflow", b"changed"),
                             ("lease_id", ""), ("supervisor", "0"*64), ("boot", "f"*32)):
            with self.subTest(field=field), self.ready() as c:
                with self.assertRaises(ValueError), self.begin(c, **{field:wrong}):
                    self.fail("bad input")
                self.assertFalse(c.requests)
        with self.ready() as c:
            with self.assertRaisesRegex(ValueError, first.UNAVAILABLE):
                with self.begin(c, lambda _: (_ for _ in ()).throw(RuntimeError("private"))):
                    self.fail("interrupted signoff")


if __name__ == "__main__":
    unittest.main()
