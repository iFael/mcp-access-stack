#!/usr/bin/env python3
"""Privileged bootstrap for an independently attested, inactive VM2 release.

Provision the host, tools, policies, and dedicated UID independently first.
This entrypoint never creates users, keys, services, locks for browser use, or
a runtime connection. Only the existing OFF probe may run from a release.
"""
import contextlib
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = Path("/opt/mcp-vm2-browser-only")
NODE = Path("/usr/bin/node")
VERIFIER = ROOT / "bootstrap/browser-only-vm2-off-artifact.mjs"
HOST_POLICY = Path("/etc/mcp-vm2/off-install-policy.v1.json")
ARTIFACT_POLICY = Path("/etc/mcp-vm2/off-artifact-verifier/policy.v1.json")
SLOT_POLICY = Path("/etc/mcp-vm2/snap-browser.json")
MAINTENANCE_UID = 0
MAINTENANCE_LOCK = "maintenance.lock"
UNIT_MASK = Path("/etc/systemd/system/mcp-vm2-browser-only.service")
MANIFEST = "mcp-vm2-browser-only-off.manifest.json"
BUNDLE = "mcp-vm2-browser-only-off.manifest.bundle.json"
INVENTORY = "browser-only-worker-fixture-manifest.json"
RECORD = ".vm2-off-install-record.json"
ENTRY = "services/mcp-gateway/dist/browser-only-vm2-cli.js"
REQUIRED = {ENTRY, "deploy/linux/mcp-vm2-snap-supervisor-preflight.py",
            "services/browser-worker/dist/server.js", "deploy/linux/browser-only-native-group/manifest.json",
            "deploy/linux/mcp-vm2-snap-runtime-supervisor.py",
            "deploy/linux/browser-only-native-group/default-deny.json"}
MAX_COMPRESSED = 128 * 1024 * 1024
MAX_EXPANDED = 512 * 1024 * 1024
MAX_FILE = 64 * 1024 * 1024
MAX_ENTRIES = 20_000
CHUNK = 64 * 1024
SAFE = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/"}
NOFOLLOW = os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
VERSION = re.compile(r"release-[0-9a-f]{40}-[0-9a-f]{64}")


class Refused(Exception):
    pass


def ensure(condition, code):
    if not condition:
        raise Refused(code)


def scalar(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def parse_json(data):
    def pairs(entries):
        value = dict(entries)
        ensure(len(value) == len(entries), "VM2_OFF_JSON_DUPLICATE")
        return value
    result = json.loads(data, object_pairs_hook=pairs)
    ensure(isinstance(result, dict), "VM2_OFF_JSON_INVALID")
    return result


def fixed_file(path, directory_fd=None):
    return os.fdopen(os.open(path, os.O_RDONLY | NOFOLLOW, dir_fd=directory_fd), "rb")


def stable_info(source, limit):
    info = os.fstat(source.fileno())
    ensure(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= limit, "VM2_OFF_FILE_INVALID")
    return (info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns)


def copy_hash(source, maximum, dest=None):
    before = stable_info(source, maximum)
    length = 0
    digest = hashlib.sha256()
    while data := source.read(CHUNK):
        length += len(data)
        ensure(length <= maximum, "VM2_OFF_COPY_LIMIT")
        digest.update(data)
        if dest is not None:
            dest.write(data)
    ensure(stable_info(source, maximum) == before and length == before[2], "VM2_OFF_BYTES_CHANGED")
    return length, digest.hexdigest()


def protect_path(path, file=False):
    for parent in (*reversed(path.parents), path):
        meta = parent.lstat()
        ensure(meta.st_uid == 0 and not meta.st_mode & 0o022, "VM2_OFF_TRUST_PATH")
        if parent == path and file:
            ensure(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, "VM2_OFF_TRUST_PATH")
        else:
            ensure(stat.S_ISDIR(meta.st_mode), "VM2_OFF_TRUST_PATH")
    return meta


def read_policy(path):
    protect_path(path, file=True)
    with fixed_file(path) as source:
        stable_info(source, 4096)
        data = source.read(4097)
        ensure(len(data) <= 4096, "VM2_OFF_POLICY_SIZE")
        return parse_json(data)


def flush_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextlib.contextmanager
def input_directory(location):
    path = Path(location)
    ensure(path.is_absolute() and str(path) == location and ".." not in path.parts and path != Path("/"),
           "VM2_OFF_INPUT_PATH")
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW)
    try:
        for name in path.parts[1:]:
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def quarantine_input(location, quarantine, archive_name):
    allowed = {MANIFEST: 4096, BUNDLE: 256 * 1024, archive_name: MAX_COMPRESSED}
    with input_directory(location) as fd:
        ensure(set(os.listdir(fd)) == set(allowed), "VM2_OFF_INPUT_FILES")
        for name, limit in allowed.items():
            with fixed_file(name, fd) as src, (quarantine / name).open("xb") as dest:
                os.fchmod(dest.fileno(), 0o400)
                copy_hash(src, limit, dest)
                dest.flush()
                os.fsync(dest.fileno())
    flush_directory(quarantine)


def names(raw):
    if raw.startswith("./"):
        raw = raw[2:]
    ensure(bool(raw) and not raw.startswith("/") and "\\" not in raw and not any(ord(c) < 32 or ord(c) == 127 for c in raw),
           "VM2_OFF_MEMBER_PATH")
    parts = raw.split("/")
    ensure(len(parts) <= 36 and len(raw.encode("utf-8")) <= 1024 and
           all(part not in ("", ".", "..") and len(part.encode("utf-8")) <= 255 for part in parts), "VM2_OFF_MEMBER_PATH")
    return parts


def pax_values(data):
    # The producer emits POSIX PAX for long paths only; timestamps are
    # normalized. Accept no extended ownership, mode, size, or link semantics.
    fields = {}
    while data:
        length, sep, _ = data.partition(b" ")
        ensure(sep == b" " and 1 <= len(length) <= 5 and length.isdigit() and not length.startswith(b"0"),
               "VM2_OFF_MEMBER_METADATA")
        n = int(length)
        ensure(len(length) + 3 < n <= len(data) and data[n - 1:n] == b"\n", "VM2_OFF_MEMBER_METADATA")
        key, sep, value = data[len(length) + 1:n - 1].partition(b"=")
        ensure(sep == b"=" and key in (b"path", b"mtime") and key not in fields and value and
               b"\0" not in value and b"\n" not in value, "VM2_OFF_MEMBER_METADATA")
        fields[key] = value.decode("utf-8", errors="strict")
        data = data[n:]
    ensure(fields and fields.get(b"mtime", "0") == "0", "VM2_OFF_MEMBER_METADATA")
    return fields


def inspect_tar(unpacked):
    # Only the documented one-block decoder is used, never the recursive
    # extension interpreter or Python-version-specific tarfile hooks.
    # Validate every header before creating even the first member on disk.
    unpacked.seek(0, os.SEEK_END)
    total = unpacked.tell()
    unpacked.seek(0)
    seen = {}
    entries = []
    pax = None
    zero = bytes(512)
    while True:
        header_at = unpacked.tell()
        block = unpacked.read(512)
        ensure(len(block) == 512, "VM2_OFF_TAR_END")
        if block == zero:
            ensure(pax is None and total - header_at >= 1024 and (total - header_at) % 512 == 0,
                   "VM2_OFF_TAR_END")
            while post := unpacked.read(CHUNK):
                ensure(not any(post), "VM2_OFF_TRAILING_ARCHIVE")
            break
        ensure(block[257:265] == b"ustar\0" + b"00", "VM2_OFF_TAR_FORMAT")
        member = tarfile.TarInfo.frombuf(block, "utf-8", "strict")
        ensure(member.type in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE, tarfile.XHDTYPE) and not member.linkname,
               "VM2_OFF_MEMBER_TYPE")
        ensure(member.uid == 0 and member.gid == 0 and 0 <= member.mode <= 0o7777 and not member.mode & 0o7022,
               "VM2_OFF_MEMBER_MODE")
        limit = 16 * 1024 if member.type == tarfile.XHDTYPE else MAX_FILE
        ensure(0 <= member.size <= limit, "VM2_OFF_MEMBER_LIMIT")
        start = unpacked.tell()
        after = start + ((member.size + 511) // 512) * 512
        ensure(after <= total - 1024, "VM2_OFF_MEMBER_TRUNCATED")
        if member.type == tarfile.XHDTYPE:
            ensure(pax is None, "VM2_OFF_MEMBER_METADATA")
            pax = pax_values(unpacked.read(member.size))
        else:
            ensure(len(seen) < MAX_ENTRIES, "VM2_OFF_MEMBER_LIMIT")
            path = (pax or {}).get(b"path", member.name)
            pax = None
            directory = member.type == tarfile.DIRTYPE
            ensure(not directory or member.size == 0, "VM2_OFF_MEMBER_METADATA")
            if path in (".", "./"):
                ensure(not seen and directory, "VM2_OFF_MEMBER_PATH")
                seen["."] = True
            else:
                parts = names(path.removesuffix("/") if directory else path)
                path = "/".join(parts)
                ensure(path not in seen, "VM2_OFF_MEMBER_DUPLICATE")
                ensure(path != RECORD, "VM2_OFF_MEMBER_PATH")
                seen[path] = directory
                entries.append((parts, path, directory, start, member.size))
        unpacked.seek(after)
    for parts, _, _, _, _ in entries:
        ensure(all(seen.get("/".join(parts[:i]), True) for i in range(1, len(parts))), "VM2_OFF_MEMBER_PATH")
    return entries


@contextlib.contextmanager
def member_parent(stage_fd, parts):
    fd = os.dup(stage_fd)
    try:
        for part in parts:
            created = False
            try:
                os.mkdir(part, 0o755, dir_fd=fd)
                created = True
            except FileExistsError:
                pass
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW, dir_fd=fd)
            try:
                if created:
                    # The dedicated UID must traverse the verified tree even
                    # when the administrator uses a restrictive umask.
                    os.fchmod(nxt, 0o755)
                    os.fsync(nxt)
                os.fsync(fd)
            except BaseException:
                os.close(nxt)
                raise
            os.close(fd)
            fd = nxt
        yield fd
    finally:
        os.close(fd)


def extract_verified_tar(unpacked, stage):
    entries = inspect_tar(unpacked)
    files = {}
    stage_fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW)
    try:
        for parts, path, directory, start, size in entries:
            if directory:
                with member_parent(stage_fd, parts) as fd:
                    os.fsync(fd)
                continue
            with member_parent(stage_fd, parts[:-1]) as parent:
                file_fd = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o444, dir_fd=parent)
                with os.fdopen(file_fd, "wb") as dest:
                    digest = hashlib.sha256()
                    unpacked.seek(start)
                    remaining = size
                    while remaining:
                        data = unpacked.read(min(CHUNK, remaining))
                        ensure(data, "VM2_OFF_MEMBER_TRUNCATED")
                        remaining -= len(data)
                        digest.update(data)
                        dest.write(data)
                    dest.flush()
                    os.fchmod(dest.fileno(), 0o444)
                    os.fsync(dest.fileno())
                files[path] = digest.hexdigest()
                os.fsync(parent)
        os.fsync(stage_fd)
    finally:
        os.close(stage_fd)
    return files


def extract_qualified_archive(archive, stage, source_commit, expects):
    try:
        with fixed_file(archive) as compressed, tempfile.TemporaryFile(dir=stage.parent) as unpacked:
            initial = stable_info(compressed, MAX_COMPRESSED)
            ensure(copy_hash(compressed, MAX_COMPRESSED) == expects, "VM2_OFF_ARCHIVE_DIGEST")
            ensure(stable_info(compressed, MAX_COMPRESSED) == initial, "VM2_OFF_BYTES_CHANGED")
            compressed.seek(0)
            with gzip.GzipFile(fileobj=compressed, mode="rb") as payload:
                size = 0
                while data := payload.read(CHUNK):
                    size += len(data)
                    ensure(size <= MAX_EXPANDED, "VM2_OFF_EXPANDED_LIMIT")
                    unpacked.write(data)
            ensure(stable_info(compressed, MAX_COMPRESSED) == initial, "VM2_OFF_BYTES_CHANGED")
            unpacked.seek(0)
            files = extract_verified_tar(unpacked, stage)
        ensure(REQUIRED <= files.keys() and INVENTORY in files, "VM2_OFF_MISSING_RUNTIME")
        with fixed_file(stage / INVENTORY) as handle:
            stable_info(handle, 4 * 1024 * 1024)
            manifest = parse_json(handle.read())
        ensure(manifest.get("schemaVersion") == 4 and manifest.get("kind") == "browser-only-worker-ci-fixture" and
               manifest.get("sourceCommit") == source_commit and manifest.get("vm2Runtime") == "off-only-no-authority" and
               manifest.get("files") == {path: digest for path, digest in files.items() if path != INVENTORY},
               "VM2_OFF_INVENTORY_MISMATCH")
        return files
    except (tarfile.TarError, OSError, EOFError, UnicodeError, ValueError) as exc:
        raise Refused("VM2_OFF_ARCHIVE_REJECTED") from exc


def read_current(root):
    current = root / "current"
    try:
        value = current.lstat()
    except FileNotFoundError:
        return None
    ensure(stat.S_ISLNK(value.st_mode) and value.st_uid == os.geteuid(), "VM2_OFF_CURRENT_INVALID")
    target = os.readlink(current)
    parts = PurePosixPath(target).parts
    ensure(len(parts) == 2 and parts[0] == "releases" and VERSION.fullmatch(parts[1]) and
           target == "releases/" + parts[1], "VM2_OFF_CURRENT_INVALID")
    release = (root / target).lstat()
    ensure(stat.S_ISDIR(release.st_mode) and release.st_uid == os.geteuid() and not release.st_mode & 0o022,
           "VM2_OFF_CURRENT_INVALID")
    return target


def installed_matches(path, record, files):
    with fixed_file(path / RECORD) as saved:
        stable_info(saved, 4096)
        ensure(parse_json(saved.read()) == record, "VM2_OFF_EXISTING_IDENTITY")
    seen = set()
    for base, dirs, names_ in os.walk(path, followlinks=False):
        for name in dirs:
            info = (Path(base) / name).lstat()
            ensure(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
                   "VM2_OFF_EXISTING_PATH")
        for name in names_:
            file = Path(base) / name
            rel = str(file.relative_to(path))
            if rel == RECORD:
                continue
            info = file.lstat()
            ensure(rel in files and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o444,
                   "VM2_OFF_EXISTING_PATH")
            with fixed_file(file) as content:
                # The producer may contain empty data files.
                if info.st_size == 0:
                    ensure(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "VM2_OFF_EXISTING_PATH")
                    actual = hashlib.sha256(b"").hexdigest()
                else:
                    actual = copy_hash(content, MAX_FILE)[1]
            ensure(actual == files[rel], "VM2_OFF_EXISTING_DIGEST")
            seen.add(rel)
        ensure(len(seen) <= len(files), "VM2_OFF_EXISTING_PATH")
    ensure(seen == set(files), "VM2_OFF_EXISTING_INVENTORY")


def stage_and_switch(root, archive, identity, qualify, *, require_legacy_writer=None):
    # Caller holds the only installer flock; all dirs are protected in the
    # production entrypoint. Never touch previous/current until all gates pass.
    source, length, digest = identity
    ensure(scalar(SHA, source) and scalar(DIGEST, digest) and type(length) is int and 0 < length <= MAX_COMPRESSED,
           "VM2_OFF_ARTIFACT_IDENTITY")
    releases = root / "releases"
    previous = read_current(root)
    version = "release-" + source + "-" + digest
    final = releases / version
    record = {"schemaVersion": 1, "sourceCommit": source, "archiveLength": length, "archiveSha256": digest}
    stage = Path(tempfile.mkdtemp(prefix=".candidate-", dir=releases))
    try:
        files = extract_qualified_archive(archive, stage, source, (length, digest))
        if final.exists() or final.is_symlink():
            meta = final.lstat()
            ensure(stat.S_ISDIR(meta.st_mode) and meta.st_uid == os.geteuid() and not meta.st_mode & 0o022,
                   "VM2_OFF_EXISTING_PATH")
            installed_matches(final, record, files)
            ensure(qualify(final) is True, "VM2_OFF_PREFLIGHT")
        else:
            # Only the now-complete signed read-only tree is visible to the
            # dedicated UID. A blocked proof leaves the previous version untouched.
            stage.chmod(0o755)
            ensure(qualify(stage) is True, "VM2_OFF_PREFLIGHT")
            with (stage / RECORD).open("xb") as marker:
                os.fchmod(marker.fileno(), 0o400)
                marker.write((json.dumps(record, separators=(",", ":")) + "\n").encode("ascii"))
                marker.flush()
                os.fsync(marker.fileno())
            flush_directory(stage)
            stage.rename(final)
            flush_directory(releases)
        wanted = "releases/" + version
        ensure(read_current(root) == previous, "VM2_OFF_CURRENT_CHANGED")
        if previous != wanted:
            # Under the same lock, a durable version and a relative link
            # exist first. A crash sees old or new, both complete. Re-entry
            # rechecks bytes and OFF at the exact version; never prunes either.
            with tempfile.TemporaryDirectory(prefix=".switch-", dir=root) as scratch:
                pointer = Path(scratch) / "next"
                pointer.symlink_to(wanted)
                if require_legacy_writer is not None:
                    require_legacy_writer()
                os.replace(pointer, root / "current")
                try:
                    flush_directory(root)
                    ensure(read_current(root) == wanted, "VM2_OFF_CURRENT_READBACK")
                except (OSError, Refused) as exc:
                    raise Refused("VM2_OFF_SWITCH_OUTCOME_UNKNOWN") from exc
        if previous == wanted and require_legacy_writer is not None:
            require_legacy_writer()
        ensure(read_current(root) == wanted, "VM2_OFF_CURRENT_READBACK")
        return version
    finally:
        if stage.exists():
            shutil.rmtree(stage)


def bounded_child(argv, timeout, stdin_env=None, uid=None, gid=None):
    run_as = {} if uid is None else {"user": uid, "group": gid, "extra_groups": []}
    env = dict(SAFE)
    if stdin_env is not None:
        env["MCP_VM2_OWNER_SCOPE"] = stdin_env
    with subprocess.Popen([str(arg) for arg in argv], env=env, cwd="/", stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True,
                          **run_as) as child, selectors.DefaultSelector() as sel:
        until = time.monotonic() + timeout
        output = bytearray()
        sel.register(child.stdout, selectors.EVENT_READ)
        try:
            while True:
                remaining = until - time.monotonic()
                ensure(remaining > 0 and sel.select(remaining), "VM2_OFF_PROCESS_TIMEOUT")
                data = os.read(child.stdout.fileno(), 4097 - len(output))
                if not data:
                    break
                output.extend(data)
                ensure(len(output) <= 4096, "VM2_OFF_PROCESS_OUTPUT")
            ensure(child.wait(timeout=max(0, until - time.monotonic())) == 0, "VM2_OFF_PROCESS_STATUS")
            return bytes(output)
        finally:
            if child.poll() is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)


@contextlib.contextmanager
def maintenance_lock(root, group):
    # Pre-provision once, outside the artifact and before any launcher. The
    # trusted launcher must take LOCK_SH on this same inode BEFORE resolving
    # current and hold it through complete child quiescence. Never create,
    # replace, or unlink this gate here.
    path = root / MAINTENANCE_LOCK
    try:
        handle = fixed_file(path)
    except OSError as exc:
        raise Refused("VM2_OFF_MAINTENANCE_GATE_UNKNOWN") from exc
    with handle:
        pinned = os.fstat(handle.fileno())
        def same_gate():
            try:
                named = path.lstat()
            except OSError as exc:
                raise Refused("VM2_OFF_MAINTENANCE_GATE_UNKNOWN") from exc
            for info in (pinned, named):
                ensure(stat.S_ISREG(info.st_mode) and info.st_uid == MAINTENANCE_UID and info.st_gid == group and
                       info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o440,
                       "VM2_OFF_MAINTENANCE_GATE_UNKNOWN")
            ensure((pinned.st_dev, pinned.st_ino) == (named.st_dev, named.st_ino), "VM2_OFF_MAINTENANCE_GATE_UNKNOWN")
        same_gate()
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise Refused("VM2_OFF_MAINTENANCE_BUSY") from exc
        except OSError as exc:
            raise Refused("VM2_OFF_MAINTENANCE_GATE_UNKNOWN") from exc
        same_gate()
        yield
        same_gate()


def prove_persistent_mask():
    # A mask is provisioned independently; disabled/static do not prevent
    # an explicit concurrent start, and "not-found" alone is not a policy.
    try:
        protect_path(UNIT_MASK.parent)
        mask = UNIT_MASK.lstat()
        ensure(stat.S_ISLNK(mask.st_mode) and mask.st_uid == 0 and os.readlink(UNIT_MASK) == "/dev/null",
               "VM2_OFF_UNIT_UNCONFIRMED")
    except OSError as exc:
        raise Refused("VM2_OFF_UNIT_UNCONFIRMED") from exc


def prove_unit_inactive():
    prove_persistent_mask()
    raw = bounded_child(["/usr/bin/systemctl", "--system", "show", "--all",
                         "--property=LoadState,ActiveState,UnitFileState,MainPID",
                         "--", UNIT_MASK.name], 5)
    fields = [line.split("=", 1) for line in raw.decode("ascii").splitlines()]
    ensure(len(fields) == 4 and all(len(row) == 2 for row in fields), "VM2_OFF_UNIT_UNCONFIRMED")
    ensure(dict(fields) == {"LoadState": "masked", "ActiveState": "inactive", "UnitFileState": "masked", "MainPID": "0"},
           "VM2_OFF_UNIT_UNCONFIRMED")
    prove_persistent_mask()


def install_with_maintenance(root, archive, identity, qualify, group, *, require_legacy_writer=None):
    with maintenance_lock(root, group):
        if require_legacy_writer is not None:
            require_legacy_writer()
        prove_unit_inactive()
        def guarded_qualify(path):
            ready = qualify(path) is True
            prove_unit_inactive()
            return ready
        # Hold the same exclusive lock across inspection, OFF check, rename,
        # current swap, fsync and readback. The probe's slot lock is separate.
        return stage_and_switch(root, archive, identity, guarded_qualify,
                                require_legacy_writer=require_legacy_writer)


ONCE_PENDING = HOST_POLICY.with_name("off-install-once.pending.json")
ONCE_GRANT = HOST_POLICY.with_name("off-install-once.v1.json")
ONCE_JOURNAL = ROOT / "off-install-journal"
ONCE_ID = re.compile(r"[1-9][0-9]{0,19}")
ONCE_CANDIDATE = re.compile(r"candidate-[a-z0-9][a-z0-9-]{0,62}")
ONCE_BIND = {"machineId", "uid", "gid", "slotId", "ownerScope", "repositoryId", "sourceCommit"}
ONCE_KEYS = ONCE_BIND | {"schemaVersion", "candidate", "expectedCurrent", "archiveLength",
                        "archiveSha256", "manifestSha256", "bundleSha256", "runId", "runAttempt",
                        "artifactId", "issuedAt", "expiresAt"}


def check_once_grant(grant, expected, now):
    ensure(isinstance(grant, dict) and grant.keys() == ONCE_KEYS and set(expected) == ONCE_BIND
           and all(type(grant[k]) is type(expected[k]) and grant[k] == expected[k] for k in ONCE_BIND)
           and type(grant["schemaVersion"]) is int and grant["schemaVersion"] == 1
           and scalar(ONCE_CANDIDATE, grant["candidate"])
           and type(grant["archiveLength"]) is int and 0 < grant["archiveLength"] <= MAX_COMPRESSED
           and all(scalar(DIGEST, grant[key]) for key in ("archiveSha256", "manifestSha256", "bundleSha256"))
           and scalar(ONCE_ID, grant["runId"]) and scalar(ONCE_ID, grant["artifactId"])
           and type(grant["runAttempt"]) is int and grant["runAttempt"] == 1,
           "VM2_OFF_ONCE_GRANT_INVALID")
    start, end = grant["issuedAt"], grant["expiresAt"]
    ensure(type(start) is int and type(end) is int and 0 < start <= now < end
           and end - start <= 600, "VM2_OFF_ONCE_GRANT_EXPIRED")
    previous = grant["expectedCurrent"]
    ensure(previous is None or (type(previous) is str and previous.startswith("releases/")
           and scalar(VERSION, previous.removeprefix("releases/"))), "VM2_OFF_ONCE_CURRENT_INVALID")
    return grant


def read_once_file(path):
    info = protect_path(path, file=True)
    ensure(info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o400, "VM2_OFF_ONCE_FILE_UNTRUSTED")
    return read_policy(path)


def check_once_release(grant, proof, actual, current):
    ensure(all(grant[key] == proof.get(key) for key in ("archiveLength", "archiveSha256"))
           and all(grant[key] == actual.get(key) for key in ("manifestSha256", "bundleSha256")),
           "VM2_OFF_ONCE_ARTIFACT_MISMATCH")
    ensure(grant["expectedCurrent"] == current, "VM2_OFF_ONCE_CURRENT_CHANGED")


def once_key(grant):
    # Candidate identity, never a grant UUID, transport ID, or expiry.
    subject = [grant[key] for key in ("machineId", "slotId", "repositoryId", "sourceCommit", "archiveSha256")]
    return hashlib.sha256(json.dumps(subject, separators=(",", ":")).encode("ascii")).hexdigest()


def once_journal():
    info = protect_path(ONCE_JOURNAL)
    ensure(info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o700
           and info.st_dev == protect_path(ROOT).st_dev, "VM2_OFF_ONCE_JOURNAL_UNTRUSTED")
    return ONCE_JOURNAL


def once_record(path, value):
    # All production writers hold the maintenance flock. Never replace a prior record.
    fd, temporary = tempfile.mkstemp(prefix=".once-record-", dir=path.parent)
    staged = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), 0o400)
            handle.write(json.dumps(value, separators=(",", ":")).encode("ascii"))
            handle.flush()
            os.fsync(handle.fileno())
        ensure(not os.path.lexists(path), "VM2_OFF_ONCE_RECORD_ALREADY_PRESENT")
        os.replace(staged, path)
        flush_directory(path.parent)
    finally:
        staged.unlink(missing_ok=True)


def reserve_once(journal, grant, state):
    entry = journal / once_key(grant)
    try:
        entry.mkdir(mode=0o700)
    except FileExistsError as exc:
        raise Refused("VM2_OFF_ONCE_ALREADY_RESERVED") from exc
    # Durable reservation before mutation; incomplete entries also forbid replay.
    flush_directory(journal)
    once_record(entry / "claim.json", {"state": state, "grant": grant})
    return entry


def check_writer_mode(value):
    if "writerMode" in value:
        ensure(value["writerMode"] == "coordinated", "VM2_OFF_BOOTSTRAP_POLICY")
        raise Refused("VM2_OFF_COORDINATED_WRITER_REQUIRED")


def host_context(once):
    ensure(sys.platform == "linux" and os.geteuid() == 0 and (not once or os.getegid() == 0),
           "VM2_OFF_PRIVILEGED_BOOTSTRAP_REQUIRED")
    ensure(os.uname().machine == "x86_64", "VM2_OFF_PLATFORM")
    policy = read_policy(HOST_POLICY)
    check_writer_mode(policy)
    ensure(set(policy) == {"schemaVersion", "enabled", "machineId", "uid", "gid", "nodeSha256", "verifierSha256"} and
           type(policy["schemaVersion"]) is int and policy["schemaVersion"] == 1 and
           (policy["enabled"] is False if once else policy["enabled"] is True) and
           scalar(re.compile(r"[0-9a-f]{32}"), policy["machineId"]) and
           scalar(DIGEST, policy["nodeSha256"]) and scalar(DIGEST, policy["verifierSha256"]),
           "VM2_OFF_BOOTSTRAP_POLICY")
    machine_id = Path("/etc/machine-id")
    protect_path(machine_id, file=True)
    ensure(machine_id.read_bytes() == policy["machineId"].encode("ascii") + b"\n", "VM2_OFF_HOST_MISMATCH")
    account = pwd.getpwnam("mcp-vm2-browser-only")
    ensure(type(policy["uid"]) is int and type(policy["gid"]) is int and account.pw_uid == policy["uid"] > 0 and
           account.pw_gid == policy["gid"] > 0 and account.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin"),
           "VM2_OFF_DEDICATED_UID_REQUIRED")
    slot = read_policy(SLOT_POLICY)
    owner = slot.get("ownerScope")
    ensure(slot.get("slotId") == "auxiliary" and slot.get("uid") == account.pw_uid and
           scalar(re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,159}"), owner), "VM2_OFF_SLOT_POLICY")
    artifact = read_policy(ARTIFACT_POLICY)
    ensure(scalar(SHA, artifact.get("sourceCommit")), "VM2_OFF_SOURCE_POLICY")
    if once:
        ensure(set(artifact) == {"repositoryId", "sourceCommit"} and scalar(ONCE_ID, artifact["repositoryId"]),
               "VM2_OFF_ONCE_REPOSITORY")
    return policy, slot, artifact, account


def once_binding(policy, slot, artifact):
    return {**{k: policy[k] for k in ("machineId", "uid", "gid")},
            **{k: slot[k] for k in ("slotId", "ownerScope")}, **artifact}


def grant_digest(grant):
    # The transport key binds the WHOLE grant, not just the anti-replay candidate identity.
    canonical = json.dumps(grant, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("ascii")).hexdigest()


def once_admin_state(key, exact, expected, journal):
    # Called only under the maintenance flock. No grant values or paths enter the response.
    try:
        entry = journal / key
        if os.path.lexists(entry):
            info = protect_path(entry)
            ensure(info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o700, "VM2_OFF_ONCE_RECEIPT_INVALID")
            claim = read_once_file(entry / "claim.json")
            ensure(isinstance(claim, dict) and set(claim) == {"state", "grant"}
                   and claim["state"] in ("revoked", "claimed"), "VM2_OFF_ONCE_RECEIPT_INVALID")
            grant = claim["grant"]
            # Historical receipts remain recognizable after the verified source pin advances.
            historical = {**expected, "sourceCommit": grant["sourceCommit"]}
            ensure(scalar(SHA, historical["sourceCommit"]), "VM2_OFF_ONCE_RECEIPT_INVALID")
            check_once_grant(grant, historical, grant["issuedAt"])
            ensure(once_key(grant) == key and grant_digest(grant) == exact, "VM2_OFF_ONCE_RECEIPT_INVALID")
            if claim["state"] == "revoked":
                return "revoked"
            identity = {"schemaVersion": 1, "sourceCommit": grant["sourceCommit"],
                        "archiveLength": grant["archiveLength"], "archiveSha256": grant["archiveSha256"]}
            target = "releases/release-" + grant["sourceCommit"] + "-" + grant["archiveSha256"]
            current = read_current(ROOT)
            settled = os.path.lexists(entry / "settled.json")
            if settled:
                ensure(read_once_file(entry / "settled.json") == identity, "VM2_OFF_ONCE_RECEIPT_INVALID")
                if current != target:
                    return "settled_not_current"
            if current == target:
                ensure(read_policy(ROOT / target / RECORD) == identity, "VM2_OFF_ONCE_RECEIPT_INVALID")
                return "installed_off" if settled else "current_matches_claim"
            # A claim never authorizes retries, even if no release pointer has appeared.
            return "claimed" if current == grant["expectedCurrent"] else "reconciliation_required"

        matches = {}
        for name, path in (("published", ONCE_GRANT), ("pending", ONCE_PENDING)):
            if not os.path.lexists(path):
                continue
            grant = read_once_file(path)
            # A pinned source may advance between issuance and revocation. The
            # old grant is recognizable, but never eligible for installation.
            ensure(scalar(SHA, grant.get("sourceCommit")), "VM2_OFF_ONCE_GRANT_INVALID")
            check_once_grant(grant, {**expected, "sourceCommit": grant["sourceCommit"]}, grant["issuedAt"])
            if once_key(grant) == key:
                ensure(grant_digest(grant) == exact, "VM2_OFF_ONCE_GRANT_CONFLICT")
                matches[name] = grant
        for name, active in (("published", "published_unclaimed"), ("pending", "pending_unpublished")):
            if name in matches:
                now = int(time.time())
                ensure(now >= matches[name]["issuedAt"], "VM2_OFF_ONCE_CLOCK_UNKNOWN")
                grant = matches[name]
                if grant["sourceCommit"] != expected["sourceCommit"] or grant["expectedCurrent"] != read_current(ROOT):
                    return name + "_binding_changed"
                return name + "_expired" if now >= grant["expiresAt"] else active
        return "not_reserved"
    except (Refused, OSError, KeyError, TypeError, ValueError):
        return "reconciliation_required"


def once_admin(operation, key, exact):
    ensure(scalar(DIGEST, key) and scalar(DIGEST, exact), "VM2_OFF_ONCE_RECEIPT_INVALID")
    original = host_context(True)
    policy, slot, artifact, account = original
    with maintenance_lock(ROOT, account.pw_gid):
        ensure(host_context(True) == original, "VM2_OFF_ONCE_CONTEXT_CHANGED")
        prove_unit_inactive()
        journal = once_journal()
        expected = once_binding(policy, slot, artifact)
        if operation == "publish":
            state = once_admin_state(key, exact, expected, journal)
            # Root's pending grant must already bind independently verified GitHub
            # run/attempt/artifact evidence; this API does not query GitHub or grant IAM.
            if state in ("published_unclaimed", "published_expired", "revoked", "claimed",
                         "current_matches_claim", "installed_off", "settled_not_current"):
                return state
            ensure(state != "pending_expired", "VM2_OFF_ONCE_GRANT_EXPIRED")
            ensure(state == "pending_unpublished", "VM2_OFF_ONCE_PUBLISH_UNCONFIRMED")
            grant = check_once_grant(read_once_file(ONCE_PENDING), expected, int(time.time()))
            ensure(once_key(grant) == key and grant_digest(grant) == exact
                   and read_current(ROOT) == grant["expectedCurrent"], "VM2_OFF_ONCE_CURRENT_CHANGED")
            ensure(not os.path.lexists(ONCE_GRANT) and not os.path.lexists(journal / key),
                   "VM2_OFF_ONCE_ALREADY_RESERVED")
            os.replace(ONCE_PENDING, ONCE_GRANT)
            flush_directory(ONCE_GRANT.parent)
            return "published_unclaimed"

        ensure(operation == "revoke", "VM2_OFF_ONCE_RECEIPT_INVALID")
        # Pending is not the authority to act. A conflicting pending file must
        # neither keep the EXACT active grant armed nor be silently removed.
        active = read_once_file(ONCE_GRANT) if os.path.lexists(ONCE_GRANT) else None
        matches = active is not None and once_key(active) == key and grant_digest(active) == exact
        if matches and not os.path.lexists(journal / key):
            ensure(scalar(SHA, active.get("sourceCommit")), "VM2_OFF_ONCE_GRANT_INVALID")
            check_once_grant(active, {**expected, "sourceCommit": active["sourceCommit"]}, active["issuedAt"])
            reserve_once(journal, active, "revoked")
            state = "revoked"
        else:
            # For an earlier terminal action, inspect the immutable reservation.
            # Maintenance contention means BUSY, never cancellation of an effect.
            state = once_admin_state(key, exact, expected, journal)
        ensure(state in ("revoked", "installed_off", "settled_not_current"), "VM2_OFF_ONCE_REVOKE_UNCONFIRMED")
        if matches:
            ONCE_GRANT.unlink()
            flush_directory(ONCE_GRANT.parent)
        return state


def inspect_once(key, exact):
    ensure(scalar(DIGEST, key) and scalar(DIGEST, exact), "VM2_OFF_ONCE_RECEIPT_INVALID")
    original = host_context(True)
    with maintenance_lock(ROOT, original[3].pw_gid):
        ensure(host_context(True) == original, "VM2_OFF_ONCE_CONTEXT_CHANGED")
        prove_unit_inactive()
        return {"state": once_admin_state(key, exact, once_binding(*original[:3]), once_journal())}


def install(location=None, *, once=False, expected_once=None):
    ensure((not once and expected_once is None) or
           (once and location is None and type(expected_once) is tuple and len(expected_once) == 2
            and all(scalar(DIGEST, value) for value in expected_once)),
           "VM2_OFF_ONCE_EXPECTED_GRANT_REQUIRED")
    original = host_context(once)
    policy, slot, artifact, account = original
    owner, source = slot["ownerScope"], artifact["sourceCommit"]

    def require_legacy_writer():
        # The legacy entry continues to share its final lock with configuration writers.
        current_policy = read_policy(HOST_POLICY)
        check_writer_mode(current_policy)
        ensure(current_policy == policy, "VM2_OFF_BOOTSTRAP_POLICY_CHANGED")

    for tool, expected, maximum in [(NODE, policy["nodeSha256"], 192 * 1024 * 1024),
                                    (VERIFIER, policy["verifierSha256"], 512 * 1024)]:
        protect_path(tool, file=True)
        with fixed_file(tool) as handle:
            ensure(copy_hash(handle, maximum)[1] == expected, "VM2_OFF_BOOTSTRAP_TOOL_DIGEST")
    root_dev = protect_path(ROOT).st_dev
    ensure(protect_path(ROOT / "releases").st_dev == root_dev and
           stat.S_IMODE(protect_path(ROOT / "quarantine").st_mode) == 0o700 and
           (ROOT / "quarantine").stat().st_dev == root_dev, "VM2_OFF_ROOT_LAYOUT")
    archive_name = "mcp-vm2-browser-only-off-" + source + ".tar.gz"
    def install_signed(input_path, grant=None):
        with tempfile.TemporaryDirectory(prefix="off-", dir=ROOT / "quarantine") as temp:
            copied = Path(temp)
            quarantine_input(input_path, copied, archive_name)
            proof = parse_json(bounded_child([NODE, VERIFIER, "verify", copied], 30))
            ensure(proof.get("status") == "verified-off-artifact-only" and proof.get("schemaVersion") == 1 and
                   proof.get("kind") == "mcp-vm2-browser-only-off" and proof.get("target") == "auxiliary" and
                   proof.get("runtime") == "browser-only-node-linux-x64" and proof.get("activation") == "off" and
                   proof.get("sourceCommit") == source and proof.get("archiveName") == archive_name,
                   "VM2_OFF_ATTESTATION_REQUIRED")
            def qualify(path):
                # No sudo, session creation or service action. The existing UID's
                # manager/snapd/pin/state must already allow the genuine OFF check.
                try:
                    return bounded_child([NODE, path / ENTRY, "--check-installed-slot-off"], 10, owner,
                                         account.pw_uid, account.pw_gid) == b"VM2_BROWSER_ONLY_VERIFIED_OFF\n"
                except (OSError, Refused, subprocess.SubprocessError):
                    return False

            identity = (source, proof.get("archiveLength"), proof.get("archiveSha256"))
            if grant is None:
                return install_with_maintenance(ROOT, copied / archive_name, identity, qualify, account.pw_gid,
                                                require_legacy_writer=require_legacy_writer)

            def require_once_writer():
                ensure(host_context(True) == original and read_once_file(ONCE_GRANT) == grant,
                       "VM2_OFF_ONCE_CONTEXT_CHANGED")
                check_once_grant(grant, once_binding(policy, slot, artifact), int(time.time()))
                ensure(read_current(ROOT) == grant["expectedCurrent"], "VM2_OFF_ONCE_CURRENT_CHANGED")

            hashes = {}
            for key, name in (("manifestSha256", MANIFEST), ("bundleSha256", BUNDLE)):
                with fixed_file(copied / name) as handle:
                    hashes[key] = copy_hash(handle, 256 * 1024)[1]
            check_once_release(grant, proof, hashes, read_current(ROOT))
            require_once_writer()
            prove_unit_inactive()
            entry = reserve_once(once_journal(), grant, "claimed")

            def guarded_qualify(path):
                verdict = qualify(path)
                prove_unit_inactive()
                return verdict

            result = stage_and_switch(ROOT, copied / archive_name, identity, guarded_qualify,
                                      require_legacy_writer=require_once_writer)
            once_record(entry / "settled.json", {"schemaVersion": 1, "sourceCommit": identity[0],
                        "archiveLength": identity[1], "archiveSha256": identity[2]})
            ONCE_GRANT.unlink()
            flush_directory(ONCE_GRANT.parent)
            return result

    if not once:
        return install_signed(location)
    with maintenance_lock(ROOT, account.pw_gid):
        ensure(host_context(True) == original, "VM2_OFF_ONCE_CONTEXT_CHANGED")
        prove_unit_inactive()
        current = read_current(ROOT)
        grant = check_once_grant(read_once_file(ONCE_GRANT), once_binding(policy, slot, artifact), int(time.time()))
        # A different authorized grant may have been published since the caller's
        # publish readback. Match both identity and whole grant under this lock.
        ensure((once_key(grant), grant_digest(grant)) == expected_once, "VM2_OFF_ONCE_ACTIVE_GRANT_CHANGED")
        ensure(current == grant["expectedCurrent"], "VM2_OFF_ONCE_CURRENT_CHANGED")
        ensure(current != "releases/release-" + source + "-" + grant["archiveSha256"],
               "VM2_OFF_ONCE_CURRENT_ALREADY_INSTALLED")
        journal = once_journal()
        ensure(not os.path.lexists(journal / once_key(grant)), "VM2_OFF_ONCE_ALREADY_RESERVED")
        candidate = ROOT / "quarantine" / grant["candidate"]
        meta = protect_path(candidate)
        ensure(meta.st_gid == 0 and stat.S_IMODE(meta.st_mode) == 0o700 and meta.st_dev == root_dev,
               "VM2_OFF_ONCE_CANDIDATE_UNTRUSTED")
        return install_signed(str(candidate), grant)


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        if len(args) == 3 and args[0] == "--install-verified-off-once":
            print("VM2_RELEASE_INSTALLED_OFF:" + install(once=True, expected_once=tuple(args[1:])))
        elif len(args) == 3 and args[0] in ("--publish-off-once-grant", "--revoke-off-once-grant"):
            operation = "publish" if args[0] == "--publish-off-once-grant" else "revoke"
            print(json.dumps({"state": once_admin(operation, *args[1:])}, separators=(",", ":")))
        elif len(args) == 3 and args[0] == "--inspect-off-once":
            print(json.dumps(inspect_once(*args[1:]), separators=(",", ":")))
        else:
            ensure(len(args) == 2 and args[0] == "--install-verified-off", "VM2_OFF_EXPLICIT_INSTALL_REQUIRED")
            print("VM2_RELEASE_INSTALLED_OFF:" + install(args[1]))
    except (Refused, OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        code = str(error) if isinstance(error, Refused) else "VM2_OFF_INSTALL_UNVERIFIED"
        print(code, file=sys.stderr)
        sys.exit(1)
