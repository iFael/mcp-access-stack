"""Read-only Linux evidence for the disabled first update. No host entry point."""
import errno
import fcntl
import os
from pathlib import Path
import stat
import threading
import time

from maintenance_with_sealed_slot import RUNTIME, STATE, UUID, matches, pointer_intent, read_pointer_record
from sealed_slot import fingerprint
from vm1_authority import compact, document, require
from vm1_coordinator import Coordinator
from vm1_exclusion import verify_proc
from vm1_handover import consumed
from vm1_host import LinuxHost
from vm1_membership import BINDING, LIVE_MS, continuity, exact
from vm1_owner_intent import nonzero
from vm1_package import owned_directory
from vm1_provision import LEGACY_GROUP, LEGACY_RELEASE, ORIGINAL_POINTER, checked_current, legacy_records


def _kernel_lock(path):
    """Match the original descriptor and this process's whole-file write lock.

    A stable inode alone also matches an open but unlocked descriptor. Do not
    attempt flock here. Reacquiring the lock could hide a lost lease.
    """
    verify_proc()
    info = path.lstat()
    descriptors = []
    for entry in os.listdir("/proc/self/fd"):
        try:
            fd = int(entry)
            if os.path.samestat(os.fstat(fd), info):
                descriptors.append(fd)
        except OSError as err:
            # The directory fd from listdir itself has normally been closed.
            require(err.errno == errno.EBADF and not os.path.lexists("/proc/self/fd/" + entry))
    fd, = descriptors
    require(not os.get_inheritable(fd) and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDWR)
    resource = f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}:{info.st_ino}"
    with Path("/proc/self/fdinfo", str(fd)).open(encoding="ascii") as rows:
        locks = [line.split() for line in rows if line.startswith("lock:")]
    require(locks == [["lock:", "1:", "FLOCK", "ADVISORY", "WRITE", str(os.getpid()), resource, "0", "EOF"]]
            and fingerprint(info) == fingerprint(os.fstat(fd)) == fingerprint(path.lstat()))
    return fd, fingerprint(info)


def _sealed(c):
    root = c.host.state
    start = owned_directory(root)
    require(stat.S_IMODE(start.st_mode) == 0o700)
    names = set(os.listdir(root))
    require(names <= {c.path.name, "consumed", "snapshots"})
    record = recorded = receipt = folder_stamp = None
    markers = {}
    if c.path.name in names:
        before = c.path.lstat()
        require(before.st_gid == os.getegid())
        record = read_pointer_record(c.path)
        read_pointer_record(c.path, expected=record)
        receipt = fingerprint(before)
        require(receipt == fingerprint(c.path.lstat()) and record["operationId"] == c.intent["operationId"])
        recorded = before.st_mtime_ns // 1_000_000
    if "consumed" in names:
        folder = root / "consumed"
        folder_stamp = fingerprint(owned_directory(folder))
        ids = os.listdir(folder)
        require(len(ids) <= 7 and all(matches(UUID, key) for key in ids))
        consumed(folder, ids)
        markers = {key: fingerprint((folder / key).lstat()) for key in ids}
        require(folder_stamp == fingerprint(owned_directory(folder)))
    require(fingerprint(start) == fingerprint(owned_directory(root)))
    facts = dict(record=record, recordedAt=recorded, consumed=frozenset(markers),
                 operationIds=(record["operationId"],) if record else ())
    return facts, markers, (fingerprint(start), receipt, folder_stamp)


def _sample(host, c, request, baseline, authority, subject):
    require(host.authority is authority and compact([c.plan, c.intent, c.binding]) == subject
            and c.previous == c.intent["expectedCurrentSha"] and c.target == c.intent["sourceCommitSha"])
    require(host._bound is c and c.host is host and host._request == request
            and host.outer == host.lock_root == STATE and host.state == STATE / "sealed"
            and host.runtime == c.root == RUNTIME and c.current == RUNTIME / "current"
            and c.path == host.state / (c.intent["operationId"] + ".json")
            and host._baseline == baseline == host._history() and c.lease(c.intent) is True)
    lock = _kernel_lock(STATE / "maintenance.lock")
    require(lock[1] == baseline[1])
    legacy, successes = legacy_records(STATE, original=True)
    require(successes.count(c.previous) == 1
            and {Path(key).stem: stamp for key, stamp in legacy} == baseline[3])
    facts, markers, stamps = _sealed(c)
    target = os.readlink(c.current)
    require(target in ("releases/" + c.previous, "releases/" + c.target))
    source = target.split("/")[1]
    original = request[0] == "prepare" and source == c.previous
    manifest = c.binding["previousManifestSha256" if source == c.previous else "manifestSha256"]
    link = checked_current(c.current, source, manifest, origin=original)
    if original:
        require(link.st_gid == LEGACY_GROUP)
    facts.update(currentSha=source, bootId=host.boot_id(), stageSha256=host.stage_hash)
    return facts, lock, fingerprint(link), markers, stamps


def locked_snapshot(host, attest):
    """Bind an independent attestor to one active, locked coordinator.

    The attestor owns the uninterrupted writer lease and the separate
    rehearsal. Neither fact can be recovered from local filesystem samples.
    """
    require(type(host) is LinuxHost and type(host._bound) is Coordinator and callable(attest))
    c, request, baseline = host._bound, host._request, host._baseline
    operation = c.intent["operationId"]
    require(matches(UUID, operation) and (c.previous, c.binding["previousManifestSha256"]) == LEGACY_RELEASE
            and request in (("prepare",), ("activate", operation, c.intent["planSha256"]),
                            ("revert", operation, c.intent["planSha256"])))
    pid, thread = os.getpid(), threading.current_thread()
    authority = host.authority
    membership = authority.administration / "membership.json"
    raw = host.authority.read(membership)
    row = document(raw)
    exact({k: row[k] for k in BINDING}, {k: c.binding[k] for k in BINDING})
    exact(c.intent, pointer_intent(c.plan, row["planSha256"]))
    subject = compact([c.plan, c.intent, c.binding])
    require(row["ownerId"] == authority.owner and row["action"] == request[0] and row["operationId"] == operation
            and row["planSha256"] == c.intent["planSha256"] and row["sourceCommitSha"] == c.target)
    seen, preserved, pointers = set(), {}, {}
    busy = closed = False
    held = None

    def observe(*, challenge):
        nonlocal busy, closed, held
        complete = False
        try:
            require(not closed and not busy)
            busy = True
            start = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
            require(os.getpid() == pid and threading.current_thread() is thread
                    and nonzero(challenge) and challenge not in seen and host.authority.read(membership) == raw)
            seen.add(challenge)
            before = _sample(host, c, request, baseline, authority, subject)
            facts, lock, link, markers, _ = before
            require(held in (None, lock) and preserved.items() <= markers.items()
                    and pointers.setdefault(facts["currentSha"], link) == link)
            held = lock
            preserved.update(markers)
            reply = attest(challenge=challenge)
            lease, program = reply["writerLeaseId"], reply["supervisorSha256"]
            require(nonzero(program) and nonzero(row["rehearsalSha256"])
                    and continuity(row, lease) == c.binding["continuitySha256"])
            external = dict(challenge=challenge, originalPointer=ORIGINAL_POINTER,
                            supervisorSha256=program, rehearsalSha256=row["rehearsalSha256"],
                            uninterrupted=True, rollbackVerified=True)
            exact(reply, dict(external, action=request[0], operationId=operation, writerLeaseId=lease,
                              bootId=facts["bootId"], stageSha256=facts["stageSha256"]))
            require(authority.read(membership) == raw
                    and before == _sample(host, c, request, baseline, authority, subject)
                    and 0 <= time.clock_gettime_ns(time.CLOCK_BOOTTIME) - start < LIVE_MS * 1_000_000
                    and not closed)
            complete = True
            return dict(facts, **external, locked=True, legacyVerified=True)
        except Exception:
            raise ValueError("First VM1 host observation unavailable") from None
        finally:
            if not complete:
                closed = True
            busy = False
    return observe
