"""Live owner, administrator and independent exclusion evidence for VM1.

Only trusted host code can supply these authenticated capabilities. There is
no transport here. Never use the controller, a browser form, an admission
report or the release as a source. Membership does not approve an operation.
"""
from dataclasses import dataclass
import re
import secrets
import time
from typing import Callable

from maintenance_with_sealed_slot import DIGEST, REPOSITORY, SHA, TTL_MS, UUID, matches
from vm1_authority import compact, digest, document, require
from vm1_coordinator import required_controls
from vm1_coordinator_admission import CHANNEL, DENIALS
from vm1_provision import LEGACY_RELEASE
from vm1_reader_units import BOOT

ISSUER = re.compile(r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+workers\.dev")
PROJECT = "mcp-access-stack"
BINDING = ("operationId", "planSha256", "ownerId", "repositoryId", "sourceCommitSha", "artifactSha256",
           "expectedCurrentSha", "manifestSha256", "previousManifestSha256", "pinsSha256")
ACTIONS = ("prepare", "activate", "revert", "observe", "reconcile")
LIVE_MS = 10_000


@dataclass(frozen=True)
class Sources:
    issuer: str
    # Single authenticated MCP V3 session, no caller-selected repository.
    get_current_user: Callable
    get_repository: Callable
    # Existing active human bootstrap session, checked by its own issuer.
    administrator: Callable
    # Independently held writer lease, irrevocably lost on interruption.
    exclusion: Callable


def continuity(record, lease):
    """Pin the same principal, immutable inputs and uninterrupted exclusion.

    Another action needs a fresh window. It must still refer to the original
    writer lease, even if the parent process has been restarted.
    """
    require(matches(UUID, lease))
    stable = sorted((k, v) for k, v in record.items() if k not in ("action", "issuedAt", "expiresAt"))
    return digest(compact(["vm1-continuity-v1", lease, stable]))


def exact(actual, expected):
    """Python equality would admit 1 for True and 0.0 for zero."""
    require(type(actual) is type(expected))
    if type(expected) is dict:
        require(actual.keys() == expected.keys())
        for key, value in expected.items():
            exact(actual[key], value)
    else:
        require(actual == expected)


class Membership:
    def __init__(self, authority, sources):
        authority.check_context()
        require(type(sources) is Sources and matches(ISSUER, sources.issuer) and len(sources.issuer) <= 261
                and all(callable(fn) for fn in (sources.get_current_user, sources.get_repository,
                                                 sources.administrator, sources.exclusion)))
        self.authority, self.sources = authority, sources
        self.path = authority.administration / "membership.json"
        self.raw = authority.read(self.path)
        self.row = document(self.raw)
        self.lease = None
        self.session_end = None
        self.exclusion_until = None
        self.exclusion_deadline_ns = None
        self.last = 0

    def _now(self):
        value = self.authority.clock() // 1_000_000
        require(type(value) is int and self.last <= value)
        self.last = value
        return value

    def _scope(self, action, boot, roles, stage, binding):
        r = self.row
        start, end = r["issuedAt"], r["expiresAt"]
        require(action in ACTIONS and matches(BOOT, boot) and boot != "0"*32 and matches(DIGEST, stage)
                and type(start) is int and type(end) is int and 0 < start <= self._now() < end
                and end - start <= TTL_MS and matches(UUID, r["operationId"])
                and matches(SHA, r["sourceCommitSha"]) and r["sourceCommitSha"] != LEGACY_RELEASE[0]
                and type(r["subject"]) is str and r["subject"].startswith("usr_") and matches(UUID, r["subject"][4:])
                and all(matches(DIGEST, r[k]) for k in ("planSha256", "artifactSha256", "manifestSha256",
                                                       "pinsSha256", "rehearsalSha256")))
        subject = {k: r[k] for k in BINDING}
        if binding is not None:
            exact(subject, {k: binding[k] for k in BINDING})
        expected = dict(subject, kind="vm1-supervisor-membership-v1", workspaceId=PROJECT,
                        repositoryId=REPOSITORY, issuer=self.sources.issuer, subject=r["subject"],
                        ownerId=self.authority.owner, action=action, bootId=boot,
                        expectedCurrentSha=LEGACY_RELEASE[0], previousManifestSha256=LEGACY_RELEASE[1],
                        rolesSha256=digest(compact(sorted(roles.items()))), stageSha256=stage,
                        rehearsalSha256=r["rehearsalSha256"], issuedAt=start, expiresAt=end)
        exact(r, expected)
        require(self.authority.read(self.path) == self.raw)

    def _identity(self):
        s = self.sources
        require(s.get_current_user()["id"] == self.authority.owner)
        repo = s.get_repository(repositoryId=REPOSITORY)
        require(repo["id"] == REPOSITORY and repo["role"] == "owner" and repo["name"] == PROJECT
                and s.get_current_user()["id"] == self.authority.owner)
        admin = s.administrator()
        end = admin["expiresAt"]
        exact(admin, dict(issuer=s.issuer, subject=self.row["subject"], role="admin", provider="local-totp",
                          status="active", expiresAt=end))
        require(type(end) is int and self._now() < end and self.session_end in (None, end))
        return end

    def check_exclusion(self):
        """Charge follow-up checks to the original challenge on both clocks."""
        require(self.exclusion_until is not None and self.exclusion_deadline_ns is not None
                and self._now() < min(self.exclusion_until, self.session_end, self.row["expiresAt"])
                and time.monotonic_ns() < self.exclusion_deadline_ns)

    def observe(self, *, action, boot, roles, stage, binding):
        self.exclusion_until = None
        self.exclusion_deadline_ns = None
        self._scope(action, boot, roles, stage, binding)
        session_end = self._identity()
        challenge = secrets.token_hex(32)
        start = self._now()
        elapsed = time.monotonic_ns()
        reply = self.sources.exclusion(challenge=challenge)
        held, issued, until = reply["writerLeaseId"], reply["issuedAt"], reply["expiresAt"]
        require(matches(UUID, held) and self.lease in (None, held) and type(issued) is int and type(until) is int
                and start <= issued <= self._now() < until <= start + LIVE_MS)
        if binding is not None:
            require(binding.get("continuitySha256") == continuity(self.row, held))
        controls = required_controls()
        exact(reply, dict(kind="vm1-live-exclusion-v1", challenge=challenge, membershipSha256=digest(self.raw),
                          writerLeaseId=held, controls=controls, issuedAt=issued, expiresAt=until,
                          denials={k: True for k in DENIALS}, channel={k: True for k in CHANNEL},
                          legacy=dict(scheduling_closed=True, root_bypass_denied=True, active_count=0,
                                      unsettled_count=0), rehearsalSha256=self.row["rehearsalSha256"]))
        require(self._identity() == session_end)
        self._scope(action, boot, roles, stage, binding)
        require(self._now() < min(until, session_end, self.row["expiresAt"])
                and 0 <= time.monotonic_ns() - elapsed < (until - start) * 1_000_000)
        self.lease = held
        self.session_end = session_end
        self.exclusion_until = until
        self.exclusion_deadline_ns = elapsed + (until - start) * 1_000_000
        return controls
