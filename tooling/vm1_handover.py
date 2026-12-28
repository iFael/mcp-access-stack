"""Same-boot handover under the original lock. Only the independent parent can call."""
import os
import stat

from maintenance_with_sealed_slot import (
    API, CHANNEL, DIGEST, REPOSITORY, TTL_MS, UUID, awaiting_handover,
    before_handover, matches, pointer_maintenance_lock, read_pointer_record,
    receipt_bytes, save_receipt, sha256, sync_directory, validate_checkpoint,
)
from sealed_slot import fingerprint
from vm1_authority import digest, document, require
from vm1_coordinator import Coordinator, boundary
from vm1_ledger import check_v5, online_files, preflight_ledger
from vm1_package import owned_directory


def approve_scope(record, action):
    """Fields for an independent decision over the exact preceding receipt."""
    validate_checkpoint(record)
    require(record["phase"] == "prepared" and action in ("activate", "revert"))
    binding = record["authority"]
    return dict(purpose="uc-vm1-sealed-" + action + "-v1", repositoryId=REPOSITORY,
                ownerId=binding["ownerId"], ledgerPath=binding["ledgerPath"],
                manifestSha256=binding["manifestSha256"], previousManifestSha256=binding["previousManifestSha256"],
                pinsSha256=binding["pinsSha256"], ledgerSha256=record["ledgerSha256"],
                snapshotSha256=record["snapshotSha256"], boot=record["sealedAdminAnchor"]["boot"],
                receiptSha256=digest(receipt_bytes(before_handover(record, action))),
                **record["pointerIntent"])


def resolve(authority, record, action):
    authority.check_context()
    stamp = authority.administration / "active.json"
    raw = authority.read(stamp)
    grant = document(raw)
    decision, approval = grant["decisionId"], grant["approvalId"]
    require(matches(UUID, decision) and matches(UUID, approval) and decision != approval)
    path = authority.decisions / (decision + ".json")
    data = authority.read(path)
    request = document(data)
    scope = approve_scope(record, action)
    require(scope["ownerId"] == authority.owner and scope["ledgerPath"] == str(authority.ledger))
    issued, expires = request["issuedAt"], request["expiresAt"]
    now = authority.clock() // 1_000_000
    require(type(issued) is int and type(expires) is int and 0 < issued <= now < expires <= issued + TTL_MS
            and request == dict(scope, decisionId=decision, issuedAt=issued, expiresAt=expires))
    countersigned, until = grant["issuedAt"], grant["expiresAt"]
    require(type(countersigned) is int and type(until) is int and issued <= countersigned <= now < until <= expires)
    require(grant == dict(scope, decisionId=decision, approvalId=approval, decisionSha256=digest(data),
                          issuedAt=countersigned, expiresAt=until, kind="vm1-independent-" + action + "-v1")
            and authority.read(path) == data and authority.read(stamp) == raw
            and now <= authority.clock() // 1_000_000 < until)
    return dict(decisionId=decision, approvalId=approval, decisionSha256=digest(data),
                approvalSha256=digest(raw), receiptSha256=scope["receiptSha256"])


def consumed(folder, identifiers):
    require(stat.S_IMODE(owned_directory(folder).st_mode) == 0o700)
    for identity in identifiers:
        item = (folder / identity).lstat()
        require(stat.S_ISREG(item.st_mode) and item.st_nlink == 1 and item.st_size == 0
                and item.st_uid == os.geteuid() and item.st_gid == os.getegid()
                and stat.S_IMODE(item.st_mode) == 0o600)


class Handover:
    def __init__(self, coordinator, action):
        self.c, self.host = coordinator, coordinator.host
        self.action = action
        self.target = self.c.target if action == "activate" else self.c.previous
        self.units = self.host._units
        self.folder = self.host.state / "consumed"
        self.started = False

    def evidence(self):
        c, r = self.c, self.c.record
        c.guard()
        ids = [marker.name for marker in c.consumed()]
        for key in ("activate", "revert"):
            if key in r:
                ids.extend((r[key]["decisionId"], r[key]["approvalId"]))
        consumed(self.folder, ids)

    def guard(self):
        self.evidence()
        require(not any(self.host.slot.iterdir()))
        require(resolve(self.host.authority, self.c.record, self.action) == self.grant)
        self.c.guard()

    def save(self, phase, **extra):
        self.guard()
        c = self.c
        updated = dict(c.record, **{self.action: dict(self.grant, phase=phase, **extra)})
        validate_checkpoint(updated)
        receipt_bytes(updated)
        if phase == "verified":
            c.require_rollback()
            c.verify_release(self.target)
            self.snapshot()
            api, channel = self.units._pair()
            require(c.pointer() == self.target and api[0] == "active" and api[4] == extra["api"]
                    and channel[0] == ("active" if "channel" in extra else "inactive")
                    and ("channel" not in extra or channel[4] == extra["channel"])
                    and not (api[1] or channel[1]))
            c.guard()
        self.started = True
        read_pointer_record(c.path, expected=c.record)
        save_receipt(c.path, updated)
        read_pointer_record(c.path, expected=updated)
        c.record.update(updated)
        self.guard()

    def reserve(self):
        self.guard()
        pair = self.grant["decisionId"], self.grant["approvalId"]
        require(not set(pair).intersection(self.host._baseline[3]))
        require(not any(os.path.lexists(self.folder / key) for key in pair))
        self.started = True
        for key in pair:
            fd = os.open(self.folder / key, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            os.close(fd)
        sync_directory(self.folder)
        consumed(self.folder, pair)

    def snapshot(self):
        c = self.c
        require(c.snapshot_path.resolve(strict=True) == c.snapshot_path)
        check_v5(c.snapshot_path)
        require(sha256(c.snapshot_path) == c.record["snapshotSha256"])

    def offline(self):
        c = self.c
        if c.db.fd is None:
            c.db.acquire()
        c.offline()
        require(c.db.digest == c.db.hash())

    def live(self, source, *, connected, healthy=True, transition=False):
        rows = self.units._pair(transition=transition)
        require(rows[0][0] == "active" and rows[1][0] == ("active" if connected else "inactive"))
        api, channel = rows[0][4], rows[1][4] if connected else ""

        def current():
            self.guard()
            require(self.c.pointer() == source and self.units._pair(transition=transition) == rows)
            return True

        def readback():
            if healthy and source == self.c.target:
                require(self.host.prove_api(rows[0][3], api, current) is True)
            observer = self.host.observer
            check = observer.serving if healthy else observer.owns_reader
            return self.c.pointer() == source and check(source, api, channel) is True

        require(self.host._attest(source, rows, readback) is True)
        if rows[0][1]:
            require(not healthy and self.action == "revert")
            preflight_ledger(self.c.db.path, stopping=self.units)
        else:
            preflight_ledger(self.c.db.path)
        self.guard()
        if not healthy:
            # Reject evidence of a later write *before* stopping either
            # reader. The exclusive post-stop comparison remains mandatory.
            path = self.c.db.path
            before = online_files(path)
            wal = path.with_name(path.name + "-wal")
            require(wal.lstat().st_size == 0 and sha256(path) == self.c.record["ledgerSha256"]
                    and wal.lstat().st_size == 0 and online_files(path) == before)
        require(self.units._pair(transition=transition) == rows and self.c.pointer() == source)
        return dict(api=api, **({"channel": channel} if connected else {}))

    def preflight(self):
        c = self.c
        self.guard()
        if self.action == "activate":
            self.host.check_probe()
        require(c.pointer() == c.target)
        c.require_rollback()
        c.verify_release(c.target)
        self.snapshot()
        rows = self.units._pair()
        if self.action == "activate" or "activate" not in c.record:
            require(self.units.units_fenced() is True)
        if rows[0][0] == "active":
            require(self.action == "revert" and (rows[1][0] != "active" or c.record["channelWasActive"]))
            live = self.live(c.target, connected=rows[1][0] == "active", healthy=False)
            for k, value in live.items():
                require(c.record["activate"].get(k, value) == value)
        else:
            require(rows[1][0] == "inactive")
            self.offline()
        self.guard()
        require(self.units._pair() == rows and c.pointer() == c.target)
        self.initial = rows

    def permit(self, c, operation, plan, boot, effect):
        if effect == "protect_reversal":
            require(self.action == "revert" and self.units._stopping is not None)
            effect = "stop_channel" if self.initial[1][0] == "active" else "stop_api"
        elif effect in ("stop_channel", "stop_api"):
            self.units.require_reversal_pair()
        require(c is self.c and (operation, plan, boot) == self.units.scope
                and c.record[self.action]["phase"] == effect)
        self.guard()
        if effect in ("stop_channel", "stop_api", "fence"):
            require(self.action == "revert")
            source = c.target
            if effect == "fence":
                c.db.guard()
                require(c.db.hash() == c.record["ledgerSha256"])
            else:
                observed = self.live(source, connected=effect == "stop_channel", healthy=False)
                require(observed["api"] == self.initial[0][4]
                        and observed.get("channel", "") == (self.initial[1][4] if effect == "stop_channel" else ""))
        else:
            source = self.target
            if effect == "release_api":
                c.db.guard()
                self.snapshot()
                require(c.db.hash() == c.record["ledgerSha256"])
            elif effect == "start_api":
                require(c.db.fd is None)
                check_v5(c.db.path)
                require(sha256(c.db.path) == c.record["ledgerSha256"])
            else:
                require(effect in ("release_channel", "start_channel")
                        and (effect != "start_channel" or c.record["channelWasActive"]))
                evidence = self.live(source, connected=False, transition=effect == "release_channel")
                require(evidence["api"] == c.record[self.action]["api"])
        c.require_rollback()
        if source == c.target:
            c.verify_release(source)
        self.guard()
        return c.pointer() == source

    def return_allowed(self):
        c = self.c
        self.offline()
        require(self.host.rollback_compatible(c.previous) is True)
        self.guard()
        return (c.record["revert"]["phase"] == "switch" and self.units.units_fenced()
                and c.pointer() == c.target)

    def return_previous(self):
        c = self.c
        api, channel = self.initial
        if api[0] == "active":
            connected = channel[0] == "active"
            self.save("stop_channel" if connected else "stop_api")
            with self.units.protect_reversal(self.initial):
                if connected:
                    self.units.stop_channel()
                    self.save("stop_api")
                self.units.stop_released_api(channel_fenced=True)
        self.offline()
        self.save("fence")
        self.units.fence_units()
        require(self.units.units_fenced() is True)
        self.save("switch")
        c.replace(c.target, c.previous, commit_guard=self.return_allowed)

    def start_readers(self):
        c = self.c
        self.offline()
        require(self.units.units_fenced() is True and c.pointer() == self.target)
        self.save("release_api")
        self.units.release_one(API)
        self.offline()
        self.save("start_api")
        c.db.close()
        self.units.start_released_api()
        first = self.live(self.target, connected=False)
        self.save("release_channel", **first)
        self.units.release_one(CHANNEL)
        if c.record["channelWasActive"]:
            self.save("start_channel", **first)
            self.units.start_released_channel()

    def finish(self):
        c = self.c
        row = c.record[self.action]
        connected = c.record["channelWasActive"]
        require(row["phase"] == ("start_channel" if connected else "release_channel"))
        require(self.units.units_fenced() is False)
        live = self.live(self.target, connected=connected)
        require(row["api"] == live["api"])
        c.verify_release(self.target)
        self.snapshot()
        require(live == self.live(self.target, connected=connected))
        self.save("verified", **live)

    def execute(self, observe):
        c = self.c
        row = c.record.get(self.action)
        if row is not None:
            if row["phase"] == "verified":
                self.evidence()
                return
            self.started = True
            require(observe)
        self.grant = resolve(self.host.authority, c.record, self.action)
        if observe:
            require(row is not None and all(row.get(k) == v for k, v in self.grant.items()))
        else:
            self.preflight()
            self.reserve()
            if self.action == "revert":
                self.return_previous()
            self.start_readers()
        self.finish()


def handover(host, operation, plan_hash, action):
    """No peer entrypoint. Observation may close an existing start, never issue it."""
    tx = c = None
    try:
        require(matches(UUID, operation) and matches(DIGEST, plan_hash)
                and action in ("activate", "revert", "observe"))
        boundary(host)
        with pointer_maintenance_lock(host.lock_root, existing=True, retained=host.maintenance) as lock:
            path = host.state / (operation + ".json")
            record = read_pointer_record(path)
            validate_checkpoint(record)
            binding = record["authority"]
            require(record["operationId"] == operation and record["planSha256"] == plan_hash
                    and record["phase"] == "prepared" and record["status"] == "succeeded"
                    and host.authority.owner == binding["ownerId"]
                    and str(host.authority.ledger) == binding["ledgerPath"])
            observe = action == "observe"
            if observe:
                action = "revert" if "revert" in record else "activate"
                require(action in record)
            require(action != "activate" or "revert" not in record)
            if action not in record:
                with os.scandir(host.state) as entries:
                    for entry in entries:
                        if entry.name.endswith(".json") and entry.name != path.name:
                            other = read_pointer_record(host.state / entry.name)
                            validate_checkpoint(other)
                            require(entry.name == other["operationId"] + ".json"
                                    and other["status"] not in ("running", "outcome_unknown")
                                    and not awaiting_handover(other))
            plan = {k: record[k] for k in ("operationId", "sourceCommitSha", "expectedCurrentSha",
                                           "artifactSha256", "expiresAtUnixSeconds", "pauseChannel") if k in record}
            c = Coordinator(host, plan, binding)
            active = True

            def lease(scope):
                if host.maintenance is not None:
                    host.maintenance.check(host.lock_root)
                return (active and scope == c.intent and
                        fingerprint((host.lock_root / "maintenance.lock").lstat()) == fingerprint(lock))

            try:
                c.attach(lease, None, record)
                c.guard()
                tx = host._handover = Handover(c, action)
                tx.execute(observe)
                c.guard()
                return dict(status="activated" if action == "activate" else "reverted", operationId=operation)
            finally:
                active = False
                c.db.close()
    except BlockingIOError:
        return {"status": "outcome_unknown" if tx and tx.started else "busy"}
    except Exception:
        return {"status": "outcome_unknown" if tx and tx.started else "blocked"}
