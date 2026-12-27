"""Read-only v5 admission and offline writer exclusion. Never restore a ledger."""
from concurrent.futures import Future
from contextlib import closing
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import sqlite3
import stat
import sys
import threading

from maintenance_with_sealed_slot import DIGEST, PRIVATE_LEDGER, REPOSITORY, SHA, UUID, assert_settled, matches
from maintenance_with_sealed_slot import offline_ledger_stamp, verified_snapshot
import vm1_exclusion
from vm1_authority import compact, digest, require

# Same ordered DDL and migration SQL as SqliteReleaseLedger.verifyV5.
DDL = "ae335bc134c99fc64ca3618dd5daf56ee7bcf49413a3ff197a6313ecba442c68"
# Both readers register beta80-sequence.v1 in the ReleaseOrchestrator constructor.
# A missing entry would cause a write on the first start after the snapshot.
BLUEPRINT_SHA256 = "ac7ca1476cfcfcd664738f05e70d03c553abc79b52577f5a5cda416220a2d326"
BLUEPRINT_BYTES = 4245
CHECKSUMS = (
    "ce6c3ef8bf8182bcfe7d9b06e5f1a9d0e240f3cf9d89ef155fd00930763f187e",
    "57ffc469c1647aee925bcca968d8567ad414dc03490689f47909d5aedb3e232a",
    "6bbbca7ea6e20da6364b42108059e16bbbc75498144bc5049d794ba5fd32d7df",
    "9f4442f99545d72f96c1922a53c75020042e6954a1a39548be415b03ee98291c",
    "d5a4ed1976d4b1518bedd874ad0a9060d28ca386f30ab57a28288ebd3556cfcb",
)

# In the current reader the only closed private Worker reservation is a
# confirmed no-effect pair. A terminal status alone cannot prove that pair.
WORKER = "uc-worker-reservation"
WORKER_SCOPE = compact([WORKER, REPOSITORY]).decode()
WORKER_BLUEPRINT = "2fd71dba7e071269375e59a88d8015c8009ab9a9bf60431d352354b201e97872"


def _worker_pair(db, run, receipt, source, created, updated):
    # Match ReleaseOrchestrator.workerOrigin in the same read transaction.
    # Count both streams separately. A join alone can hide a missing audit.
    history = db.execute(
        "SELECT e.seq, e.event_type, e.payload_json, a.actor_id, e.occurred_at "
        "FROM run_events e JOIN audit_log a ON e.run_id=a.run_id AND e.seq=a.event_seq "
        "AND e.event_type=a.action AND e.payload_json=a.details_json AND e.occurred_at=a.occurred_at "
        "WHERE e.run_id=? AND typeof(e.payload_json)='text' AND length(CAST(e.payload_json AS BLOB))<=1024 "
        "AND (SELECT count(*) FROM run_events WHERE run_id=e.run_id)=2 "
        "AND (SELECT count(*) FROM audit_log WHERE run_id=e.run_id)=2 "
        "AND NOT EXISTS(SELECT 1 FROM run_steps WHERE run_id=e.run_id) "
        "AND NOT EXISTS(SELECT 1 FROM run_health_gates WHERE run_id=e.run_id) ORDER BY e.seq", (run,)).fetchall()
    require(len(history) == 2)
    first, last = history
    owner = first[3]
    require(isinstance(owner, str) and owner.startswith("usr_") and matches(UUID, owner[4:])
            and first[:2] == (1, "worker.reserved") and last[:2] == (2, "worker.confirmed_no_effect")
            and first[4] == created and last[3:] == (owner, updated))
    try:
        start, end = json.loads(first[2]), json.loads(last[2])
    except (ValueError, RecursionError):
        raise ValueError("invalid Worker history") from None
    require(isinstance(start, dict) and isinstance(end, dict))
    start_id, close_id = start.get("decisionId"), end.get("decisionId")
    job = start.get("workflowRun")
    ids = (run, start_id, close_id)
    require(matches(UUID, start_id) and matches(UUID, close_id) and len(set(ids)) == 3
            and type(job) is int and 0 < job < 2**53
            and matches(DIGEST, end.get("digest")) and matches(DIGEST, end.get("evidence")))
    # Canonical bytes also reject duplicate keys, additional fields and alternate encodings.
    require(first[2].encode() == compact(dict(decisionId=start_id, digest=receipt, sourceSha=source, workflowRun=job))
            and last[2].encode() == compact(dict(decisionId=close_id, digest=end["digest"],
                                               evidence=end["evidence"], receipt=receipt)))
    return ids, job


def _closed_workers(db):
    rows = db.execute(
        "SELECT r.run_id, r.source_commit_sha, r.create_request_sha256, r.created_at, r.updated_at, "
        "r.blueprint_id, r.blueprint_version, r.blueprint_sha256, r.status, r.last_seq, "
        "r.create_idempotency_key, r.target_release, s.scope_json "
        "FROM release_runs r LEFT JOIN release_run_scopes s ON s.run_id=r.run_id "
        "WHERE r.blueprint_id=? OR s.scope_json=? OR r.create_idempotency_key='uc-worker/'||r.run_id",
        (WORKER, WORKER_SCOPE))
    decisions, workflows = set(), set()
    for row in rows:
        run, source, receipt, created, updated = row[:5]
        require(matches(UUID, run) and matches(SHA, source) and matches(DIGEST, receipt)
                and row[5:] == (WORKER, 1, WORKER_BLUEPRINT, "failed", 2, "uc-worker/"+run,
                                "uc-"+receipt, WORKER_SCOPE))
        if not workflows:
            definition = db.execute(
                "SELECT CAST(definition_json AS BLOB) FROM workflow_blueprints "
                "WHERE blueprint_id=? AND version=1 AND sha256=? AND typeof(definition_json)='text' "
                "AND length(CAST(definition_json AS BLOB))=215", (WORKER, WORKER_BLUEPRINT)).fetchone()
            require(definition is not None and digest(definition[0]) == WORKER_BLUEPRINT)
        # The writer never permits another decision to spend the same
        # workflow run or reuse an operation/decision ID in this namespace.
        ids, job = _worker_pair(db, run, receipt, source, created, updated)
        require(decisions.isdisjoint(ids) and job not in workflows)
        decisions.update(ids)
        workflows.add(job)


def verify_schema(db):
    db.execute("PRAGMA trusted_schema=OFF")
    ddl = db.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema "
                     "WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
    rows = [dict(zip(("type", "name", "tbl_name", "sql"), row)) for row in ddl]
    require(digest(compact(rows)) == DDL)
    require(db.execute("SELECT version,checksum FROM schema_migrations ORDER BY version").fetchall()
            == list(enumerate(CHECKSUMS, 1)))
    require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            and db.execute("PRAGMA foreign_key_check").fetchone() is None)
    blueprint = db.execute(
        "SELECT CAST(definition_json AS BLOB) FROM workflow_blueprints "
        "WHERE blueprint_id=? AND version=? AND sha256=? AND typeof(definition_json)='text' "
        "AND length(CAST(definition_json AS BLOB))=?",
        ("mcp-v3-public-release", 1, BLUEPRINT_SHA256, BLUEPRINT_BYTES)).fetchone()
    require(blueprint is not None and digest(blueprint[0]) == BLUEPRINT_SHA256)
    assert_settled(db)
    for query in (
        "SELECT 1 FROM release_runs WHERE status='planned'",
        "SELECT 1 FROM run_steps WHERE status IN ('in_progress','outcome_unknown')",
        "SELECT 1 FROM run_health_gates WHERE status='outcome_unknown'",
        "SELECT 1 FROM mutation_receipts WHERE state != 'completed'",
    ):
        require(db.execute(query + " LIMIT 1").fetchone() is None)
    _closed_workers(db)


def online_files(path):
    # Even mode=ro can create missing WAL/SHM files. The trusted observer
    # must keep the live writer stable throughout this read transaction.
    require(path.is_absolute() and path.resolve(strict=True) == path)
    rows = []
    for suffix in ("", "-wal", "-shm"):
        try:
            info = path.with_name(path.name + suffix).lstat()
        except FileNotFoundError as error:
            raise ValueError("active WAL required") from error
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o600
                and (not rows or (info.st_uid, info.st_gid) == rows[0][2:]))
        rows.append((info.st_dev, info.st_ino, info.st_uid, info.st_gid))
    require(len(set(rows)) == 3)
    return rows


class _ArgCmp(ctypes.Structure):
    # struct scmp_arg_cmp from the system libseccomp.
    _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_int),
                ("mask", ctypes.c_uint64), ("value", ctypes.c_uint64)]


def _limit_sqlite():
    """Constrain only this short-lived thread. Never change the service or parent."""
    require(threading.current_thread() is not threading.main_thread()
            and os.uname().machine == "x86_64" and ctypes.sizeof(ctypes.c_long) == 8)
    lib = ctypes.CDLL("/usr/lib/x86_64-linux-gnu/libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_release.restype = None
    allow, denied, masked_eq, sync_threads = 0x7fff0000, 0x00050000 | errno.EACCES, 7, 4
    ctx = ctypes.c_void_p(lib.seccomp_init(allow))
    require(bool(ctx))

    def deny(name, comparison=None):
        number = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
        require(number >= 0)
        count, arg = (0, None) if comparison is None else (1, ctypes.byref(comparison))
        require(lib.seccomp_rule_add_array(ctx, denied, number, count, arg) == 0)

    try:
        # SQLite can try writable opens and fchown even for mode=ro in WAL
        # mode. A successful no-op ownership change still changes ctime.
        # These constraints supplement query_only for the trusted SQLite VFS.
        for name, index in (("open", 1), ("openat", 2)):
            for bit in (os.O_WRONLY, os.O_RDWR, os.O_CREAT, os.O_TRUNC, os.O_TMPFILE & ~os.O_DIRECTORY):
                deny(name, _ArgCmp(index, masked_eq, bit, bit))
        for name in ("creat openat2 truncate ftruncate fallocate unlink unlinkat rename renameat renameat2 "
                     "link linkat symlink symlinkat mkdir mkdirat rmdir chown fchown lchown fchownat "
                     "chmod fchmod fchmodat utime utimes utimensat futimesat setxattr fsetxattr lsetxattr "
                     "removexattr fremovexattr lremovexattr").split():
            deny(name)
        # No thread synchronization. libseccomp sets no_new_privs on this thread only.
        require(lib.seccomp_attr_set(ctx, sync_threads, 0) == 0 and lib.seccomp_load(ctx) == 0)
    finally:
        lib.seccomp_release(ctx)


def _read_live(path, before, latest):
    recent = []
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA temp_store=MEMORY")
        db.execute("PRAGMA trusted_schema=OFF")
        require(db.execute("PRAGMA query_only").fetchone() == (1,))
        db.execute("BEGIN")
        require(online_files(path) == before and db.execute("PRAGMA journal_mode").fetchone() == ("wal",))
        verify_schema(db)
        if latest:
            # Same unscoped, public order as ReleaseOrchestrator.listRuns(1).
            # No payloads, operation IDs or idempotency keys are selected.
            db.row_factory = sqlite3.Row
            recent = [dict(r) for r in db.execute(
                "SELECT r.run_id AS runId, r.blueprint_id AS blueprintId, r.blueprint_version AS blueprintVersion,"
                " r.blueprint_sha256 AS blueprintSha256, r.target_release AS targetRelease,"
                " r.source_commit_sha AS sourceCommitSha, r.status, r.created_at AS createdAt,"
                " r.updated_at AS updatedAt, r.last_seq AS lastSeq FROM release_runs r"
                " LEFT JOIN release_run_scopes s ON s.run_id=r.run_id WHERE s.scope_json IS NULL"
                " ORDER BY r.created_at DESC, r.run_id DESC LIMIT 2")]
        require(db.total_changes == 0)
    return recent


def _live_stamp(path, files):
    stamps = []
    for suffix, expected in zip(("", "-wal", "-shm"), files, strict=True):
        info = path.with_name(path.name + suffix).lstat()
        require((info.st_dev, info.st_ino, info.st_uid, info.st_gid) == expected)
        stamps.append((info.st_size, info.st_mtime_ns, info.st_ctime_ns))
    return stamps


def _online(path, *, latest=False, stopping=None):
    before = online_files(path)
    initial = _live_stamp(path, before)

    def occupant():
        if stopping is not None:
            return vm1_exclusion.active_reader(before, stopping=stopping)
        return vm1_exclusion.active_reader(before)

    reader = occupant() if path == PRIVATE_LEDGER else None
    outcome = Future()

    def query():
        try:
            _limit_sqlite()
            outcome.set_result(_read_live(path, before, latest))
        except BaseException:
            outcome.set_exception(ValueError("live ledger inspection unavailable"))

    # Never reuse a filtered thread for a later host operation.
    worker = threading.Thread(target=query)
    worker.start()
    worker.join()
    require(outcome.done() and online_files(path) == before)
    recent = outcome.result()
    if path == PRIVATE_LEDGER:
        require(occupant() == reader)
    require(_live_stamp(path, before) == initial)
    return reader, recent


def preflight_ledger(path, *, stopping=None):
    _online(path, stopping=stopping)


def latest_public():
    return _online(PRIVATE_LEDGER, latest=True)


def check_v5(path):
    # Only use immutable mode for stopped, fenced sources or private snapshots.
    before = offline_ledger_stamp(path)
    require(stat.S_IMODE(path.lstat().st_mode) == 0o600)
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        verify_schema(db)
    require(offline_ledger_stamp(path) == before)


class _Lock(ctypes.Structure):
    # Linux LP64 struct flock. Cover SQLite PENDING, RESERVED and SHARED bytes.
    _fields_ = [("type", ctypes.c_short), ("whence", ctypes.c_short),
                ("start", ctypes.c_long), ("length", ctypes.c_long), ("pid", ctypes.c_int)]


class OfflineLedger:
    """An open-file-description lock survives closing other snapshot/read FDs."""
    def __init__(self, path):
        self.path = path
        self.fd = None

    def acquire(self):
        require(self.fd is None and sys.platform == "linux" and os.uname().machine in ("x86_64", "aarch64")
                and ctypes.sizeof(ctypes.c_long) == 8)
        self.stamp = offline_ledger_stamp(self.path)
        self.fd = os.open(self.path, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            lock = _Lock(fcntl.F_WRLCK, os.SEEK_SET, 0x40000000, 512, 0)
            # Linux asm-generic/fcntl.h. Some CPython builds omit the symbolic constant.
            fcntl.fcntl(self.fd, getattr(fcntl, "F_OFD_SETLK", 37), bytes(lock))
            self.guard()
            check_v5(self.path)
            self.digest = self.hash()
            self.guard()
        except BaseException:
            self.close()
            raise

    def hash(self):
        self.guard()
        with self.path.open("rb") as stream:
            result = hashlib.file_digest(stream, "sha256").hexdigest()
        self.guard()
        return result

    def guard(self):
        require(self.fd is not None)
        info = os.fstat(self.fd)
        require((info.st_dev, info.st_ino) == self.stamp[:2] and offline_ledger_stamp(self.path) == self.stamp)
        if self.path == PRIVATE_LEDGER:
            vm1_exclusion.exclusive([self.stamp], locked=self.fd)
            require(offline_ledger_stamp(self.path) == self.stamp)

    def snapshot(self, destination):
        self.guard()
        result = verified_snapshot(self.path, destination, offline=True)
        check_v5(destination)
        require(self.hash() == self.digest)
        return result

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None
