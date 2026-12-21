"""Draft, read-only legacy VM1 inventory entry point; no release authority."""
import grp
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import socket
import stat
import subprocess
import sys
import time

HOST = "mcp-access-stack"
STATE = Path("/var/lib/mcp-v3-oracle-runtime-maintenance")
CONFIG = Path("/etc/mcp-access-stack/remote-host-admin/oracle-runtime-maintenance.json")
INSTALLED_PARENT = Path("/usr/local/libexec/mcp-vm1-admin-inventory")
COLLECTOR_PIN = "45749d76c059d3aa15129bf6452a4d3ed1358a45216c22446f42f093cdf86a6a"
PREFIX = r"mcp-v3-oracle-(?:runtime-maintenance|admin-issuer)@"
UNIT = re.compile(PREFIX+r"[a-f0-9]{64}\.service")
PATTERNS = ("mcp-v3-oracle-runtime-maintenance@*.service","mcp-v3-oracle-admin-issuer@*.service")
SAFE_ENV = {"PATH":"/usr/bin:/bin","LANG":"C","LC_ALL":"C","SYSTEMD_COLORS":"0","SYSTEMD_URLIFY":"0"}
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
HEX40 = re.compile(r"[a-f0-9]{40}")
HEX64 = re.compile(r"[a-f0-9]{64}")
APPROVAL_FIELDS = {"operationId","artifactSha256","expectedCurrentSha","sourceCommitSha","expiresAtUnixSeconds"}


def blocked(reason):
    return {"status":"blocked","reason":reason,"activation_enabled":False}


def bounded_command(argv, *, limit=65536, timeout=2):
    """Fixed deadline and output budget, with no temporary file or shell."""
    end=time.monotonic()+timeout
    data=bytearray()
    with subprocess.Popen(argv,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL,env=SAFE_ENV,cwd="/") as child:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout,selectors.EVENT_READ)
                while True:
                    left=end-time.monotonic()
                    if left<=0 or not selector.select(left):
                        raise TimeoutError("systemd read timeout")
                    part=os.read(child.stdout.fileno(),min(4096,limit+1-len(data)))
                    if not part:
                        break
                    data.extend(part)
                    if len(data)>limit:
                        raise ValueError("systemd output limit")
            if child.wait(timeout=max(0,end-time.monotonic()))!=0:
                raise ValueError("systemd query failed")
            return data.decode("ascii")
        finally:
            if child.poll() is None:
                child.kill()


def rows(value):
    if not isinstance(value,str) or (value and not value.endswith("\n")):
        raise ValueError("incomplete systemd response")
    for line in value.splitlines():
        yield line.split()


def count_systemd(jobs, units):
    queued_ids=set()
    active=set()
    all_units=set()
    for row in rows(jobs):
        if (len(row)!=4 or not row[0].isascii() or not row[0].isdecimal()
            or not UNIT.fullmatch(row[1]) or row[3] not in ("waiting","running")
            or row[0] in queued_ids):
            raise ValueError("unrecognized job")
        queued_ids.add(row[0])
    for row in rows(units):
        if len(row)<4 or not UNIT.fullmatch(row[0]) or row[0] in all_units or row[1]!="loaded":
            raise ValueError("unrecognized maintenance unit")
        all_units.add(row[0])
        if row[2] in ("active","activating","deactivating","reloading","refreshing","maintenance"):
            active.add(row[0])
        elif row[2] not in ("inactive","failed"):
            raise ValueError("unrecognized unit state")
    return len(active),len(queued_ids)


def pairs(fields):
    dst={}
    for k,v in fields:
        if k in dst:
            raise ValueError("duplicate approval field")
        dst[k]=v
    return dst


def approval_category(raw, now):
    if type(now) is not int or now<=0:
        raise ValueError("invalid approval clock")
    if raw is None:
        return "absent"
    if not isinstance(raw,bytes) or not 0<len(raw)<=4096:
        raise ValueError("approval size")
    p=json.loads(raw,object_pairs_hook=pairs)
    def matches(pattern, field):
        return type(p.get(field)) is str and pattern.fullmatch(p[field])
    if (type(p) is not dict or not APPROVAL_FIELDS<=set(p)<=APPROVAL_FIELDS|{"pauseChannel"}
        or type(p.get("pauseChannel",False)) is not bool or not matches(UUID,"operationId")
        or not matches(HEX64,"artifactSha256") or not matches(HEX40,"sourceCommitSha")
        or not matches(HEX40,"expectedCurrentSha") or p["sourceCommitSha"]==p["expectedCurrentSha"]
        or type(p["expiresAtUnixSeconds"]) is not int or p["expiresAtUnixSeconds"]<=0):
        raise ValueError("invalid approval")
    return "unexpired" if now<p["expiresAtUnixSeconds"] else "expired"


def collect(state, gid, command, boot_id, approval_bytes, clock, *, inspect=None, include_prepared_transitions=False):
    """Collect simultaneous evidence while legacy lock is held by the adapter."""
    if inspect is None:
        from vm1_legacy_drain import inspect_legacy_inventory
        inspect=inspect_legacy_inventory
    categories=[]
    def observe():
        boot=boot_id()
        if type(boot) is not str or not UUID.fullmatch(boot):
            raise ValueError("invalid boot identity")
        a=approval_bytes()
        category=approval_category(a,clock())
        categories.append(category)
        jobs=command(("list-jobs",*PATTERNS))
        units=command(("list-units","--all","--type=service",*PATTERNS))
        active,queued=count_systemd(jobs,units)
        evidence=(category,hashlib.sha256(a if a is not None else b"").hexdigest(),
                  sorted(rows(jobs)),sorted(rows(units)))
        digest=hashlib.sha256(json.dumps(evidence,separators=(",",":")).encode()).hexdigest()
        return {"inventory_complete":True,"scheduling_closed":False,"active_count":active,
                "queued_count":queued,"anchor":(boot.replace("-",""),digest)}
    try:
        report=inspect(state,gid,observe,clock=clock,
                       include_prepared_transitions=include_prepared_transitions)
        if report.get("status")!="report_only":
            return report
        if len(categories)!=2 or categories[0]!=categories[1]:
            return blocked("approval_changed")
        return {**report,"dispatch_closed":False,"approval_file":categories[0]}
    except (OSError,ValueError,TimeoutError,subprocess.TimeoutExpired):
        return blocked("observation_unavailable")


def trusted_read(path, *, permissions, size, optional=False):
    """No symlinks or writable ancestors; optional pertains to the final name only."""
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
    directory=os.open("/",flags)
    try:
        for component in path.parts[1:-1]:
            new=os.open(component,flags,dir_fd=directory)
            os.close(directory)
            directory=new
            info=os.fstat(directory)
            if info.st_uid!=0 or info.st_mode&0o022:
                raise ValueError("untrusted ancestor")
        try:
            fd=os.open(path.name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=directory)
        except FileNotFoundError:
            if optional:
                return None
            raise
        with os.fdopen(fd,"rb") as stream:
            info=os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_nlink!=1
                or stat.S_IMODE(info.st_mode) not in permissions or not 0<info.st_size<=size):
                raise ValueError("untrusted input")
            raw=stream.read(size+1)
            after=os.stat(path.name,dir_fd=directory,follow_symlinks=False)
            fingerprint=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_ctime_ns,s.st_mode,s.st_uid,s.st_gid,s.st_nlink)
            if fingerprint(info)!=fingerprint(after) or len(raw)!=info.st_size:
                raise ValueError("input changed")
            return raw
    finally:
        os.close(directory)


def boot_identity():
    with open("/proc/sys/kernel/random/boot_id","rb") as stream:
        raw=stream.read(38)
    if len(raw)!=37 or not raw.endswith(b"\n"):
        raise ValueError("boot identity unavailable")
    return raw[:-1].decode("ascii")


def systemd_query(args):
    if args not in (("list-jobs",*PATTERNS),("list-units","--all","--type=service",*PATTERNS)):
        raise ValueError("unapproved systemd query")
    return bounded_command(("/usr/bin/systemctl","--no-pager","--no-legend","--plain","--full",*args))


def runtime_report(*, include_prepared_transitions):
    # External approval and hash verification of this entry point is mandatory.
    try:
        if Path(__file__)!=INSTALLED_PARENT/"vm1_admin_inventory_report.py":
            return blocked("untrusted_entrypoint_location")
        trusted_read(Path(__file__),permissions={0o644,0o755},size=32768)
        raw=trusted_read(INSTALLED_PARENT/"vm1_legacy_drain.py",permissions={0o644},size=32768)
        if hashlib.sha256(raw).hexdigest()!=COLLECTOR_PIN:
            return blocked("untrusted_collector")
        scope={"__name__":"reviewed_legacy_inventory"}
        exec(compile(raw,"vm1_legacy_drain.py","exec"),scope)
        return collect(STATE,grp.getgrnam("mcp-v3-host-admin").gr_gid,systemd_query,boot_identity,
                       lambda:trusted_read(CONFIG,permissions={0o644},size=4096,optional=True),
                       lambda:int(time.time()),inspect=scope["inspect_legacy_inventory"],
                       include_prepared_transitions=include_prepared_transitions)
    except (OSError,ValueError,KeyError):
        return blocked("observation_unavailable")


def main(args):
    if args not in ([],["--prepared-transitions"]) or os.geteuid()!=0 or socket.gethostname()!=HOST:
        return blocked("wrong_host_or_arguments")
    return runtime_report(include_prepared_transitions=bool(args))


if __name__=="__main__":
    report=main(sys.argv[1:])
    print(json.dumps(report,separators=(",",":")))
    sys.exit(0 if report["status"]=="report_only" else 1)
