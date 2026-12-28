"""Delivery trial for a previously reviewed pair, outside all host bundles.

No issuance, user interface, privileged execution, caller-selected target
names, login, controller or command. The administrator owns the original
documents, private roots, exclusive access and continuous withdrawal.
"""
from contextlib import contextmanager, ExitStack
from copy import deepcopy
from dataclasses import replace
import os
import stat
import threading
import time

from maintenance_with_sealed_slot import PRIVATE_LEDGER, TTL_MS, UUID, matches
from sealed_slot import fingerprint, identity
from vm1_authority import Authority, digest, document, require
from vm1_first_update import TEMPLATE_SHA256, _dispatch, _owner, _roles, match_predecessors, match_proof
from vm1_handover import resolve
from vm1_membership import BINDING, Membership, continuity, exact
from vm1_owner_intent import nonzero, positive
from vm1_package import owned_directory, plain_access, publish_directory
from vm1_provision import LEGACY_RELEASE


def _private(root):
    info = owned_directory(root)
    require(os.getuid() == os.geteuid() != 0 and os.getgid() == os.getegid()
            and stat.S_IMODE(info.st_mode) == 0o700
            and "system.posix_acl_default" not in os.listxattr(root, follow_symlinks=False))
    plain_access(root)
    return identity(info)


def _paths(authority, approval):
    require(type(authority) is Authority and authority.ledger == PRIVATE_LEDGER and matches(UUID, approval))
    authority.check_context()
    root = authority.administration
    require(_private(root)[0] == _private(root.parent)[0])
    return root / ("first-" + approval + ".json"), root / "active.json", root / ("withdrawn-" + approval + ".json")


def _absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return
    raise ValueError("name occupied")


@contextmanager
def _stage(parent, raw):
    # The directory with the watches must see only the two final creates.
    with ExitStack() as stack:
        fd = os.open(parent, os.O_TMPFILE | os.O_RDWR, 0o600)
        try:
            require(os.write(fd, raw) == len(raw))
            os.fchmod(fd, 0o400)
            os.fsync(fd)
            before = fingerprint(os.fstat(fd))
            reader = os.open(f"/proc/self/fd/{fd}", os.O_RDONLY)
            stack.callback(os.close, reader)
        finally:
            os.close(fd)
        require(fingerprint(os.fstat(reader)) == before and before[5] == 0
                and os.pread(reader, len(raw)+1, 0) == raw)
        yield reader


def _checked(path, raw, fd=None):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            and info.st_uid == os.geteuid() and info.st_gid == os.getegid()
            and stat.S_IMODE(info.st_mode) == 0o400 and info.st_size == len(raw))
    plain_access(path)
    if fd is not None:
        require(fingerprint(info) == fingerprint(os.fstat(fd)))
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        require(fingerprint(info) == fingerprint(os.fstat(source.fileno()))
                and source.read(len(raw)+1) == raw and fingerprint(info) == fingerprint(path.lstat()))
    return identity(info)


class _ReviewWindow(Membership):
    def _identity(self):
        # The countersignature is supplied separately, never by this observer.
        _owner(self.sources, self.authority.owner)
        return self.row["expiresAt"]


class ReviewedDelivery:
    """Bind before either approval. The separate authority supplies both documents."""

    def __init__(self, *, authority, approval_id, decision_id, lease_id, supervisor, prior, workflow,
                 recorded, handover, sources, roles, boot, stage, review, github_read, github_get_commit_checks):
        require(type(workflow) is bytes and digest(workflow) == TEMPLATE_SHA256 and nonzero(supervisor))
        self.paths = _paths(authority, approval_id)
        self.authority, self.pin = authority, _private(authority.administration)
        for path in self.paths:
            _absent(path)
        self.member = _ReviewWindow(authority, sources)
        self.roles, self.boot, self.stage = deepcopy(roles), boot, stage
        _roles(self.roles)
        row = self.member.row
        self.head, self.action = row["sourceCommitSha"], row["action"]
        self.operation = row["operationId"]
        self.lease, self.continuity = lease_id, continuity(row, lease_id)
        self.supervisor = supervisor
        self.approval, self.decision = approval_id, decision_id
        require(all(matches(UUID, u) for u in (decision_id, self.operation))
                and len({self.operation, approval_id, decision_id, lease_id}) == 4
                and row["ownerId"] == authority.owner
                and (row["expectedCurrentSha"], row["previousManifestSha256"]) == LEGACY_RELEASE
                and self.action in ("prepare", "activate", "revert") and (prior is None) == (self.action == "prepare"))
        self.value, self.challenge = review["intentSha256"], review["challengeSha256"]
        require(nonzero(self.value) and nonzero(self.challenge))
        exact(review, dict(action=self.action, mainSha=self.head, intentSha256=self.value,
                           challengeSha256=self.challenge))
        require((prior is None) == (recorded is None) == (handover is None))
        self.prior, self.recorded, self.handover = deepcopy(prior), recorded, handover
        self.raw = authority.read(authority.decisions / (decision_id + ".json"))
        self.provider = github_read, github_get_commit_checks
        self.open_ns = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
        self.started = self.member._now()
        require(positive(self.started) and row["issuedAt"] <= document(self.raw)["issuedAt"] <= self.started
                < row["expiresAt"] == document(self.raw)["expiresAt"] <= row["issuedAt"] + TTL_MS)
        self.owner = os.getpid(), threading.current_thread()
        self.used = self.invalid = False

    def _check(self, proof, grant, live):
        a = self.authority
        require((os.getpid(), threading.current_thread()) == self.owner and live() is True
                and _private(a.administration) == self.pin
                and a.read(a.decisions / (self.decision + ".json")) == self.raw)
        _absent(self.paths[2])
        # Reuse the ordinary resolver before a single name becomes visible.
        check = replace(a, read=lambda p: grant if p == self.paths[1] else a.read(p))
        row, signed = self.member.row, document(grant)
        rid, approved = document(proof)["runId"], signed["issuedAt"]
        if self.prior is None:
            plan, binding = check.resolve()
            require(plan["pauseChannel"] is True and binding["continuitySha256"] == self.continuity)
        else:
            prior_ids = match_predecessors(self.prior, self.recorded, row=row, handover=self.handover,
                                           pin=self.continuity, supervisor=self.supervisor, rid=rid,
                                           challenge=self.challenge, directory=a.administration, read=a.read)
            require(prior_ids.isdisjoint((self.approval, self.decision, self.lease))
                    and self.prior["sealedAdminAnchor"]["boot"] == row["bootId"])
            binding = resolve(check, self.prior, self.action)
        exact({k: signed[k] for k in BINDING}, {k: row[k] for k in BINDING})
        require(binding["approvalId"] == self.approval and binding["decisionId"] == self.decision)
        self.member.observe(action=self.action, boot=self.boot, stage=self.stage, roles=self.roles,
                            binding=dict(signed, continuitySha256=self.continuity))
        match_proof(proof, self.operation, self.head, self.continuity, self.supervisor,
                    self.action, binding, rid, self.challenge, self.value, approved)
        require(live() is True and not self.invalid)
        self.member.check_exclusion()
        now = self.member._now()
        took = time.clock_gettime_ns(time.CLOCK_BOOTTIME) - self.open_ns
        require(self.started < approved <= now < signed["expiresAt"] <= row["expiresAt"]
                and 0 <= took < (signed["expiresAt"] - self.started)*1_000_000)
        return rid, approved, now

    def publish(self, proof, grant, *, live):
        try:
            require(not self.used)
            self.used = True
            for raw in proof, grant:
                require(type(raw) is bytes and 0 < len(raw) <= 4096)

            def observe():
                rid, approved, now = self._check(proof, grant, live)
                return _dispatch(*self.provider, self.head, self.action, self.value, rid, self.started, approved, now)

            first = observe()
            root = self.authority.administration
            with ExitStack() as stack:
                directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                stack.callback(os.close, directory)
                pairs = [(path, raw, stack.enter_context(_stage(root.parent, raw)))
                         for path, raw in zip(self.paths, (proof, grant))]
                require(observe() == first)
                for index, (path, raw, fd) in enumerate(pairs):
                    self._check(proof, grant, live)
                    require(identity(os.fstat(directory)) == self.pin)
                    for item in self.paths[index:]:
                        _absent(item)
                    if index:
                        _checked(*pairs[0])
                    os.link(f"/proc/self/fd/{fd}", path.name, dst_dir_fd=directory, follow_symlinks=True)
                    os.fsync(directory)
                    _checked(path, raw, fd)
                rid, _, _ = self._check(proof, grant, live)
                for pair in pairs:
                    _checked(*pair)
                return rid
        except BaseException as error:
            self.invalid = True
            if not isinstance(error, Exception):
                raise
            raise ValueError("reviewed delivery unavailable") from None


def withdraw(authority, proof, grant):
    """Keep both records. Withdrawal cannot require an unexpired observation."""
    try:
        require(all(type(raw) is bytes and 0 < len(raw) <= 4096 for raw in (proof, grant)))
        approval = document(proof)["approvalId"]
        first, active, saved = _paths(authority, approval)
        require(document(grant)["approvalId"] == approval and document(proof)["approvalSha256"] == digest(grant))
        root = authority.administration
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            _checked(first, proof)
            stamp = _checked(active, grant)
            require(_private(root) == identity(os.fstat(fd)))
            publish_directory(active, saved)
            os.fsync(fd)
            require(_checked(saved, grant) == stamp and _private(root) == identity(os.fstat(fd)))
            _absent(active)
        finally:
            os.close(fd)
    except Exception:
        raise ValueError("withdrawal unconfirmed") from None
