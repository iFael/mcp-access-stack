"""Laboratory-only bridge. No entry point or operating system commands.

The terminal result is observable only inside the same lock, after the
corresponding checks. Nothing returned here is an authorization.
"""
from contextlib import contextmanager
from copy import copy, deepcopy
from dataclasses import replace
from secrets import token_hex
import os
import threading

from maintenance_with_sealed_slot import before_handover, read_pointer_record, receipt_bytes
from sealed_slot import fingerprint
from vm1_authority import require
from vm1_coordinator import Coordinator
from vm1_first_files import watch_for
from vm1_first_host_session import FirstHostSession
from vm1_membership import exact
from vm1_first_state import locked_snapshot
from vm1_first_update import _Phase, UNAVAILABLE
from vm1_handover import resolve
from vm1_host import LinuxHost


class ReceiptBoundary:
    """Follow the existing write-ahead journal, without owning its updates."""

    def __init__(self, session, attest):
        require(type(session) is FirstHostSession and callable(attest))
        self.session = session
        self.attest = attest
        self.subject = os.getpid(), threading.current_thread()
        self.mode = "new"
        self.stamp = self.pending = self.phase = None
        self.busy = False
        self.c = None
        self.last = None
        self.host = self.observed = None

    def stop(self):
        self.mode = "closed"
        self.session.invalidate()

    def _check(self):
        require(self.mode != "closed" and self.subject == (os.getpid(), threading.current_thread()))
        s, h, c = self.session, self.host, self.c
        require(type(h) is LinuxHost and type(c) is Coordinator and h._bound is c and c.host is h
                and c.lease(c.intent) is True and h.authority is s.authority
                and replace(s.original, read=s.authority.read) == s.authority
                and h._request == self.request and h.observer.membership is s.membership
                and h.stage_hash == s._stage and h.boot_id() == s._boot)
        exact(h.roles, s._roles)
        watch_for(s.authority)()
        s.check()
        require(self.mode != "closed")

    @contextmanager
    def _gate(self, *allowed):
        try:
            require(not self.busy and self.mode in allowed)
            self.busy = True
            self._check()
            yield
            self._check()
            self.busy = False
        except BaseException as exc:
            self.stop()
            if not isinstance(exc, Exception):
                raise
            raise ValueError(UNAVAILABLE) from None

    def _pair(self, record, *, pin=False):
        if record is None:
            require(not os.path.lexists(self.c.path))
            return
        before = fingerprint(self.c.path.lstat())
        read_pointer_record(self.c.path, expected=record)
        require(fingerprint(self.c.path.lstat()) == before)
        raw = receipt_bytes(record)
        if pin:
            self.stamp, self.last = before, raw
        require(self.stamp == before and self.last == raw)

    def _sample(self, *, challenge):
        facts = self.snapshot(challenge=challenge)
        self.observed = deepcopy(facts)
        return facts

    def _unchanged(self):
        # The previous full check supplied this baseline. Never promote an
        # unverified sample to it. The challenge itself changes every time.
        challenge = token_hex(32)
        exact(self.snapshot(challenge=challenge), dict(self.observed, challenge=challenge))

    def attach(self, host):
        if self.mode != "new" or type(host) is not LinuxHost:
            self.stop()
            raise ValueError(UNAVAILABLE)
        self.c, self.host, self.request = host._bound, host, host._request
        with self._gate("new"):
            self.action = self.request[0]
            self.snapshot = locked_snapshot(host, self.attest)
            self.phase = self.session.observe(snapshot=self._sample)
            require(type(self.phase) is _Phase and self.phase._window.action == self.action
                    and self.phase._window.authority is self.session.authority)
            if self.action == "prepare":
                self._pair(None)
                self.mode = "empty"
            else:
                self._pair(self.c.record, pin=True)
                self.mode = "previous"

    def check(self):
        with self._gate("empty", "previous", "reserved", "claimed", "terminal"):
            self._pair(None if self.mode == "empty" else self.c.record)

    def _preview(self, proposal):
        # Reject an impossible transition before it reaches the journal. Do
        # not advance the live window. Only after() can check the actual
        # timestamp, inode and bytes under the original lock.
        raw = receipt_bytes(proposal)
        w = copy(self.phase._window)
        w.position = None
        w.preserved = w.preserved.copy()
        if self.action == "prepare":
            plan, signed = w.authority.resolve()
            exact(plan, w.plan)
            binding = signed
        else:
            prior = before_handover(proposal, self.action)
            require(receipt_bytes(prior) == w.initial[0])
            binding, signed = prior["authority"], resolve(w.authority, prior, self.action)
        w._claimed(dict(record=proposal, recordedAt=w._now(), currentSha=self.observed["currentSha"]),
                   raw, binding, signed)
        require(receipt_bytes(proposal) == raw)
        return raw

    def before(self, previous, proposal):
        """Immediately before a write. Never persist a recovery under this grant."""
        with self._gate("empty", "claimed"):
            require((previous is None) == (self.mode == "empty"))
            self._pair(previous)
            self._unchanged()
            if self.action == "prepare":
                require((proposal.get("status"), proposal.get("phase")) == ("succeeded", "prepared")
                        or proposal.get("status") == "running")
                if self.mode == "empty":
                    require(proposal.get("phase") == "reserved" and "sealedSlot" not in proposal
                            and not any(os.path.lexists(p) for p in self.c.consumed()))
            else:
                require(self.action in proposal and proposal["status"] == "succeeded")
            self.pending = self._preview(proposal)
            self.mode = "saving" if previous is not None else "first"

    def after(self, record):
        with self._gate("first", "saving"):
            require(receipt_bytes(record) == self.pending)
            self._pair(record, pin=True)
            self.pending = None
            if self.mode == "first":
                # prepare persists the reservation BEFORE Coordinator.consume().
                # The phase cannot claim it until all three markers are durable.
                require(self.action == "prepare")
                self.observed.update(record=deepcopy(record), recordedAt=self.c.path.lstat().st_mtime_ns // 1_000_000,
                                     operationIds=(self.c.intent["operationId"],))
                self._unchanged()
                self.mode = "reserved"
            else:
                self._prove(record)
            self._pair(record)

    def before_markers(self):
        with self._gate("previous", "reserved"):
            self._pair(self.c.record)
            self._unchanged()
            self.mode = "marking"

    def after_markers(self):
        with self._gate("marking"):
            self._pair(self.c.record)
            self._prove(self.c.record)
            self._pair(self.c.record)
            require(self.mode == "claimed")

    def _prove(self, record):
        self.session.check_claimed(record)
        require(self.mode != "closed")
        self.mode = "terminal" if self.phase._window.terminal else "claimed"

    def effect(self):
        """Revalidate the exact claimed receipt, e.g. at the pointer switch."""
        with self._gate("claimed"):
            self._pair(self.c.record)
            self._prove(self.c.record)
            require(self.mode == "claimed")
            self._pair(self.c.record)

    def finish(self):
        with self._gate("terminal"):
            self._pair(self.c.record)
            self._unchanged()
            require(self.phase._closed and self.phase._window.terminal)
            self.mode = "complete"
        return self.phase.report()
