"""Linux laboratory only. Restrict independent measurements to a live writer guard.

The authenticated policy authority must enforce its own boot and withdrawal
rules continuously, including times when nobody calls this adapter. A
positive guard reply cannot provide any of the other required evidence.
"""
from copy import deepcopy
import os
import threading
import time

from maintenance_with_sealed_slot import PRIVATE_LEDGER, TTL_MS, UUID, matches
from vm1_authority import Authority, digest, document, require
from vm1_coordinator import required_controls
from vm1_coordinator_admission import CHANNEL, DENIALS
from vm1_membership import LIVE_MS, exact
from vm1_owner_intent import nonzero, positive
from vm1_reader_units import BOOT


class WriterWindow:
    """One local client, operation and mapping. Never reopen or renew a failed window."""

    def __init__(self, *, authority, guard, lease_id, policy, measure):
        require(type(authority) is Authority and authority.ledger == PRIVATE_LEDGER
                and matches(UUID, lease_id) and lease_id[14] == "4" and nonzero(policy) and callable(measure))
        authority.check_context()
        self.authority, self.guard, self.measure = authority, guard, measure
        self.owner = os.getpid(), threading.current_thread()
        self.fd = guard.withdrawal
        self.path = authority.administration / "membership.json"
        self.raw = authority.read(self.path)
        row = document(self.raw)
        op, boot = row["operationId"], row["bootId"]
        self.start, self.end = row["issuedAt"], row["expiresAt"]
        self.rehearsal = row["rehearsalSha256"]
        require(row["ownerId"] == authority.owner and matches(UUID, op) and op[14] == "4" and op != lease_id
                and matches(BOOT, boot) and boot != "0"*32 and nonzero(self.rehearsal)
                and positive(self.start) and positive(self.end) and 0 < self.end - self.start <= TTL_MS)
        self.scope = dict(operationId=op, bootId=boot, writerLeaseId=lease_id, policySha256=policy)
        self.relay = None
        self.closed = self.busy = False
        self.seen = set()
        self.wall = self.uptime = 0
        self.limit = 2**63
        self.check()
        self.limit = self.uptime + (self.end-self.wall)*1_000_000

    def _live(self):
        require(not self.closed and self.owner == (os.getpid(), threading.current_thread())
                and self.guard.withdrawal == self.fd and self.authority.read(self.path) == self.raw)
        exact(self.guard.scope, self.scope)
        require(self.guard.check() is True)
        now = self.authority.clock() // 1_000_000
        elapsed = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
        require(positive(now) and max(self.start, self.wall) <= now < self.end
                and self.uptime <= elapsed < self.limit and not self.closed)
        self.wall, self.uptime = now, elapsed

    def check(self):
        """A withdrawal check never supplies an observation or grants authority."""
        try:
            require(not self.busy)
            self._live()
        except BaseException:
            self.closed = True
            raise

    def watch(self, pending):
        """Also wake the owner's idle and receive loops on guardian loss."""
        self.check()
        try:
            self.guard.watch(pending)
            self.check()
        except BaseException:
            self.closed = True
            raise

    def bind_relay(self, scope):
        """Bind a private rendezvous to this exact live grant before any handoff."""
        try:
            from vm1_connector_peer import _proposal
            self.check()
            require(self.relay is None and type(scope) is dict)
            row = document(self.raw)
            shape = ("repositoryId", "ownerId", "operationId", "action", "issuedAt", "expiresAt")
            reference = _proposal(scope)
            exact({k: scope[k] for k in shape}, {k: row[k] for k in shape})
            exact(scope["mainSha"], row["sourceCommitSha"])
            exact(scope["originSha"], row["expectedCurrentSha"])
            self.relay = scope.copy()
            stage = "new"

            def event(name, actual, pending=None):
                nonlocal stage
                if name == "abort":
                    self.closed = True
                    return
                try:
                    self.check()
                    require((stage, name) in (("new", "offer"), ("new", "arm"), ("offer", "arm"),
                                              ("arm", "deliver"), ("deliver", "sent")))
                    stage = "busy"
                    exact(actual, self.relay)
                    exact(scope, self.relay)
                    require(_proposal(actual) == reference)
                    if name in ("offer", "arm"):
                        require(pending is not None)
                        self.watch(pending)
                    else:
                        require(pending is None)
                    self.check()
                    require(stage == "busy")
                    stage = name
                except BaseException:
                    self.closed = True
                    raise
            return event
        except BaseException:
            self.closed = True
            raise

    def bind_reload(self, *, retained, binding, expires_at):
        """Bind the guardian pause to this phase and its existing lock."""
        from maintenance_with_sealed_slot import DIGEST, STATE
        from vm1_authority import compact
        from vm1_exclusion import RetainedMaintenance, kernel_lock
        from vm1_membership import continuity
        from vm1_writer_guard import WriterGuard

        self.check()
        try:
            require(type(retained) is RetainedMaintenance and type(self.guard) is WriterGuard
                    and matches(UUID, binding) and binding[14] == "4"
                    and binding not in (self.scope["operationId"], self.scope["writerLeaseId"])
                    and positive(expires_at) and self.wall < expires_at <= self.end)
            row = document(self.raw)
            require(matches(DIGEST, row["planSha256"]))
            pin = continuity(row, self.scope["writerLeaseId"])
            expected = row["operationId"], row["planSha256"], row["bootId"]

            def lock():
                retained.check(STATE, pin=pin)
                retained.check_legacy()
                fd, stamp = kernel_lock(STATE / "maintenance.lock")
                return digest(compact(["vm1-retained-maintenance-v1", os.getpid(), fd, stamp]))

            original = lock()

            def reload(scope, effect, manager):
                try:
                    self.check()
                    require(type(scope) is tuple and scope == expected and lock() == original
                            and self.wall < expires_at)
                    self.busy = True
                    result = self.guard.serialized_reload(binding=binding, maintenance=original, effect=effect,
                                                          expires_at=expires_at, manager=manager)
                    self._live()
                    require(self.wall < expires_at and lock() == original)
                    self._live()
                    self.busy = False
                    return result
                except BaseException:
                    self.closed = True
                    raise

            return reload
        except BaseException:
            self.closed = True
            raise

    def observe(self, *, challenge):
        """Sources.exclusion implementation. Preserve the earliest timeout."""
        try:
            self.check()
            self.busy = True
            require(nonzero(challenge) and challenge not in self.seen and len(self.seen) < 65536)
            self.seen.add(challenge)
            start, elapsed = self.wall, self.uptime

            def times(row, limit):
                self._live()
                sent, until = row["issuedAt"], row["expiresAt"]
                require(positive(sent) and positive(until) and start <= sent <= self.wall < until <= start + LIVE_MS
                        and self.wall < limit and self.uptime - elapsed < (min(limit, until)-start)*1_000_000)
                return sent, until

            guard = self.guard.observe(challenge=challenge)
            issued, end = times(guard, self.end)
            exact(guard, dict(self.scope, kind="vm1-writer-guard-v1", challenge=challenge, issuedAt=issued, expiresAt=end))
            # Only a second, independent observation may supply the other
            # controls. Never fill gaps from the admission template.
            proof = deepcopy(self.measure(challenge=challenge))
            sent, until = times(proof, min(end, self.end))
            exact(proof, dict(kind="vm1-live-exclusion-v1", membershipSha256=digest(self.raw),
                              challenge=challenge, writerLeaseId=self.scope["writerLeaseId"],
                              issuedAt=sent, expiresAt=until, rehearsalSha256=self.rehearsal,
                              controls=required_controls(), denials={name: True for name in DENIALS},
                              channel={name: True for name in CHANNEL},
                              legacy=dict(scheduling_closed=True, root_bypass_denied=True, active_count=0,
                                          unsettled_count=0)))
            require(sent >= issued)
            result = dict(proof, expiresAt=min(self.end, end, until))
            times(result, self.end)
            self.busy = False
            return result
        except BaseException as error:
            self.closed = True
            if not isinstance(error, Exception):
                raise
            raise ValueError("writer observation unavailable") from None
