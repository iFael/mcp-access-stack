"""Owner-operated, inactive first-VM1 identity preparation. Import only.

Publish one complete systemd drop-in directory without replacing any name.
Never edit a login database, run a service, issue a grant or touch the ledger.
"""
from contextlib import ExitStack
import fcntl
import os
from pathlib import Path
import socket
import stat
import sys
import zipfile

from maintenance_with_sealed_slot import pointer_maintenance_lock
from sealed_slot import fingerprint, identity
from vm1_authority import compact, digest, protected_directory, require
from vm1_exclusion import kernel_lock, verify_proc
from vm1_layout import _Layout, _directory, _handle, _plain
from vm1_package import publish_directory, read_file
from vm1_provision import BUNDLE, PAYLOAD, Manager, Provision, exists, write_new
import vm1_role_checks as checks

STAGE = "ff3de106508485cbdec50cb0999cf0c8de5dbdfff6ef89cdf2e8cd8fd99feb19"
STAGE_OWNER = (872, 872)


def _records():
    records = {}
    for name, number in checks.ROLES:
        user = dict(userName=name, uid=number, gid=number, disposition="system",
                    locked=True, shell="/usr/sbin/nologin", homeDirectory="/nonexistent")
        group = dict(groupName=name, gid=number, disposition="system")
        for suffix, content in ((".user", user), (".group", group)):
            records[name + suffix] = compact(content) + b"\n"
            records[str(number) + suffix] = name + suffix
    return records


def _tree(folder):
    info = _directory(folder, 0o755, os.getegid())
    files = _records()
    require(info.st_dev == folder.parent.lstat().st_dev and set(os.listdir(folder)) == set(files))
    children = []
    for name, expected in files.items():
        path = folder / name
        old = path.lstat()
        if type(expected) is bytes:
            _plain(path)
            require(read_file(path, 512, published=True) == expected)
        else:
            require(stat.S_ISLNK(old.st_mode) and old.st_nlink == 1 and old.st_uid == os.geteuid()
                    and old.st_gid == os.getegid() and os.readlink(path) == expected)
        require(fingerprint(path.lstat()) == fingerprint(old))
        children.append((name, fingerprint(old)))
    require(fingerprint(info) == fingerprint(folder.lstat()))
    return fingerprint(info), children


def _scratch(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
            and (info.st_uid, info.st_gid) == STAGE_OWNER and info.st_dev == path.parent.lstat().st_dev)
    _plain(path)
    require(not any(path.iterdir()) and fingerprint(path.lstat()) == fingerprint(info))
    return fingerprint(info)


def _account_lock(stack, path):
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_size == 0
            and before.st_uid == os.geteuid() and before.st_gid == os.getegid()
            and stat.S_IMODE(before.st_mode) == 0o600)
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
    stack.callback(os.close, fd)
    fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    require(fingerprint(before) == fingerprint(os.fstat(fd)) == fingerprint(path.lstat()))
    return fd


def _held(fd, path):
    info = os.fstat(fd)
    key = f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}:{info.st_ino}"
    with Path("/proc/self/fdinfo", str(fd)).open(encoding="ascii") as rows:
        locks = [line.split() for line in rows if line.startswith("lock:")]
    require(locks == [["lock:", "1:", "POSIX", "ADVISORY", "WRITE", str(os.getpid()), key, "0", "EOF"]]
            and fingerprint(info) == fingerprint(path.lstat()))


class _Accounts:
    def __init__(self, layout):
        self.layout = layout
        self.root = root = layout.tx.root
        self.userdb = root / "etc/userdb"
        self.staging = root / "etc/.mcp-vm1-roles.pending"
        self.scratch = root / "run/mcp-vm1-private-stage"
        self.check = "initial"

    def _state(self):
        require(not exists(self.staging))
        if not exists(self.userdb):
            require(not exists(self.scratch))
            return None
        return _tree(self.userdb), _scratch(self.scratch)

    def _publish(self, guard, etcfd):
        self.staging.mkdir(mode=0o700)
        with ExitStack() as stack:
            directory = _handle(stack, self.staging)
            _directory(self.staging, 0o700, os.getegid())
            for name, data in _records().items():
                if type(data) is bytes:
                    write_new(self.staging / name, data, 0o644)
                else:
                    os.symlink(data, name, dir_fd=directory)
            os.fchmod(directory, 0o755)
            os.fsync(directory)
            stamp, files = _tree(self.staging)
            guard()
            require(not exists(self.scratch) and _tree(self.staging) == (stamp, files))
            checks.names(False)
            guard()
            publish_directory(self.staging, self.userdb)
            os.fsync(etcfd)
            tree = _tree(self.userdb)
            require(tree[1] == files and tree[0][:5] == stamp[:5]
                    and fingerprint(os.fstat(directory)) == tree[0])
            return tree

    def _retire(self, tree, scratch, etcfd, runfd):
        # No destructive recursive cleanup. Unpublish only the original exact
        # directory, and check its identity again before deleting each entry.
        checks.idle()
        require(_tree(self.userdb) == tree and not exists(self.staging))
        if scratch is not None:
            require(_scratch(self.scratch) == scratch)
            os.rmdir(self.scratch.name, dir_fd=runfd)
            os.fsync(runfd)
        require(not exists(self.scratch) and _tree(self.userdb) == tree)
        publish_directory(self.userdb, self.staging)
        os.fsync(etcfd)
        after = _tree(self.staging)
        require(after[1] == tree[1] and after[0][:5] == tree[0][:5])
        checks.names(False)
        with ExitStack() as stack:
            folder = _handle(stack, self.staging)
            require(fingerprint(os.fstat(folder)) == after[0])
            for name, stamp in tree[1]:
                require(fingerprint(os.stat(name, dir_fd=folder, follow_symlinks=False)) == stamp)
                os.unlink(name, dir_fd=folder)
            os.fsync(folder)
            require(os.path.samestat(os.fstat(folder), self.staging.lstat()))
            os.rmdir(self.staging.name, dir_fd=etcfd)
            os.fsync(etcfd)

    def run(self, action, expected=None):
        require(action in ("inspect", "prepare", "withdraw"))
        self.check = "layout"
        outer = self.layout._outer()
        state = self.layout.tx.state
        with pointer_maintenance_lock(state, existing=True) as lock, ExitStack() as stack:
            require(fingerprint(lock) == outer[1] and self.layout._outer() == outer)
            held = kernel_lock(state / "maintenance.lock")
            paths = (self.userdb.parent, self.scratch.parent)
            for p in paths:
                _directory(p, 0o755, os.getegid())
            etcfd, runfd = handles = tuple(_handle(stack, p) for p in paths)
            self.check = "account_lock"
            path = self.userdb.parent / ".pwd.lock"
            fd = _account_lock(stack, path)

            def baseline():
                self.check = "baseline"
                for p, handle in zip(paths, handles):
                    require(os.path.samestat(_directory(p, 0o755, os.getegid()), os.fstat(handle)))
                _held(fd, path)
                require(kernel_lock(state / "maintenance.lock") == held)
                installed = self.layout._observe()
                require(all(installed))
                result = (self.layout._baseline(), installed, checks.platform(), fingerprint(path.lstat()),
                          tuple(identity(os.fstat(h)) for h in handles))
                _held(fd, path)
                return result

            base = baseline()
            self.check = "state"
            initial = self._state()
            checks.names(initial is not None)
            checks.idle()

            def guard():
                require(baseline() == base)
                checks.idle()

            def stamp(observed):
                return digest(compact(["vm1-locked-roles-v1", base, observed, fingerprint(os.fstat(etcfd))]))

            guard()
            require(initial == self._state())
            if action == "inspect":
                require(expected is None)
                if initial is None:
                    return "absent", stamp(None)
                checks.locked()
                return "present", None

            require(type(expected) is str and expected == stamp(initial))
            require((action == "prepare") == (initial is None))
            self.check = "ownership"
            checks.inventory(self.root, self.scratch)
            guard()
            require(initial == self._state() and expected == stamp(initial))
            if action == "withdraw":
                checks.locked()
                self.check = "withdraw"
                self._retire(*initial, etcfd, runfd)
                guard()
                require(self._state() is None)
                return "roles_withdrawn", None

            self.check = "create"
            tree = self._publish(guard, etcfd)
            scratch = None
            try:
                self.check = "nss"
                checks.names(True)
                checks.locked()
                guard()
                self.check = "scratch"
                self.scratch.mkdir(mode=0o700)
                handle = _handle(stack, self.scratch)
                _directory(self.scratch, 0o700, os.getegid())
                os.fchown(handle, *STAGE_OWNER)
                os.fsync(handle)
                os.fsync(runfd)
                scratch = _scratch(self.scratch)
                require(fingerprint(os.fstat(handle)) == scratch)
                guard()
                checks.names(True)
                checks.locked()
                require(self._state() == (tree, scratch))
                return "roles_inactive", stamp((tree, scratch))
            except Exception:
                self.check = "unconfirmed"
                self._retire(tree, scratch, etcfd, runfd)
                require(self._state() is None)
                self.check = "retired"
                raise


def open_accounts():
    """Import from the independently verified, immutable administration archive only."""
    require(sys.flags.isolated == sys.flags.no_site == 1 and sys.dont_write_bytecode
            and sys.platform == "linux" and os.uname().machine == "x86_64"
            and os.getuid() == os.geteuid() == os.getgid() == os.getegid() == 0
            and socket.gethostname() == "mcp-access-stack")
    verify_proc()
    protected_directory(BUNDLE.parent)
    stage = read_file(BUNDLE.with_name("stage.pyz"), 196608)
    require(digest(stage) == STAGE)
    with zipfile.ZipFile(Path(__file__).parent, "r") as archive:
        data = {name: archive.read("payload/" + name) for name in PAYLOAD}
    return _Accounts(_Layout(Provision(Path("/"), data, Manager()), stage))
