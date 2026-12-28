"""Disabled-by-default composition of the #527 supervisor and Update Control.

The provisioned host is an in-process capability of the independent authority.
There is no CLI, route, environment selector, general command or installer.
"""
import os
import stat
from pathlib import Path
from typing import Protocol
from uuid import uuid4

from maintenance_with_sealed_slot import (
    API, CHANNEL, DIGEST, UUID, PausePreconditionChanged, matches, pointer_intent,
    pointer_maintenance_lock, read_pointer_record, run_with_coordinator, save_receipt,
    sha256, sync_directory, validate_checkpoint,
)
from vm1_authority import Authority, require
from vm1_coordinator_admission import principal
from vm1_exclusion import RetainedMaintenance
from vm1_ledger import OfflineLedger, check_v5, preflight_ledger
from vm1_package import check_pins, inspect_archive, owned_directory, prepare_files, verify_tree
from vm1_provision import checked_current
from vm1_supervisor import PrivateEndpoint, Verifier


class SupervisorHost(Protocol):
    """Only host-provisioned capabilities. No provider comes from the package."""
    state: Path
    lock_root: Path
    maintenance: RetainedMaintenance | None
    runtime: Path
    artifacts: Path
    slot: Path
    pins: dict[Path, str]
    roles: dict
    authority: Authority
    endpoint: PrivateEndpoint

    def bind_maintenance(self, coordinator) -> None: ...
    def isolated(self) -> bool: ...
    def effective_controls(self) -> dict: ...
    def boot_id(self) -> str: ...
    def system(self, *args: str) -> tuple[int, str]: ...
    def observe(self, unit: str) -> str: ...
    def healthy(self, source: str) -> bool: ...
    def qualify_stage(self, intent: dict, manifest: str) -> dict: ...
    def stop_channel(self) -> None: ...
    def stop_api(self) -> None: ...
    def prepared(self, target: str) -> bool: ...
    # Stopping does not survive a reboot. units_fenced is True only while neither
    # API nor channel can start on boot; unfence restores both or raises.
    def fence_units(self) -> None: ...
    def units_fenced(self) -> bool: ...
    def unfence_units(self) -> None: ...
    def rollback_compatible(self, source: str) -> bool: ...
    def start_previous_api(self) -> None: ...
    def start_previous_channel(self) -> None: ...


def required_controls():
    return dict(schema=5, planning="off", control="off", dispatch="off", trustedExecution="off",
                workerReservation="absent", legacy="denied", pendingJobs="none", otherWriters="denied")


def boundary(host: SupervisorHost):
    # Facts come from a trusted live observer, never from an admission report.
    require(host.isolated() is True)
    roles = host.roles
    identities = [roles[key] for key in (
        "controller_uid", "producer_uid", "authority_uid", "read_uid", "release_uid")]
    require(all(principal(uid) for uid in identities) and len(set(identities)) == len(identities)
            and principal(roles["controller_gid"]) and roles["controller_gid"] == host.endpoint.group
            and roles["controller_uid"] == host.endpoint.uid and type(roles["producer_gids"]) is list
            and len(roles["producer_gids"]) > 0 and all(principal(gid) for gid in roles["producer_gids"])
            and roles["controller_gid"] not in roles["producer_gids"])
    require(host.effective_controls() == required_controls())
    require(stat.S_IMODE(owned_directory(host.state).st_mode) == 0o700)
    for directory in (host.runtime, host.runtime / "releases", host.slot, host.artifacts):
        owned_directory(directory)


class Coordinator:
    def __init__(self, host, plan, binding):
        self.host, self.plan, self.binding = host, plan, binding
        self.recovering = False
        self.intent = pointer_intent(plan, binding["planSha256"])
        self.path = host.state / (plan["operationId"] + ".json")
        self.archive = host.artifacts / (plan["sourceCommitSha"] + ".tar.gz")
        self.previous, self.target = plan["expectedCurrentSha"], plan["sourceCommitSha"]
        self.db = OfflineLedger(host.authority.ledger)
        self.root = host.runtime
        self.current = self.root / "current"
        self.snapshot_path = host.state / "snapshots" / (plan["operationId"] + ".sqlite")

    def same_binding(self, previous):
        return previous.get("authority") == self.binding

    def reuses_identity(self, previous):
        keys = ("operationId", "decisionId", "approvalId")
        return bool({self.binding[k] for k in keys} & {previous["authority"][k] for k in keys})

    def consumed(self):
        return [self.host.state / "consumed" / self.binding[k] for k in ("operationId", "decisionId", "approvalId")]

    def consume(self):
        # Written before the first effect and never archived with the receipt.
        markers = self.consumed()
        folder = markers[0].parent
        folder.mkdir(mode=0o700, exist_ok=True)
        require(stat.S_IMODE(owned_directory(folder).st_mode) == 0o700)
        for marker in markers:
            os.close(os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
        sync_directory(folder)
        sync_directory(self.host.state)

    def attach(self, lease, save, record):
        self.lease, self.save, self.record = lease, save, record
        self.record["authority"] = self.binding
        self.host.bind_maintenance(self)

    def guard(self):
        require(self.lease(self.intent))
        boundary(self.host)
        check_pins(self.host.pins, self.binding)
        if "status" in self.record:
            read_pointer_record(self.path, expected=self.record)
        if "sealedAdminAnchor" in self.record:
            require(self.host.boot_id() == self.record["sealedAdminAnchor"]["boot"])

    def authorized(self):
        try:
            self.guard()
            if self.recovering or not self.host.authority.current(self.plan, self.binding):
                return False
            # Once the intent is durable, check the live fence *after* the
            # grant read, both at the switch and before recording success.
            if "pointerIntent" in self.record:
                self.require_rollback()
                return self.units() == ("inactive", "inactive") and self.host.units_fenced() is True
            return True
        except Exception:
            return False

    def pointer(self):
        link = os.readlink(self.current)
        require(link in ("releases/" + self.previous, "releases/" + self.target))
        source = link.split("/")[1]
        key = "previousManifestSha256" if source == self.previous else "manifestSha256"
        checked_current(self.current, source, self.binding[key], origin=source == self.previous)
        return source

    def verify_release(self, source):
        key = "previousManifestSha256" if source == self.previous else "manifestSha256"
        verify_tree(self.root / "releases" / source, source, self.binding[key])

    def require_rollback(self):
        require(self.host.rollback_compatible(self.previous) is True)
        self.verify_release(self.previous)

    def units(self):
        states = tuple(self.host.observe(unit) for unit in (API, CHANNEL))
        require(all(s in ("active", "inactive") for s in states))
        return states

    def preflight(self, plan):
        require(plan == self.plan and self.pointer() == self.previous and not any(self.host.slot.iterdir()))
        # An archived receipt must not make its grant spendable again.
        require(not any(os.path.lexists(marker) for marker in self.consumed()))
        self.require_rollback()
        api, channel = self.units()
        require(api == "active" and self.host.healthy(self.previous) is True)
        preflight_ledger(self.db.path)
        # Reject a wrong package before the first privileged verifier action.
        inspect_archive(self.archive, self.binding)
        return channel == "active"

    def qualify_sealed(self, plan, plan_hash, lease):
        require(lease is self.lease and plan == self.plan and plan_hash == self.intent["planSha256"])
        self.consume()
        return Verifier(self, self.save).run()

    def qualify(self, plan, plan_hash):
        require(plan == self.plan and plan_hash == self.intent["planSha256"]
                and self.record["sealedAdminPhase"] == "sealed_stopped"
                and self.record["sealedInvocationId"] == self.record["sealedAdminObservedInvocation"]
                and self.authorized())
        inspect_archive(self.archive, self.binding)
        self.proof = self.host.qualify_stage(dict(self.intent), self.binding["manifestSha256"])
        require(type(self.proof) is dict and self.proof.get("cleanupConfirmed") is True
                and matches(DIGEST, self.proof.get("stageFingerprint"))
                and self.proof == dict(self.intent, stageFingerprint=self.proof["stageFingerprint"],
                                       status="passed", cleanupConfirmed=True))
        self.proof = dict(self.proof)
        return dict(self.proof)

    def pause(self, plan, channel):
        try:
            self.require_rollback()
            require(self.host.healthy(self.previous) is True)
            preflight_ledger(self.db.path)
            require(plan == self.plan and self.pointer() == self.previous and self.authorized()
                    and self.units() == ("active", "active" if channel else "inactive")
                    and (not channel or plan.get("pauseChannel") is True))
        except Exception as error:
            raise PausePreconditionChanged() from error
        if channel:
            self.host.stop_channel()
            # From here on a partial pause requires recovery or explicit
            # uncertainty. Never report a clean precondition rejection.
            self.require_rollback()
            require(self.host.healthy(self.previous) is True)
            preflight_ledger(self.db.path)
        require(self.units() == ("active", "inactive") and self.pointer() == self.previous and self.authorized())
        self.host.stop_api()
        require(self.units() == ("inactive", "inactive"))
        self.host.fence_units()
        require(self.host.units_fenced() is True)

    def snapshot(self, destination):
        self.guard()
        require(destination == self.snapshot_path and self.units() == ("inactive", "inactive")
                and self.pointer() == self.previous)
        self.db.acquire()
        result = self.db.snapshot(destination)
        self.record["ledgerSha256"] = self.db.digest
        return result

    def offline(self):
        self.guard()
        self.db.guard()
        require(self.units() == ("inactive", "inactive") and self.record["ledgerSha256"] == self.db.digest
                and self.snapshot_path.resolve(strict=True) == self.snapshot_path)
        check_v5(self.snapshot_path)
        require(self.record["snapshotSha256"] == sha256(self.snapshot_path))

    def before_switch(self):
        self.require_rollback()
        self.offline()
        require(self.pointer() == self.previous and self.authorized())

    def replace(self, source, target, *, commit_guard=None):
        pending = self.root / (".qualified-current-" + uuid4().hex)
        os.symlink("releases/" + target, pending)
        try:
            self.require_rollback()
            if target == self.target:
                self.verify_release(target)
            else:
                require(target == self.previous)
            self.offline()
            require(self.record.get("pointerIntent") == self.intent and self.pointer() == source)
            if target == self.target:
                require(self.authorized())
            if commit_guard is not None:
                require(commit_guard() is True)
            # Always require the normal owner on a newly created link, including rollback.
            key = "previousManifestSha256" if target == self.previous else "manifestSha256"
            checked_current(pending, target, self.binding[key])
            os.replace(pending, self.current)
            sync_directory(self.root)
            require(self.pointer() == target)
        finally:
            pending.unlink(missing_ok=True)

    def prepare_qualified(self, plan, proof, journal):
        require(proof == self.proof and plan == self.plan and
                self.record["stageFingerprint"] == proof["stageFingerprint"])
        self.before_switch()
        entries = inspect_archive(self.archive, self.binding)
        release = self.root / "releases" / self.target
        # A tree left by an earlier attempt is reused only after the full
        # manifest verification below; anything else stays blocked.
        if not release.exists():
            prepare_files(release, entries, self.before_switch)
        self.verify_release(self.target)
        self.before_switch()
        require(journal.record_intent(dict(self.intent)))
        self.replace(self.previous, self.target)

    def verify_prepared(self, plan):
        require(plan == self.plan and self.pointer() == self.target
                and self.units() == ("inactive", "inactive") and self.host.units_fenced() is True
                and self.host.prepared(self.target) is True)
        # The observer can take time. Bind its result to fresh local evidence.
        self.require_rollback()
        self.offline()
        self.verify_release(self.target)
        require(self.pointer() == self.target and self.db.hash() == self.db.digest)

    def claim_recovery(self, field):
        # A lost acknowledgement is reconciled by state, never by issuing the
        # same switch or service start again.
        self.guard()
        require(field not in self.record)
        self.save(self.path, dict(self.record, **{field: self.previous}))
        self.guard()

    def restore_previous(self, plan, channel):
        # No DB replacement and no forward action on an expired grant.
        self.guard()
        self.recovering = True
        require(plan == self.plan and self.record["channelWasActive"] is channel)
        self.require_rollback()
        api, wss = self.units()
        if api == "active" and self.record["phase"] != "pausing":
            require(self.record.get("apiRestoreClaim") == self.previous)
        if api == "inactive":
            require(wss == "inactive")
            if self.db.fd is None:
                self.db.acquire()
            self.db.guard()
            require(self.db.digest == self.record.get("ledgerSha256", self.db.digest))
            if self.record["phase"] in ("installing", "snapshot_verified"):
                self.offline()
            if self.pointer() == self.target:
                require(self.record["phase"] == "installing" and self.record.get("pointerIntent") == self.intent)
                self.claim_recovery("rollbackClaim")
                self.replace(self.target, self.previous)
            require(self.pointer() == self.previous and self.db.hash() == self.db.digest)
            self.guard()
            # Idempotent, and before the claim: a failure here can be retried.
            self.host.unfence_units()
            require(self.host.units_fenced() is False)
            self.claim_recovery("apiRestoreClaim")
            self.db.close()
            self.host.start_previous_api()
        require(self.pointer() == self.previous and self.units()[0] == "active"
                and self.host.healthy(self.previous) is True)
        self.guard()
        if channel:
            if self.units()[1] == "inactive":
                self.claim_recovery("channelRestoreClaim")
                self.host.start_previous_channel()
            elif self.record["phase"] != "pausing" or "apiRestoreClaim" in self.record:
                require(self.record.get("channelRestoreClaim") == self.previous)
        self.guard()
        return (self.pointer() == self.previous and self.host.healthy(self.previous) is True
                and self.units() == ("active", "active" if channel else "inactive"))


def prepare(host: SupervisorHost):
    """Only the independent supervisor calls this. The controller cannot submit."""
    try:
        boundary(host)
        plan, binding = host.authority.resolve()
        coordinator = Coordinator(host, plan, binding)
    except Exception:
        return {"status": "blocked"}
    try:
        return run_with_coordinator(plan, binding["planSha256"], host.state, coordinator, coordinator.authorized)
    except Exception:
        return {"status": "outcome_unknown", "operationId": plan["operationId"]}
    finally:
        coordinator.db.close()


def reconcile(host: SupervisorHost, operation, plan_hash):
    """Explicit same-ID recovery only. No forward retry, grant refresh or activation."""
    if not matches(UUID, operation) or not matches(DIGEST, plan_hash):
        return {"status": "blocked"}
    try:
        boundary(host)
        with pointer_maintenance_lock(host.lock_root, existing=host.lock_root != host.state,
                                      retained=host.maintenance) as original:
            path = host.state / (operation + ".json")
            record = read_pointer_record(path)
            require(record["operationId"] == operation and record["planSha256"] == plan_hash)
            validate_checkpoint(record)
            binding = record["authority"]
            require(binding["ownerId"] == host.authority.owner and binding["ledgerPath"] == str(host.authority.ledger))
            if record["status"] not in ("running", "outcome_unknown"):
                return record
            plan = {k: record[k] for k in ("operationId", "sourceCommitSha", "expectedCurrentSha",
                                           "artifactSha256", "expiresAtUnixSeconds")}
            if "pauseChannel" in record:
                plan["pauseChannel"] = record["pauseChannel"]
            c = Coordinator(host, plan, binding)
            key = host.lock_root / "maintenance.lock"
            active = True

            def held(intent):
                if host.maintenance is not None:
                    host.maintenance.check(host.lock_root)
                info = key.lstat()
                return (active and intent == c.intent and info.st_nlink == 1 and
                        (info.st_dev, info.st_ino, info.st_mode, info.st_uid) ==
                        (original.st_dev, original.st_ino, original.st_mode, original.st_uid))

            def update(destination, new):
                require(destination == path and held(c.intent))
                read_pointer_record(path, expected=record)
                save_receipt(path, new)
                read_pointer_record(path, expected=new)
                record.update(new)

            c.attach(held, update, record)
            try:
                c.guard()
                if record["phase"] == "reserved":
                    require(record.get("sealedAdminPhase") in {
                        "sealed_ready", "start_claimed", "stop_claimed", "reset_claimed", "sealed_exited",
                        "sealed_rejected_47", "sealed_stopped", "sealed_reset",
                    })
                    update(path, dict(record, status="running"))
                    try:
                        Verifier(c, update).reconcile()
                    except Exception:
                        update(path, dict(record, status="outcome_unknown"))
                        raise
                    update(path, dict(record, status="blocked"))
                else:
                    require(record["phase"] in ("pausing", "paused", "snapshot_verified", "installing")
                            and type(record["channelWasActive"]) is bool)
                    require(c.restore_previous(plan, record["channelWasActive"]))
                    update(path, dict(record, status="failed", phase="reader_restored"))
                return record
            finally:
                active = False
                c.db.close()
    except BlockingIOError:
        return {"status": "busy"}
    except Exception:
        return {"status": "outcome_unknown", "operationId": operation}
