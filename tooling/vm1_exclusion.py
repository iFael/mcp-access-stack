"""Local observations for the independent Linux parent, never an authorization.

Inspect metadata only. A point-in-time scan supplements the maintenance
lease, writer policy and SQLite locking. It cannot prevent a future open.
"""
from contextlib import contextmanager
import errno
import fcntl
import io
import os
from pathlib import Path
import select
import stat
import threading

from maintenance_with_sealed_slot import API, DIGEST, STATE, maintenance_file, matches
from sealed_pid1 import INVOCATION
from sealed_slot import fingerprint
from vm1_authority import protected_directory, require
from vm1_provision import READER_PROPS, exists, show

PROC = Path("/proc")
RESERVATION = Path("/etc/mcp-access-stack/update-control/worker-reservation")
BINDING = "68a4c956-49c6-42f7-97e2-3cdfa40956ed.json"


def _empty_view(directory):
    # A detached per-invocation directory can still contain the reader's
    # live binding after the next startup directory becomes empty.
    require(not exists(directory.with_name("worker-reservation-held")))
    parent = directory.parent.lstat()
    require(stat.S_ISDIR(parent.st_mode))
    child = None
    if exists(directory):
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and not exists(directory / BINDING))
        child = fingerprint(info)
    return fingerprint(parent), child


def no_worker_decision():
    # The installed API may consume a decision on its *next* startup, before
    # health can be observed. Even an unreadable or dangling binding blocks.
    protected_directory(RESERVATION.parent)
    view = _empty_view(RESERVATION)
    if view[1] is not None:
        protected_directory(RESERVATION)
    require(_empty_view(RESERVATION) == view)


def reader_worker_view(proc):
    # The real reader may see a private mount. Check metadata in both
    # namespaces under the pinned process lifetime, never decision contents.
    expected = _empty_view(RESERVATION)
    seen = _empty_view(proc / "root" / RESERVATION.relative_to("/"))
    require(expected == seen == _empty_view(RESERVATION))
    return expected


def verify_proc(*, same_mount=True):
    require(type(same_mount) is bool and os.geteuid() == 0
            and (PROC / "1/exe").samefile("/usr/lib/systemd/systemd")
            and (PROC / "self/ns/pid").samefile(PROC / "1/ns/pid")
            and (not same_mount or (PROC / "self/ns/mnt").samefile(PROC / "1/ns/mnt")))
    with (PROC / "self/mounts").open("rb") as mounts:
        entries = [row for row in map(bytes.split, mounts) if row[1] == b"/proc"]
    require(len(entries) == 1 and entries[0][2] == b"proc" and
            not any(o.startswith(b"hidepid=") and o not in (b"hidepid=off", b"hidepid=0")
                    for o in entries[0][3].split(b",")))


def kernel_lock(path):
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


class RetainedMaintenance:
    """Keep the old writer out across distinct, independently approved actions.

    This local lock is necessary, never evidence of the independent writer
    policy. It cannot grant an action or survive a process exit.
    """
    def __init__(self, handle):
        require(type(handle) is io.BufferedReader)
        self._handle = handle
        self._owner = os.getpid(), threading.current_thread()
        self._stamp = kernel_lock(STATE / "maintenance.lock")
        self._root = fingerprint(STATE.lstat())
        self._pin = self._legacy = None
        self._valid = True
        self._busy = False

    def check(self, root, *, pin=None):
        try:
            require(self._valid and root == STATE and self._owner == (os.getpid(), threading.current_thread()))
            protected_directory(STATE)
            require(fingerprint(STATE.lstat()) == self._root and self._handle.fileno() == self._stamp[0]
                    and kernel_lock(STATE / "maintenance.lock") == self._stamp)
            if pin is not None:
                require(matches(DIGEST, pin) and self._pin in (None, pin))
                self._pin = pin
            require(self._valid)
        except BaseException:
            self._valid = False
            raise

    def check_legacy(self):
        # A local proof about these two entry points cannot replace the
        # administrator's live policy against independent writers.
        self.check(STATE)
        try:
            from vm1_legacy_guard import suspended
            current = suspended()
            require(current is not None and self._legacy in (None, current))
            self._legacy = current
            self.check(STATE)
        except BaseException:
            self._valid = False
            raise

    @contextmanager
    def borrow(self, root):
        self.check(root)
        if self._busy:
            self._valid = False
            raise ValueError("maintenance already in use")
        self._busy = True
        try:
            yield self._handle
        finally:
            self._busy = False
            self.check(root)


@contextmanager
def _retain(handle):
    lease = RetainedMaintenance(handle)
    try:
        lease.check(STATE)
        yield lease
        lease.check(STATE)
    finally:
        lease._valid = False


@contextmanager
def guarded_maintenance(handle):
    """Same-process handoff after the administrator seals the already locked inode."""
    with _retain(handle) as lease:
        lease.check_legacy()
        yield lease
        lease.check_legacy()


@contextmanager
def retain_maintenance():
    """Unsealed rehearsal only. A live control check will refuse this file."""
    protected_directory(STATE)
    with maintenance_file(STATE, existing=True) as handle:
        if handle is None:
            raise BlockingIOError("maintenance busy")
        with _retain(handle) as lease:
            yield lease


def numbers(folder):
    with os.scandir(folder) as entries:
        return {e.name for e in entries if e.name.isascii() and e.name.isdecimal()}


def unrelated(task, targets, allowed_fd):
    # Per-task FD tables can diverge. Never open another process's FD.
    with os.scandir(task / "fd") as entries:
        for entry in entries:
            try:
                info = entry.stat()
            except FileNotFoundError:
                continue  # descriptor closed during enumeration
            if stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) in targets:
                require(entry.name == allowed_fd)
    # A mapping can survive the descriptor. Do not retain or return paths.
    with (task / "maps").open("rb") as mappings:
        for line in mappings:
            fields = line.split(None, 5)
            require(len(fields) >= 5)
            major, minor = fields[3].split(b":")
            dev = os.makedev(int(major, 16), int(minor, 16))
            require((dev, int(fields[4])) not in targets)


def exclusive(rows, *, reader=None, locked=None):
    """Online only the pinned API is allowed. Offline only our OFD lock is."""
    verify_proc()
    targets = {(row[0], row[1]) for row in rows}
    require((reader is None) != (locked is None))
    if locked is not None:
        require(len(rows) == 1 and type(locked) is int and locked >= 0)
        info = os.fstat(locked)
        require(stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) in targets)
    else:
        require(len(rows) == len(targets) == 3 and type(reader) is str and reader.isdecimal())
    me = str(os.getpid())
    processes = numbers(PROC)
    require(me in processes and (reader is None or reader in processes))
    for pid in processes:
        if pid == reader:
            continue
        tasks = PROC / pid / "task"
        try:
            threads = numbers(tasks)
            require(pid in threads)
            for tid in threads:
                item = tasks / tid
                try:
                    unrelated(item, targets, str(locked) if locked is not None and pid == me else None)
                except (FileNotFoundError, ProcessLookupError):
                    require(not exists(item))
            require(numbers(tasks) <= threads)
        except (FileNotFoundError, ProcessLookupError):
            require(not exists(PROC / pid))
    # An unobserved new process, inaccessible procfs or changed namespace is
    # uncertainty. The caller decides whether an effect is still possible.
    require(numbers(PROC) <= processes)
    verify_proc()


def running_api():
    rc, row, _ = show(API, READER_PROPS)
    pid, invocation = row["MainPID"], row["InvocationID"]
    require(rc == 0 and row["LoadState"] == "loaded" and row["NeedDaemonReload"] == "no"
            and row["FragmentPath"] == "/etc/systemd/system/" + API
            and row["ActiveState"] == "active" and row["SubState"] == "running"
            and row["Result"] == "success" and pid.isascii() and pid.isdecimal()
            and 1 < int(pid) < 2**31 and pid == str(int(pid))
            and INVOCATION.fullmatch(invocation) is not None and invocation != "0"*32)
    return pid, invocation


def active_reader(rows, *, stopping=None):
    # Reuse the API verifier's Node and descriptor checks. This verifies
    # ownership only. It never opens a socket or a database connection.
    from vm1_reader_probe import owner
    def identity():
        if stopping is None:
            return running_api()
        from vm1_reader_units import reversal_rows
        pid, invocation = reversal_rows(stopping)[0][3:5]
        require(1 < int(pid) < 2**31 and pid == str(int(pid)))
        return pid, invocation

    pid, invocation = identity()
    handle = os.pidfd_open(int(pid))
    try:
        lifetime = select.poll()
        lifetime.register(handle, select.POLLIN)
        process = PROC / pid
        require(not lifetime.poll(0) and owner(process) == rows)
        view = reader_worker_view(process)
        exclusive(rows, reader=pid)
        require(identity() == (pid, invocation) and owner(process) == rows
                and reader_worker_view(process) == view and not lifetime.poll(0))
        return pid, invocation
    finally:
        os.close(handle)
