"""In-process VM1 supervisor binding. No command, listener, enrollment or grant."""
from copy import deepcopy
import os
from pathlib import Path
import socket
import stat
import time
from typing import Protocol

from maintenance_with_sealed_slot import (
    API, CHANNEL, DIGEST, LEGACY_FIELDS, PRIVATE_LEDGER, RUNTIME, STATE, matches,
    read_pointer_record, validate_checkpoint,
)
from sealed_admin_observer import SHOW
from sealed_pid1 import UNIT, fixed_systemctl
from sealed_slot import fingerprint, identity
from vm1_authority import Authority, protected_bytes, protected_directory, require
from vm1_coordinator import prepare, reconcile
from vm1_exclusion import RetainedMaintenance, no_worker_decision
from vm1_package import STATIC_PINS, owned_directory, plain_access
from vm1_process import observe as observe_processes, traversable
from vm1_provision import NODE, NODE_PIN, POLICY, SCRIPTS, enrolled_group, pinned
from vm1_reader_units import DIRECTORY, ReaderUnits
from vm1_stage import StageProof, principal
from vm1_supervisor import PrivateEndpoint


class Observer(Protocol):
    """Independently provisioned, live evidence. Never a report from the peer."""
    def isolated(self, owner: str, roles: dict) -> bool: ...
    def effective_controls(self) -> dict: ...
    def healthy(self, source: str) -> bool: ...
    def rollback_compatible(self, source: str) -> bool: ...
    def serving(self, source: str, api: str, channel: str) -> bool: ...
    def owns_reader(self, source: str, api: str, channel: str) -> bool: ...
    def send_health(self, connection: socket.socket, challenge: str) -> None: ...


WORKER = Path("/usr/local/libexec/mcp-vm1-sealed-preparer")
POLICY_ROOT = Path("/etc/polkit-1/rules.d")


class LinuxHost:
    outer = STATE
    runtime = RUNTIME
    slot = Path("/var/lib/mcp-vm1-sealed-input")
    artifacts = Path("/var/lib/mcp-vm1-sealed-artifacts")
    pins = {WORKER / "node": NODE_PIN, POLICY_ROOT / POLICY: STATIC_PINS[POLICY],
            **{DIRECTORY / key: STATIC_PINS[key] for key in (API, CHANNEL, UNIT)},
            **{WORKER / key: STATIC_PINS[key] for key in SCRIPTS}}

    def __init__(self, authority: Authority, endpoint: PrivateEndpoint, roles, stage_hash, observer: Observer, *,
                 maintenance=None, reload_guard=None):
        require(matches(DIGEST, stage_hash) and (reload_guard is None or callable(reload_guard)))
        self.state = self.outer / "sealed"
        self.lock_root = self.outer
        self.maintenance = maintenance
        self._reload_guard = reload_guard
        self.authority, self.endpoint = authority, endpoint
        self.roles, self.stage_hash, self.observer = deepcopy(roles), stage_hash, observer
        self._baseline = self._bound = self._units = None
        self._handover = self._admitted = None
        self._request = None

    def _platform(self):
        from vm1_parent import LinuxObserver
        require(os.geteuid() == os.getuid() == os.getgid() == os.getegid() == 0
                and type(self.observer) is LinuxObserver and self.observer.host is self
                and socket.gethostname() == "mcp-access-stack"
                and type(self.authority) is Authority and self.authority.ledger == PRIVATE_LEDGER
                and self.authority.read is protected_bytes and self.authority.clock is time.time_ns
                and type(self.endpoint) is PrivateEndpoint and type(self.maintenance) is RetainedMaintenance)
        self.maintenance.check(self.lock_root)
        for path in (self.outer, self.state, self.slot, self.runtime, self.artifacts, DIRECTORY,
                     WORKER, POLICY_ROOT, PRIVATE_LEDGER.parent.parent,
                     self.authority.decisions, self.authority.administration):
            protected_directory(path)
        require(stat.S_IMODE(owned_directory(self.artifacts).st_mode) == 0o700)
        for parent in {self.runtime / "releases", self.runtime, *self.runtime.parents, *NODE.parents}:
            traversable(parent)
        plain_access(NODE)
        # DynamicUser can receive a different ID on a later start. Never
        # infer its identity from the service name or a previous boot.
        directory = PRIVATE_LEDGER.parent.lstat()
        db = PRIVATE_LEDGER.lstat()
        require(stat.S_ISDIR(directory.st_mode) and stat.S_IMODE(directory.st_mode) == 0o700
                and stat.S_ISREG(db.st_mode) and db.st_nlink == 1 and stat.S_IMODE(db.st_mode) == 0o600
                and db.st_uid != 0 and db.st_gid != 0
                and (db.st_uid, db.st_gid) == (directory.st_uid, directory.st_gid))
        no_worker_decision()
        return enrolled_group()

    def _history(self):
        group = self._platform()
        root = self.outer.lstat()
        parent = self.outer / "maintenance.lock"
        lock = parent.lstat()
        inner = owned_directory(self.state)
        require(self.outer.resolve(strict=True) == self.outer and stat.S_ISDIR(root.st_mode)
                and root.st_uid == os.geteuid() and root.st_gid == group
                and stat.S_IMODE(root.st_mode) == 0o750 and stat.S_IMODE(inner.st_mode) == 0o700
                and stat.S_ISREG(lock.st_mode) and stat.S_IMODE(lock.st_mode) == 0o600
                and lock.st_uid == os.geteuid() and lock.st_gid == group and lock.st_nlink == 1)
        receipts = {}
        with os.scandir(self.outer) as entries:
            for entry in entries:
                if not entry.name.endswith(".json"):
                    continue
                path = self.outer / entry.name
                before = path.lstat()
                receipt = read_pointer_record(path)
                validate_checkpoint(receipt, allow_legacy=True)
                require(receipt.keys() <= LEGACY_FIELDS and receipt["operationId"] == path.stem
                        and receipt["status"] in ("succeeded", "blocked", "failed")
                        and receipt["expiresAtUnixSeconds"] < int(time.time())
                        and type(receipt.get("channelWasActive", False)) is bool
                        and (not receipt.get("channelWasActive") or receipt.get("pauseChannel") is True)
                        and before.st_gid == group and fingerprint(before) == fingerprint(path.lstat()))
                receipts[path.stem] = fingerprint(before)
        require(fingerprint(root) == fingerprint(self.outer.lstat()))
        return fingerprint(root), fingerprint(lock), identity(inner), receipts

    def _run(self, fn, *args):
        if self._request is not None or self._baseline is not None:
            return {"status": "busy"}
        try:
            if fn is prepare:
                self._request = ("prepare",)
            elif fn is reconcile:
                self._request = ("reconcile", *args)
            else:
                operation, plan_hash, action = args
                self._request = (action, operation, plan_hash)
            self._baseline = self._history()
            # The coordinator must use precisely the original lock. There
            # is no per-phase reacquisition on a provisioned Linux parent.
            result = fn(self, *args)
            require(self._history() == self._baseline)
            return result
        except Exception:
            return {"status": "outcome_unknown" if self._baseline is not None else "blocked"}
        finally:
            self._bound = self._units = self._baseline = None
            self._handover = self._admitted = None
            self._request = None

    def prepare(self):
        return self._run(prepare)

    def reconcile(self, operation, plan_hash):
        return self._run(reconcile, operation, plan_hash)

    def activate(self, operation, plan_hash):
        from vm1_handover import handover
        return self._run(handover, operation, plan_hash, "activate")

    def revert(self, operation, plan_hash):
        from vm1_handover import handover
        return self._run(handover, operation, plan_hash, "revert")

    def observe_handover(self, operation, plan_hash):
        from vm1_handover import handover
        return self._run(handover, operation, plan_hash, "observe")

    def isolated(self):
        require(self._baseline is not None and self.lock_root == self.outer
                and self.state == self.outer / "sealed" and self._history() == self._baseline)
        r = self.roles
        uids = [r[k + "_uid"] for k in ("authority", "controller", "producer", "read", "release", "stage")]
        gids = [r["stage_gid"], r["controller_gid"], *r["producer_gids"]]
        require(all(principal(uid) for uid in uids) and len(set(uids)) == len(uids)
                and all(principal(gid) for gid in gids) and len(set(gids)) == len(gids)
                and self.outer.lstat().st_gid not in gids)
        return self.observer.isolated(self.authority.owner, deepcopy(r)) is True

    def effective_controls(self):
        return self.observer.effective_controls()

    def boot_id(self):
        return ReaderUnits.boot_id()

    def _readers(self, operation, plan, boot):
        return ReaderUnits(operation, plan, boot, self._permit, reload_guard=self._reload_guard)

    def bind_maintenance(self, coordinator):
        c = coordinator
        require(self._bound is None and self.isolated() and c.host is self and c.lease(c.intent))
        require(all(c.binding[k] not in self._baseline[3] for k in ("operationId", "approvalId", "decisionId")))
        self._bound = c
        self._units = self._readers(c.intent["operationId"], c.intent["planSha256"], self.boot_id())

    def _current(self):
        c = self._bound
        require(c is not None and c.host is self and self.boot_id() == self._units.scope[2])
        c.guard()
        return c

    def _system(self, *args):
        return fixed_systemctl(*args)

    def system(self, *args):
        c = self._current()
        if args != SHOW:
            claims = {"start": "start_claimed", "stop": "stop_claimed", "reset-failed": "reset_claimed"}
            require(len(args) == 3 and args[1:] == ("--", UNIT) and args[0] in claims
                    and c.record["status"] == "running" and c.record["phase"] == "reserved"
                    and c.record["sealedAdminPhase"] == claims[args[0]])
            if args[0] == "start":
                require(c.authorized())
        return self._system(*args)

    def _stage(self):
        return StageProof(self.artifacts, self.roles["stage_uid"], self.roles["stage_gid"],
                          self.stage_hash, self._stage_guard)

    def _stage_guard(self, intent, manifest):
        c = self._current()
        r = c.record
        require(intent == c.intent and manifest == c.binding["manifestSha256"]
                and r["phase"] == "reserved" and r["status"] == "running"
                and r["sealedAdminPhase"] == "sealed_stopped"
                and r["sealedInvocationId"] == r["sealedAdminObservedInvocation"]
                and not any(self.slot.iterdir()) and c.pointer() == c.previous and c.authorized())
        return True

    def qualify_stage(self, intent, manifest):
        self._stage_guard(intent, manifest)
        return self._stage().qualify_stage(intent, manifest)

    def observe(self, unit):
        require(self._bound is not None)
        if self._bound.recovering:
            return self._units.observe_recovery(unit)
        return self._units.observe(unit)

    def healthy(self, source):
        c = self._current()
        rows = self._units._pair(transition=c.recovering)
        require(c.previous == source == c.pointer() and rows[0][0] == "active")
        if not c.recovering:
            require(self._admitted is None or rows == self._admitted)
            self.check_probe()
        require(self._attest(source, rows, lambda: self.observer.healthy(source)) is True and c.pointer() == source
                and self._units._pair(transition=c.recovering) == rows)
        if not c.recovering:
            self._admitted = rows
        return True

    def _attest(self, source, rows, check):
        c = self._current()
        require(source in (c.previous, c.target) and c.pointer() == source)
        key = "previousManifestSha256" if source == c.previous else "manifestSha256"
        self._check_node()
        if any(row[0] == "active" and row[1] for row in rows):
            require(source == c.target and self._handover is not None and self._handover.action == "revert")
            return observe_processes(rows, self.roles, source, c.binding[key], check, stopping=self._units)
        return observe_processes(rows, self.roles, source, c.binding[key], check, origin=source == c.previous)

    def check_probe(self):
        require(callable(getattr(self.observer, "send_health", None)))
        self._check_node()

    def _check_node(self):
        protected_directory(NODE.parent)
        pinned(NODE, NODE_PIN, 0o755)

    def prove_api(self, pid, invocation, current):
        from vm1_reader_probe import verify
        c = self._current()
        require(self._handover is not None and c.pointer() == c.target)
        stamp = fingerprint(NODE.lstat())
        self.check_probe()

        def stable():
            return current() is True and fingerprint(NODE.lstat()) == stamp

        return verify(pid, invocation, c.target, c.binding["manifestSha256"],
                      stable, self.observer.send_health)

    def prepared(self, target):
        c = self._current()
        require(target == c.target == c.pointer() and c.record["phase"] == "installing"
                and c.record["pointerIntent"] == c.intent and c.authorized()
                and not any(self.slot.iterdir()))
        c.verify_release(target)
        c.offline()
        return c.pointer() == target and self.units_fenced()

    def rollback_compatible(self, source):
        c = self._current()
        require(source == c.previous)
        return self.observer.rollback_compatible(source) is True

    def _permit(self, operation, plan, boot, effect):
        c = self._current()
        if self._handover is not None:
            return self._handover.permit(c, operation, plan, boot, effect)
        r = c.record
        require((operation, plan, boot) == (c.intent["operationId"], c.intent["planSha256"],
                                            r["sealedAdminAnchor"]["boot"])
                and c.pointer() == c.previous and r["status"] in ("running", "outcome_unknown"))
        c.verify_release(c.previous)
        if effect in ("stop_channel", "stop_api", "fence"):
            if effect != "fence":
                require(self._units._pair() == self._admitted and self.rollback_compatible(c.previous))
            require(not c.recovering and r["phase"] == "pausing" and r["status"] == "running" and c.authorized()
                    and (effect != "stop_channel" or r["channelWasActive"] is True))
        else:
            require(c.recovering and r["phase"] in ("pausing", "paused", "snapshot_verified", "installing")
                    and self.rollback_compatible(c.previous))
            if effect == "unfence":
                c.db.guard()
                require(c.db.hash() == c.db.digest == r.get("ledgerSha256", c.db.digest))
            elif effect == "start_previous_api":
                require(c.db.fd is None and r["apiRestoreClaim"] == c.previous)
            else:
                require(effect == "start_previous_channel" and r["channelWasActive"] is True
                        and r["channelRestoreClaim"] == c.previous and self.healthy(c.previous))
        self._current()
        return c.pointer() == c.previous

    def stop_channel(self):
        self._current()
        self._units.stop_channel()
        # The channel is now stopped. The API must still be the exact
        # invocation observed before qualification, even between calls.
        rows = self._units._pair()
        require(rows[0] == self._admitted[0] and rows[1][0] == "inactive")
        self._admitted = rows

    def stop_api(self):
        self._current()
        self._units.stop_api()

    def fence_units(self):
        self._current()
        self._units.fence_units()

    def units_fenced(self):
        self._current()
        return self._units.units_fenced()

    def unfence_units(self):
        self._current()
        self._units.unfence_units()

    def start_previous_api(self):
        self._current()
        self._units.start_previous_api()

    def start_previous_channel(self):
        self._current()
        self._units.start_previous_channel()
