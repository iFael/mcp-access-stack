"""Linux change witness for one disabled first-update window. Never a grant.

The independent host still has to remember revocations across processes,
cover the intervals outside the watch and fence every effect. Two reads,
even with a quiet event queue, cannot establish writer exclusion.
"""
from contextlib import contextmanager
import ctypes
from dataclasses import replace
import os
import select

from sealed_slot import fingerprint
from vm1_authority import Authority, protected_bytes, protected_directory, require


# Linux inotify. Watch mutations of the two directories and their direct
# entries. Even a write-enabled close, dropped watch or overflow ends the
# window. Ordinary read-only access must not invalidate the evidence.
MODIFY, ATTRIB, CLOSE_WRITE = 0x02, 0x04, 0x08
MOVED_FROM, MOVED_TO, CREATE, DELETE = 0x40, 0x80, 0x100, 0x200
DELETE_SELF, MOVE_SELF, UNMOUNT = 0x400, 0x800, 0x2000
ONLYDIR, DONT_FOLLOW, MASK_CREATE = 0x01000000, 0x02000000, 0x10000000
MASK = (MODIFY | ATTRIB | CLOSE_WRITE | MOVED_FROM | MOVED_TO | CREATE | DELETE |
        DELETE_SELF | MOVE_SELF | UNMOUNT | ONLYDIR | DONT_FOLLOW | MASK_CREATE)


def _subscribe(libc, fd, root):
    add = libc.inotify_add_watch
    add.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32)
    add.restype = ctypes.c_int
    wd = add(fd, os.fsencode(root), MASK)
    require(wd >= 0)
    return wd


class _Reader:
    def __init__(self, fd, roots):
        self.roots = roots
        self.authority = None
        self.pid = os.getpid()
        self.pending = select.poll()
        self.pending.register(fd, select.POLLIN)
        self.live = True

    def check(self):
        require(self.live)
        self.live = False
        require(os.getpid() == self.pid)
        for path, stamp in self.roots.items():
            protected_directory(path)
            require(fingerprint(path.lstat()) == stamp)
        # Never dequeue, reset or re-arm a notification. POLLERR, HUP and
        # NVAL are failures as well. Any exception permanently closes us.
        require(not self.pending.poll(0))
        self.live = True

    def __call__(self, path):
        self.check()
        self.live = False
        require(path.parent in self.roots)
        data = protected_bytes(path)
        self.live = True
        self.check()
        return data


def watch_for(authority):
    reader = authority.read
    require(type(reader) is _Reader and reader.authority is authority)
    reader.check()
    return reader.check


@contextmanager
def watch_decisions(authority):
    """Observe already provisioned protected files for one parent and one phase."""
    require(type(authority) is Authority and authority.read is protected_bytes)
    authority.check_context()
    roots = {}
    for root in (authority.decisions, authority.administration):
        protected_directory(root)
        roots[root] = fingerprint(root.lstat())
    libc = ctypes.CDLL(None)
    init = libc.inotify_init1
    init.argtypes = (ctypes.c_int,)
    init.restype = ctypes.c_int
    fd = init(os.O_NONBLOCK | os.O_CLOEXEC)
    require(fd >= 0)
    reader = None
    try:
        require(len({_subscribe(libc, fd, root) for root in roots}) == 2)
        reader = _Reader(fd, roots)
        reader.authority = replace(authority, read=reader)
        reader.check()
        yield reader.authority
        reader.check()
    finally:
        if reader is not None:
            reader.live = False
        os.close(fd)
