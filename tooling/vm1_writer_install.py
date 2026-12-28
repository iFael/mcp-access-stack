"""Install a reviewed writer-guard capsule without enrolling or starting it."""
from hashlib import sha256
import io
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import zipfile

PROGRAM = Path("/usr/local/libexec/mcp-vm1-writer-guardian")
SYSTEM = Path("/etc/systemd/system")
RUNTIME = Path("/opt/mcp-access-stack/update-control/current")
ORIGIN = "releases/1e9cf46ad49287450d03ca697655e141abc89aed"
READERS = ("mcp-v3-oracle-read-api.service", "mcp-v3-update-control-oracle-channel.service")
UNITS = ("mcp-v3-vm1-writer-guardian.service",
         "mcp-v3-vm1-writer-gate-api.service", "mcp-v3-vm1-writer-gate-channel.service")
MAX_BYTES = 1024 * 1024


def require(ok):
    if ok is not True:
        raise ValueError("inactive writer installation precondition")


def payload(data, reviewed, source):
    require(type(data) is bytes and 0 < len(data) <= MAX_BYTES
            and re.fullmatch("[0-9a-f]{64}", reviewed) is not None
            and re.fullmatch("[0-9a-f]{40}", source) is not None
            and sha256(data).hexdigest() == reviewed)
    expected = {"sourceCommit", "guardian.pyz", *UNITS, "install-guardian.py"}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        require(len(entries) == len(expected) and set(info.filename for info in entries) == expected
                and sum(info.file_size for info in entries) <= MAX_BYTES
                and all(0 < info.file_size <= MAX_BYTES and info.compress_type == zipfile.ZIP_STORED
                        and info.external_attr >> 16 == 0o100400 for info in entries))
        require(archive.read("sourceCommit") == source.encode("ascii"))
        guardian = archive.read("guardian.pyz")
        with zipfile.ZipFile(io.BytesIO(guardian)) as inner:
            require(inner.read("sourceCommit") == source.encode("ascii"))
        return {name: archive.read(name) for name in ("guardian.pyz", *UNITS)}


def protected_directory(path):
    for parent in (*reversed(path.parents), path):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_gid == 0
                and not info.st_mode & 0o022 and not os.listxattr(parent, follow_symlinks=False))


def readers():
    out = subprocess.run(("/usr/bin/systemctl", "show", "--no-pager", "--all",
                          "--property=Id,ActiveState,MainPID,InvocationID,NRestarts,Requires,After", "--", *READERS),
                         cwd="/", env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, capture_output=True, timeout=6)
    raw = out.stdout.decode("ascii")
    require(out.returncode == 0 and not out.stderr and raw.endswith("\n") and len(raw) <= 16384)
    blocks = raw.strip().split("\n\n")
    require(len(blocks) == len(READERS))
    required = {"Id", "ActiveState", "MainPID", "InvocationID", "NRestarts", "Requires", "After"}
    for name, part in zip(READERS, blocks):
        lines = [line.split("=", 1) for line in part.splitlines()]
        info = dict(lines)
        require(len(lines) == len(info) and set(info) == required and info["Id"] == name
                and info["ActiveState"] == "active" and re.fullmatch("[1-9][0-9]{0,9}", info["MainPID"]) is not None
                and re.fullmatch("[0-9a-f]{32}", info["InvocationID"]) is not None
                and not set(UNITS).intersection((info["Requires"] + " " + info["After"]).split()))
    require(os.readlink(RUNTIME) == ORIGIN)
    return raw


def _write(folder, name, data, mode):
    directory = os.open(folder, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        with os.fdopen(fd, "wb") as target:
            target.write(data)
            target.flush()
            os.fchmod(target.fileno(), mode)
            os.fsync(target.fileno())
        os.fsync(directory)
    finally:
        os.close(directory)
    path = folder / name
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == mode and info.st_uid == info.st_gid == 0
            and info.st_nlink == 1 and not os.listxattr(path, follow_symlinks=False) and path.read_bytes() == data)


def install(files):
    require(os.getresuid() == os.getresgid() == (0, 0, 0) and socket.gethostname() == "mcp-access-stack")
    protected_directory(PROGRAM.parent)
    protected_directory(SYSTEM)
    require(not os.path.lexists(PROGRAM)
            and not any(os.path.lexists(SYSTEM / name) for name in UNITS))
    # A latent reference could start a newly discovered static unit.
    # Rule out both installed unit links and named unit overrides.
    for directory in (SYSTEM, Path("/run/systemd/system"), Path("/usr/lib/systemd/system")):
        if not os.path.lexists(directory):
            require(directory == Path("/run/systemd/system"))
            continue
        protected_directory(directory)
        for name in UNITS:
            require(not os.path.lexists(directory / name) and not os.path.lexists(directory / (name + ".d"))
                    and not any(os.path.lexists(path) for path in directory.glob("*.*/" + name)))
    baseline = readers()
    # Every file is a no-clobber create. Preserve a partial result on loss.
    PROGRAM.mkdir(mode=0o755)
    PROGRAM.chmod(0o755)
    parent = os.open(PROGRAM.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    protected_directory(PROGRAM)
    _write(PROGRAM, "guardian.pyz", files["guardian.pyz"], 0o444)
    for name in UNITS:
        require(readers() == baseline)
        _write(SYSTEM, name, files[name], 0o644)
    require(readers() == baseline)


def main(argv):
    try:
        if len(argv) != 3:
            return 64
        filename, reviewed, source = argv
        fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as archive:
            info = os.fstat(archive.fileno())
            require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= MAX_BYTES)
            files = payload(archive.read(MAX_BYTES + 1), reviewed, source)
        install(files)
    except Exception:
        print("VM1_GUARDIAN_INSTALL_BLOCKED_OR_PARTIAL", file=sys.stderr)
        return 47
    print("VM1_GUARDIAN_INSTALLED_INACTIVE")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
