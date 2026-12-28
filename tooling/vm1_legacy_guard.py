"""Read-only evidence about the fixed legacy VM1 writer, never a grant.

The independent administrator owns the original kernel lock. The immutable
empty inode excludes fresh O_RDWR opens by the pinned helper even if the
holder dies. Scheduling must also be closed in PID 1 and on disk. Neither
check establishes the separate policy excluding other writers.
"""
import array
import fcntl
import os
from pathlib import Path
import stat
import subprocess
import sys

from maintenance_with_sealed_slot import STATE
from sealed_slot import fingerprint
from vm1_authority import digest, protected_directory, require
from vm1_exclusion import kernel_lock
from vm1_provision import (
    LEGACY_GROUP, POLICY, REVERSE, STATIC_PINS, UNIT_ROOTS, Manager, enrolled_group, exists, pinned,
)

PREFIX = "mcp-v3-oracle-runtime-maintenance@"
TEMPLATE = PREFIX + ".service"
PROBE = TEMPLATE.replace("@.", "@vm1-denial-check.")
DIRECTORY = Path("/etc/systemd/system")
DROP = DIRECTORY / (TEMPLATE + ".d") / "90-mcp-vm1-suspend.conf"
RULE = Path("/etc/polkit-1/rules.d") / POLICY
HELPER = Path("/usr/local/libexec/mcp-v3-oracle-runtime-maintenance.py")
HELPER_SHA = "cf4f4992391e16309386f0ff01047277b4febaef71bdfabb7737c17f7b1e60a2"
TEMPLATE_SHA = "518d5bca2ee12735716afdb255ca438b4fe01b99584d9874414dae21a82b0595"
BLOCK = (b"[Unit]\nRefuseManualStart=yes\nConditionPathExists=!/\n\n"
         b"[Service]\nExecStart=\nExecStart=/usr/bin/false\n")
INERT = ("{ path=/usr/bin/false ; argv[]=/usr/bin/false ; ignore_errors=no ; "
         "start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }")
EXTENTS, IMMUTABLE = 0x80000, 0x10


def inode_flags(fd):
    # FS_IOC_GETFLAGS on the pinned Linux LP64 target returns an int.
    word = array.array("I", [0])
    require(sys.platform == "linux" and sys.maxsize == 2**63 - 1 and word.itemsize == 4)
    fcntl.ioctl(fd, 0x80086601, word, True)
    return word[0]


def _fixed_file(path, expected, mode):
    protected_directory(path.parent)
    before = path.lstat()
    require(before.st_gid == os.getegid() and not os.listxattr(path, follow_symlinks=False))
    pinned(path, expected, mode)
    require(fingerprint(before) == fingerprint(path.lstat()))
    return fingerprint(before)


def _search_path():
    # A fully specified instance takes precedence over the template. Even
    # an inactive instance file or an instance-specific override is a veto.
    for prefix in UNIT_ROOTS:
        directory = Path("/") / prefix
        if not exists(directory):
            continue
        protected_directory(directory)
        before = fingerprint(directory.lstat())
        with os.scandir(directory) as entries:
            for entry in entries:
                name = entry.name
                if name.startswith(PREFIX):
                    require(directory == DIRECTORY and name in (TEMPLATE, DROP.parent.name))
                if name.endswith((".wants", ".requires", ".upholds")):
                    edges = directory / name
                    protected_directory(edges)
                    snapshot = fingerprint(edges.lstat())
                    require(not any(v.startswith(PREFIX) for v in os.listdir(edges))
                            and snapshot == fingerprint(edges.lstat()))
        require(before == fingerprint(directory.lstat()))


def _files():
    _search_path()
    folder = DROP.parent
    protected_directory(folder)
    before = folder.lstat()
    require(before.st_gid == os.getegid() and stat.S_IMODE(before.st_mode) == 0o755
            and not os.listxattr(folder, follow_symlinks=False) and os.listdir(folder) == [DROP.name])
    files = (_fixed_file(HELPER, HELPER_SHA, 0o755), _fixed_file(RULE, STATIC_PINS[POLICY], 0o644),
             _fixed_file(DIRECTORY / TEMPLATE, TEMPLATE_SHA, 0o644), _fixed_file(DROP, digest(BLOCK), 0o644))
    require(fingerprint(folder.lstat()) == fingerprint(before))
    return fingerprint(before), files


def _show(*args):
    result = subprocess.run(("/usr/bin/systemctl", "show", "--no-pager", "--all", *args),
                            cwd="/", env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"}, timeout=8,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    require(result.returncode == 0 and not result.stderr and 0 < len(result.stdout) <= 8192)
    return result.stdout.decode("ascii", errors="strict")


def _manager():
    require(_show("--property=UnitPath", "--value") == " ".join("/" + p for p in UNIT_ROOTS) + "\n")
    expected = dict(Id=PROBE, Names=PROBE, Type="oneshot", LoadState="loaded", ActiveState="inactive",
                    SubState="dead", UnitFileState="static", FragmentPath=str(DIRECTORY / TEMPLATE),
                    DropInPaths=str(DROP), Transient="no", RefuseManualStart="yes", NeedDaemonReload="no",
                    ExecStart=INERT, MainPID="0", ControlPID="0", Job="", **dict.fromkeys(REVERSE, ""))
    raw = _show("--property=" + ",".join(expected), "--", PROBE)
    require("\r" not in raw and raw.endswith("\n")
            and sorted(raw[:-1].split("\n")) == sorted(k + "=" + v for k, v in expected.items()))


def suspended():
    protected_directory(STATE)
    path = STATE / "maintenance.lock"
    fd, stamp = kernel_lock(path)
    st = os.fstat(fd)
    require(os.getuid() == os.geteuid() == os.getgid() == os.getegid() == st.st_uid == 0
            and stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600
            and st.st_size == 0 and st.st_gid == enrolled_group() == LEGACY_GROUP and st.st_nlink == 1
            and not os.listxattr(fd) and inode_flags(fd) == EXTENTS | IMMUTABLE)
    manager = Manager()
    manager.settled()
    files = _files()
    _manager()
    require(_files() == files)
    manager.settled()
    require(inode_flags(fd) == EXTENTS | IMMUTABLE and kernel_lock(path) == (fd, stamp))
    return files
