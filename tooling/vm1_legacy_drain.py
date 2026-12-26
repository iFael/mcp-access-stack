"""Read-only legacy drain evidence. It never activates or modifies a host."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat

RECEIPT=re.compile(r"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json")
HEX32=re.compile(r"[a-f0-9]{32}")
HEX64=re.compile(r"[a-f0-9]{64}")
MAX_ENTRIES=256
MAX_RECEIPT=8192
# A merely prepared release still needs reconciliation before switching.
SETTLED={("blocked","reserved"),("failed","reader_restored")}
OBSERVATION_FIELDS={"inventory_complete","scheduling_closed","active_count","queued_count","anchor"}


def outcome(reason, *, quiet=False):
    return {"status":"review_required" if quiet else "blocked","reason":reason,"activation_enabled":False}


def unique_fields(pairs):
    result={}
    for key,value in pairs:
        if key in result:
            raise ValueError("duplicate journal field")
        result[key]=value
    return result


def observation(observe):
    x=observe()
    if type(x) is not dict or set(x)!=OBSERVATION_FIELDS or x["inventory_complete"] is not True:
        raise ValueError("incomplete legacy inventory")
    if type(x["scheduling_closed"]) is not bool or any(
        type(x[key]) is not int or x[key]<0 for key in ("active_count","queued_count")
    ):
        raise ValueError("invalid legacy inventory counts")
    anchor=x["anchor"]
    if (type(anchor) is not tuple or len(anchor)!=2 or any(type(v) is not str for v in anchor)
        or not HEX32.fullmatch(anchor[0]) or anchor[0]=="0"*32 or not HEX64.fullmatch(anchor[1])):
        raise ValueError("invalid observation anchor")
    return dict(x)


def stamp(s):
    return s.st_dev,s.st_ino,s.st_ctime_ns,s.st_size


def journal_snapshot(state_fd, owner):
    entries={}
    unsettled=False
    with os.scandir(state_fd) as scan:
        for index,item in enumerate(scan):
            if index>=MAX_ENTRIES:
                raise ValueError("receipt inventory too large")
            name=item.name
            if name.startswith((".receipt-",".enrollment-",".snapshot-")):
                raise ValueError("unfinished journal write")
            if not name.endswith(".json"):
                continue
            matched=RECEIPT.fullmatch(name)
            if not matched:
                raise ValueError("unexpected journal name")
            f=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=state_fd)
            with os.fdopen(f,"rb") as stream:
                s=os.fstat(stream.fileno())
                if (not stat.S_ISREG(s.st_mode) or s.st_uid!=owner or s.st_nlink!=1 or
                    stat.S_IMODE(s.st_mode)!=0o640 or not 0<s.st_size<=MAX_RECEIPT):
                    raise ValueError("untrusted receipt")
                raw=stream.read(MAX_RECEIPT+1)
                if len(raw)!=s.st_size or stamp(s)!=stamp(os.stat(name,dir_fd=state_fd,follow_symlinks=False)):
                    raise ValueError("receipt changed")
            receipt=json.loads(raw,object_pairs_hook=unique_fields)
            if (type(receipt) is not dict or receipt.get("operationId")!=matched[1]
                or not isinstance(receipt.get("planSha256"),str) or not HEX64.fullmatch(receipt["planSha256"])
                or type(receipt.get("status")) is not str or type(receipt.get("phase")) is not str):
                raise ValueError("untrusted receipt fields")
            unsettled=unsettled or (receipt["status"],receipt["phase"]) not in SETTLED
            entries[name]=(stamp(s),hashlib.sha256(raw).digest())
    return entries,unsettled


def inspect_drain(state, observe):
    """Confirm bounded snapshots while the existing lock is held, not a migration permit."""
    system_uid=os.geteuid()
    try:
        if not isinstance(state,Path) or not state.is_absolute() or state.resolve(strict=True)!=state:
            return outcome("state_untrusted")
        state_fd=os.open(state,os.O_RDONLY|os.O_NOFOLLOW|os.O_DIRECTORY)
        try:
            meta=os.fstat(state_fd)
            if meta.st_uid!=system_uid or stat.S_IMODE(meta.st_mode)!=0o700:
                return outcome("state_untrusted")
            lock_fd=os.open("maintenance.lock",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=state_fd)
            try:
                lock=os.fstat(lock_fd)
                if (not stat.S_ISREG(lock.st_mode) or lock.st_uid!=system_uid or lock.st_nlink!=1 or
                    stat.S_IMODE(lock.st_mode)!=0o600):
                    return outcome("state_untrusted")
                try:
                    fcntl.flock(lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
                except BlockingIOError:
                    return outcome("maintenance_busy")
                try:
                    before=observation(observe)
                except Exception:
                    return outcome("observation_untrusted")
                if before["scheduling_closed"] is not True:
                    return outcome("legacy_scheduling_not_closed")
                if before["active_count"] or before["queued_count"]:
                    return outcome("legacy_jobs_present")
                first,unsettled=journal_snapshot(state_fd,system_uid)
                if unsettled:
                    return outcome("unsettled_receipts")
                try:
                    after=observation(observe)
                except Exception:
                    return outcome("observation_untrusted")
                if after!=before:
                    return outcome("observation_changed")
                second,unsettled=journal_snapshot(state_fd,system_uid)
                if (unsettled or first!=second or stamp(meta)!=stamp(state.lstat()) or
                    stamp(lock)!=stamp(os.stat("maintenance.lock",dir_fd=state_fd,follow_symlinks=False))):
                    return outcome("state_changed")
                return outcome("quiescence_observed",quiet=True)
            finally:
                os.close(lock_fd)
        finally:
            os.close(state_fd)
    except (OSError,ValueError,RuntimeError):
        return outcome("state_untrusted")


# This adapter inventories the journal in a 0750 fixture separately from the
# migration gate; it never represents a complete host/approval observation.
LEGACY_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
LEGACY_SHA = re.compile(r"[0-9a-f]{40}")
JOURNAL_DIRS = {"enrollments", "artifacts", "snapshots"}
ATOMIC_PREFIXES = (".receipt-", ".enrollment-", ".snapshot-")
LEGACY_PLAN_FIELDS = {"operationId", "sourceCommitSha", "expectedCurrentSha",
                      "artifactSha256", "expiresAtUnixSeconds"}
LEGACY_IN_FLIGHT = {"reserved", "pausing", "paused", "snapshot_verified", "installing"}


def legacy_json(fd, name, info, mode):
    if stat.S_IMODE(info.st_mode)!=mode or not 0<info.st_size<=4096:
        raise ValueError("invalid journal metadata")
    file_fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
    with os.fdopen(file_fd,"rb") as stream:
        if os.fstat(stream.fileno())!=info:
            raise ValueError("changed journal entry")
        raw=stream.read(4097)
        if len(raw)!=info.st_size or stamp(os.fstat(stream.fileno()))!=stamp(info):
            raise ValueError("changed journal length or stamp")
    plan=json.loads(raw,object_pairs_hook=unique_fields)
    if (type(plan) is not dict or not LEGACY_PLAN_FIELDS<=set(plan)
        or plan["operationId"]!=name[:-5] or type(plan["expiresAtUnixSeconds"]) is not int
        or plan["expiresAtUnixSeconds"]<=0 or type(plan.get("pauseChannel",False)) is not bool
        or not all(type(plan[k]) is str and LEGACY_SHA.fullmatch(plan[k])
                   for k in ("sourceCommitSha","expectedCurrentSha"))
        or plan["sourceCommitSha"]==plan["expectedCurrentSha"]
        or type(plan["artifactSha256"]) is not str or not HEX64.fullmatch(plan["artifactSha256"])):
        raise ValueError("invalid journal plan")
    return plan,hashlib.sha256(raw).digest()


def legacy_inventory_snapshot(root_fd, uid, now):
    counts=dict.fromkeys(("settled_receipts","prepared_receipts","uncertain_receipts",
                          "live_reservations","temporary_entries"),0)
    entries={}
    transitions={}
    visited=0

    def scan(fd, area):
        nonlocal visited
        with os.scandir(fd) as members:
            for item in members:
                visited+=1
                if visited>MAX_ENTRIES:
                    raise ValueError("journal limit")
                name=item.name
                meta=os.stat(name,dir_fd=fd,follow_symlinks=False)
                if meta.st_uid!=uid or meta.st_mode&0o022:
                    raise ValueError("untrusted journal metadata")
                key=(area,name)
                entries[key]=stamp(meta)
                if area=="" and name in JOURNAL_DIRS:
                    child=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
                    try:
                        if stamp(os.fstat(child))!=stamp(meta):
                            raise ValueError("journal directory changed")
                        scan(child,name)
                    finally:
                        os.close(child)
                    continue
                if not stat.S_ISREG(meta.st_mode) or meta.st_nlink!=1:
                    raise ValueError("unexpected journal entry")
                if name.startswith(ATOMIC_PREFIXES):
                    counts["temporary_entries"]+=1
                elif area=="" and name=="maintenance.lock":
                    continue
                elif area in ("","enrollments") and name.endswith(".json") and LEGACY_ID.fullmatch(name[:-5]):
                    plan,digest=legacy_json(fd,name,meta,0o600 if area else 0o640)
                    entries[key]=(stamp(meta),digest)
                    if area:
                        if not set(plan)<=LEGACY_PLAN_FIELDS|{"pauseChannel"}:
                            raise ValueError("unexpected reservation field")
                        counts["live_reservations"]+=plan["expiresAtUnixSeconds"]>now
                        continue
                    status,phase,plan_digest=plan.get("status"),plan.get("phase"),plan.get("planSha256")
                    snapshot=plan.get("snapshotSha256")
                    if (not all(type(v) is str for v in (status,phase,plan_digest))
                        or not HEX64.fullmatch(plan_digest) or
                        (phase in ("snapshot_verified","installing","prepared")
                         and (type(snapshot) is not str or not HEX64.fullmatch(snapshot)))):
                        raise ValueError("invalid receipt")
                    if (status,phase) in SETTLED:
                        counts["settled_receipts"]+=1
                    elif (status,phase)==("succeeded","prepared"):
                        counts["prepared_receipts"]+=1
                        pair=(plan["expectedCurrentSha"],plan["sourceCommitSha"])
                        transitions[pair]=transitions.get(pair,0)+1
                    elif status in ("running","outcome_unknown") and phase in LEGACY_IN_FLIGHT:
                        counts["uncertain_receipts"]+=1
                    else:
                        raise ValueError("unknown journal status")
                elif area=="snapshots" and name.endswith(".sqlite") and LEGACY_ID.fullmatch(name[:-7]):
                    continue
                elif area=="artifacts" and name.endswith(".tar.gz") and LEGACY_SHA.fullmatch(name[:-7]):
                    continue
                else:
                    raise ValueError("unknown journal layout")

    scan(root_fd,"")
    return entries,counts,transitions


def inspect_legacy_inventory(state, expected_gid, observe, *, clock, include_prepared_transitions=False):
    """Bounded in-journal report only. No external approval or dispatch verification."""
    uid=os.geteuid()
    try:
        if (type(include_prepared_transitions) is not bool or type(expected_gid) is not int or expected_gid<0 or not isinstance(state,Path)
            or not state.is_absolute() or state.resolve(strict=True)!=state):
            return outcome("state_untrusted")
        fd=os.open(state,os.O_RDONLY|os.O_NOFOLLOW|os.O_DIRECTORY)
        try:
            meta=os.fstat(fd)
            if (meta.st_uid!=uid or meta.st_gid!=expected_gid or stat.S_IMODE(meta.st_mode)!=0o750):
                return outcome("state_untrusted")
            lock_fd=os.open("maintenance.lock",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
            try:
                lock=os.fstat(lock_fd)
                if (not stat.S_ISREG(lock.st_mode) or lock.st_uid!=uid or lock.st_nlink!=1
                    or stat.S_IMODE(lock.st_mode)!=0o600):
                    return outcome("state_untrusted")
                try:
                    fcntl.flock(lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
                except BlockingIOError:
                    return outcome("maintenance_busy")
                before=observation(observe)
                start=clock()
                if type(start) is not int or start<=0:
                    return outcome("clock_untrusted")
                first,counts,transitions=legacy_inventory_snapshot(fd,uid,start)
                after=observation(observe)
                finish=clock()
                if type(finish) is not int or finish<start:
                    return outcome("clock_untrusted")
                second,after_counts,after_transitions=legacy_inventory_snapshot(fd,uid,finish)
                if (first!=second or counts!=after_counts or transitions!=after_transitions or before!=after
                    or stamp(meta)!=stamp(state.lstat()) or
                    stamp(lock)!=stamp(os.stat("maintenance.lock",dir_fd=fd,follow_symlinks=False))):
                    return outcome("snapshot_changed")
                counts.update(active_jobs=after["active_count"],queued_jobs=after["queued_count"])
                report={"status":"report_only","activation_enabled":False,"counts":counts}
                if include_prepared_transitions:
                    # Report source commits only; never receipt IDs, plan digests or artifacts.
                    report["prepared_transitions"]=[
                        {"from_source_commit":old,"to_source_commit":new,"count":n}
                        for (old,new),n in sorted(transitions.items())
                    ]
                return report
            finally:
                os.close(lock_fd)
        finally:
            os.close(fd)
    except (OSError,ValueError,RuntimeError,TypeError,OverflowError):
        return outcome("state_untrusted")
