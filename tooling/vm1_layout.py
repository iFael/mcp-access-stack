"""Inactive first-update prerequisites. Import only, under independent administration.

No service changes, grants, account creation, decision, database or release access
beyond verifying the already running predecessor. No automatic repair or retry.
"""
from contextlib import ExitStack
import os
from pathlib import Path
import socket
import stat
import sys
import zipfile

from maintenance_with_sealed_slot import pointer_maintenance_lock
from sealed_slot import fingerprint, identity
from vm1_authority import compact, digest, require
from vm1_exclusion import kernel_lock, no_worker_decision
from vm1_provision import (
    BUNDLE, LEGACY_GROUP, LEGACY_RELEASE, PAYLOAD, Manager, Provision, enrolled_group,
    exists, legacy_records, pinned,
)

VERIFIER = "b2c91c417f91f3767b821111acafb9bea5b4a54228982805378a54240114c327"
ABSENT = (None, None, None)


def _plain(path):
    attrs = os.listxattr(path, follow_symlinks=False)
    require(not {"system.posix_acl_access", "system.posix_acl_default"}.intersection(attrs))


def _directory(path, mode, group):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == mode
            and info.st_uid == os.geteuid() and info.st_gid == group)
    _plain(path)
    return info


def _handle(stack, path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    stack.callback(os.close, fd)
    require(os.path.samestat(os.fstat(fd), path.lstat()))
    return fd


def _anonymous(stack, parent, stage):
    # Complete the byte check before the first persistent effect. No named
    # temporary, no following a destination symlink, no replacement fallback.
    fd = os.open(".", os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=parent)
    stack.callback(os.close, fd)
    require(os.write(fd, stage) == len(stage))
    os.fchmod(fd, 0o444)
    os.fsync(fd)
    info = os.fstat(fd)
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 0 and info.st_size == len(stage)
            and os.pread(fd, len(stage) + 1, 0) == stage)
    return fd


class _Layout:
    def __init__(self, provision, stage):
        self.tx, self.stage = provision, stage
        self.verifier = provision.root / BUNDLE.relative_to("/")
        self.sealed = provision.state / "sealed"
        self.artifacts = provision.slot.with_name("mcp-vm1-sealed-artifacts")
        self.program = self.verifier.with_name("stage.pyz")
        self.paths = self.sealed, self.artifacts, self.program

    def _outer(self):
        tx = self.tx
        tx.directory(tx.state)
        require(enrolled_group() == LEGACY_GROUP)
        outer = _directory(tx.state, 0o750, LEGACY_GROUP)
        lock = tx.state / "maintenance.lock"
        info = lock.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                and info.st_gid == LEGACY_GROUP and stat.S_IMODE(info.st_mode) == 0o600)
        _plain(lock)
        return identity(outer), fingerprint(info)

    def _history(self):
        root = self.tx.state
        receipts, successful = legacy_records(root, original=True)
        require(len(receipts) == 6 and len(successful) == 5 and successful.count(LEGACY_RELEASE[0]) == 1)
        # Include the identity of every other entry, including the old
        # snapshots, without opening any snapshot or ledger.
        others = sorted((p.name, fingerprint(p.lstat())) for p in root.iterdir() if p != self.sealed)
        snapshots = root / "snapshots"
        self.tx.directory(snapshots)
        info = snapshots.lstat()
        require(stat.S_IMODE(info.st_mode) == 0o700)
        copies = []
        for path in snapshots.iterdir():
            file = path.lstat()
            require(stat.S_ISREG(file.st_mode) and file.st_nlink == 1 and file.st_uid == os.geteuid())
            copies.append((path.name, fingerprint(file)))
        require(fingerprint(info) == fingerprint(snapshots.lstat()))
        return receipts, others, sorted(copies)

    def _baseline(self):
        tx = self.tx
        held = kernel_lock(tx.state / "maintenance.lock")
        outer = self._outer()
        require(outer[1] == held[1])
        no_worker_decision()
        for folder in (self.verifier.parent, self.artifacts.parent):
            tx.directory(folder)
            _plain(folder)
        for folder in (self.verifier.parent, *self.verifier.parent.parents):
            require(folder.stat().st_mode & 0o111 == 0o111)
            _plain(folder)
            if folder == tx.root:
                break
        pinned(self.verifier, VERIFIER, 0o400)
        _plain(self.verifier)
        readers, (receipts, link) = tx.prerequisites()
        require(link is not None and link[4] == LEGACY_GROUP and tx.observe() == "installed_inactive")
        history = self._history()
        require(history[0] == receipts)
        pins = (tx.slot, self.verifier, tx.node, tx.policy, tx.unit, *tx.readers.values(),
                tx.worker, *sorted(tx.worker.iterdir()))
        require(kernel_lock(tx.state / "maintenance.lock") == held)
        return (held[1], outer, readers, history, link, tuple(fingerprint(p.lstat()) for p in pins),
                tuple(identity(p.parent.lstat()) for p in self.paths), digest(self.stage))

    def _item(self, path):
        if not exists(path):
            return None
        if path == self.program:
            pinned(path, digest(self.stage), 0o444)
            info = path.lstat()
            _plain(path)
        else:
            info = _directory(path, 0o700, os.getegid())
            require(not any(path.iterdir()))
        require(info.st_dev == path.parent.lstat().st_dev and fingerprint(info) == fingerprint(path.lstat()))
        return fingerprint(info)

    def _observe(self):
        return tuple(self._item(p) for p in self.paths)

    def run(self, action, expected=None):
        require(action in ("inspect", "prepare", "withdraw"))
        outer = self._outer()
        with pointer_maintenance_lock(self.tx.state, existing=True) as lock, ExitStack() as stack:
            require(fingerprint(lock) == outer[1] and self._outer() == outer)
            held = kernel_lock(self.tx.state / "maintenance.lock")
            base = self._baseline()
            parents = tuple(_handle(stack, path.parent) for path in self.paths)
            items = self._observe()

            def guard():
                require(self._baseline() == base and self._observe() == items)
                for fd, path, prior in zip(parents, self.paths, base[-2]):
                    require(identity(os.fstat(fd)) == identity(path.parent.lstat()) == prior)
                require(kernel_lock(self.tx.state / "maintenance.lock") == held)

            def stamp():
                # Even an exact withdrawal changes the original parent's
                # ctime. Never replay an earlier absence after that cycle.
                return digest(compact(["vm1-inactive-layout-v1", base, items, fingerprint(self.tx.state.lstat())]))

            guard()
            if action == "inspect":
                require(expected is None)
                if items == ABSENT:
                    return "absent", stamp()
                return ("present" if all(items) else "partial"), None

            require(type(expected) is str and expected == stamp())
            if action == "prepare":
                require(items == ABSENT)
                stage_fd = _anonymous(stack, parents[2], self.stage)
                for index, (path, parent) in enumerate(zip(self.paths, parents)):
                    guard()
                    if path == self.program:
                        os.link("/proc/self/fd/" + str(stage_fd), path.name, dst_dir_fd=parent)
                        require(os.path.samestat(os.fstat(stage_fd), path.lstat()))
                    else:
                        os.mkdir(path.name, 0o700, dir_fd=parent)
                    os.fsync(parent)
                    item = self._item(path)
                    require(item is not None)
                    items = (*items[:index], item, *items[index+1:])
                guard()
                return "prepared_inactive", stamp()

            # Only an independently retained preparation receipt can identify
            # the three exact items. Inspection never issues a removal receipt.
            require(all(items))
            for index in (2, 1, 0):
                guard()
                path, parent = self.paths[index], parents[index]
                if path == self.program:
                    os.unlink(path.name, dir_fd=parent)
                else:
                    os.rmdir(path.name, dir_fd=parent)
                os.fsync(parent)
                items = (*items[:index], None, *items[index+1:])
            guard()
            return "withdrawn", None


def open_layout(stage_digest):
    """Use only from a verified, immutable administrator archive on VM1."""
    require(sys.flags.isolated == sys.flags.no_site == 1 and sys.dont_write_bytecode
            and sys.platform == "linux" and os.uname().machine == "x86_64"
            and os.getuid() == os.geteuid() == os.getgid() == os.getegid() == 0
            and socket.gethostname() == "mcp-access-stack")
    with zipfile.ZipFile(Path(__file__).parent, "r") as archive:
        stage = archive.read("stage.pyz")
        require(type(stage_digest) is str and digest(stage) == stage_digest)
        data = {name: archive.read("payload/" + name) for name in PAYLOAD}
    return _Layout(Provision(Path("/"), data, Manager()), stage)
