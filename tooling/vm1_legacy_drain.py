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
