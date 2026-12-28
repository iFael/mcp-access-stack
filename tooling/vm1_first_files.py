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
import struct
import threading

from maintenance_with_sealed_slot import UUID, matches
from sealed_slot import fingerprint, identity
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
        self.fd = fd
        self.roots = roots
        self.authority = None
        self.pid = os.getpid()
        self.thread = threading.current_thread()
        self.pending = select.poll()
        self.pending.register(fd, select.POLLIN)
        self.live = True

    def check(self):
        require(self.live)
        self.live = False
        require(os.getpid() == self.pid and threading.current_thread() is self.thread)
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


def interruption_fd(authority):
    """Borrow the live mutation witness without reading or rearming it."""
    watch_for(authority)
    return authority.read.fd


@contextmanager
def _watch(authority):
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
        watches = {root: _subscribe(libc, fd, root) for root in roots}
        require(len(set(watches.values())) == 2)
        reader = _Reader(fd, roots)
        reader.authority = replace(authority, read=reader)
        reader.check()
        yield reader, fd, watches[authority.administration]
        reader.check()
    finally:
        if reader is not None:
            reader.live = False
        os.close(fd)


@contextmanager
def watch_decisions(authority):
    """Observe already provisioned protected files for a report only."""
    with _watch(authority) as (reader, _, _):
        yield reader.authority


_EVENT = struct.Struct("=iIII")


def _published(data, watch, names):
    """Only two creates, in order. A move can silently replace an entry.

    Older kernels can merge consecutive MOVED_TO events for the same name
    despite distinct cookies. A second CREATE requires removing or moving
    the old entry first. Neither that event nor MOVED_TO is accepted.
    """
    offset = 0
    for name in names:
        require(offset + _EVENT.size <= len(data))
        wd, mask, cookie, size = _EVENT.unpack_from(data, offset)
        offset += _EVENT.size
        require(wd == watch and mask == CREATE and cookie == 0
                and len(name) < size <= 256 and offset + size <= len(data)
                and data[offset:offset+size] == os.fsencode(name).ljust(size, b"\0"))
        offset += size
    require(offset == len(data))


def require_unwithdrawn(authority, approval):
    """The original approval ID stays retired even if old bytes reappear."""
    require(matches(UUID, approval))
    try:
        (authority.administration / ("withdrawn-" + approval + ".json")).lstat()
    except FileNotFoundError:
        return
    raise ValueError("retired decision")


@contextmanager
def watch_publication(authority, proof, request):
    """Keep the same watches across preparation, confirmation and consumption.

    A prior approval must already be retired. Accept only the independently
    staged proof and then active.json, without reopening an observation gap.
    """
    with _watch(authority) as (reader, fd, admin_watch):
        root = authority.administration
        before = identity(root.lstat())
        names = (proof, "active.json")
        for name in names:
            require(isinstance(name, str) and name not in ("", ".", "..") and "/" not in name)
            try:
                (root / name).lstat()
            except FileNotFoundError:
                continue
            raise ValueError("previous decision present")
        reader.check()
        result = request(reader.authority)
        require(os.getpid() == reader.pid and reader.pending.poll(0) == [(fd, select.POLLIN)])
        _published(os.read(fd, 4096), admin_watch, names)
        after = root.lstat()
        require(identity(after) == before)
        reader.roots[root] = fingerprint(after)
        reader.check()
        for name in names:
            reader(root / name)
        yield reader.authority, result
