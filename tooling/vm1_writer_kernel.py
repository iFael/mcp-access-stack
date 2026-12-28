"""Linux-only VM1 laboratory kernel barrier. No entry point, enrollment or grant.

The trusted administrator must establish a clean boot, protected identities,
reserved opens and no inherited objects. Only PID 1 may keep the extra mark
descriptor. Never drain an orphaned group to recover a stalled caller.
"""
import array
import ctypes
import os
from pathlib import Path
import select
import socket
import stat
import struct
import time

from maintenance_with_sealed_slot import API, PRIVATE_LEDGER, RUNTIME
from vm1_authority import require, protected_directory
from sealed_slot import fingerprint
from vm1_package import plain_access
from vm1_provision import NODE, NODE_PIN, pinned
from vm1_reader_units import ReaderUnits

_OPEN = 0x10000
_CHILD = 0x08000000
_MARK = 1
_ONLYDIR = 8
_HEADER = struct.Struct("=IBBHQii")
_ANSWER = struct.Struct("=iI")
_ROOT = PRIVATE_LEDGER.parent
_API_CGROUP = "0::/system.slice/" + API + "\n"


def boottime():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME)


def _identity(info):
    return info.st_dev, info.st_ino


def _mount(directory, identity):
    # The directory must belong to the same direct ext4 filesystem in the
    # administrative namespace. Never accept an overlay as a direct mark.
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(directory, flags)
    try:
        info = os.fstat(fd)
        require(_identity(info) == identity)
        dev = f"{os.major(info.st_dev)}:{os.minor(info.st_dev)}".encode()
        metadata = Path(f"/proc/self/fdinfo/{fd}").read_bytes().splitlines()
        mount, = (line.split()[1] for line in metadata if line.startswith(b"mnt_id:"))
        require(mount.isdigit() and int(mount) > 0)
        rows = Path("/proc/self/mountinfo").read_bytes().splitlines()
        entry, = (line for line in rows if line.startswith(mount + b" "))
        fields, fs = entry.split(b" - ")
        require(fields.split()[2] == dev and fs.split()[0] == b"ext4")
        return mount
    finally:
        os.close(fd)


def _pid1_reference(fd):
    # KCMP_FILE on x86-64 checks the kernel's open file description. The
    # numeric descriptor in PID 1 may legitimately change at daemon-reload.
    require(os.uname().machine == "x86_64" and ctypes.sizeof(ctypes.c_void_p) == 8
            and Path("/proc/1/exe").samefile("/usr/lib/systemd/systemd"))
    lib = ctypes.CDLL(None, use_errno=True)
    link = os.readlink(f"/proc/self/fd/{fd}")
    require(link == "anon_inode:[fanotify]")
    found = 0
    for candidate in os.listdir("/proc/1/fd"):
        try:
            target = os.readlink("/proc/1/fd/" + candidate)
        except FileNotFoundError:
            continue
        if target == link:
            result = lib.syscall(312, os.getpid(), 1, 0, fd, int(candidate))
            require(result >= 0)
            found += int(result == 0)
    require(found == 1)


class PinnedTask:
    def __init__(self, pid):
        require(type(pid) is int and 1 < pid < 2**31 and pid != os.getpid())
        self.pid = pid
        self.fd = os.pidfd_open(pid)
        self.pending = select.poll()
        self.pending.register(self.fd, select.POLLIN)
        self.path = Path("/proc", str(pid))
        if not self.alive():
            self.close()
            raise ValueError("writer process unavailable")

    def alive(self):
        return self.fd is not None and not self.pending.poll(0)

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None


def _reader(task, uid):
    p = task.path
    require(task.alive() and (p / "cgroup").read_text("ascii") == _API_CGROUP
            and (p / "exe").samefile(NODE) and (p / "root").samefile("/")
            and (p / "root" / _ROOT.relative_to("/")).samefile(_ROOT))
    script = RUNTIME / "current/services/oracle-release-orchestrator/dist/server.js"
    invocation = b"node\0" + bytes(script) + b"\0"
    with (p / "cmdline").open("rb", buffering=0) as source:
        require(source.read(len(invocation) + 1) == invocation)
    expected = {"Uid": [str(uid)]*4, "Gid": [str(uid)]*4, "Groups": [str(uid)],
                "NoNewPrivs": ["1"], **dict.fromkeys(("CapEff","CapPrm","CapBnd","CapAmb","CapInh"), ["0"*16])}
    rows = {}
    for line in (p / "status").read_text("ascii").splitlines():
        name, _, value = line.partition(":")
        if name in expected:
            require(name not in rows)
            rows[name] = value.split()
    require(rows == expected and task.alive())


class LedgerBarrier:
    """One boot. Start before either reader, store the group in PID 1 before READY.

    The caller independently verifies the authenticated supervisor and the one
    reader start decision. All other processes receive FAN_DENY. This is only
    an open barrier. DAC, MAC, a closed start policy, a trusted privileged
    boundary and exclusion of inherited access are mandatory throughout.
    """
    def __init__(self, *, reader_uid):
        require(type(reader_uid) is int and 61184 <= reader_uid <= 65519
                and os.geteuid() == os.getegid() == 0 and (Path("/proc/self/ns/pid")).samefile("/proc/1/ns/pid"))
        self.boot, self.uid = ReaderUnits.boot_id(), reader_uid
        self.api = self.parent = self.launch = None
        self.broken, self.ready, self.sent = False, False, False
        self.permitted = self.denied = 0
        protected_directory(_ROOT.parent)
        st = _ROOT.lstat()
        require(stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o700 and _ROOT.resolve(strict=True)==_ROOT)
        self.root = _identity(st)
        self.mount = _mount(_ROOT, self.root)
        protected_directory(NODE.parent)
        pinned(NODE, NODE_PIN, 0o755)
        self.node = fingerprint(NODE.lstat())
        self._directory()
        # Mark the directory before opening an existing ledger. A separate
        # inode mark covers a hardlink outside the directory as well.
        libc = ctypes.CDLL(None, use_errno=True)
        self.fd = libc.fanotify_init(1 | 2 | 4, os.O_RDONLY | os.O_CLOEXEC)
        require(self.fd > 2 and not os.get_inheritable(self.fd))
        self._mark = libc.fanotify_mark
        self._mark.argtypes = (ctypes.c_int, ctypes.c_uint, ctypes.c_uint64, ctypes.c_int, ctypes.c_char_p)
        require(self._mark(self.fd, _MARK | _ONLYDIR, _OPEN | _CHILD, -100, bytes(_ROOT)) == 0)
        self.main = None
        if os.path.lexists(PRIVATE_LEDGER):
            self.pin_main()
        self._directory()

    def _directory(self):
        st = _ROOT.lstat()
        plain_access(_ROOT)
        require("system.posix_acl_default" not in os.listxattr(_ROOT, follow_symlinks=False)
                and fingerprint(NODE.lstat()) == self.node)
        require(_identity(st) == self.root and stat.S_ISDIR(st.st_mode)
                and stat.S_IMODE(st.st_mode) == 0o700 and st.st_uid in (0, self.uid, 65534)
                and st.st_gid == st.st_uid and self.boot == ReaderUnits.boot_id())

    def pin_main(self):
        st = PRIVATE_LEDGER.lstat()
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_dev == self.root[0]
                and self.main in (None, _identity(st)))
        if self.main is None:
            self.main = _identity(st)
            require(self._mark(self.fd, _MARK, _OPEN, -100, bytes(PRIVATE_LEDGER)) == 0)
        require(_identity(PRIVATE_LEDGER.lstat()) == self.main)

    def store(self, notify):
        require(not self.ready and not self.broken and not self.sent and notify.family == socket.AF_UNIX)
        self.sent = True
        message = b"FDSTORE=1\nFDPOLL=0\nFDNAME=vm1-ledger-fence"
        require(notify.sendmsg([message], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i",[self.fd]))]) == len(message))

    def armed(self):
        # Called only after independent confirmation that PID 1 holds the
        # group with FileDescriptorStorePreserve=yes. Never rearm after loss.
        require(not self.ready and not self.broken and self.sent)
        self._directory()
        _pid1_reference(self.fd)
        self.ready = True

    def retained(self):
        """Repeat before and after an independent challenge. Loss is final."""
        try:
            require(self.ready and not self.broken)
            _pid1_reference(self.fd)
            require(self.mount == _mount(_ROOT, self.root))
            self._directory()
            if self.main is not None:
                self.pin_main()
            if self.parent is not None:
                require(self.parent.alive())
        except BaseException:
            self.withdraw()
            raise

    def bind(self, task):
        """Only an independently approved, already pinned task may enter."""
        try:
            self.retained()
            require(self.parent is None and self.launch is None
                    and (self.api is None or not self.api.alive())
                    and type(task) is PinnedTask and task.alive())
            self.parent = task
        except BaseException:
            self.withdraw()
            raise

    def release(self):
        """A controlled offline handoff. Never call this on a lost client."""
        if self.broken:
            return
        try:
            self.retained()
            require(self.parent is not None and self.parent.alive() and self.launch is None
                    and (self.api is None or not self.api.alive()))
            self.parent = None
        except BaseException:
            self.withdraw()
            raise

    def withdraw(self):
        self.broken = True
        self.parent = self.launch = None

    def allow_next_api(self, deadline_ns):
        require(self.ready and not self.broken and self.parent is not None and self.parent.alive()
                and type(deadline_ns) is int and boottime() < deadline_ns <= boottime() + 10_000_000_000
                and self.launch is None)
        if self.api is not None:
            require(not self.api.alive())
            self.api.close()
            self.api = None
        self.launch = deadline_ns

    def _permit(self, pid, target):
        if not self.ready or self.broken:
            return False
        if self.parent is None:
            return False
        if not self.parent.alive():
            self.withdraw()
            return False
        self._directory()
        meta = os.fstat(target)
        if stat.S_ISDIR(meta.st_mode):
            return False
        require(stat.S_ISREG(meta.st_mode) and meta.st_dev == self.root[0] and meta.st_nlink == 1)
        if self.parent is not None and self.parent.pid == pid and self.parent.alive():
            require(self.parent.path.stat().st_uid == 0 and self.parent.alive())
            return True
        if self.api is not None:
            if pid != self.api.pid or not self.api.alive():
                return False
            _reader(self.api, self.uid)
            return True
        if self.launch is None or self.parent is None or not self.parent.alive() or boottime() >= self.launch:
            return False
        trial = PinnedTask(pid)
        try:
            try:
                _reader(trial, self.uid)
            except (ValueError, OSError):
                return False
            require(self.parent.alive() and boottime() < self.launch)
            self.api, self.launch, trial = trial, None, None
            return True
        finally:
            if trial is not None:
                trial.close()

    def mediate(self):
        # A short batch allows the outer poll loop to prioritize withdrawal
        # over further opens. Unknown events permanently break this epoch.
        try:
            raw = os.read(self.fd, _HEADER.size)
        except BlockingIOError:
            return
        if len(raw) != _HEADER.size:
            self.withdraw()
            raise ValueError("incomplete fanotify event")
        size, version, _, meta, mask, target, pid = _HEADER.unpack(raw)
        try:
            require(target >= 0 and size == meta == _HEADER.size and version == 3
                    and mask == _OPEN and pid > 1)
            allowed = self._permit(pid, target)
            if allowed and (self.parent is None or not self.parent.alive()):
                self.withdraw()
                allowed = False
            reply = _ANSWER.pack(target, 1 if allowed else 2)
            require(os.write(self.fd, reply) == len(reply))
            self.permitted += int(allowed)
            self.denied += int(not allowed)
        except BaseException:
            self.withdraw()
            raise
        finally:
            if target >= 0:
                os.close(target)
