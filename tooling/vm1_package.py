"""Bounded data-only validation of the Update Control runtime. No package code runs."""
import ctypes
import gzip
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tarfile
from uuid import uuid4

from maintenance_with_sealed_slot import API, CHANNEL, sync_directory, unique_object
from sealed_pid1 import UNIT
from sealed_slot import MAX, digest_fd, fingerprint, open_checked
from vm1_authority import compact, digest, require

STATIC_PINS = {
    UNIT: "afa1c27d807465872a36c07d78679b6b3a42fff74f6d54456128e7d48759bacd",
    "preparer-worker.mjs": "1f1d2ee86eb6ee0113dbf1894300db9046894fffb1f2fdf1016b2d74ff2e99c1",
    "preparer-contract.mjs": "df5a17874c650258c295ab7cbff9e75bb386a9e891b8548607c7275edeba6d0f",
    "01-mcp-v3-oracle-runtime-maintenance.rules":
        "b06012603ef8f90599f33629960e2de69cb2e66b4898fc3100e2586757e7e19c",
    API: "9f95358d24f8d6e9141acc5601e14e79a6f644f1c7097bded7f2c522b5ed4fa9",
    CHANNEL: "71a3b6466cfa9adb3545ec41b3814d2d0aef5c1db4ff1fd46c34ed069a743f62",
}
REQUIRED = {
    "services/oracle-release-orchestrator/package.json",
    "services/oracle-release-orchestrator/dist/server.js",
    "services/oracle-release-orchestrator/dist/oracle-channel-connector-server.js",
    "node_modules/@mcp-access-stack/update-control-contract/package.json",
    "node_modules/@mcp-access-stack/update-control-contract/dist/index.js",
    "node_modules/ws/package.json", "tooling/update-control-oracle-runtime.mjs",
    "deploy/linux/" + API, "deploy/linux/" + CHANNEL,
}
MIB = 1024 * 1024


def check_pins(pins, binding):
    by_name = {path.name: value for path, value in pins.items()}
    require(len(by_name) == len(pins) and by_name.keys() == STATIC_PINS.keys() | {"node"})
    require(all(by_name[name] == value for name, value in STATIC_PINS.items()))
    require(digest(compact(sorted(by_name.items()))) == binding["pinsSha256"])
    for path, expected in pins.items():
        fd = open_checked(path)
        try:
            require(digest_fd(fd, os.geteuid(), MAX * 4)[0] == expected)
        finally:
            os.close(fd)


def read_file(path, limit, *, published=False):
    with os.fdopen(open_checked(path), "rb") as stream:
        before = path.lstat()
        require(stat.S_ISREG(before.st_mode) and before.st_uid == os.geteuid()
                and before.st_gid == os.getegid() and before.st_nlink == 1
                and not before.st_mode & 0o7022 and 0 <= before.st_size <= limit)
        if published:
            require(stat.S_IMODE(before.st_mode) == 0o644)
        data = stream.read(before.st_size + 1)
        require(len(data) == before.st_size and fingerprint(before)
                == fingerprint(os.fstat(stream.fileno())) == fingerprint(path.lstat()))
        return data


def manifest_files(raw, source, expected):
    require(len(raw) <= MIB and digest(raw) == expected)
    m = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    require(set(m) == {"schemaVersion", "product", "sourceCommit", "minimumNodeMajor", "dependencies", "files"}
            and type(m["schemaVersion"]) is int and m["schemaVersion"] == 1
            and m["product"] == "mcp-v3-update-control-oracle-runtime"
            and m["sourceCommit"] == source and type(m["minimumNodeMajor"]) is int
            and m["minimumNodeMajor"] == 26 and type(m["files"]) is list and len(m["files"]) < 10000)
    deps = m["dependencies"]
    require(set(deps) == {"@mcp-access-stack/update-control-contract", "ws"}
            and deps["@mcp-access-stack/update-control-contract"] == "0.1.0"
            and re.fullmatch(r"8\.(?:[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})", deps["ws"]) is not None
            and int(deps["ws"].split(".")[1]) >= 21)
    files = {}
    for entry in m["files"]:
        require(set(entry) == {"path", "sizeBytes", "sha256"})
        name, size, pin = entry["path"], entry["sizeBytes"], entry["sha256"]
        require(re.fullmatch(r"[A-Za-z0-9._/@+-]{1,256}", name) is not None
                and not {"", ".", ".."}.intersection(name.split("/"))
                and name not in files and name != "manifest.json"
                and type(size) is int and 0 <= size <= 16 * MIB and re.fullmatch("[a-f0-9]{64}", pin) is not None)
        files[name] = (size, pin)
    require(REQUIRED <= files.keys() and sum(size for size, _ in files.values()) + len(raw) <= 128 * MIB)
    require({k for k in files if k.endswith(".service")} == {"deploy/linux/" + u for u in (API, CHANNEL)})
    for unit in (API, CHANNEL):
        require(files["deploy/linux/" + unit][1] == STATIC_PINS[unit])
    return files


def inspect_archive(path, binding):
    data = read_file(path, MAX)
    require(digest(data) == binding["artifactSha256"])
    # Main produces only USTAR regular files. Never extract names from the tar.
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
        raw = stream.read(140 * MIB + 1)
    require(len(raw) <= 140 * MIB and len(raw) % 512 == 0)
    entries = {}
    offset = 0
    while raw[offset:offset + 512].strip(b"\0"):
        header = raw[offset:offset + 512]
        require(header[257:263] == b"ustar\0" and len(entries) < 10000)
        item = tarfile.TarInfo.frombuf(header, "ascii", "strict")
        require(item.type == tarfile.REGTYPE and 0 <= item.size <= 16 * MIB
                and item.name not in entries and not item.linkname and item.mode == 0o644)
        offset += 512
        entries[item.name] = memoryview(raw)[offset:offset + item.size]
        offset += ((item.size + 511) // 512) * 512
    require(len(raw) >= offset + 1024 and not raw[offset:].strip(b"\0"))
    files = manifest_files(bytes(entries["manifest.json"]), binding["sourceCommitSha"], binding["manifestSha256"])
    require(entries.keys() == files.keys() | {"manifest.json"})
    for name, (size, pin) in files.items():
        require(len(entries[name]) == size and digest(entries[name]) == pin)
    return entries


def owned_directory(path):
    info = path.lstat()
    require(path.is_absolute() and path.resolve(strict=True) == path and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid() and info.st_gid == os.getegid() and not info.st_mode & 0o7022)
    return info


def plain_access(path):
    # A named ACL entry can deny a DynamicUser access even at 0755/0644.
    require("system.posix_acl_access" not in os.listxattr(path, follow_symlinks=False))


def verify_tree(root, source, manifest_pin, *, before=None):
    # DynamicUser must be able to read both the target and the rollback tree.
    # Check modes in the mandatory manifest walk, never in a best-effort glob.
    info = owned_directory(root)
    require(stat.S_IMODE(info.st_mode) == 0o755 and (before is None or info.st_ctime_ns < before))
    plain_access(root)
    files = manifest_files(read_file(root / "manifest.json", MIB, published=True), source, manifest_pin)
    expected_dirs = {p for k in files for p in Path(k).parents}
    remaining = set(files) | {"manifest.json"}
    todo = [root]
    while todo:
        directory = todo.pop()
        for path in directory.iterdir():
            plain_access(path)
            if before is not None:
                require(path.lstat().st_ctime_ns < before)
            rel = path.relative_to(root)
            if rel in expected_dirs:
                require(stat.S_IMODE(owned_directory(path).st_mode) == 0o755)
                todo.append(path)
            else:
                remaining.remove(str(rel))
                if str(rel) != "manifest.json":
                    size, pin = files[str(rel)]
                    data = read_file(path, size, published=True)
                    require(len(data) == size and digest(data) == pin)
    require(not remaining)


def publish_directory(stage, root):
    # Linux rename(2) can overwrite an empty directory created after a lookup.
    # Require atomic no-replace semantics, including on a filesystem without
    # support (where publication must fail).
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    at_fdcwd, rename_noreplace = -100, 1
    if rename(at_fdcwd, os.fsencode(stage), at_fdcwd, os.fsencode(root), rename_noreplace) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), root)


def prepare_files(root, entries, guard):
    # A newly reserved, private release only. Never overwrite an existing tree.
    # Built aside and renamed, so a failed attempt never occupies the release name.
    guard()
    owned_directory(root.parent)
    require(not os.path.lexists(root))
    stage = root.parent / (".preparing-" + uuid4().hex)
    stage.mkdir(mode=0o700)
    try:
        dirs = {stage}
        for name, data in entries.items():
            path = stage / name
            for directory in reversed(path.parents):
                if directory.is_relative_to(stage) and directory not in dirs:
                    directory.mkdir(mode=0o700, exist_ok=True)
                    dirs.add(directory)
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as stream:
                stream.write(data)
                # Explicit modes: the DynamicUser services must read the release
                # whatever the supervisor's umask is.
                os.fchmod(stream.fileno(), 0o644)
                stream.flush()
                os.fsync(stream.fileno())
        for directory in sorted(dirs, key=lambda d: -len(d.parts)):
            directory.chmod(0o755)
            sync_directory(directory)
        guard()
        publish_directory(stage, root)
        sync_directory(root.parent)
    finally:
        if os.path.lexists(stage):
            shutil.rmtree(stage)
