"""Non-authorizing receiver for the disabled first update. No socket or token.

A trusted parent supplies the authenticated, continuously supervised channel.
This verifier rejects stale replies. It cannot fence effects between checks.
"""
from concurrent.futures import Future
import os
import secrets
import threading
import time
from weakref import WeakSet

from maintenance_with_sealed_slot import UUID, matches
from vm1_authority import compact, digest, require
from vm1_membership import LIVE_MS, exact
from vm1_owner_intent import positive


class OwnerSession:
    def __init__(self, start, member, review):
        row = member.row
        scope = dict(kind="vm1-first-session-v2", repositoryId=row["repositoryId"], ownerId=row["ownerId"],
                     operationId=row["operationId"], action=row["action"], originSha=row["expectedCurrentSha"],
                     mainSha=row["sourceCommitSha"], intentSha256=review["intentSha256"],
                     challengeSha256=review["challengeSha256"], issuedAt=row["issuedAt"], expiresAt=row["expiresAt"])
        self.pin = digest(compact(list(scope.values())))
        self.until = row["expiresAt"]
        self.now = member._now
        self.sequence = 0
        self.binding = None
        self.busy = False
        self.waited = False
        self.tasks = WeakSet()
        self.closed = False
        self.pid = os.getpid()
        self.thread = threading.current_thread()
        self.channel = start(scope)

    def invalidate(self):
        self.closed = True

    def _available(self):
        require(not self.closed and not self.busy and os.getpid() == self.pid
                and threading.current_thread() is self.thread)

    def _resolve(self, task, until, guard):
        # Keep ownership of the request with its provider. A late completion
        # after withdrawal must not supply another read or renew the grant.
        require(task not in self.tasks)
        self.tasks.add(task)
        end = min(self.binding[1], until)
        deadline = time.monotonic_ns() + (end - self.now()) * 1_000_000
        while not task.done():
            guard()
            remaining = min(end - self.now(), (deadline - time.monotonic_ns()) // 1_000_000)
            require(remaining > 0)
            self.busy = True
            self.channel.idle(min(2000, remaining))
            self.busy = False
            guard()
            if not task.done():
                self.check()
        value = task.result(timeout=0)
        guard()
        require(self.now() < end and time.monotonic_ns() < deadline)
        return value

    def wait_for_read(self, task, until, guard):
        """Watch one already submitted GitHub GET. No dispatch or effects."""
        try:
            self._available()
            require(self.waited and self.binding is not None and type(task) is Future)
            value = self._resolve(task, until, guard)
            self.check()
            guard()
            require(self.now() < until)
            return value
        except BaseException as error:
            self.invalidate()
            if not isinstance(error, Exception):
                raise
            raise ValueError("owner observation closed") from None

    def wait_for_witness(self, result):
        """Keep checking on the original thread while a single dispatch completes.

        A trusted parent can supply a Future for a slow external witness.
        Never issue, cancel, repeat or infer the outcome of that request.
        """
        try:
            self._available()
            require(self.binding is not None and not self.waited)
            self.waited = True
            if type(result) is Future:
                result = self._resolve(result, self.until, lambda: None)
            require(positive(result))
            self.check()
            return result
        except BaseException as error:
            self.invalidate()
            if not isinstance(error, Exception):
                raise
            raise ValueError("owner observation closed") from None

    def check(self):
        try:
            self._available()
            self.busy = True
            self._probe()
            require(not self.closed)
            self.busy = False
        except BaseException as error:
            self.invalidate()
            if not isinstance(error, Exception):
                raise
            raise ValueError("owner observation closed") from None

    def _probe(self):
        self.sequence += 1
        elapsed = time.monotonic_ns()
        start = self.now()
        budget = min(LIVE_MS, (self.binding[1] if self.binding else self.until) - start)
        require(budget > 0 and self.sequence <= 65_536)
        deadline = elapsed + budget * 1_000_000
        challenge = secrets.token_hex(32)
        reply = self.channel.check(challenge=challenge, sequence=self.sequence, deadline_ns=deadline)
        require(type(reply) is dict)
        identifier, issued, expiry = reply["observationId"], reply["issuedAt"], reply["sessionExpiresAt"]
        require(type(identifier) is str and matches(UUID, identifier) and positive(issued) and positive(expiry)
                and self.binding in (None, (identifier, expiry)))
        exact(reply, dict(kind="vm1-first-session-check-v2", observationId=identifier,
                          scopeSha256=self.pin, challenge=challenge, sequence=self.sequence,
                          issuedAt=issued, sessionExpiresAt=expiry, active=True, authorizes=False))
        end = self.now()
        require(start <= issued <= end < expiry <= self.until and end - start < LIVE_MS
                and elapsed <= time.monotonic_ns() < deadline)
        self.binding = identifier, expiry

    def close(self):
        self.closed = True
        try:
            self.channel.close()
        except Exception:
            raise ValueError("owner observation close not confirmed") from None
