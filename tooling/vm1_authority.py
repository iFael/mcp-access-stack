"""Protected Update Control decision and independent VM1 countersignature.

Only the trusted supervisor constructs these objects. No operation, identity,
authority root, path, clock or code is accepted from the controller packet.
"""
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
from typing import Callable
import stat
import time

from maintenance_with_sealed_slot import (
    DIGEST, PURPOSE, REPOSITORY, TTL_MS, UUID, matches, parse_approval, pointer_intent, unique_object,
)
from sealed_slot import NOFOLLOW, fingerprint

ADMIN = "vm1-independent-maintenance-v1"


def require(ok):
    if ok is not True:
        raise ValueError("maintenance precondition not confirmed")


def digest(raw):
    return sha256(raw).hexdigest()


def compact(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def protected_directory(path):
    require(path.is_absolute() and ".." not in path.parts)
    for directory in (*reversed(path.parents), path):
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)


def protected_bytes(path, *, directory=protected_directory):
    directory(path.parent)
    before = path.lstat()
    expected_uid = 0 if directory is protected_directory else os.geteuid()
    require(stat.S_ISREG(before.st_mode) and before.st_uid == expected_uid
            and before.st_nlink == 1 and stat.S_IMODE(before.st_mode) in (0o400, 0o440, 0o600, 0o640)
            and 0 < before.st_size <= 4096)
    with os.fdopen(os.open(path, os.O_RDONLY | NOFOLLOW), "rb") as stream:
        require(fingerprint(os.fstat(stream.fileno())) == fingerprint(before))
        raw = stream.read(4097)
        require(len(raw) == before.st_size and fingerprint(os.fstat(stream.fileno()))
                == fingerprint(before) == fingerprint(path.lstat()))
    directory(path.parent)
    return raw


def document(raw):
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    require(type(value) is dict and raw in (compact(value), compact(value) + b"\n"))
    return value


@dataclass(frozen=True)
class Authority:
    # Host-owned independent roots. The supervisor obtains the owner from the
    # authenticated Update Control context, never from a grant or a peer.
    decisions: Path
    administration: Path
    owner: str
    ledger: Path
    read: Callable[[Path], bytes] = protected_bytes
    clock: Callable[[], int] = time.time_ns

    def check_context(self):
        require(self.decisions.is_absolute() and self.administration.is_absolute() and self.ledger.is_absolute()
                and not self.decisions.is_relative_to(self.administration)
                and not self.administration.is_relative_to(self.decisions)
                and type(self.owner) is str
                and self.owner.startswith("usr_") and matches(UUID, self.owner[4:]))

    def resolve(self):
        self.check_context()
        grant_path = self.administration / "active.json"
        grant_bytes = self.read(grant_path)
        grant = document(grant_bytes)
        decision_id = grant["decisionId"]
        require(matches(UUID, decision_id) and matches(UUID, grant["approvalId"]))
        decision_path = self.decisions / (decision_id + ".json")
        raw = self.read(decision_path)
        decision = document(raw)
        operation = decision["operationId"]
        require(matches(UUID, operation) and len({decision_id, operation, grant["approvalId"]}) == 3)
        plan_path = self.decisions / (operation + ".json")
        plan_bytes = self.read(plan_path)
        plan_hash = digest(plan_bytes)
        require(raw == self.read(decision_path) and grant_bytes == self.read(grant_path)
                and plan_bytes == self.read(plan_path))
        now = self.clock() // 1_000_000
        plan_bytes.decode("utf-8", "strict")
        plan = parse_approval(plan_bytes, plan_hash, now // 1000)
        require(plan["operationId"] == operation)
        subject = dict(ownerId=self.owner, repositoryId=REPOSITORY, decisionId=decision_id,
                       ledgerPath=str(self.ledger), **pointer_intent(plan, plan_hash))
        for key in ("manifestSha256", "previousManifestSha256", "pinsSha256", "continuitySha256"):
            require(matches(DIGEST, decision[key]))
            subject[key] = decision[key]
        start, end = decision["issuedAt"], decision["expiresAt"]
        require(type(start) is int and type(end) is int and start <= now < end
                and end - start <= TTL_MS and end == plan["expiresAtUnixSeconds"] * 1000)
        require(decision == dict(subject, purpose=PURPOSE, issuedAt=start, expiresAt=end))
        approved, until = grant["issuedAt"], grant["expiresAt"]
        require(type(approved) is int and type(until) is int and start <= approved <= now < until <= end)
        require(grant == dict(subject, kind=ADMIN, approvalId=grant["approvalId"],
                              decisionSha256=digest(raw), issuedAt=approved, expiresAt=until))
        return plan, dict(subject, decisionSha256=digest(raw), approvalSha256=digest(grant_bytes),
                          approvalId=grant["approvalId"], authorityExpiresAt=until, purpose=PURPOSE)

    def current(self, plan, binding):
        try:
            return self.resolve() == (plan, binding)
        except (KeyError, TypeError, ValueError, OSError, RecursionError):
            return False
