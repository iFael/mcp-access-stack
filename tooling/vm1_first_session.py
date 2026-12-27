"""Non-authorizing receiver for the disabled first update. No socket or token.

A trusted parent supplies the authenticated, continuously supervised channel.
This verifier rejects stale replies. It cannot fence effects between checks.
"""
import secrets
import time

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
        self.closed = False
        self.channel = start(scope)

    def invalidate(self):
        self.closed = True

    def check(self):
        try:
            require(not self.closed and not self.busy)
            self.busy = True
            self._probe()
            require(not self.closed)
            self.busy = False
        except Exception:
            self.invalidate()
            raise ValueError("owner observation closed") from None

    def _probe(self):
        self.sequence += 1
        elapsed = time.monotonic_ns()
        start = self.now()
        require(start < (self.binding[1] if self.binding else self.until))
        challenge = secrets.token_hex(32)
        reply = self.channel.check(challenge=challenge, sequence=self.sequence)
        require(type(reply) is dict)
        identifier, issued, expiry = reply["observationId"], reply["issuedAt"], reply["sessionExpiresAt"]
        require(type(identifier) is str and matches(UUID, identifier) and positive(issued) and positive(expiry)
                and self.binding in (None, (identifier, expiry)))
        exact(reply, dict(kind="vm1-first-session-check-v2", observationId=identifier,
                          scopeSha256=self.pin, challenge=challenge, sequence=self.sequence,
                          issuedAt=issued, sessionExpiresAt=expiry, active=True, authorizes=False))
        end = self.now()
        require(start <= issued <= end < expiry <= self.until and end - start < LIVE_MS
                and 0 <= time.monotonic_ns() - elapsed < LIVE_MS * 1_000_000)
        self.binding = identifier, expiry

    def close(self):
        self.closed = True
        try:
            self.channel.close()
        except Exception:
            raise ValueError("owner observation close not confirmed") from None
