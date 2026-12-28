"""Disabled first-VM1 qualification. No transport, entry point or authority to act.

The independent parent would have to supply every live source under the
original maintenance lock. None of this module is in the supervisor bundle.
"""
from concurrent.futures import Future
from contextlib import contextmanager, ExitStack
import secrets
import threading

from maintenance_with_sealed_slot import (
    PRIVATE_LEDGER, PURPOSE, RECOVERY_CLAIMS, REPOSITORY, UUID, before_handover, matches, pointer_intent,
    receipt_bytes, validate_checkpoint,
)
from sealed_slot import validate_slot_record
from vm1_authority import Authority, compact, digest, document, require
from vm1_first_files import require_unwithdrawn, watch_for, watch_publication
from vm1_first_session import OwnerSession
from vm1_handover import approve_scope, resolve
from vm1_membership import BINDING, Membership, PROJECT, continuity, exact
from vm1_owner_intent import (
    Intent, PROJECT_ARGS, REPO, RUN_URL, check_jobs, check_run, nonzero, positive, stamp,
)
from vm1_provision import LEGACY_GROUP, LEGACY_RELEASE, ORIGINAL_POINTER
from vm1_stage import principal

PATH = ".github/workflows/vm1-first-owner.yml"
TEMPLATE_SHA256 = "6c01e4af31f61e82fae695b4d1526bd2ef7a414b7e7aa7296d2020e4919cae2f"
DOMAIN = "vm1-first-owner-v1"
OBSERVATION = 52058944109


def marker(run_id, action, head, value):
    require(positive(run_id) and run_id != OBSERVATION and action in ("prepare", "activate", "revert"))
    material = "\n".join((DOMAIN, REPO, "1379020190", "185357494", PATH, head, action, value, str(run_id)))
    return "vm1-first-" + digest(material.encode("ascii"))


def match_proof(raw, operation, head, pin, supervisor, action, binding, rid, challenge, value, approved):
    """Match the independent administrator's exact document without issuing one."""
    fields = {k: binding[k] for k in ("decisionId", "decisionSha256", "approvalId", "approvalSha256")}
    expected = dict(kind=DOMAIN, operationId=operation, action=action, mainSha=head,
                    originalPointer=ORIGINAL_POINTER, continuitySha256=pin,
                    supervisorSha256=supervisor, challengeSha256=challenge,
                    runId=rid, marker=marker(rid, action, head, value), intentSha256=value,
                    receiptSha256=binding.get("receiptSha256"), approvedAt=approved, **fields)
    exact(document(raw), expected)


def commitment(intent, decision, now):
    """Computed before a dispatch from the exact private request, never from a report."""
    require(type(intent) is Intent and type(decision) is bytes and 0 < len(decision) <= 4096)
    row = intent.scope(now)
    request = document(decision)
    start, end = request["issuedAt"], request["expiresAt"]
    require(positive(start) and positive(end) and row["issuedAt"] <= start <= now < end
            and end == row["expiresAt"])
    pin = continuity(row, intent.lease_id)
    if row["action"] == "prepare":
        fields = dict({k: row[k] for k in BINDING}, purpose=PURPOSE, continuitySha256=pin,
                      ledgerPath=str(PRIVATE_LEDGER))
    else:
        fields = document(intent.handover)
    exact(request, dict(fields, decisionId=intent.decision_id, issuedAt=start, expiresAt=end))
    return digest(compact([DOMAIN, TEMPLATE_SHA256, ORIGINAL_POINTER, row["action"], digest(intent.membership),
                           intent.decision_id, digest(decision), pin, intent.supervisor_sha256, intent.challenge,
                           digest(intent.handover) if intent.handover else None]))


def _dispatch(read, checks, head, action, value, rid, issued, approved, now):
    """One complete view. Refuse partial pages, ambiguous attempts and conflicting evidence."""
    def items(kind, **args):
        response = read(**PROJECT_ARGS, kind=kind, perPage=100, **args)
        rows = response["items"]
        require(type(rows) is list and 0 < len(rows) < 100)
        exact(response, dict(kind=kind, page=1, items=rows))
        return rows

    refs = items("refs", refType="heads", prefix="main")
    current, = [ref for ref in refs if ref["ref"] == "refs/heads/main"]
    exact(current, dict(ref="refs/heads/main", type="commit", sha=head))
    result = checks(**PROJECT_ARGS, commitSha=head)
    expected = dict(PROJECT_ARGS, commitSha=head, passed=True, allCompleted=True, truncated=False,
                    pendingCount=0, failingCount=0)
    exact({k: result[k] for k in expected}, expected)
    ci = items("workflow_runs", branch="main", headSha=head, workflow="ci.yml", event="push")[0]
    _, finished = check_run(ci, head, ci=True, now=now)
    rows = result["checks"]
    require(type(rows) is list and positive(len(rows)))
    for key in ("totalCount", "returnedCount", "successfulCount"):
        exact(result[key], len(rows))
    ids = set()
    for check in rows:
        jid = check["id"]
        require(positive(jid) and jid not in ids and check["status"] == "completed"
                and check["conclusion"] in ("skipped", "success"))
        ids.add(jid)
    gate, = [item for item in rows if item["name"] == "check"
             and item["detailsUrl"] == f"{ci['url']}/job/{item['id']}"]
    require(gate["conclusion"] == "success")
    runs = items("workflow_runs", branch="main", headSha=head, workflow=PATH.rsplit("/", 1)[1],
                 event="workflow_dispatch")
    run = runs[0]
    label = f"VM1 first {action} {value}"
    require(positive(run["runNumber"]) and ci["id"] != rid
            and all(r["id"] != rid and r["name"] != label and positive(r["runNumber"])
                    and r["runNumber"] < run["runNumber"] for r in runs[1:]))
    exact(run, dict(id=rid, name=label, event="workflow_dispatch", workflowPath=PATH, status="completed",
                    conclusion="success", headBranch="main", headSha=head, runNumber=run["runNumber"],
                    runAttempt=1, url=RUN_URL+str(rid), createdAt=run["createdAt"], updatedAt=run["updatedAt"]))
    start, end = stamp(run["createdAt"]), stamp(run["updatedAt"])
    # GitHub timestamps have second precision. Do not infer order within a second.
    require(max(finished, issued) < start <= end and end+1000 <= approved <= now)
    jobs = items("run_jobs", runId=rid)
    check_jobs(jobs, rid, marker(rid, action, head, value), start, end)
    return digest(compact([current, ci, rows, runs, jobs]))


def _roles(roles):
    uids = [roles[name + "_uid"] for name in ("authority", "controller", "producer", "release", "read", "stage")]
    require(type(roles["producer_gids"]) is list and len(roles["producer_gids"]) > 0)
    groups = [roles["controller_gid"], roles["stage_gid"], *roles["producer_gids"]]
    require(len(roles) == 9 and all(principal(i) for i in uids + groups)
            and len(set(uids)) == len(uids) and len(set(groups)) == len(groups) and LEGACY_GROUP not in groups)


def _owner(s, owner):
    require(s.get_current_user()["id"] == owner)
    repo = s.get_repository(repositoryId=REPOSITORY)
    require(repo["id"] == REPOSITORY and repo["role"] == "owner" and repo["name"] == PROJECT
            and s.get_current_user()["id"] == owner)


def match_predecessors(record, recorded, *, row, handover, pin, supervisor, rid, challenge, directory, read):
    """Authenticate earlier countersignatures against their protected receipt."""
    action, operation, head = row["action"], row["operationId"], row["sourceCommitSha"]
    require(type(record) is dict and record["status"] == "succeeded" and record["phase"] == "prepared"
            and record["pauseChannel"] is True and "revert" not in record and action not in record
            and compact(approve_scope(record, action)) == handover
            and positive(recorded) and recorded < row["issuedAt"])
    authority = record["authority"]
    require(authority["continuitySha256"] == pin and record["operationId"] == operation)
    ids, runs, challenges = {operation}, {rid}, {challenge}
    last = 0
    for phase, prior in (("prepare", authority), ("activate", record.get("activate"))):
        if prior is None:
            continue
        pair = {prior["decisionId"], prior["approvalId"]}
        require(len(pair) == 2 and ids.isdisjoint(pair) and all(matches(UUID, k) for k in pair))
        raw = read(directory / ("first-" + prior["approvalId"] + ".json"))
        proof = document(raw)
        run, previous = proof["runId"], proof["challengeSha256"]
        approved, value = proof["approvedAt"], proof["intentSha256"]
        require(nonzero(previous) and nonzero(value) and run not in runs and previous not in challenges
                and positive(approved) and last < approved <= recorded
                and (phase != "prepare" or approved < authority["authorityExpiresAt"]))
        match_proof(raw, operation, head, pin, supervisor, phase, prior, run, previous, value, approved)
        ids.update(pair)
        runs.add(run)
        challenges.add(previous)
        last = approved
    return frozenset(ids)


class _Window(Membership):
    """Reuse the normal membership scope and fresh exclusion challenges.

    Only the missing Worker session is replaced. No synthetic session is
    issued and no callback here can be selected by the live Linux parent.
    """
    def __init__(self, authority, sources, intent, run_id, supervisor):
        require(type(authority) is Authority and authority.ledger == PRIVATE_LEDGER)
        self.check_files = watch_for(authority)
        super().__init__(authority, sources)
        require(type(intent) is Intent and intent.membership == self.raw and intent.supervisor_sha256 == supervisor)
        self.intent, self.rid = intent, run_id
        self.pin = continuity(intent.scope(self._now()), intent.lease_id)
        self.action, self.head = self.row["action"], self.row["sourceCommitSha"]
        self.operation = self.row["operationId"]
        self.challenge = digest(intent.challenge.encode("ascii"))
        self.pins = {}
        self.decision = self._pin(authority.decisions / (intent.decision_id + ".json"))
        self.value = commitment(intent, self.decision, self._now())
        self.grant = self._pin(authority.administration / "active.json")
        require_unwithdrawn(authority, document(self.grant)["approvalId"])
        self.approved = document(self.grant)["issuedAt"]
        self.until = document(self.grant)["expiresAt"]
        require(positive(self.approved) and positive(self.until)
                and self.approved <= self._now() < self.until <= self.row["expiresAt"])
        self.session = None  # Historical qualification has no live channel.
        self.initial = None
        self.last_receipt = 0
        self.reserved = None
        self.step = -1
        self.stage_ready = False
        self.preserved = {}
        self.switched = False
        self.position = None
        self.terminal = False

    def _pin(self, path):
        raw = self.authority.read(path)
        require(type(raw) is bytes and len(raw) <= 4096 and self.pins.setdefault(path, raw) == raw)
        return raw

    def _identity(self):
        _owner(self.sources, self.authority.owner)
        for path in self.pins:
            self._pin(path)
        require(self._now() < self.until)
        return self.until

    def _counterproof(self, action, binding, rid, challenge, value, approved):
        # Independent, revocable binding of the administrator's exact grant
        # to this dispatch. Never infer it from the owner's job alone.
        path = self.authority.administration / ("first-" + binding["approvalId"] + ".json")
        match_proof(self._pin(path), self.operation, self.head, self.pin, self.intent.supervisor_sha256,
                    action, binding, rid, challenge, value, approved)

    def _prepare_rank(self, record):
        # Verifier.run saves the slot before AdminJournal.arm records the
        # boot. Accept that exact append only inside this live window.
        # The ordinary persisted checkpoint validator stays strict.
        stage = record["phase"]
        if "sealedSlot" in record and "sealedAdminPhase" not in record:
            base = dict(record)
            slot = base.pop("sealedSlot")
            require(self.reserved == receipt_bytes(base))
            validate_slot_record(slot, pointer_intent(self.plan, self.row["planSha256"]))
            stage = "staged"
        else:
            validate_checkpoint(record)
            if stage == "reserved":
                if "sealedSlot" not in record:
                    require(type(record["channelWasActive"]) is bool)
                    self.reserved = receipt_bytes(record)
                elif "stageFingerprint" in record:
                    stage = "qualified"
                elif "sealedInvocationId" in record:
                    stage = "cleaned"
                else:
                    stage = record["sealedAdminPhase"]
            elif stage == "installing" and "pointerIntent" in record:
                stage = "switch"
        rank = ("reserved", "staged", "sealed_ready", "start_claimed", "sealed_exited",
                "stop_claimed", "sealed_stopped", "cleaned", "qualified", "pausing", "paused",
                "snapshot_verified", "installing", "switch", "prepared").index(stage)
        require(rank <= self.step + 1)
        self.stage_ready = stage == "cleaned"
        return rank

    def _claimed(self, live, expected, binding, signed):
        """Check the exact new receipt and every marker under the same lock."""
        record = live["record"]
        require(receipt_bytes(record) == expected)
        if self.action != "prepare":
            validate_checkpoint(record)
        require(not RECOVERY_CLAIMS.intersection(record))
        exact(record["authority"], binding)
        instant = live["recordedAt"]
        position = (instant, live["currentSha"])
        require(positive(instant) and self.position in (None, position))
        self.position = position
        # Handover.reserve writes both markers before Handover.save
        # persists the first step. Only the untouched predecessor fits.
        if self.action != "prepare" and self.action not in record:
            require(self.last_receipt == 0 and (expected, instant) == self.initial
                    and live["currentSha"] == self.head)
            self.reserved = expected
            return
        require(max(self.last_receipt, self.approved) <= instant <= self._now() and record["pauseChannel"] is True)
        self.last_receipt = instant
        if "sealedAdminAnchor" in record:
            require(record["sealedAdminAnchor"]["boot"] == self.row["bootId"])
        old = LEGACY_RELEASE[0]
        if self.action == "prepare":
            require(record["status"] in ("running", "succeeded")
                    and "activate" not in record and "revert" not in record)
            plan = self.plan
            exact({key: record[key] for key in plan}, plan)
            stable = {k: v for k, v in record.items() if k not in ("status", "phase", "sealedAdminPhase")}
            rank = self._prepare_rank(record)
            self.terminal = record["phase"] == "prepared"
            allowed = (self.head,) if self.terminal else (old,)
            if record["phase"] == "installing" and "pointerIntent" in record:
                allowed = (old, self.head)
        else:
            require(self.action == "revert" or "revert" not in record)
            handover = record[self.action]
            exact({k: handover[k] for k in signed}, signed)
            stable = {k: v for k, v in handover.items() if k != "phase"}
            step = handover["phase"]
            require(self.reserved == self.initial[0])
            sequence = ["release_api", "start_api", "release_channel"]
            if record["channelWasActive"]:
                sequence.append("start_channel")
            sequence.append("verified")
            if self.action == "revert":
                # Only stop readers that were actually started. The normal
                # host preflight independently verifies the invocation pair.
                sequence = ["stop_channel", "stop_api", "fence", "switch", *sequence]
            rank = sequence.index(step)
            if self.step == -1 and self.action == "revert":
                require(step == "fence" or ("activate" in record and step in ("stop_channel", "stop_api")))
            else:
                require(rank <= self.step + 1)
            self.terminal = step == "verified"
            allowed = (self.head,)
            if self.action == "revert":
                if step == "switch":
                    allowed = (self.head, old)
                elif step not in ("stop_channel", "stop_api", "fence"):
                    allowed = (old,)
        # Evidence accumulates across writes. A valid-looking replacement
        # must not erase or rewrite an earlier witness.
        for key, pinned in self.preserved.items():
            require(compact(stable[key]) == pinned)
        self.preserved = {k: compact(v) for k, v in stable.items()}
        destination = old if self.action == "revert" else self.head
        require(live["currentSha"] in allowed and rank >= self.step
                and (not self.switched or live["currentSha"] == destination))
        self.switched = live["currentSha"] == destination
        self.step = rank

    def _binding(self, snapshot, boot, stage, expected_receipt):
        challenge = secrets.token_hex(32)
        live = snapshot(challenge=challenge)
        record, recorded = live["record"], live["recordedAt"]
        claimed = expected_receipt is not None
        if claimed and self.action != "prepare":
            record = before_handover(record, self.action)
            recorded = self.initial[1]
        authority = self.authority
        if self.action == "prepare":
            require((claimed or (record is None and recorded is None))
                    and self._pin(authority.decisions / (self.operation + ".json")) == self.intent.plan)
            self.plan, binding = authority.resolve()
            signed = binding
            prior = frozenset()
        else:
            prior = match_predecessors(record, recorded, row=self.row, handover=self.intent.handover,
                                       pin=self.pin, supervisor=self.intent.supervisor_sha256,
                                       rid=self.rid, challenge=self.challenge,
                                       directory=authority.administration, read=self._pin)
            binding = record["authority"]
            signed = resolve(authority, record, self.action)
            stamp = (receipt_bytes(record), recorded)
            require(self.initial in (None, stamp))
            self.initial = stamp
        current = self.head if prior else LEGACY_RELEASE[0]
        consumed = prior
        if claimed:
            self._claimed(live, expected_receipt, binding, signed)
            current = live["currentSha"]
            consumed = prior | {self.operation, signed["decisionId"], signed["approvalId"]}
        expected = dict(challenge=challenge, locked=True, uninterrupted=True, rollbackVerified=True,
                        legacyVerified=True, operationIds=(self.operation,) if consumed else (), consumed=consumed,
                        record=live["record"], recordedAt=live["recordedAt"],
                        originalPointer=ORIGINAL_POINTER, currentSha=current,
                        rehearsalSha256=self.row["rehearsalSha256"], bootId=boot,
                        supervisorSha256=self.intent.supervisor_sha256, stageSha256=stage)
        exact(live, expected)
        require(binding["continuitySha256"] == self.pin and signed["decisionId"] == self.intent.decision_id
                and signed["decisionSha256"] == digest(self.decision) and signed["approvalSha256"] == digest(self.grant)
                and prior.isdisjoint((self.intent.lease_id, signed["approvalId"], signed["decisionId"]))
                and len({self.intent.lease_id, self.operation, signed["approvalId"], signed["decisionId"]}) == 4)
        self._counterproof(self.action, signed, self.rid, self.challenge, self.value, self.approved)
        return binding

    def check(self, snapshot, boot, roles, stage, expected_receipt=None):
        self.check_files()
        if self.session is not None:
            self.session.check()
        _roles(roles)
        binding = self._binding(snapshot, boot, stage, expected_receipt)
        self.observe(action=self.action, boot=boot, roles=roles, stage=stage, binding=binding)
        require(self.lease == self.intent.lease_id)
        exact(self._binding(snapshot, boot, stage, expected_receipt), binding)
        if self.session is not None:
            self.session.check()
            require(self._now() < self.until)
        self.check_files()
        self.check_exclusion()


def _provider(window, read, checks):
    def guarded(fn):
        if window.session is None:
            return fn

        def request(**args):
            window.check_files()
            require(window._now() < window.until)
            result = fn(**args)
            if type(result) is Future:
                return window.session.wait_for_read(result, window.until, window.check_files)
            return result

        return request

    return _dispatch(guarded(read), guarded(checks), window.head, window.action, window.value, window.rid,
                     window.issued, window.approved, window._now())


UNAVAILABLE = "First VM1 decision unavailable or inconsistent"


class _Phase:
    """One in-memory window. No command, durable claim, recovery or credential."""

    def __init__(self, window, host, provider, evidence):
        self._window = window
        self._host = host
        self._provider = provider
        self._evidence = evidence
        self._stage_used = False
        self._closed = False

    def check_claimed(self, expected):
        """The independent parent must supply the exact current receipt at each boundary."""
        try:
            require(not self._closed)
            self._closed = True
            window = self._window
            raw = receipt_bytes(expected)
            window.position = None
            window.check(*self._host, raw)
            require(_provider(window, *self._provider) == self._evidence)
            window.check(*self._host, raw)
            require(receipt_bytes(expected) == raw and window._now() < window.until)
            window.check_files()
            window.check_exclusion()
            self._closed = window.terminal
        except BaseException as error:
            # Never resume this window, even if a removed file reappears.
            if self._window.session is not None:
                self._window.session.invalidate()
            if not isinstance(error, Exception):
                raise
            raise ValueError(UNAVAILABLE) from None

    def report(self):
        window = self._window
        return dict(action=window.action, runId=window.rid, mainSha=window.head, intentSha256=window.value,
                    authorizes=False)


def _inspect(*, intent, run_id, workflow, authority, sources, roles, boot, stage, supervisor,
             snapshot, github_read, github_get_commit_checks, started=0, session=None):
    """Require fresh independent evidence before any claim. Never reserve or act."""
    try:
        require(positive(run_id) and run_id != OBSERVATION and type(workflow) is bytes
                and digest(workflow) == TEMPLATE_SHA256)
        window = _Window(authority, sources, intent, run_id, supervisor)
        window.session = session
        window.issued = max(started, document(window.decision)["issuedAt"])
        host = snapshot, boot, roles, stage
        provider = github_read, github_get_commit_checks
        window.check(*host)
        evidence = _provider(window, *provider)
        window.check(*host)
        require(_provider(window, *provider) == evidence)
        window.check(*host)
        require(commitment(intent, window.decision, window._now()) == window.value and window._now() < window.until)
        window.check_files()
        window.check_exclusion()
        return _Phase(window, host, provider, evidence)
    except Exception:
        # Do not expose transport errors, private decisions or identities.
        raise ValueError(UNAVAILABLE) from None


def qualify(**kwargs):
    """Report on an observation only. It may predate this process."""
    return _inspect(**kwargs).report()


@contextmanager
def open_attempt(*, approval_id, decision_id, lease_id, supervisor, handover, authority, witness, owner_session,
                 workflow, sources, roles, boot, stage, github_read, github_get_commit_checks):
    """One disabled laboratory attempt, beginning before either approval.

    Only the trusted parent can supply these arguments. The private challenge
    is generated here, never loaded from disk, the operator or an old report.
    The independent administrator supplies the witness. The parent calls the
    returned function exactly once under the existing maintenance lock.
    """
    with _bound_attempt(approval_id=approval_id, decision_id=decision_id, lease_id=lease_id,
                        supervisor=supervisor, handover=handover, authority=authority, witness=witness,
                        owner_session=owner_session, workflow=workflow, sources=sources, roles=roles,
                        boot=boot, stage=stage, github_read=github_read,
                        github_get_commit_checks=github_get_commit_checks) as bound:
        yield bound[0]


@contextmanager
def _bound_attempt(*, approval_id, decision_id, lease_id, supervisor, handover, authority, witness, owner_session,
                   workflow, sources, roles, boot, stage, github_read, github_get_commit_checks):
    """Keep provisional observations and the one locked check on the same private watch."""
    def request(observed):
        require_unwithdrawn(observed, approval_id)
        member = Membership(observed, sources)
        action = member.row["action"]
        member._scope(action, boot, roles, stage, None)
        operation = member.row["operationId"]
        require(matches(UUID, operation) and len({operation, decision_id, lease_id, approval_id}) == 4)
        plan = observed.read(observed.decisions / (operation + ".json")) if action == "prepare" else None
        decision = observed.read(observed.decisions / (decision_id + ".json"))
        intent = Intent(plan, member.raw, decision_id, lease_id, supervisor, secrets.token_hex(32), handover)
        value = commitment(intent, decision, member._now())
        review = dict(action=action, mainSha=member.row["sourceCommitSha"], intentSha256=value,
                      challengeSha256=digest(intent.challenge.encode("ascii")))
        _owner(sources, observed.owner)
        started = member._now()
        require(started < member.row["expiresAt"])
        watch_for(observed)()
        session = OwnerSession(owner_session, member, review)
        stack.callback(session.close)
        session.check()
        run_id = session.wait_for_witness(witness(review))
        return intent, started, run_id, session

    with ExitStack() as stack:
        try:
            require(type(workflow) is bytes and digest(workflow) == TEMPLATE_SHA256
                    and all(matches(UUID, name) for name in (approval_id, decision_id, lease_id)))
            _roles(roles)
            proof = "first-" + approval_id + ".json"
            observed, result = stack.enter_context(watch_publication(authority, proof, request))
            intent, started, run_id, session = result
            grant = document(observed.read(authority.administration / "active.json"))
            require(grant["approvalId"] == approval_id)
        except Exception:
            raise ValueError(UNAVAILABLE) from None

        # Preparation resolves the authority before acquiring the original
        # maintenance lock. Verify the snapshot only after the parent has it.
        available, verified = True, False
        thread = threading.current_thread()

        def observe(*, snapshot):
            nonlocal available, verified
            if not available or threading.current_thread() is not thread:
                available = False
                session.invalidate()
                raise ValueError(UNAVAILABLE)
            available = False
            phase = _inspect(intent=intent, started=started, session=session, run_id=run_id, workflow=workflow,
                             authority=observed, sources=sources, roles=roles, boot=boot, stage=stage,
                             supervisor=supervisor, snapshot=snapshot, github_read=github_read,
                             github_get_commit_checks=github_get_commit_checks)
            verified = True
            return phase

        try:
            yield observe, observed, session, intent, run_id
            try:
                require(verified and threading.current_thread() is thread)
                watch_for(observed)()
                session.check()
                require(session.now() < grant["expiresAt"])
            except Exception:
                raise ValueError(UNAVAILABLE) from None
        finally:
            available = False
