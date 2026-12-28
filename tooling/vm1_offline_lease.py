"""Disabled Linux trial for the existing offline SQLite lock.

F_SETLEASE can detect a separate open file description that is absent from
every task's descriptor table, for example an undelivered SCM_RIGHTS message.
The probe releases before the next open. It cannot enforce exclusion
between checks, across a prepared wait, or while a reader is online.
There is no command, installation, permission to act or live host binding.
"""
import fcntl
import os
from pathlib import Path
import signal
import threading
import time

from maintenance_with_sealed_slot import PRIVATE_LEDGER, offline_ledger_stamp
from vm1_authority import require
from vm1_ledger import OfflineLedger
from vm1_membership import LIVE_MS


def _direct_mount(mount_id, device, rows, *, fixture):
    # OverlayFS can map an underlying inode without conflicting with a
    # lease on the overlay file. Match the held fd to one direct mount.
    require(mount_id.isdigit() and int(mount_id) > 0)
    entry, = (row for row in rows if row.startswith(mount_id + b" "))
    fields, fs = entry.split(b" - ")
    kind = fs.split()[0]
    require(fields.split()[2] == device and (kind == b"ext4" or fixture and kind == b"tmpfs"))


def _locks(fd, stamp, *, active):
    """Check the existing OFD lock without repairing or reacquiring it."""
    info = os.fstat(fd)
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    require((info.st_dev, info.st_ino) == stamp[:2] and not os.get_inheritable(fd)
            and flags & os.O_ACCMODE == os.O_RDWR and bool(flags & os.O_ASYNC) is active)
    resource = f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}:{info.st_ino}"
    expected = [["OFDLCK", "ADVISORY", "WRITE", "-1", resource, "1073741824", "1073742335"]]
    if active:
        expected.append(["LEASE", "ACTIVE", "WRITE", str(os.getpid()), resource, "0", "EOF"])
    with Path("/proc/self/fdinfo", str(fd)).open(encoding="ascii") as stream:
        rows = stream.readlines()
    actual = [line.split()[2:] for line in rows if line.startswith("lock:")]
    mount_id, = (line.split()[1] for line in rows if line.startswith("mnt_id:"))
    device = f"{os.major(info.st_dev)}:{os.minor(info.st_dev)}".encode("ascii")
    with Path("/proc/self/mountinfo").open("rb") as mounts:
        _direct_mount(mount_id.encode("ascii"), device, mounts, fixture=os.geteuid() != 0)
    # F_GETLEASE can report UNLCK for a lease still listed as BREAKING.
    require(actual == expected and fcntl.fcntl(fd, fcntl.F_GETSIG) == 0
            and fcntl.fcntl(fd, fcntl.F_GETOWN) == (os.getpid() if active else 0)
            and fcntl.fcntl(fd, fcntl.F_GETLEASE) == (fcntl.F_WRLCK if active else fcntl.F_UNLCK))


class OfflineLeaseTrial(OfflineLedger):
    """Probe while the original census runs, outside SQLite and hash opens.

    Use only in a dedicated, independently protected process with SIGIO
    ignored from startup. Never export or share the lock description. A
    duplicate of that same description does not conflict with a Linux lease.
    """

    def __init__(self, path):
        require(os.geteuid() != 0 or path == PRIVATE_LEDGER)
        super().__init__(path)
        self._owner = os.getpid(), threading.current_thread(), os.geteuid(), path
        self._fresh = self._valid = True

    def _context(self):
        # A conflicting open requests a break by signal. Never change a
        # process-wide disposition or ask the kernel to extend its timeout.
        require(self._owner == (os.getpid(), threading.current_thread(), os.geteuid(), self.path)
                and signal.getsignal(signal.SIGIO) == signal.SIG_IGN)

    def acquire(self):
        require(self._fresh and self._valid)
        self._fresh = False
        self._context()
        super().acquire()

    def close(self):
        self._valid = False
        super().close()

    def guard(self):
        require(self._valid)
        self._valid = False
        self._context()
        start = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
        fd = self.fd
        require(type(fd) is int and fd > 2 and offline_ledger_stamp(self.path) == self.stamp)
        _locks(fd, self.stamp, active=False)
        require(fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK) == 0)
        try:
            _locks(fd, self.stamp, active=True)
            super().guard()
            require(self.fd == fd)
            _locks(fd, self.stamp, active=True)
        finally:
            # Even an independent read-only open requests a downgrade.
            # Release before the ordinary immutable v5, hash and backup reads.
            require(fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_UNLCK) == 0)
        _locks(fd, self.stamp, active=False)
        self._context()
        require(offline_ledger_stamp(self.path) == self.stamp
                and 0 <= time.clock_gettime_ns(time.CLOCK_BOOTTIME) - start < LIVE_MS * 1_000_000)
        self._valid = True
