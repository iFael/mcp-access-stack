#!/usr/bin/python3
"""Root-side, exact-plan Oracle runtime preparation for the enrolled systemd unit."""

from contextlib import closing, contextmanager
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

CONFIG = Path("/etc/mcp-access-stack/remote-host-admin/oracle-runtime-maintenance.json")
STATE = Path("/var/lib/mcp-v3-oracle-runtime-maintenance")
ENROLLMENT_SOURCE = Path("/tmp")
MAX_ARTIFACT_BYTES = 64 * 1024 * 1024
RUNTIME = Path("/opt/mcp-access-stack/update-control")
LEDGER = Path("/var/lib/mcp-access-stack-update-control/orchestrator.sqlite")
PRIVATE_LEDGER = Path("/var/lib/private/mcp-access-stack-update-control/orchestrator.sqlite")
STAGER = Path("/usr/local/libexec/mcp-v3-update-control-oracle-runtime.mjs")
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


def save_receipt(path, record):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".receipt-", delete=False) as temporary:
        stage = Path(temporary.name)
        try:
            os.fchmod(temporary.fileno(), 0o640)
            temporary.write(json.dumps(record, separators=(",", ":")).encode() + b"\n")
            temporary.flush()
            os.fsync(temporary.fileno())
            os.replace(stage, path)
            sync_directory(path.parent)
        finally:
            stage.unlink(missing_ok=True)


POINTER_INTENT_FIELDS = ("operationId", "planSha256", "expectedCurrentSha", "sourceCommitSha", "artifactSha256")


def read_pointer_record(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o640 or not 0 < info.st_size <= 4096):
            raise ValueError("unsafe pointer receipt")
        raw = stream.read(4097)
        if len(raw) != info.st_size:
            raise ValueError("pointer receipt changed")
        return json.loads(raw, object_pairs_hook=unique_object)


def pointer_intent(plan, digest):
    i = {**plan, "planSha256": digest}
    if (not matches(UUID, i.get("operationId")) or not matches(DIGEST, digest)
            or not matches(DIGEST, i.get("artifactSha256"))
            or not matches(SHA, i.get("expectedCurrentSha")) or not matches(SHA, i.get("sourceCommitSha"))
            or i["expectedCurrentSha"] == i["sourceCommitSha"]):
        raise ValueError("invalid pointer intent")
    return {k: i[k] for k in POINTER_INTENT_FIELDS}


@contextmanager
def pointer_maintenance_lock(state):
    fd = os.open(state / "maintenance.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "rb") as lock_file:
        info = os.fstat(lock_file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600):
            raise ValueError("unsafe runtime lock")
        fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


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


def recover_pointer_intent(plan, digest, state, runtime):
    """Exact previous version only. Not reachable from the broker or CLI."""
    i = pointer_intent(plan, digest)
    receipt_path = state / (i["operationId"] + ".json")
    try:
        with pointer_maintenance_lock(state):
            try:
                record = read_pointer_record(receipt_path)
            except FileNotFoundError:
                return {"status": "not_found"}
            if pointer_intent(record, record.get("planSha256")) != i:
                return {"status": "operation_conflict"}
            if (record.get("status") not in ("running", "outcome_unknown")
                    or record.get("phase") != "installing" or record.get("pointerIntent") != i
                    or not matches(DIGEST, record.get("snapshotSha256"))
                    or type(record.get("channelWasActive")) is not bool
                    or type(record.get("expiresAtUnixSeconds")) is not int):
                return {"status": "blocked"}
            persisted_plan = {k: record[k] for k in PLAN_FIELDS}
            if "pauseChannel" in record:
                persisted_plan["pauseChannel"] = record["pauseChannel"]
            context = {k: record[k] for k in ("snapshotSha256", "channelWasActive")}
            try:
                restored = runtime.recover_qualified_pointer(persisted_plan, dict(i), context)
            except Exception:
                restored = False
            record.update(status="failed" if restored is True else "outcome_unknown",
                          phase="reader_restored" if restored is True else "installing")
            save_receipt(receipt_path, record)
            return record
    except BlockingIOError:
        return {"status": "busy"}


class PausePreconditionChanged(ValueError):
    """No service mutation was dispatched."""


def run_maintenance(plan, plan_digest, state, runtime, authorized):
    receipt_path = state / (plan["operationId"] + ".json")
    lock = os.open(state / "maintenance.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock, "rb") as lock_file:
        info = os.fstat(lock_file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600):
            raise ValueError("unsafe runtime lock")
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "busy"}
        if receipt_path.exists() or receipt_path.is_symlink():
            if receipt_path.is_symlink():
                raise ValueError("untrusted receipt")
            previous = json.loads(receipt_path.read_bytes(), object_pairs_hook=unique_object)
            if previous["planSha256"] != plan_digest:
                return {"status": "operation_conflict"}
            if previous["status"] == "running":
                return {**previous, "status": "outcome_unknown"}
            return previous

        for old_path in state.glob("*.json"):
            if not matches(UUID, old_path.stem) or old_path.is_symlink():
                raise ValueError("untrusted maintenance state")
            old = json.loads(old_path.read_bytes(), object_pairs_hook=unique_object)
            if old.get("status") in ("running", "outcome_unknown"):
                return {"status": "blocked"}

        state_record = {**plan, "planSha256": plan_digest}

        def record(status, phase):
            state_record.update(status=status, phase=phase)
            save_receipt(receipt_path, state_record)
            return dict(state_record)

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
            # Capability supplied by the trusted controller, never by the artifact.
            expected = pointer_intent(plan, plan_digest)

            def same_maintenance_lease(intent):
                if intent != expected or lock_file.closed:
                    return False
                current = os.fstat(lock_file.fileno())
                named = (state / "maintenance.lock").lstat()
                return ((current.st_dev,current.st_ino)==(info.st_dev,info.st_ino)
                        ==(named.st_dev,named.st_ino)
                        and stat.S_ISREG(named.st_mode) and named.st_uid==os.geteuid()
                        and named.st_nlink==1 and stat.S_IMODE(named.st_mode)==0o600)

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


def observe_unit(unit):
    output = unit_command("show", "--no-pager", "-p",
                          "LoadState,FragmentPath,DropInPaths,NeedDaemonReload,ActiveState", unit)
    observed = dict(line.split("=", 1) for line in output.splitlines())
    if (observed.get("LoadState") != "loaded"
            or observed.get("FragmentPath") != "/etc/systemd/system/" + unit
            or observed.get("DropInPaths") != "" or observed.get("NeedDaemonReload") != "no"
            or observed.get("ActiveState") not in ("active", "inactive")):
        raise ValueError("untrusted or transitional service")
    return observed["ActiveState"]


def current_is(source):
    link = RUNTIME / "current"
    info = link.lstat()
    target = RUNTIME / "releases" / source
    trusted(target, directory=True)
    return (info.st_uid == 0 and stat.S_ISLNK(info.st_mode)
            and link.resolve(strict=True) == target)


def known_ledger():
    path = LEDGER.resolve(strict=True)
    if path not in (LEDGER, PRIVATE_LEDGER):
        raise ValueError("untrusted ledger path")
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
        raise ValueError("untrusted ledger")
    return path


def artifact_path(plan):
    return STATE / "artifacts" / (plan["sourceCommitSha"] + ".tar.gz")


class InstalledRuntime:
    def preflight(self, plan):
        channel_was_active = observe_unit(CHANNEL) == "active"
        if (not current_is(plan["expectedCurrentSha"])
                or observe_unit(API) != "active"
                or (channel_was_active and not plan.get("pauseChannel", False))):
            raise ValueError("runtime state changed or channel pause not approved")
        if not self.previous_units_match(plan):
            raise ValueError("installed unit templates differ from current release")
        artifact = artifact_path(plan)
        info = trusted(artifact)
        if not 0 < info.st_size <= 64 * 1024 * 1024 or sha256(artifact) != plan["artifactSha256"]:
            raise ValueError("artifact mismatch")
        trusted(STAGER)
        with closing(read_only_db(known_ledger())) as ledger:
            assert_settled(ledger)
        return channel_was_active

    def pause(self, plan, channel_was_active):
        expected_channel = "active" if channel_was_active else "inactive"
        # A mismatch before the first stop must not trigger recovery starts
        # for services this operation never stopped.
        try:
            ready = (current_is(plan["expectedCurrentSha"])
                     and observe_unit(API) == "active" and observe_unit(CHANNEL) == expected_channel
                     and self.previous_units_match(plan)
                     and (not channel_was_active or plan.get("pauseChannel", False)))
        except Exception as error:
            raise PausePreconditionChanged("runtime observation unavailable") from error
        if not ready:
            raise PausePreconditionChanged("runtime state changed or channel pause not approved")
        if channel_was_active:
            unit_command("stop", CHANNEL)
        if (not current_is(plan["expectedCurrentSha"]) or observe_unit(CHANNEL) != "inactive"
                or observe_unit(API) != "active"):
            raise ValueError("runtime state changed while pausing channel")
        unit_command("stop", API)
        self.assert_inactive()

    def snapshot(self, destination):
        self.assert_inactive()
        return verified_snapshot(known_ledger(), destination, offline=True)

    def prepare(self, plan):
        self.assert_inactive()
        if not current_is(plan["expectedCurrentSha"]):
            raise ValueError("current release changed")
        subprocess.run(
            ["/usr/bin/env", "node", str(STAGER), "prepare", "--artifact", str(artifact_path(plan)),
             "--source-commit", plan["sourceCommitSha"], "--artifact-sha256", plan["artifactSha256"]],
            cwd="/", env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=240, check=True,
        )

    def verify_prepared(self, plan):
        self.assert_inactive()
        if not current_is(plan["sourceCommitSha"]):
            raise ValueError("installation unconfirmed")

    @staticmethod
    def assert_inactive():
        if observe_unit(API) != "inactive" or observe_unit(CHANNEL) != "inactive":
            raise ValueError("runtime still active")

    @staticmethod
    def previous_units_match(plan):
        # A partial prepare may have replaced systemd templates even when
        # current still points to the old runtime. Never start mixed versions.
        for unit in (API, CHANNEL):
            installed = Path("/etc/systemd/system") / unit
            expected = RUNTIME / "releases" / plan["expectedCurrentSha"] / "deploy/linux" / unit
            for item in (installed, expected):
                if trusted(item).st_size > 65536:
                    return False
            if installed.read_bytes() != expected.read_bytes():
                return False
        return True

    def restore_previous(self, plan, channel_was_active):
        if (not current_is(plan["expectedCurrentSha"]) or not self.previous_units_match(plan)
                or (not channel_was_active and observe_unit(CHANNEL) != "inactive")):
            return False
        if observe_unit(API) == "inactive":
            unit_command("start", API)
        if observe_unit(API) != "active" or not current_is(plan["expectedCurrentSha"]):
            return False
        if channel_was_active and observe_unit(CHANNEL) == "inactive":
            unit_command("start", CHANNEL)
        expected_channel = "active" if channel_was_active else "inactive"
        return observe_unit(API) == "active" and observe_unit(CHANNEL) == expected_channel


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
    if stat.S_IMODE(info.st_mode) != 0o640 or not 0 < info.st_size <= 4096:
        raise ValueError("unsafe maintenance receipt")
    record = json.loads(path.read_bytes(), object_pairs_hook=unique_object)
    if (not isinstance(record, dict) or record.get("operationId") != operation_id
            or not matches(DIGEST, record.get("planSha256"))
            or not matches(DIGEST, record.get("artifactSha256"))
            or not matches(SHA, record.get("sourceCommitSha"))
            or not matches(SHA, record.get("expectedCurrentSha"))
            or type(record.get("expiresAtUnixSeconds")) is not int
            or record["expiresAtUnixSeconds"] <= 0):
        raise ValueError("malformed receipt")
    phase = record.get("phase")
    status = record.get("status")
    allowed = {
        "running": ("reserved", "pausing", "paused", "snapshot_verified", "installing"),
        "outcome_unknown": ("reserved", "pausing", "paused", "snapshot_verified", "installing"),
        "blocked": ("reserved",),
        "failed": ("reader_restored",),
        "succeeded": ("prepared",),
    }
    if (phase not in allowed.get(status, ())
            or (phase in ("snapshot_verified", "installing", "prepared")
                and not matches(DIGEST, record.get("snapshotSha256")))):
        raise ValueError("unconfirmed receipt")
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
        return {"status": "ready", "maintenance": details}
    if state == "running":
        return {"status": "running", "maintenance": {**details, "phase": "queued"}}
    if state == "failed":
        return {"status": "outcome_unknown", "maintenance": {**details, "phase": "queued"}}
    if action == "status":
        return {"status": "not_found"}

    unit_command("--no-block", "--no-ask-password", "start", unit)
    return {"status": "running", "maintenance": {**details, "phase": "queued"}}


def artifact_group():
    return grp.getgrnam("mcp-v3-host-admin").gr_gid


def publish_enrollment_bytes(path, raw, mode, *, replace=False):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".enrollment-", delete=False) as file:
        stage = Path(file.name)
        try:
            os.fchmod(file.fileno(), mode)
            file.write(raw)
            file.flush()
            os.fsync(file.fileno())
            if replace:
                os.replace(stage, path)
            else:
                os.link(stage, path)
        finally:
            stage.unlink(missing_ok=True)
    sync_directory(path.parent)


def preserve_enrollment(path, raw):
    try:
        info = trusted(path)
    except FileNotFoundError:
        publish_enrollment_bytes(path, raw, 0o600)
        return
    if stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 4096 or path.read_bytes() != raw:
        raise ValueError("enrollment binding conflict")


def stage_enrollment_artifact(plan):
    destination = artifact_path(plan)
    trusted(destination.parent, directory=True)
    gid = artifact_group()
    try:
        info = trusted(destination)
    except FileNotFoundError:
        source = ENROLLMENT_SOURCE / ("mcp-orchestrator-" + plan["sourceCommitSha"] + ".tar.gz")
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as data:
            info = os.fstat(data.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_ARTIFACT_BYTES:
                raise ValueError("invalid source artifact")
            with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".enrollment-", delete=False) as file:
                stage = Path(file.name)
                try:
                    digest = hashlib.sha256()
                    size = 0
                    for block in iter(lambda: data.read(1024 * 1024), b""):
                        size += len(block)
                        if size > MAX_ARTIFACT_BYTES:
                            raise ValueError("artifact size")
                        digest.update(block)
                        file.write(block)
                    if size != info.st_size or digest.hexdigest() != plan["artifactSha256"]:
                        raise ValueError("artifact digest")
                    os.fchown(file.fileno(), -1, gid)
                    os.fchmod(file.fileno(), 0o640)
                    file.flush()
                    os.fsync(file.fileno())
                    os.link(stage, destination)
                finally:
                    stage.unlink(missing_ok=True)
            sync_directory(destination.parent)
        info = trusted(destination)
    if (stat.S_IMODE(info.st_mode) != 0o640 or info.st_gid != gid
            or not 0 < info.st_size <= MAX_ARTIFACT_BYTES or sha256(destination) != plan["artifactSha256"]):
        raise ValueError("staged artifact drift")


def read_enrollment(path, mode=0o644):
    info = trusted(path)
    if stat.S_IMODE(info.st_mode) != mode or not 0 < info.st_size <= 4096:
        raise ValueError("untrusted previous plan")
    raw = path.read_bytes()
    expires = json.loads(raw, object_pairs_hook=unique_object)["expiresAtUnixSeconds"]
    if type(expires) is not int or expires <= 0:
        raise ValueError("invalid previous expiry")
    digest = hashlib.sha256(raw).hexdigest()
    return raw, parse_approval(raw, digest, expires - 1), digest


def enroll_plan(raw, fingerprint):
    """Root-only staging of an independently approved exact plan; never submits it."""
    now = int(time.time())
    plan = parse_approval(raw, fingerprint, now)
    if plan["expiresAtUnixSeconds"] > now + 2700:
        raise ValueError("enrollment expiry")
    trusted(STATE, directory=True)
    trusted(CONFIG.parent, directory=True)
    fd = os.open(STATE / "maintenance.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "rb") as lock:
        info = os.fstat(lock.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600):
            raise ValueError("unsafe runtime lock")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "busy"}
        if not current_is(plan["expectedCurrentSha"]):
            raise ValueError("runtime drift")
        for path in STATE.glob("*.json"):
            if not matches(UUID, path.stem):
                raise ValueError("unknown maintenance receipt")
            receipt = read_maintenance_receipt(path.stem)
            if receipt is None or receipt["status"] in ("running", "outcome_unknown") or path.stem == plan["operationId"]:
                raise ValueError("unresolved or used operation")
        archive = STATE / "enrollments"
        if not archive.exists() and not archive.is_symlink():
            archive.mkdir(mode=0o700)
            sync_directory(STATE)
        info = trusted(archive, directory=True)
        if stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError("untrusted enrollment archive")
        previous = None
        try:
            previous, old_plan, old_digest = read_enrollment(CONFIG)
        except FileNotFoundError:
            pass
        if previous is not None:
            if previous != raw and (old_plan["expiresAtUnixSeconds"] > now
                                    or old_plan["operationId"] == plan["operationId"]):
                raise ValueError("existing approval conflict")
            if previous != raw:
                unit_state = maintenance_unit_state(old_digest)[1]
                if unit_state == "running" or (unit_state == "failed" and read_maintenance_receipt(old_plan["operationId"]) is None):
                    raise ValueError("previous outcome unresolved")
            preserve_enrollment(archive / (old_plan["operationId"] + ".json"), previous)
        binding = archive / (plan["operationId"] + ".json")
        for path in archive.glob("*.json"):
            archived_raw, archived, _ = read_enrollment(path, mode=0o600)
            if path.stem != archived["operationId"]:
                raise ValueError("enrollment identity drift")
            if path == binding:
                if archived_raw != raw:
                    raise ValueError("enrollment binding conflict")
            elif archived["expiresAtUnixSeconds"] > now:
                raise ValueError("other enrollment pending")
        stage_enrollment_artifact(plan)
        # Do not approve a package if the service/ledger preconditions have drifted.
        InstalledRuntime().preflight(plan)
        if parse_approval(raw, fingerprint, int(time.time())) != plan:
            raise ValueError("approval drift")
        preserve_enrollment(binding, raw)
        if previous != raw:
            try:
                observed, _, _ = read_enrollment(CONFIG)
            except FileNotFoundError:
                observed = None
            if observed != previous:
                raise ValueError("approval changed")
            publish_enrollment_bytes(CONFIG, raw, 0o644, replace=previous is not None)
        return {"status": "enrolled", "operationId": plan["operationId"], "planSha256": fingerprint}


def approve_plan(raw, fingerprint, reader, writer):
    """Independent root operator consent; only the existing enrollment can write."""
    if not reader.isatty() or not writer.isatty():
        raise ValueError("operator terminal required")
    now = int(time.time())
    plan = parse_approval(raw, fingerprint, now)
    if plan["expiresAtUnixSeconds"] > now + 2700:
        raise ValueError("enrollment expiry")
    print("Oracle runtime maintenance enrollment (does not submit or stop services):",
          file=writer)
    print(json.dumps({**plan, "pauseChannel": plan.get("pauseChannel", False)},
                     indent=2, sort_keys=True), file=writer)
    print("planSha256: " + fingerprint, file=writer)
    confirmation = "APPROVE " + plan["operationId"]
    print("To enroll this exact plan, type " + confirmation + ": ", end="", file=writer, flush=True)
    if reader.readline(128).rstrip("\r\n") != confirmation:
        return {"status": "denied"}
    return enroll_plan(raw, fingerprint)


def main(args):
    if len(args) == 2 and args[0] == "approve" and os.geteuid() == 0 and matches(DIGEST, args[1]):
        raw = sys.stdin.buffer.read(4097)
        # The plan may arrive via stdin, but the consent never does.
        with open("/dev/tty", "r", encoding="ascii") as reader, \
                open("/dev/tty", "w", encoding="ascii") as writer:
            result = approve_plan(raw, args[1], reader, writer)
        print(json.dumps(result, separators=(",", ":")))
        return 0 if result["status"] == "enrolled" else 1
    if len(args) == 2 and args[0] == "enroll" and os.geteuid() == 0 and matches(DIGEST, args[1]):
        result = enroll_plan(sys.stdin.buffer.read(4097), args[1])
        print(json.dumps(result, separators=(",", ":")))
        return 0 if result["status"] == "enrolled" else 1
    if len(args) != 1 or os.geteuid() != 0 or not matches(DIGEST, args[0]):
        return 2
    trusted(STATE, directory=True)
    fingerprint = args[0]
    plan = load_approval(fingerprint)
    result = run_maintenance(
        plan, fingerprint, STATE, InstalledRuntime(), lambda: load_approval(fingerprint) == plan
    )
    return 0 if result["status"] == "succeeded" else 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        sys.exit("ORACLE_RUNTIME_MAINTENANCE_PRECONDITION_FAILED")

