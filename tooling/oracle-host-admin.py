#!/usr/bin/python3
"""Independently enrolled Oracle host administrator. Fixed operations only."""
import fcntl
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import tempfile

SIZE = 4 * 1024**3
HOST = "mcp-access-stack-free-2"
ENTRY = "/swapfile none swap sw 0 0"
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C", "LC_ALL": "C", "HOME": "/root"}


class Blocked(Exception):
    pass


def trusted(path, mode=None, owner=0):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1:
        raise Blocked("untrusted_file")
    if info.st_mode & 0o022 or (mode is not None and stat.S_IMODE(info.st_mode) != mode):
        raise Blocked("untrusted_file")
    return info


def execute(args):
    return subprocess.run(args, env=ENV, cwd="/", stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          text=True, timeout=120, check=True).stdout


class SwapAdmin:
    # Dependency injection is for tests only. The executable accepts no paths,
    # sizes, executable names, environment overrides, or arbitrary arguments.
    def __init__(self, root=Path("/"), run=execute, owner=0, hostname=socket.gethostname):
        self.root = root
        self.run = run
        self.owner = owner
        self.hostname = hostname
        self.mutated = False
        self.file = root / "swapfile"
        self.fstab = root / "etc/fstab"
        self.swaps = root / "proc/swaps"
        self.state = root / "var/lib/mcp-v3-oracle-admin"

    def snapshot(self):
        trusted(self.fstab, owner=self.owner)
        content = self.fstab.read_bytes()
        if len(content) > 64 * 1024:
            raise Blocked("fstab_too_large")
        entries = [line.split() for line in content.decode("utf-8").splitlines()
                   if line.strip() and not line.lstrip().startswith("#")]
        swap_entries = [line for line in entries if len(line) >= 3 and line[2] == "swap"]
        active = [line.split()[0] for line in self.swaps.read_text().splitlines()[1:] if line.strip()]
        exists = self.file.exists() or self.file.is_symlink()
        if exists:
            info = trusted(self.file, 0o600, self.owner)
            if info.st_size != SIZE:
                raise Blocked("swap_size_drift")
        return content, swap_entries, active, exists

    def ensure(self):
        if self.hostname() != HOST:
            raise Blocked("wrong_host")
        for directory in (self.root, self.fstab.parent, self.state.parent.parent, self.state.parent):
            info = directory.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != self.owner or info.st_mode & 0o022:
                raise Blocked("untrusted_directory")
        self.state.mkdir(mode=0o700, exist_ok=True)
        info = self.state.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != self.owner or stat.S_IMODE(info.st_mode) != 0o700:
            raise Blocked("untrusted_state")
        fd = os.open(self.state / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "r+b") as lock:
            lock_info = os.fstat(lock.fileno())
            if not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid != self.owner or stat.S_IMODE(lock_info.st_mode) != 0o600 or lock_info.st_nlink != 1:
                raise Blocked("untrusted_lock")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            original, entries, active, exists = self.snapshot()
            if exists and entries == [ENTRY.split()] and active == ["/swapfile"]:
                return {"status": "active", "bytes": SIZE}
            # Never overwrite an existing or partially applied configuration.
            if exists or entries or active:
                raise Blocked("existing_or_partial_swap")
            if self.run(["/usr/bin/findmnt", "-n", "-o", "FSTYPE", "/"]).strip() != "ext4":
                raise Blocked("unsupported_filesystem")
            space = os.statvfs(self.root)
            if space.f_bavail * space.f_frsize < SIZE + 2 * 1024**3:
                raise Blocked("insufficient_disk")
            fstab_stat = trusted(self.fstab, owner=self.owner)
            if os.listxattr(self.fstab):
                raise Blocked("fstab_extended_attributes")
            # Atomic exclusive creation; no truncate/overwrite of another file.
            fd = os.open(self.file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            self.mutated = True
            with os.fdopen(fd, "wb") as stream:
                os.posix_fallocate(stream.fileno(), 0, SIZE)
                stream.flush()
                os.fsync(stream.fileno())
            trusted(self.file, 0o600, self.owner)
            self.run(["/usr/sbin/mkswap", str(self.file)])
            self.run(["/usr/sbin/swapon", str(self.file)])
            # Preserve existing fstab contents and mode. Refuse observed drift.
            # The administrator must not concurrently edit fstab during enrollment.
            with tempfile.NamedTemporaryFile(dir=self.fstab.parent, prefix=".mcp-fstab-", delete=False) as stage:
                stage_path = Path(stage.name)
                try:
                    os.fchmod(stage.fileno(), stat.S_IMODE(fstab_stat.st_mode))
                    os.fchown(stage.fileno(), fstab_stat.st_uid, fstab_stat.st_gid)
                    stage.write(original + (b"" if not original or original.endswith(b"\n") else b"\n") + ENTRY.encode() + b"\n")
                    stage.flush()
                    os.fsync(stage.fileno())
                    now = trusted(self.fstab, owner=self.owner)
                    if (now.st_dev, now.st_ino, now.st_mtime_ns) != (fstab_stat.st_dev, fstab_stat.st_ino, fstab_stat.st_mtime_ns) or self.fstab.read_bytes() != original:
                        raise Blocked("fstab_changed")
                    os.replace(stage_path, self.fstab)
                    directory = os.open(self.fstab.parent, os.O_RDONLY | os.O_DIRECTORY)
                    try:
                        os.fsync(directory)
                    finally:
                        os.close(directory)
                finally:
                    stage_path.unlink(missing_ok=True)
            _, final_entries, final_active, final_exists = self.snapshot()
            if not final_exists or final_entries != [ENTRY.split()] or final_active != ["/swapfile"]:
                raise Blocked("reconcile_required")
            return {"status": "active", "bytes": SIZE}


def main():
    if os.geteuid() != 0 or sys.argv[1:] != ["ensure-swap-4g"]:
        print('{"status":"blocked","diagnostic":"invalid_operation"}')
        return 1
    admin = SwapAdmin()
    try:
        print(json.dumps(admin.ensure(), separators=(",", ":")))
        return 0
    except Blocked as error:
        result = {"status": "outcome_unknown", "diagnostic": "inspect_before_retry"} if admin.mutated else {"status": "blocked", "diagnostic": str(error)}
        print(json.dumps(result, separators=(",", ":")))
        return 1
    except Exception:
        # A subprocess or disk operation might already have changed the host.
        # Never echo subprocess output, secrets, or retry automatically.
        print('{"status":"outcome_unknown","diagnostic":"inspect_before_retry"}')
        return 1


if __name__ == "__main__":
    sys.exit(main())
