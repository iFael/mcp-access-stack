#!/usr/bin/python3
"""Sealed coordinator core adapted from #527. No live command or legacy submission."""

from contextlib import closing, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
from sealed_pid1 import INVOCATION
from sealed_slot import fingerprint, validate_slot_record
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

CONFIG = Path("/etc/mcp-access-stack/remote-host-admin/oracle-runtime-maintenance.json")
STATE = Path("/var/lib/mcp-v3-oracle-runtime-maintenance")
MAX_ARTIFACT_BYTES = 64 * 1024 * 1024
MAX_RECEIPT_BYTES = 4096
REPOSITORY = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767"
PURPOSE = "uc-vm1-sealed-prepare-v1"
TTL_MS = 1_800_000
RUNTIME = Path("/opt/mcp-access-stack/update-control")
LEDGER = Path("/var/lib/mcp-access-stack-update-control/orchestrator.sqlite")
PRIVATE_LEDGER = Path("/var/lib/private/mcp-access-stack-update-control/orchestrator.sqlite")
API = "mcp-v3-oracle-read-api.service"
CHANNEL = "mcp-v3-update-control-oracle-channel.service"
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[a-f0-9]{64}")
PLAN_FIELDS = {
    "operationId", "expectedCurrentSha", "sourceCommitSha", "artifactSha256", "expiresAtUnixSeconds",
}
ENV = {"PATH": "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C", "LC_ALL": "C"}


def unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate key")
        value[key] = item
    return value


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def parse_approval(raw, expected_digest, now):
    if len(raw) > 4096 or not matches(DIGEST, expected_digest):
        raise ValueError("approval bounds")
    if hashlib.sha256(raw).hexdigest() != expected_digest:
        raise ValueError("approval changed")
    plan = json.loads(raw, object_pairs_hook=unique_object)
    if (not isinstance(plan, dict) or not PLAN_FIELDS <= set(plan) <= PLAN_FIELDS | {"pauseChannel"}
            or type(plan.get("pauseChannel", False)) is not bool
            or not matches(UUID, plan["operationId"])
            or not matches(SHA, plan["expectedCurrentSha"])
            or not matches(SHA, plan["sourceCommitSha"])
            or plan["expectedCurrentSha"] == plan["sourceCommitSha"]
            or not matches(DIGEST, plan["artifactSha256"])
            or type(plan["expiresAtUnixSeconds"]) is not int
            or not now < plan["expiresAtUnixSeconds"] <= now + 86400):
        raise ValueError("invalid approval")
    return plan


def trusted(path, directory=False):
    for parent in path.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("untrusted parent")
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError("untrusted path")
    if not directory and info.st_nlink != 1:
        raise ValueError("untrusted link count")
    return info


def load_approval(expected_digest):
    info = trusted(CONFIG)
    if stat.S_IMODE(info.st_mode) != 0o644 or not 0 < info.st_size <= 4096:
        raise ValueError("untrusted approval")
    return parse_approval(CONFIG.read_bytes(), expected_digest, int(time.time()))


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as data:
        for block in iter(lambda: data.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_only_db(database):
    return sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=5)


def assert_settled(connection):
    if (connection.execute(
        "SELECT 1 FROM release_runs WHERE status IN ('running','paused_outcome_unknown') LIMIT 1"
    ).fetchone() or connection.execute(
        "SELECT 1 FROM step_attempts WHERE status IN ('intent_recorded','outcome_unknown') LIMIT 1"
    ).fetchone()):
        raise ValueError("unreconciled execution")


def offline_ledger_stamp(ledger):
    # With both managed services stopped, only use immutable mode if there
    # are no sidecars that might contain state not present in the main file.
    if not ledger.is_absolute() or ledger.resolve(strict=True) != ledger:
        raise ValueError("aliased offline ledger")
    for suffix in ("-wal", "-shm", "-journal"):
        try:
            ledger.with_name(ledger.name + suffix).lstat()
        except FileNotFoundError:
            continue
        raise ValueError("offline ledger has SQLite sidecars")
    info = ledger.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("unsafe offline ledger")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def verified_snapshot(ledger, destination, *, offline=False):
    stamp = offline_ledger_stamp(ledger) if offline else None
    with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".snapshot-", delete=False) as temporary:
        stage = Path(temporary.name)
    try:
        source_db = (sqlite3.connect(ledger.as_uri() + "?mode=ro&immutable=1", uri=True, timeout=5)
                     if offline else read_only_db(ledger))
        with closing(source_db) as source, closing(sqlite3.connect(stage)) as copy:
            assert_settled(source)
            source.backup(copy)
            if copy.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                raise ValueError("snapshot journal")
        with closing(sqlite3.connect(stage.as_uri() + "?mode=ro&immutable=1", uri=True)) as copy:
            if copy.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("snapshot integrity")
            if copy.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("snapshot foreign keys")
        os.chmod(stage, 0o600)
        with stage.open("rb") as stream:
            os.fsync(stream.fileno())
        digest = sha256(stage)
        if offline and offline_ledger_stamp(ledger) != stamp:
            raise ValueError("offline ledger changed during snapshot")
        os.link(stage, destination, follow_symlinks=False)
        stage.unlink()
        sync_directory(destination.parent)
        return digest
    finally:
        stage.unlink(missing_ok=True)


def receipt_bytes(record):
    raw = json.dumps(record, separators=(",", ":"), allow_nan=False).encode() + b"\n"
    if type(record) is not dict or len(raw) > MAX_RECEIPT_BYTES:
        raise ValueError("receipt outside read bounds")
    return raw


def save_receipt(path, record):
    raw = receipt_bytes(record)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".receipt-", delete=False) as temporary:
        stage = Path(temporary.name)
        try:
            os.fchmod(temporary.fileno(), 0o640)
            temporary.write(raw)
            temporary.flush()
            os.fsync(temporary.fileno())
            os.replace(stage, path)
            sync_directory(path.parent)
        finally:
            stage.unlink(missing_ok=True)


POINTER_INTENT_FIELDS = ("operationId", "planSha256", "expectedCurrentSha", "sourceCommitSha", "artifactSha256")


def read_pointer_record(path, *, expected=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o640 or not 0 < info.st_size <= MAX_RECEIPT_BYTES):
            raise ValueError("unsafe pointer receipt")
        raw = stream.read(MAX_RECEIPT_BYTES + 1)
        if (len(raw) != info.st_size or fingerprint(info) != fingerprint(os.fstat(stream.fileno()))
                or fingerprint(info) != fingerprint(path.lstat())):
            raise ValueError("pointer receipt changed")
        # Python dict equality considers true and 1 interchangeable. A CAS
        # must match the exact observation written by this supervisor.
        if expected is not None and raw != receipt_bytes(expected):
            raise ValueError("receipt no longer matches the journal")
        receipt = json.loads(raw, object_pairs_hook=unique_object)
        if type(receipt) is not dict:
            raise ValueError("receipt shape")
        return receipt


def pointer_intent(plan, digest):
    i = {**plan, "planSha256": digest}
    if (not matches(UUID, i.get("operationId")) or not matches(DIGEST, digest)
            or not matches(DIGEST, i.get("artifactSha256"))
            or not matches(SHA, i.get("expectedCurrentSha")) or not matches(SHA, i.get("sourceCommitSha"))
            or i["expectedCurrentSha"] == i["sourceCommitSha"]):
        raise ValueError("invalid pointer intent")
    return {k: i[k] for k in POINTER_INTENT_FIELDS}


LEGACY_FIELDS = PLAN_FIELDS | {
    "pauseChannel", "channelWasActive", "planSha256", "status", "phase", "snapshotSha256",
}
RECOVERY_CLAIMS = {"rollbackClaim", "apiRestoreClaim", "channelRestoreClaim"}
SEALED_FIELDS = LEGACY_FIELDS | RECOVERY_CLAIMS | {
    "authority", "sealedSlot", "sealedAdminAnchor", "sealedAdminPhase", "sealedAdminObservedInvocation",
    "sealedInvocationId", "stageFingerprint", "ledgerSha256", "pointerIntent", "activate", "revert",
}
RUNNING_PHASES = ("reserved", "pausing", "paused", "snapshot_verified", "installing")
PHASES = {
    "running": RUNNING_PHASES, "outcome_unknown": RUNNING_PHASES,
    "blocked": ("reserved",), "failed": ("reader_restored",), "succeeded": ("prepared",),
}


def validate_receipt_authority(binding, intent, expires):
    """Validate the recorded scope without renewing a decision during recovery."""
    pins = {"decisionSha256", "approvalSha256", "manifestSha256", "previousManifestSha256", "pinsSha256"}
    # Preserve earlier evidence for historical reads only. New decisions
    # and all live Linux effects require the continuity pin.
    if type(binding) is dict and "continuitySha256" in binding:
        pins.add("continuitySha256")
    fields = set(intent) | pins | {
        "decisionId", "approvalId", "authorityExpiresAt", "purpose", "ownerId", "repositoryId", "ledgerPath",
    }
    if (type(binding) is not dict or set(binding) != fields or binding["purpose"] != PURPOSE
            or binding["repositoryId"] != REPOSITORY or type(binding["ownerId"]) is not str
            or not binding["ownerId"].startswith("usr_") or not matches(UUID, binding["ownerId"][4:])
            or type(binding["ledgerPath"]) is not str or not Path(binding["ledgerPath"]).is_absolute()
            or not all(matches(DIGEST, binding[k]) for k in pins)
            or any(binding[k] != value for k, value in intent.items())
            or not all(matches(UUID, binding[k]) for k in ("approvalId", "decisionId"))
            or len({binding["operationId"], binding["decisionId"], binding["approvalId"]}) != 3
            or type(binding["authorityExpiresAt"]) is not int
            or not max(0, expires * 1000 - TTL_MS) < binding["authorityExpiresAt"] <= expires * 1000):
        raise ValueError("incomplete maintenance authority")


def validate_verifier_record(record, intent):
    phase = record.get("sealedAdminPhase")
    anchor = record.get("sealedAdminAnchor")
    if (type(anchor) is not dict or set(anchor) != {"boot", "previous"}
            or not matches(INVOCATION, anchor["boot"]) or anchor["boot"] == "0" * 32
            or (anchor["previous"] != "" and not matches(INVOCATION, anchor["previous"]))):
        raise ValueError("invalid verifier anchor")
    validate_slot_record(record.get("sealedSlot"), intent)
    if record["status"] == "blocked" and phase not in ("sealed_ready", "sealed_stopped", "sealed_reset"):
        raise ValueError("unsettled verifier claim")
    if phase in ("sealed_ready", "start_claimed"):
        if "sealedAdminObservedInvocation" in record:
            raise ValueError("premature observation")
    else:
        observed = record.get("sealedAdminObservedInvocation")
        if (phase not in ("sealed_exited", "sealed_rejected_47", "reset_claimed", "stop_claimed",
                          "sealed_stopped", "sealed_reset")
                or not matches(INVOCATION, observed) or observed in ("0" * 32, anchor["previous"])):
            raise ValueError("unconfirmed verifier invocation")
    if record["phase"] != "reserved" or "sealedInvocationId" in record or "stageFingerprint" in record:
        if phase != "sealed_stopped" or record.get("sealedInvocationId") != record["sealedAdminObservedInvocation"]:
            raise ValueError("verifier cleanup not confirmed")
    if record["phase"] != "reserved" or "stageFingerprint" in record:
        if not matches(DIGEST, record.get("stageFingerprint")):
            raise ValueError("missing stage proof")


def before_handover(record, action):
    if action not in ("activate", "revert"):
        raise ValueError("unknown handover")
    skip = {"revert", "activate"} if action == "activate" else {"revert"}
    return {key: value for key, value in record.items() if key not in skip}


def validate_handovers(record):
    ids = {record["operationId"], record["authority"]["decisionId"], record["authority"]["approvalId"]}
    fields = {"decisionId", "approvalId", "decisionSha256", "approvalSha256", "receiptSha256", "phase"}
    launching = {"release_api", "start_api", "release_channel", "start_channel", "verified"}
    for action in ("activate", "revert"):
        if action not in record:
            continue
        row = record[action]
        allowed = launching if action == "activate" else launching | {"stop_channel", "stop_api", "fence", "switch"}
        if (record["phase"] != "prepared" or type(row) is not dict or row.get("phase") not in allowed
                or any(not matches(DIGEST, row.get(k)) for k in ("decisionSha256", "approvalSha256"))
                or row.get("receiptSha256") != hashlib.sha256(receipt_bytes(before_handover(record, action))).hexdigest()):
            raise ValueError("invalid handover evidence")
        for name in ("decisionId", "approvalId"):
            if not matches(UUID, row.get(name)) or row[name] in ids:
                raise ValueError("invalid handover identity")
            ids.add(row[name])
        expected = set(fields)
        if not record["channelWasActive"] and row["phase"] in ("stop_channel", "start_channel"):
            raise ValueError("unexpected channel change")
        if row["phase"] in ("release_channel", "start_channel", "verified"):
            expected.add("api")
        if row["phase"] == "verified" and record["channelWasActive"]:
            expected.add("channel")
        if (set(row) != expected or any(not matches(INVOCATION, row[k]) or row[k] == "0"*32
                                        for k in expected - fields)
                or ("channel" in row and row["channel"] == row["api"])):
            raise ValueError("invalid reader evidence")


def awaiting_handover(record):
    if record.get("authority") and record["phase"] == "prepared":
        return record.get("revert", record.get("activate", {})).get("phase") != "verified"
    return False


def validate_checkpoint(record, *, allow_legacy=False):
    """One readback contract for status, replay, prior operations and recovery."""
    status, phase = record.get("status"), record.get("phase")
    expires = record.get("expiresAtUnixSeconds")
    if (type(status) is not str or phase not in PHASES.get(status, ())
            or type(expires) is not int or expires <= 0 or type(record.get("pauseChannel", False)) is not bool):
        raise ValueError("malformed maintenance checkpoint")
    intent = pointer_intent(record, record.get("planSha256"))
    snapshot = phase in ("snapshot_verified", "installing", "prepared") or "snapshotSha256" in record
    if snapshot and not matches(DIGEST, record.get("snapshotSha256")):
        raise ValueError("unconfirmed snapshot")
    if allow_legacy and record.keys() <= LEGACY_FIELDS:
        return
    if not record.keys() <= SEALED_FIELDS:
        raise ValueError("unknown sealed receipt field")
    validate_receipt_authority(record.get("authority"), intent, expires)
    if "activate" in record or "revert" in record:
        validate_handovers(record)
    if phase != "reserved" or "channelWasActive" in record or "sealedSlot" in record:
        if (type(record.get("channelWasActive")) is not bool
                or (record["channelWasActive"] and record.get("pauseChannel") is not True)):
            raise ValueError("channel state not confirmed")
    if phase != "reserved" or any(k.startswith("sealed") for k in record) or "stageFingerprint" in record:
        validate_verifier_record(record, intent)
    if snapshot or "ledgerSha256" in record:
        if (not snapshot or phase in ("reserved", "pausing", "paused")
                or not matches(DIGEST, record.get("ledgerSha256"))):
            raise ValueError("unconfirmed ledger")
    if phase == "prepared" or "pointerIntent" in record:
        if (not snapshot or phase not in ("installing", "prepared", "reader_restored")
                or record.get("pointerIntent") != intent):
            raise ValueError("pointer scope mismatch")
    claims = RECOVERY_CLAIMS.intersection(record)
    if phase == "reader_restored" and snapshot:
        if "apiRestoreClaim" not in claims or (record["channelWasActive"] and "channelRestoreClaim" not in claims):
            raise ValueError("unconfirmed reader recovery")
    if claims and (phase in ("reserved", "prepared")
                   or any(record[k] != intent["expectedCurrentSha"] for k in claims)
                   or ("rollbackClaim" in claims and "pointerIntent" not in record)
                   or ("channelRestoreClaim" in claims and not record["channelWasActive"])):
        raise ValueError("inconsistent recovery claims")


def open_lock(state, existing):
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(state / "maintenance.lock", flags if existing else flags | os.O_CREAT, 0o600)
    return os.fdopen(fd, "rb")


@contextmanager
def maintenance_file(state, *, existing, retained=None):
    if retained is not None:
        # Only the independent supervisor carries this in-process capability.
        # Never retry flock on a borrowed descriptor, even non-blocking.
        from vm1_exclusion import RetainedMaintenance
        if type(retained) is not RetainedMaintenance or existing is not True:
            raise ValueError("unsafe maintenance lease")
        with retained.borrow(state) as handle:
            yield handle
        return

    with open_lock(state, existing) as lock_file:
        info = os.fstat(lock_file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600):
            raise ValueError("unsafe runtime lock")
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield None
            return
        if not os.path.samestat(info, (state / "maintenance.lock").lstat()):
            raise ValueError("maintenance lock changed")
        yield lock_file


@contextmanager
def pointer_maintenance_lock(state, *, existing=False, retained=None):
    with maintenance_file(state, existing=existing, retained=retained) as lock_file:
        if lock_file is None:
            raise BlockingIOError("maintenance busy")
        yield os.fstat(lock_file.fileno())


class PointerIntentJournal:
    """Bound to the existing maintenance receipt and live maintenance lock."""
    def __init__(self, path, plan, digest, update):
        self.path = path
        self.scope = pointer_intent(plan, digest)
        self.update = update

    def _observe_installing(self, operation_id):
        current = read_pointer_record(self.path)
        if (operation_id != self.scope["operationId"] or current.get("status") != "running"
                or current.get("phase") != "installing" or not matches(DIGEST, current.get("snapshotSha256"))
                or pointer_intent(current, current.get("planSha256")) != self.scope):
            raise ValueError("pointer receipt is not in the authorized phase")
        return current

    def read_intent(self, operation_id):
        current = self._observe_installing(operation_id)
        if "pointerIntent" not in current:
            return None
        if current["pointerIntent"] != self.scope:
            raise ValueError("pointer intent changed")
        return dict(self.scope)

    def record_intent(self, proposed):
        operation_id = self.scope["operationId"]
        if type(proposed) is not dict or proposed != self.scope or self.read_intent(operation_id) is not None:
            return False
        self.update(dict(self.scope))
        return self.read_intent(operation_id) == self.scope


class PausePreconditionChanged(ValueError):
    """No service mutation was dispatched."""


def run_maintenance(plan, plan_digest, state, runtime, authorized, *, lock_root=None, retained=None):
    receipt_path = state / (plan["operationId"] + ".json")
    lock_root = state if lock_root is None else lock_root
    with maintenance_file(lock_root, existing=lock_root != state, retained=retained) as lock_file:
        if lock_file is None:
            return {"status": "busy"}
        info = os.fstat(lock_file.fileno())
        state_record = {**plan, "planSha256": plan_digest}
        if receipt_path.exists() or receipt_path.is_symlink():
            if receipt_path.is_symlink():
                raise ValueError("untrusted receipt")
            previous = read_pointer_record(receipt_path)
            validate_checkpoint(previous, allow_legacy=True)
            if (not runtime.same_binding(previous) or any(previous.get(k) != v for k, v in state_record.items())
                    or previous.get("pauseChannel") is not plan.get("pauseChannel")):
                return {"status": "operation_conflict"}
            if previous["status"] == "running":
                return {**previous, "status": "outcome_unknown"}
            return previous

        # glob can silently omit outstanding receipts on directory I/O errors.
        with os.scandir(state) as entries:
            for entry in entries:
                if not entry.name.endswith(".json"):
                    continue
                old_path = state / entry.name
                if not matches(UUID, old_path.stem) or old_path.is_symlink():
                    raise ValueError("untrusted maintenance state")
                old = read_pointer_record(old_path)
                validate_checkpoint(old, allow_legacy=True)
                if old.get("authority") and runtime.reuses_identity(old):
                    return {"status": "operation_conflict"}
                if (old["operationId"] != old_path.stem or old["status"] in ("running", "outcome_unknown")
                        or awaiting_handover(old)):
                    return {"status": "blocked"}

        expected = pointer_intent(plan, plan_digest)
        lock_identity = (info.st_dev, info.st_ino)

        def same_maintenance_lease(intent):
            if intent != expected or lock_file.closed:
                return False
            if retained is not None:
                retained.check(lock_root)
            current = os.fstat(lock_file.fileno())
            named = (lock_root / "maintenance.lock").lstat()
            return ((current.st_dev, current.st_ino) == lock_identity == (named.st_dev, named.st_ino)
                    and stat.S_ISREG(named.st_mode) and named.st_uid == os.geteuid()
                    and named.st_nlink == 1 and stat.S_IMODE(named.st_mode) == 0o600)

        persisted = None

        def persist(record):
            nonlocal persisted
            if not same_maintenance_lease(expected):
                raise ValueError("lost maintenance lock")
            if persisted is None:
                if receipt_path.exists() or receipt_path.is_symlink():
                    raise ValueError("receipt already exists")
            else:
                read_pointer_record(receipt_path, expected=persisted)
            save_receipt(receipt_path, record)
            persisted = read_pointer_record(receipt_path, expected=record)

        def admin_update(path, next_record):
            # AdminJournal and the outer state machine must see the same CAS.
            if path != receipt_path or persisted != state_record or any(
                next_record.get(key) != value for key, value in state_record.items()
                if key not in ("sealedAdminPhase", "sealedAdminObservedInvocation")
            ):
                raise ValueError("journal conflict")
            persist(next_record)
            state_record.update(next_record)

        def record(status, phase):
            state_record.update(status=status, phase=phase)
            persist(state_record)
            return dict(state_record)

        runtime.attach(same_maintenance_lease, admin_update, state_record)
        try:
            if not authorized():
                return record("blocked", "reserved")
            channel_was_active = runtime.preflight(plan)
            if type(channel_was_active) is not bool or (channel_was_active and not plan.get("pauseChannel", False)):
                raise ValueError("channel pause not approved")
            state_record["channelWasActive"] = channel_was_active
        except Exception:
            return record("blocked", "reserved")

        record("running", "reserved")
        qualify_sealed = getattr(runtime, "qualify_sealed", None)
        qualify = getattr(runtime, "qualify", None)
        prepare_qualified = getattr(runtime, "prepare_qualified", None)
        if not all(callable(f) for f in (qualify_sealed, qualify, prepare_qualified)):
            return record("blocked", "reserved")
        if not authorized():
            return record("blocked", "reserved")
        try:
            evidence = qualify_sealed(dict(plan), plan_digest, same_maintenance_lease)
            if (type(evidence) is not dict
                    or set(evidence) != set(expected) | {"status", "cleanupConfirmed",
                            "invocationId", "previousInvocationId"}
                    or any(evidence.get(k) != v for k, v in expected.items())
                    or evidence["cleanupConfirmed"] is not True):
                return record("outcome_unknown", "reserved")
            invocation = evidence["invocationId"]
            previous = evidence["previousInvocationId"]
            valid_id = re.compile(r"[0-9a-f]{32}")
            if (not matches(valid_id, invocation) or invocation == "0" * 32 or invocation == previous
                    or (previous != "" and not matches(valid_id, previous))):
                return record("outcome_unknown", "reserved")
            if evidence["status"] == "rejected":
                return record("blocked", "reserved")
            if evidence["status"] != "passed":
                return record("outcome_unknown", "reserved")
            state_record["sealedInvocationId"] = invocation
            record("running", "reserved")
        except Exception:
            return record("outcome_unknown", "reserved")
        if not authorized():
            return record("blocked", "reserved")
        try:
            # Qualify before touching live services, under the existing lock.
            # The adapter is held by the trusted controller, not the package.
            proof = qualify(dict(plan), plan_digest)
            if type(proof) is not dict or proof.get("cleanupConfirmed") is not True:
                return record("outcome_unknown", "reserved")
            if (proof.get("operationId") != plan["operationId"]
                    or proof.get("planSha256") != plan_digest
                    or proof.get("sourceCommitSha") != plan["sourceCommitSha"]
                    or proof.get("artifactSha256") != plan["artifactSha256"]):
                return record("outcome_unknown", "reserved")
            if proof.get("status") == "rejected":
                return record("blocked", "reserved")
            if proof.get("status") != "passed" or not matches(DIGEST, proof.get("stageFingerprint")):
                return record("outcome_unknown", "reserved")
            proof = dict(proof)
            state_record["stageFingerprint"] = proof["stageFingerprint"]
            record("running", "reserved")
        except Exception:
            return record("outcome_unknown", "reserved")

        pause_attempted = False
        try:
            if not authorized():
                return record("blocked", "reserved")
            record("running", "pausing")
            pause_attempted = True
            runtime.pause(plan, channel_was_active)
            record("running", "paused")
            snapshots = state / "snapshots"
            snapshots.mkdir(mode=0o700, exist_ok=True)
            info = snapshots.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) != 0o700):
                raise ValueError("unsafe snapshot directory")
            state_record["snapshotSha256"] = runtime.snapshot(
                snapshots / (plan["operationId"] + ".sqlite")
            )
            record("running", "snapshot_verified")
            if not authorized():
                raise ValueError("approval expired")
            record("running", "installing")
            def persist_pointer_intent(intent):
                state_record["pointerIntent"] = intent
                record("running", "installing")

            journal = PointerIntentJournal(receipt_path, plan, plan_digest, persist_pointer_intent)
            prepare_qualified(plan, proof, journal)
            if journal.read_intent(plan["operationId"]) is None:
                raise ValueError("pointer intent not recorded")
            runtime.verify_prepared(plan)
            if not authorized():
                raise ValueError("authority changed")
            return record("succeeded", "prepared")
        except PausePreconditionChanged:
            return record("blocked", "reserved")
        except Exception:
            if not pause_attempted:
                return record("blocked", "reserved")
            try:
                restored = runtime.restore_previous(plan, channel_was_active)
            except Exception:
                restored = False
            if restored:
                return record("failed", "reader_restored")
            return record("outcome_unknown", state_record["phase"])


def unit_command(*args):
    return subprocess.run(
        ["/usr/bin/systemctl", *args], cwd="/", env=ENV, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45, check=True, text=True,
    ).stdout


class InstalledRuntime:
    """Fixed coordinator boundary. The unwired entry point cannot mutate the host.

    The coordinator is a host-provisioned capability, never selected by a plan,
    package, environment variable, or CLI argument. This adapter does not
    establish its process identity or grant it permission.
    """
    __slots__ = ("_ops",)
    _required = (
        "attach", "same_binding", "reuses_identity", "preflight", "qualify_sealed", "qualify", "pause", "snapshot",
        "prepare_qualified", "verify_prepared", "restore_previous",
    )

    def __init__(self, coordinator=None):
        self._ops = {}
        if coordinator is not None:
            candidates = {name: getattr(coordinator, name, None) for name in self._required}
            if all(callable(op) for op in candidates.values()):
                self._ops = candidates

    @property
    def is_bound(self):
        return bool(self._ops)

    def _require_bound(self):
        if not self._ops:
            raise ValueError("isolated maintenance coordinator unavailable")

    def same_binding(self, previous):
        return self._ops["same_binding"](previous) is True

    def reuses_identity(self, previous):
        return self._ops["reuses_identity"](previous) is True

    def attach(self, lease, admin_update, record):
        self._require_bound()
        self._ops["attach"](lease, admin_update, record)

    def preflight(self, plan):
        self._require_bound()
        return self._ops["preflight"](plan)

    def qualify_sealed(self, plan, digest, lease):
        self._require_bound()
        return self._ops["qualify_sealed"](plan, digest, lease)

    def qualify(self, plan, digest):
        self._require_bound()
        return self._ops["qualify"](plan, digest)

    def pause(self, plan, channel_was_active):
        self._require_bound()
        return self._ops["pause"](plan, channel_was_active)

    def snapshot(self, destination):
        self._require_bound()
        return self._ops["snapshot"](destination)

    def prepare_qualified(self, plan, proof, journal):
        self._require_bound()
        return self._ops["prepare_qualified"](plan, proof, journal)

    def verify_prepared(self, plan):
        self._require_bound()
        return self._ops["verify_prepared"](plan)

    def restore_previous(self, plan, channel_was_active):
        if not self._ops:
            return False
        return self._ops["restore_previous"](plan, channel_was_active) is True


def run_with_coordinator(plan, digest, state, coordinator, authorized):
    runtime = InstalledRuntime(coordinator)
    if not runtime.is_bound:
        return {"status": "blocked"}
    return run_maintenance(plan, digest, state, runtime, authorized,
                           lock_root=coordinator.host.lock_root, retained=coordinator.host.maintenance)


def maintenance_details(plan, digest, phase=None):
    details = {key: plan[key] for key in PLAN_FIELDS if key != "operationId"}
    details["planSha256"] = digest
    if phase is not None:
        details["phase"] = phase
    return details


def maintenance_unit_state(digest):
    if not matches(DIGEST, digest):
        raise ValueError("invalid unit instance")
    template = "mcp-v3-oracle-runtime-maintenance@.service"
    fragment = Path("/etc/systemd/system") / template
    trusted(fragment)
    # Polkit validates the broker at submission; its policy directory is private.
    unit = "mcp-v3-oracle-runtime-maintenance@" + digest + ".service"
    output = unit_command("show", "--no-pager", "-p",
                          "LoadState,FragmentPath,DropInPaths,NeedDaemonReload,ActiveState,Job", unit)
    observed = dict(line.split("=", 1) for line in output.splitlines())
    if (observed.get("LoadState") != "loaded" or observed.get("FragmentPath") != str(fragment)
            or observed.get("DropInPaths") != "" or observed.get("NeedDaemonReload") != "no"):
        raise ValueError("untrusted maintenance unit")
    state = observed.get("ActiveState")
    if state in ("activating", "active") or (observed.get("Job") or "0") != "0":
        return unit, "running"
    if state not in ("inactive", "failed"):
        raise ValueError("maintenance unit transitioning")
    return unit, state


def read_maintenance_receipt(operation_id):
    if not matches(UUID, operation_id):
        raise ValueError("invalid receipt identity")
    path = STATE / (operation_id + ".json")
    try:
        info = trusted(path)
    except FileNotFoundError:
        return None
    if stat.S_IMODE(info.st_mode) != 0o640 or not 0 < info.st_size <= MAX_RECEIPT_BYTES:
        raise ValueError("unsafe maintenance receipt")
    record = read_pointer_record(path)
    if record.get("operationId") != operation_id:
        raise ValueError("malformed receipt")
    validate_checkpoint(record, allow_legacy=True)
    return record


def broker_request(request):
    action = request["action"]
    operation_id = request["operationId"]
    expected = request.get("planSha256")
    if action != "inspect":
        previous = read_maintenance_receipt(operation_id)
        if previous is not None:
            if previous["planSha256"] != expected:
                return {"status": "operation_conflict"}
            status = previous["status"]
            if status == "running" and maintenance_unit_state(expected)[1] != "running":
                status = "outcome_unknown"
            return {"status": status, "maintenance": maintenance_details(previous, expected, previous["phase"])}
    try:
        approval_info = trusted(CONFIG)
        if stat.S_IMODE(approval_info.st_mode) != 0o644 or not 0 < approval_info.st_size <= 4096:
            raise ValueError("unsafe approval")
        digest = hashlib.sha256(CONFIG.read_bytes()).hexdigest()
        plan = load_approval(digest)
    except FileNotFoundError:
        return {"status": "not_found" if action == "status" else "enrollment_required"}
    except ValueError:
        return {"status": "not_found" if action == "status" else "blocked"}
    if plan["operationId"] != operation_id or (action != "inspect" and digest != expected):
        return {"status": "blocked" if action == "inspect" else "operation_conflict"}

    unit, state = maintenance_unit_state(digest)
    details = maintenance_details(plan, digest)
    if action == "inspect":
        return {"status": "blocked", "maintenance": details}
    if state == "running":
        return {"status": "running", "maintenance": {**details, "phase": "queued"}}
    if state == "failed":
        return {"status": "outcome_unknown", "maintenance": {**details, "phase": "queued"}}
    if action == "status":
        return {"status": "not_found"}

    # The legacy unit name remains readable for reconciliation, never dispatch.
    return {"status": "blocked", "maintenance": details}


def enroll_plan(raw, fingerprint, *, coordinator=None):
    # Enrollment is independent of the controller. No legacy staging here.
    return {"status": "blocked"}


def main(args):
    # No installed binding exists in this candidate. Do not use root legacy
    # commands or touch enrollment/journal state from the unbound CLI.
    valid = (len(args) == 1 and matches(DIGEST, args[0])) or (
        len(args) == 2 and args[0] in ("approve", "enroll") and matches(DIGEST, args[1])
    )
    if os.geteuid() != 0 or not valid:
        return 2
    print('{"status":"blocked","reason":"isolated_coordinator_unavailable"}')
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        sys.exit("ORACLE_RUNTIME_MAINTENANCE_PRECONDITION_FAILED")
