#!/usr/bin/python3
"""Root-admin-only OFF preparation for authenticated generation-2 or generation-3 failures.

The administrative approval is a fixed, independently provisioned root file.
There is no socket, signer scope, elevation, installation or launch entry point.
"""
import fcntl
import hashlib
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import sys
import tempfile
import time
import types

ROOT = Path("/opt/mcp-vm2-browser-only")
STATE = Path("/var/lib/mcp-vm2-launch-broker")
CONF = Path("/etc/mcp-vm2")
BOOTSTRAP = ROOT / "bootstrap"
SELF = BOOTSTRAP / "mcp-vm2-prepare-failed-recovery-off.py"
BROKER = BOOTSTRAP / "mcp-vm2-launch-broker.py"
VERIFIER = BOOTSTRAP / "browser-only-vm2-off-artifact.mjs"
INSTALLER = BOOTSTRAP / "install-browser-only-vm2-off.py"
AUTHORIZATION = CONF / "failed-recovery-off-prepare.v1.json"
LAUNCH_POLICY = CONF / "launch-broker-policy.v1.json"
INSTALL_POLICY = CONF / "off-install-policy.v1.json"
VERIFIER_POLICY = CONF / "off-artifact-verifier/policy.v1.json"
PENDING = CONF / "off-install-once.pending.json"
PUBLISHED = CONF / "off-install-once.v1.json"
AUDIT = STATE / "recovery-placement"
ACQUISITION = STATE / "off-acquisition-operations"
MAINTENANCE = ACQUISITION / "maintenance.active.json"
ROOT_INSTALL_ACTIVE = STATE / "off-install-operations/active.json"
REPO_ID = "1379020190"
REVIEWED_GENERATIONS = (2, 3)
FRESHNESS_MS = 299_000
MAX_WINDOW_MS = 600_000
HEX = re.compile(r"[a-f0-9]{64}")
# These bytes were reviewed on protected main 1a39eeae9b1cde550f0b93a5c1206352704e7da3.
REVIEWED_BROKER = "f5d16be7cf68ff944541ae178b75680561d69a011f752ba792afcfa09f5480f6"
REVIEWED_INSTALLER = "7969b653eb55148fff3b77391d8c836dd2104f17d044e7ac2445555a26665bfe"
REVIEWED_VERIFIER = "46fe5bf8de0a185e19d2f49b422255441fe5540eda6b97cd7476629d21f09530"
SCOPE_KEYS = ("version", "kind", "operationId", "ownerApprovalMessageId", "ownerUserId", "approvedAtMs",
              "ownerEvidenceSha256", "requestSha256", "protectedPlanSha256", "helperSha256", "brokerSha256", "installerSha256",
              "verifierSha256", "expected", "normalizeMaskedFailure")
EXPECTED_KEYS = ("slotSha256", "launchPolicySha256", "installPolicySha256", "verifierPolicySha256",
                 "unitSha256", "nativeRuntimeSha256", "maintenanceSha256")
REQUEST_KEYS = ("version", "operationId", "plan", "approval", "terminalProjection", "protectedPlan")
PROJECTION_KEYS = ("connectionGeneration", "operationId", "intentSha256", "hostQuiescentSha256", "terminalSha256",
                   "runId", "stageOperationId", "activeDeploymentId", "activeVersionId", "catalogContractRevision",
                   "sourceCommit", "verifiedAtMs")
EDGE_PLAN_KEYS = ("version", "operationId", "activeDeploymentId", "activeVersionId", "expectedMainSha",
                  "catalogContractRevision", "terminalSha256", "approvedMigrationSha256", "issuerSpkiSha256",
                  "targetBinding")
TUPLE_KEYS = ("operationId", "intentSha256", "hostQuiescentSha256", "terminalSha256")


class Refused(Exception):
    pass


def require(ok, code):
    if not ok:
        raise Refused(code)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def instant():
    return time.time_ns() // 1_000_000


def initial_read(path, maximum, mode=None):
    # Bootstrap check before importing any previously deployed Python code.
    for parent in path.parents:
        st = parent.lstat()
        require(stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022, "UNTRUSTED_PARENT")
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    with os.fdopen(os.open(path, flags), "rb") as stream:
        before = os.fstat(stream.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_uid == before.st_gid == 0 and before.st_nlink == 1
                and not before.st_mode & 0o022 and (mode is None or stat.S_IMODE(before.st_mode) == mode)
                and 0 < before.st_size <= maximum, "UNTRUSTED_FILE")
        data = stream.read(maximum + 1)
        after = os.fstat(stream.fileno())
    identity = lambda st: (st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns)
    require(len(data) == before.st_size and identity(before) == identity(after) == identity(path.lstat()),
            "FILE_CHANGED")
    return data


def load_broker():
    source = initial_read(BROKER, 512 * 1024)
    require(sha(source) == REVIEWED_BROKER, "BROKER_MIGRATION_REQUIRED")
    broker = types.ModuleType("_pinned_vm2_launch_broker")
    broker.__file__ = str(BROKER)
    exec(compile(source, str(BROKER), "exec", dont_inherit=True), broker.__dict__)
    return broker


def validate_scope(b, scope):
    require(b.exact(scope, SCOPE_KEYS) and type(scope["version"]) is int and scope["version"] == 1
            and scope["kind"] == "owner-authorized-vm2-failed-recovery-off-prepare"
            and b.match(scope["operationId"], b.UUID)
            and b.match(scope["ownerApprovalMessageId"], r"Sentinel_[a-f0-9]{32}")
            and b.match(scope["ownerUserId"], "usr_" + b.UUID.pattern)
            and b.integer(scope["approvedAtMs"], 1)
            and type(scope["normalizeMaskedFailure"]) is bool
            and all(b.match(scope[k], HEX) for k in ("ownerEvidenceSha256", "requestSha256", "protectedPlanSha256", "helperSha256",
                                                    "brokerSha256", "installerSha256", "verifierSha256"))
            and b.exact(scope["expected"], EXPECTED_KEYS)
            and all(b.match(scope["expected"][k], HEX) for k in EXPECTED_KEYS if k != "maintenanceSha256")
            and (scope["expected"]["maintenanceSha256"] is None or b.match(scope["expected"]["maintenanceSha256"], HEX)),
            "AUTHORIZATION_SCHEMA")
    require((scope["brokerSha256"],scope["installerSha256"],scope["verifierSha256"])
            == (REVIEWED_BROKER,REVIEWED_INSTALLER,REVIEWED_VERIFIER),
            "BOOTSTRAP_MIGRATION_REQUIRED")


def validate_owner_evidence(b, scope, raw):
    # The independently provisioned root authorization pins the authenticated
    # administrative projection of the owner's decision, not a free-form note.
    expected = {"kind": "verified-owner-recovery-off-preparation-approval", "decision": "approved",
                "ownerApprovalMessageId": scope["ownerApprovalMessageId"], "ownerUserId": scope["ownerUserId"],
                "operationId": scope["operationId"], "requestSha256": scope["requestSha256"],
                "protectedPlanSha256": scope["protectedPlanSha256"], "approvedAtMs": scope["approvedAtMs"]}
    require(sha(raw) == scope["ownerEvidenceSha256"] and raw == b.compact(expected) + b"\n",
            "OWNER_APPROVAL_EVIDENCE")


def validate_request(b, scope, request_raw, state, policy, now):
    validate_scope(b, scope)
    require(sha(request_raw) == scope["requestSha256"], "REQUEST_PIN")
    request = b.parse(request_raw)
    require(b.exact(request, REQUEST_KEYS) and type(request["version"]) is int and request["version"] == 1
            and request["operationId"] == scope["operationId"] and b.compact(request) + b"\n" == request_raw,
            "REQUEST_SCHEMA")
    plan, a, projection, edge = (request[k] for k in ("plan", "approval", "terminalProjection", "protectedPlan"))
    approved = b.placement_approval(a)
    require(a == approved and b.exact(plan, b.RECOVERY_PLAN_KEYS)
            and type(plan["version"]) is int and plan["version"] == 1 and plan["kind"] == "vm2-owner-recovery-placement"
            and type(plan["oldGeneration"]) is int and plan["oldGeneration"] in REVIEWED_GENERATIONS
            and b.exact(projection, PROJECTION_KEYS) and type(projection["connectionGeneration"]) is int
            and projection["connectionGeneration"] == plan["oldGeneration"] and b.exact(edge, EDGE_PLAN_KEYS)
            and type(edge["version"]) is int and edge["version"] == 1, "RECOVERY_SCHEMA_OR_GENERATION")
    require(b.validate_state(state) == state and state["phase"] == "failed-before-peer" and state["activeOperationId"] is None
            and state["generation"] == plan["oldGeneration"] and b.exact(policy, b.PIN)
            and type(policy["schemaVersion"]) is int and policy["schemaVersion"] == 2
            and policy["enabled"] is True and policy["machineId"] == plan["machineId"], "FAILED_PREDECESSOR_REQUIRED")
    target = approved["binding"]
    _, row, failed = b.recovered_prior(approved, {**policy, "binding": target}, state)
    old = failed["binding"]
    # validate_state proves a unique row for every generation. For this
    # incident each preceding failure must have been placed before the next
    # claim, with the exact same binding as the next authenticated failure.
    require(old == policy["binding"] and "recoveryPlacement" not in row, "INCIDENT_LINEAGE")
    history = sorted(state["history"].values(), key=lambda entry: entry["generation"])
    for previous, successor in zip(history, history[1:]):
        placed = previous.get("recoveryPlacement")
        require(previous["slotOff"] is None and "failedQuiescent" in previous and placed is not None
                and "failedQuiescent" in successor
                and placed["approval"]["binding"] == successor["failedQuiescent"]["binding"]
                and placed["approval"]["issuerSpkiSha256"] == policy["issuerSpkiSha256"]
                and placed["witness"]["observedAtMs"] <= successor["hostClaimed"]["observedAtMs"],
                "INCIDENT_LINEAGE")
    # submit() forbids issuing a relaunch before the preceding placement.
    require(history[-2]["recoveryPlacement"]["witness"]["observedAtMs"] <= state["lastIssuedAtMs"]
            <= row["hostClaimed"]["observedAtMs"], "INCIDENT_LINEAGE")
    artifact = approved["artifact"]
    require(target == {**old, "sourceCommit": artifact["sourceCommit"], "archiveSha256": artifact["archiveSha256"]}
            and target["sourceCommit"] != old["sourceCommit"] and target["archiveSha256"] != old["archiveSha256"]
            and target["ownerUserId"] == scope["ownerUserId"] and plan["binding"] == target
            and plan["artifact"] == artifact and plan["issuerSpkiSha256"] == approved["issuerSpkiSha256"]
            and plan["oldCurrent"] == f"releases/release-{old['sourceCommit']}-{old['archiveSha256']}"
            and all(plan[k] == approved[k] == projection[k] for k in TUPLE_KEYS), "RECOVERY_BINDING")
    require(b.match(projection["runId"], b.TRANSITION_ID) and projection["runId"] != artifact["runId"]
            and all(b.match(v, b.UUID) for v in (projection["stageOperationId"], edge["operationId"],
                                                 projection["activeDeploymentId"], projection["activeVersionId"]))
            and len({scope["operationId"], plan["operationId"], projection["stageOperationId"], edge["operationId"]}) == 4
            and all(op not in state["history"] for op in (scope["operationId"], projection["stageOperationId"], edge["operationId"]))
            and b.hexstr(projection["sourceCommit"], 40) and projection["sourceCommit"] == edge["expectedMainSha"]
            and b.match(projection["catalogContractRevision"], HEX), "WORKFLOW_BINDING")
    expected_edge = {"version": 1, "operationId": edge["operationId"], "activeDeploymentId": projection["activeDeploymentId"],
                     "activeVersionId": projection["activeVersionId"], "expectedMainSha": projection["sourceCommit"],
                     "catalogContractRevision": projection["catalogContractRevision"], "terminalSha256": projection["terminalSha256"],
                     "approvedMigrationSha256": approved["approvedMigrationSha256"],
                     "issuerSpkiSha256": approved["issuerSpkiSha256"], "targetBinding": target}
    require(edge == expected_edge and sha(b.compact({"plan": expected_edge, "approval": approved})) == scope["protectedPlanSha256"],
            "OWNER_PROTECTED_PLAN_PIN")
    canonical_plan = {k: plan[k] for k in b.RECOVERY_PLAN_KEYS}
    canonical_plan.update(binding=target, artifact=artifact)
    require(sha(b.RECOVERY_MIGRATION_DOMAIN + b.compact(canonical_plan)) == approved["approvedMigrationSha256"],
            "RECOVERY_PLAN_DIGEST")
    verified, start, end = (projection["verifiedAtMs"], plan["validFromMs"], plan["validUntilMs"])
    require(all(b.integer(x, 1) for x in (verified, start, end, now)) and start % 1000 == end % 1000 == 0
            and failed["observedAtMs"] <= verified <= start <= scope["approvedAtMs"] <= now < end
            and 0 < end - start <= MAX_WINDOW_MS and now < verified + FRESHNESS_MS, "APPROVAL_OR_TERMINAL_EXPIRED")
    return canonical_plan, approved, old, min(end, verified + FRESHNESS_MS), state["generation"]


def root_directory(b, path, base):
    b.trusted_dir(path)
    st = path.lstat()
    require(st.st_gid == 0 and stat.S_IMODE(st.st_mode) == 0o700 and st.st_dev == base.lstat().st_dev,
            "ROOT_PRIVATE_DIRECTORY")


def durable_new(path, data, *, mode):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
    require(mode in (0o400, 0o600), "RECORD_MODE")
    with os.fdopen(os.open(path, flags, mode), "wb") as stream:
        os.fchmod(stream.fileno(), mode)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    fsync_directory(path.parent)


def fsync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def durable_replace(path, data, mode, unchanged):
    fd, temporary = tempfile.mkstemp(prefix=".failed-recovery-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        require(unchanged(), "WRITE_CAS_CHANGED")
        os.replace(temporary, path)
        fsync_directory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def systemd_masked_state(b):
    keys = ("LoadState", "ActiveState", "SubState", "UnitFileState", "MainPID", "ControlPID", "Job", "TriggeredBy",
            "DropInPaths", "NeedDaemonReload")
    raw = b.command([str(b.SYSTEMCTL), "--system", "show", "--all", "--property=" + ",".join(keys), "--", b.UNIT], 3)
    rows = [line.split("=", 1) for line in raw.decode("ascii").splitlines()]
    require(len(rows) == len(keys) and all(len(row) == 2 for row in rows), "MASK_READBACK")
    values = dict(rows)
    require(b.exact(values, keys) and values["LoadState"] == values["UnitFileState"] == "masked"
            and values["MainPID"] == values["ControlPID"] == "0" and values["Job"] in ("", "0")
            and values["TriggeredBy"] == values["DropInPaths"] == "" and values["NeedDaemonReload"] == "no",
            "MASK_READBACK")
    return values["ActiveState"], values["SubState"]


def mask_failed_unit(b, scope, unit_raw, still_authorized):
    # Check the exact genuine transient failure before installing the fixed mask.
    b.systemd_failed_before_peer()
    fd, path = tempfile.mkstemp(prefix=".failed-recovery-mask-", dir=b.UNIT_FILE.parent)
    os.close(fd)
    temporary = Path(path)
    try:
        temporary.unlink()
        os.symlink("/dev/null", temporary)
        require(still_authorized() and b.read(b.UNIT_FILE, 64 * 1024) == unit_raw, "UNIT_CAS_CHANGED")
        os.replace(temporary, b.UNIT_FILE)
        fsync_directory(b.UNIT_FILE.parent)
    finally:
        temporary.unlink(missing_ok=True)
    b.command([str(b.SYSTEMCTL), "--system", "daemon-reload"], 5)
    status = systemd_masked_state(b)
    if status == ("failed", "failed"):
        # No restart, no journal change and no slotOff. The pre-mask terminal
        # evidence and the original unit are already archived. Only clear the
        # volatile failed flag on this exact masked, PID-0, jobless unit.
        require(scope["normalizeMaskedFailure"] and still_authorized(), "MASKED_FAILURE_REQUIRES_REVIEW")
        b.command([str(b.SYSTEMCTL), "--system", "reset-failed", "--", b.UNIT], 5)
        status = systemd_masked_state(b)
    require(status == ("inactive", "dead"), "MASK_NOT_INACTIVE")


def verified_candidate(b, a, directory, old, *, next_source, timeout):
    manifest = "mcp-vm2-browser-only-off.manifest.json"
    bundle = "mcp-vm2-browser-only-off.manifest.bundle.json"
    archive = f"mcp-vm2-browser-only-off-{a['sourceCommit']}.tar.gz"
    root_directory(b, directory, ROOT)
    require(set(os.listdir(directory)) == {manifest, bundle, archive}
            and sha(b.read(directory / manifest, 4096)) == a["manifestSha256"]
            and sha(b.read(directory / bundle, 256 * 1024)) == a["bundleSha256"], "SIGNED_CANDIDATE_FILES")
    args = [str(b.NODE), str(VERIFIER), "verify-next" if next_source else "verify", str(directory)]
    if next_source:
        args.extend((old["sourceCommit"], a["sourceCommit"]))
    proof = b.parse(b.command(args, timeout))
    require(proof.get("status") == "verified-off-artifact-only" and proof.get("kind") == "mcp-vm2-browser-only-off"
            and proof.get("activation") == "off" and proof.get("target") == "auxiliary"
            and proof.get("runtime") == "browser-only-node-linux-x64" and proof.get("archiveName") == archive
            and all(type(proof.get(k)) is type(a[k]) and proof[k] == a[k]
                    for k in ("sourceCommit", "archiveLength", "archiveSha256")), "SIGNED_ARTIFACT_VERIFICATION")
    # No unsigned metadata rewrite can stand in for the on-host verifier.
    require(sha(b.read(directory / manifest, 4096)) == a["manifestSha256"]
            and sha(b.read(directory / bundle, 256 * 1024)) == a["bundleSha256"], "SIGNED_CANDIDATE_CHANGED")


def preparation_context(b, scope, request, now):
    for directory, base in ((AUDIT, STATE), (ACQUISITION, STATE), (ROOT / "quarantine", ROOT),
                            (ROOT / "off-install-journal", ROOT)):
        root_directory(b, directory, base)
    require(not any(os.path.lexists(x) for x in (PENDING, PUBLISHED, ROOT_INSTALL_ACTIVE)), "PREVIOUS_OFF_OPERATION")
    snapshots = {
        "slotSha256": b.read(STATE / "slot.json", 2 * 1024 * 1024, 0o600),
        "launchPolicySha256": b.read(LAUNCH_POLICY, 8192, 0o600),
        "installPolicySha256": b.read(INSTALL_POLICY, 4096, 0o400),
        "verifierPolicySha256": b.read(VERIFIER_POLICY, 4096),
        "unitSha256": b.read(b.UNIT_FILE, 64 * 1024),
        "nativeRuntimeSha256": b.read(b.NATIVE_CONFIG, 4096, 0o400),
        "maintenanceSha256": b.read(MAINTENANCE, 4096, 0o600) if os.path.lexists(MAINTENANCE) else None,
    }
    require({k: None if v is None else sha(v) for k,v in snapshots.items()} == scope["expected"], "HOST_SNAPSHOT_CHANGED")
    policy = b.parse(snapshots["launchPolicySha256"])
    state = b.parse(snapshots["slotSha256"])
    plan,a,old,deadline,generation = validate_request(b, scope, request, state, policy, now)
    host = b.parse(snapshots["installPolicySha256"])
    runtime = pwd.getpwnam(b.ACCOUNT)
    authority = pwd.getpwnam(b.AUTHORITY)
    require(authority.pw_uid > 0 and authority.pw_uid != runtime.pw_uid
            and authority.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin")
            and b.load_policy(authority.pw_uid) == policy, "LAUNCH_POLICY_IDENTITY")
    require(b.exact(host, ("schemaVersion","enabled","machineId","uid","gid","nodeSha256","verifierSha256"))
            and type(host["schemaVersion"]) is int and host["schemaVersion"] == 1
            and host["enabled"] is False and host["machineId"] == policy["machineId"]
            and type(host["uid"]) is int and type(host["gid"]) is int
            and host["uid"] == runtime.pw_uid > 0 and host["gid"] == runtime.pw_gid > 0
            and runtime.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin")
            and b.match(host["nodeSha256"], HEX) and host["verifierSha256"] == scope["verifierSha256"],
            "INSTALLER_MIGRATION_OR_WRITER_REQUIRED")
    require(sha(b.read(INSTALLER, 512 * 1024)) == REVIEWED_INSTALLER
            and sha(b.read(VERIFIER, 512 * 1024)) == host["verifierSha256"]
            and sha(b.read(b.NODE, 192 * 1024 * 1024)) == host["nodeSha256"], "BOOTSTRAP_MIGRATION_REQUIRED")
    require(b.parse(snapshots["verifierPolicySha256"]) == {"repositoryId": REPO_ID, "sourceCommit": old["sourceCommit"]}
            and sha(snapshots["unitSha256"]) == old["unitSha256"], "PREDECESSOR_UNIT_OR_VERIFIER_PIN")
    native_raw, native = b.native_deployment_config(policy)
    projection = b.parse(request)["terminalProjection"]
    require(native_raw == snapshots["nativeRuntimeSha256"] and
            native["catalogContractRevision"] == projection["catalogContractRevision"], "HOST_CATALOG_PIN")
    previous = snapshots["maintenanceSha256"]
    if previous is not None:
        require(b.acquisition_maintenance_allows_boot(old, b.parse(previous)), "PREVIOUS_MAINTENANCE_UNCONFIRMED")
    artifact = a["artifact"]
    key = sha(b.compact([policy["machineId"],old["slotId"],REPO_ID,artifact["sourceCommit"],artifact["archiveSha256"]]))
    candidate = f"candidate-{artifact['sourceCommit']}-{artifact['archiveSha256'][:16]}"
    require(not os.path.lexists(ROOT / "off-install-journal" / key), "CANDIDATE_ALREADY_RESERVED")
    return snapshots,policy,plan,old,artifact,deadline,generation,runtime,key,candidate


def prepare(b, scope, scope_raw, request, now):
    op=scope["operationId"]
    snapshots, policy, plan, old, artifact, deadline, gen, runtime, key, candidate = preparation_context(b,scope,request,now())
    folder=ROOT/"quarantine"/candidate
    failed=plan["operationId"]
    started=AUDIT/(failed+".off-prepare.started.json")
    result=AUDIT/(op+".off-prepare.result.json")
    verified_result=ACQUISITION/(op+".result.json")
    backups = ("unit.before","launch-policy.before","verifier-policy.before","maintenance.before")
    require(not any(os.path.lexists(path) for path in (started,result,verified_result,ACQUISITION/(op+".maintenance.json"),
                *(AUDIT/(op+"."+suffix) for suffix in backups))), "RECOVERY_PREPARE_RECONCILIATION_REQUIRED")

    def live():
        return (now()<deadline and initial_read(AUTHORIZATION,16384,0o400)==scope_raw
                and b.read(STATE/"slot.json",2*1024*1024,0o600)==snapshots["slotSha256"])

    def remaining_timeout():
        remaining=(deadline-now())//1000
        require(remaining>=5, "PREPARATION_WINDOW_INSUFFICIENT")
        return min(35,remaining)

    b.validate_host(policy,runtime,now(),b.systemd_failed_before_peer)
    verified_candidate(b,artifact,folder,old,next_source=True,timeout=remaining_timeout())
    require(live() and not any(os.path.lexists(x) for x in (PENDING,PUBLISHED,ROOT_INSTALL_ACTIVE,ROOT/"off-install-journal"/key)),
            "PREPARATION_CAS_CHANGED")
    require(b.read(LAUNCH_POLICY,8192,0o600)==snapshots["launchPolicySha256"] and
            b.read(VERIFIER_POLICY,4096)==snapshots["verifierPolicySha256"],"PREPARATION_CAS_CHANGED")
    require(deadline-now()>=15_000,"PREPARATION_WINDOW_INSUFFICIENT")
    # Keyed by the failed operation, not the new caller UUID. A new request
    # cannot repeat a partial action or replace a prior decision for this terminal.
    claim={"version":1,"operationId":op,"failedOperationId":failed,"requestSha256":scope["requestSha256"],
           "authorizationSha256":sha(scope_raw),"expected":scope["expected"]}
    durable_new(started,b.compact(claim)+b"\n",mode=0o400)
    for suffix,source in (("unit.before","unitSha256"),("launch-policy.before","launchPolicySha256"),
                          ("verifier-policy.before","verifierPolicySha256"),("maintenance.before","maintenanceSha256")):
        original=snapshots[source]
        if original is not None:
            durable_new(AUDIT/(op+"."+suffix),original,mode=0o400)

    prior_marker=snapshots["maintenanceSha256"]
    def marker_unchanged():
        return (b.read(MAINTENANCE,4096,0o600)==prior_marker if prior_marker is not None
                else not os.path.lexists(MAINTENANCE))

    marker={"version":1,"operationId":op,"planSha256":scope["requestSha256"],"sourceCommit":artifact["sourceCommit"],
            "archiveSha256":artifact["archiveSha256"]}
    marker_raw=b.compact(marker)+b"\n"
    durable_new(ACQUISITION/(op+".maintenance.json"),marker_raw,mode=0o600)
    durable_replace(MAINTENANCE,marker_raw,0o600,lambda:live() and marker_unchanged())
    fenced=b.compact({**policy,"enabled":False})+b"\n"
    durable_replace(LAUNCH_POLICY,fenced,0o600,lambda:live() and b.read(LAUNCH_POLICY,8192,0o600)==snapshots["launchPolicySha256"])
    mask_failed_unit(b,scope,snapshots["unitSha256"],live)
    b.prove_masked_off_preinstall(old)
    pin=b.compact({"repositoryId":REPO_ID,"sourceCommit":artifact["sourceCommit"]})+b"\n"
    mode=stat.S_IMODE(VERIFIER_POLICY.lstat().st_mode)
    require(VERIFIER_POLICY.lstat().st_gid==0 and mode in (0o400,0o444,0o600,0o644),"VERIFIER_POLICY_MODE")
    durable_replace(VERIFIER_POLICY,pin,mode,lambda:live() and b.read(VERIFIER_POLICY,4096)==snapshots["verifierPolicySha256"])
    verified_candidate(b,artifact,folder,old,next_source=False,timeout=remaining_timeout())
    b.prove_masked_off_preinstall(old)
    checked=now()
    require(live() and b.read(LAUNCH_POLICY,8192,0o600)==fenced and b.read(VERIFIER_POLICY,4096)==pin
            and b.read(MAINTENANCE,4096,0o600)==marker_raw and b.read(INSTALL_POLICY,4096,0o400)==snapshots["installPolicySha256"]
            and not any(os.path.lexists(x) for x in (PENDING,PUBLISHED,ROOT_INSTALL_ACTIVE,ROOT/"off-install-journal"/key)),
            "PENDING_CAS_CHANGED")
    # Preserve installer grant schema. The real authorization lives separately in the root scope/journal.
    issued=(checked+999)//1000
    expires=min(issued+600,plan["validUntilMs"]//1000)
    require(issued*1000<deadline and expires*1000-checked>=30_000, "PENDING_WINDOW_INSUFFICIENT")
    grant={"schemaVersion":1,"machineId":policy["machineId"],"uid":runtime.pw_uid,"gid":runtime.pw_gid,"slotId":old["slotId"],
           "ownerScope":old["ownerUserId"],**artifact,"candidate":candidate,"expectedCurrent":plan["oldCurrent"],
           "issuedAt":issued,"expiresAt":expires}
    grant_sha=sha(b.json.dumps(grant,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii"))
    grant_raw=b.compact(grant)+b"\n"
    # Consume the existing launch broker's maintenance gate contract. This
    # witnesses locally verified immutable candidate bytes, not a slotOff,
    # download, installation or permission to start the browser.
    local_candidate={"version":1,"status":"candidate-verified-off","operationId":op,
                     "planSha256":scope["requestSha256"],"artifact":artifact,
                     "catalogContractRevision":b.parse(request)["terminalProjection"]["catalogContractRevision"],
                     "candidate":candidate}
    durable_new(verified_result,b.compact(local_candidate)+b"\n",mode=0o600)
    require(live() and now()<issued*1000+5000 and not os.path.lexists(PUBLISHED),"PENDING_WINDOW_CHANGED")
    durable_new(PENDING,grant_raw,mode=0o400)
    require(live() and b.read(PENDING,8192,0o400)==grant_raw and not os.path.lexists(PUBLISHED),"PENDING_READBACK")
    receipt={"version":1,"status":"recovery-pending-prepared-off","operationId":op,"failedOperationId":failed,
             "connectionGeneration":gen,"intentSha256":plan["intentSha256"],"terminalSha256":plan["terminalSha256"],
             "approvedMigrationSha256":sha(b.RECOVERY_MIGRATION_DOMAIN+b.compact(plan)),
             "requestSha256":scope["requestSha256"],"authorizationSha256":sha(scope_raw),
             "candidateKey":key,"grantSha256":grant_sha,"fencedPolicySha256":sha(fenced),
             "verifierPolicySha256":sha(pin),"observedAtMs":now()}
    durable_new(result,b.compact(receipt)+b"\n",mode=0o400)
    return {"status":receipt["status"],"connectionGeneration":gen}


def main():
    require(sys.platform=="linux" and sys.flags.isolated and os.geteuid()==os.getegid()==0
            and Path(__file__)==SELF and socket.gethostname()=="mcp-access-stack-free-2"
            and len(sys.argv)==3 and sys.argv[1]=="--prepare-once" and HEX.fullmatch(sys.argv[2]),"ROOT_EXECUTION_SCOPE")
    scope_raw=initial_read(AUTHORIZATION,16384,0o400)
    require(sha(scope_raw)==sys.argv[2],"OWNER_AUTHORIZATION_PIN")
    b=load_broker()
    scope=b.parse(scope_raw)
    validate_scope(b,scope)
    require(b.compact(scope)+b"\n"==scope_raw and sha(initial_read(SELF,512*1024))==scope["helperSha256"],"PREPARER_CODE_PIN")
    request=initial_read(AUDIT/(scope["operationId"]+".prepare.json"),16384,0o400)
    owner=initial_read(AUDIT/(scope["operationId"]+".owner-evidence.json"),4096,0o400)
    validate_owner_evidence(b,scope,owner)
    runtime=pwd.getpwnam(b.ACCOUNT)
    # Same lock order and files as the existing root broker/installer.
    with b.locked(STATE/"operation.lock",fcntl.LOCK_EX,0o600):
        with b.locked(ROOT/"maintenance.lock",fcntl.LOCK_EX,0o440,runtime.pw_gid):
            print(b.compact(prepare(b,scope,scope_raw,request,instant)).decode("ascii"))


if __name__=="__main__":
    try:
        main()
    except Refused as error:
        print("STOP_NO_RETRY:"+str(error),file=sys.stderr)
        raise SystemExit(2) from None
    except Exception:
        print("STOP_NO_RETRY:PREPARE_UNAVAILABLE_OR_RECONCILE",file=sys.stderr)
        raise SystemExit(2) from None
