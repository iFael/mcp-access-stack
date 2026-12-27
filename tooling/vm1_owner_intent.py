"""Read-only VM1 observation. No authority, receipt consumption, host access or transport.

The protected verifier and live MCP V3 callbacks must be trusted independently.
The two GitHub inputs are the full commit and the commitment. All private
request fields stay with the operator. A matching run is never a session.
"""
from dataclasses import dataclass
from datetime import datetime, timezone
import re

from maintenance_with_sealed_slot import (
    DIGEST, PRIVATE_LEDGER, REPOSITORY, SHA, TTL_MS, UUID, matches, parse_approval,
)
from vm1_authority import compact, digest, document, require
from vm1_membership import BINDING, ISSUER, PROJECT, continuity, exact
from vm1_provision import LEGACY_RELEASE

RUN_NAME = "VM1 owner observation (no deployment)"
WORKFLOW = ".github/workflows/vm1-owner-intent.yml"
WORKFLOW_SHA256 = "f36001dec3320ecd882b1cba43d525389bc0cb8b5d77e7335d5bead09dd77271"
DOMAIN = "vm1-owner-observation-v1"
REPO = "iFael/mcp-access-stack"
PROJECT_ARGS = dict(owner="iFael", repository=PROJECT)
RUN_URL = f"https://github.com/{REPO}/actions/runs/"


def positive(n):
    return type(n) is int and 0 < n < 2**53


def nonzero(value):
    return matches(DIGEST, value) and value != "0"*64


def stamp(value):
    require(type(value) is str and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", value)
            is not None)
    return int(datetime.fromisoformat(value[:-1]).replace(tzinfo=timezone.utc).timestamp())*1000


@dataclass(frozen=True)
class Intent:
    plan: bytes | None
    membership: bytes
    decision_id: str
    lease_id: str
    supervisor_sha256: str
    challenge: str
    handover: bytes | None  # Canonical approve_scope(record, action) from the protected parent.

    def scope(self, now):
        require(positive(now) and type(self.membership) is bytes and 0 < len(self.membership) <= 4096)
        row = document(self.membership)
        action, start, end = row["action"], row["issuedAt"], row["expiresAt"]
        require(positive(start) and positive(end) and start <= now < end <= start + TTL_MS)
        require(matches(UUID, row["operationId"]) and row["repositoryId"] == REPOSITORY
                and (row["expectedCurrentSha"], row["previousManifestSha256"]) == LEGACY_RELEASE
                and matches(SHA, row["sourceCommitSha"]) and row["sourceCommitSha"] not in ("0"*40, LEGACY_RELEASE[0])
                and nonzero(row["artifactSha256"]) and nonzero(row["planSha256"]))
        require(matches(UUID, self.decision_id) and matches(UUID, self.lease_id)
                and len({self.decision_id, self.lease_id, row["operationId"]}) == 3
                and nonzero(self.supervisor_sha256) and nonzero(self.challenge))
        require(matches(ISSUER, row["issuer"]) and len(row["issuer"]) <= 261
                and all(type(s) is str and s.startswith("usr_") and matches(UUID, s[4:])
                        for s in (row["ownerId"], row["subject"]))
                and type(row["bootId"]) is str and re.fullmatch("[0-9a-f]{32}", row["bootId"]) is not None
                and row["bootId"] != "0"*32)
        require(all(nonzero(row[k]) for k in ("manifestSha256", "pinsSha256", "stageSha256",
                                               "rolesSha256", "rehearsalSha256")))
        binding = {k: row[k] for k in BINDING}
        if action == "prepare":
            require(type(self.plan) is bytes and 0 < len(self.plan) <= 4096 and self.handover is None)
            self.plan.decode("utf-8", "strict")
            plan = parse_approval(self.plan, row["planSha256"], now // 1000)
            require(end <= plan["expiresAtUnixSeconds"] * 1000 and plan.get("pauseChannel") is True)
            exact(plan, dict({k: row[k] for k in ("operationId", "expectedCurrentSha", "sourceCommitSha",
                                                  "artifactSha256")},
                             pauseChannel=True, expiresAtUnixSeconds=plan["expiresAtUnixSeconds"]))
        else:
            require(action in ("activate", "revert") and self.plan is None
                    and type(self.handover) is bytes and 0 < len(self.handover) <= 4096)
            previous = document(self.handover)
            hashes = {k: previous[k] for k in ("ledgerSha256", "snapshotSha256", "receiptSha256")}
            require(all(nonzero(v) for v in hashes.values()))
            exact(previous, dict(binding, purpose=f"uc-vm1-sealed-{action}-v1", boot=row["bootId"],
                                 ledgerPath=str(PRIVATE_LEDGER), **hashes))
        fields = ("action", "issuer", "subject", "bootId", "rolesSha256", "stageSha256",
                  "rehearsalSha256", "issuedAt", "expiresAt")
        exact(row, dict(binding, kind="vm1-supervisor-membership-v1", workspaceId=PROJECT,
                        **{k: row[k] for k in fields}))
        return row

    def commitment(self, now):
        row = self.scope(now)
        return digest(compact([DOMAIN, WORKFLOW_SHA256, digest(self.membership), self.decision_id,
                               continuity(row, self.lease_id), self.supervisor_sha256, self.challenge,
                               digest(self.handover) if self.handover else None]))

    def marker(self, run_id, now):
        require(positive(run_id))
        head = self.scope(now)["sourceCommitSha"]
        material = "\n".join((DOMAIN, REPO, "1379020190", "185357494", WORKFLOW, head,
                              self.commitment(now), str(run_id)))
        return "vm1-intent-" + digest(material.encode("ascii"))


def check_run(run, head, *, ci, now):
    rid = run["id"]
    require(positive(rid) and positive(run["runNumber"]))
    path = ".github/workflows/ci.yml" if ci else WORKFLOW
    exact(run, dict(id=rid, name="CI" if ci else RUN_NAME, event="push" if ci else "workflow_dispatch",
                    workflowPath=path, status="completed", conclusion="success", headBranch="main",
                    headSha=head, runNumber=run["runNumber"], runAttempt=1, url=RUN_URL+str(rid),
                    createdAt=run["createdAt"], updatedAt=run["updatedAt"]))
    start, end = stamp(run["createdAt"]), stamp(run["updatedAt"])
    require(0 < start <= end <= now)
    return start, end


def check_jobs(rows, run_id, marker, start, end):
    require(len(rows) == 2 and rows[0]["id"] != rows[1]["id"])
    by_name = {job["name"]: job for job in rows}
    for name in ("verify-vm1-intent", marker):
        job = by_name[name]
        jid = job["id"]
        require(positive(jid))
        exact(job, dict(id=jid, name=name, status="completed", conclusion="success", failedSteps=[],
                        startedAt=job["startedAt"], completedAt=job["completedAt"],
                        url=f"{RUN_URL}{run_id}/job/{jid}"))
        require(start <= stamp(job["startedAt"]) <= stamp(job["completedAt"]) <= end)
        start = stamp(job["completedAt"])


def observe(*, intent, run_id, workflow, get_current_user, get_repository,
            github_read, github_get_commit_checks, now_ms):
    """Consume only fresh authenticated, unmodified V3 replies. Return a non-authorizing report."""
    def read(kind, **args):
        reply = github_read(**PROJECT_ARGS, kind=kind, perPage=100, **args)
        rows = reply["items"]
        require(type(rows) is list and 0 < len(rows) <= 100)
        exact(reply, dict(kind=kind, page=1, items=rows))
        return rows

    def latest(ci):
        return read("workflow_runs", branch="main", headSha=head, event="push" if ci else "workflow_dispatch",
                    workflow="ci.yml" if ci else "vm1-owner-intent.yml")[0]

    def owner():
        require(get_current_user()["id"] == row["ownerId"])
        repo = get_repository(repositoryId=REPOSITORY)
        require(repo["id"] == REPOSITORY and repo["name"] == PROJECT and repo["role"] == "owner"
                and get_current_user()["id"] == row["ownerId"])

    def current():
        refs = read("refs", refType="heads", prefix="main")
        exact([r for r in refs if r["ref"] == "refs/heads/main"],
              [dict(ref="refs/heads/main", type="commit", sha=head)])
        checks = github_get_commit_checks(**PROJECT_ARGS, commitSha=head)
        expected = dict(PROJECT_ARGS, commitSha=head, passed=True, allCompleted=True,
                        truncated=False, pendingCount=0, failingCount=0)
        exact({k: checks[k] for k in expected}, expected)

    try:
        require(type(intent) is Intent and positive(run_id) and type(workflow) is bytes
                and digest(workflow) == WORKFLOW_SHA256)
        now = now_ms()
        row = intent.scope(now)
        head = row["sourceCommitSha"]
        owner()
        current()
        ci, run = latest(True), latest(False)
        _, finished = check_run(ci, head, ci=True, now=now)
        start, end = check_run(run, head, ci=False, now=now)
        require(run["id"] == run_id != ci["id"] and max(row["issuedAt"], finished) <= start)
        marker = intent.marker(run_id, now)
        check_jobs(read("run_jobs", runId=run_id), run_id, marker, start, end)
        exact(latest(False), run)
        exact(latest(True), ci)
        current()
        owner()
        after = now_ms()
        require(positive(after) and now <= after)
        return dict(kind=DOMAIN, mainSha=head, intentSha256=intent.commitment(after),
                    runId=run_id, marker=marker, authorizes=False)
    except (KeyError, IndexError, TypeError, ValueError, OSError, OverflowError, RecursionError):
        raise ValueError("VM1 observation unavailable or inconsistent") from None
