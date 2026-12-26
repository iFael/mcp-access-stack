"""Trusted-parent sealed input lifecycle. Not mounted or registered by this module."""
import hashlib
import json
import os
from pathlib import Path
import stat

NOFOLLOW=os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK
MAX=64*1024*1024
ARCHIVE="archive.tar.gz"
PLAN="plan.json"

def plan_bytes(intent):
    plan = {"sourceCommit": intent["sourceCommitSha"], "artifactSha256": intent["artifactSha256"]}
    return json.dumps(plan, separators=(",", ":")).encode() + b"\n"

def validate_slot_record(slot, intent):
    """Check saved identities and both input hashes, even after slot cleanup."""
    def valid_identity(value, mode):
        return (type(value) is list and len(value) == 5 and
                all(type(n) is int and n >= 0 for n in value) and value[1] > 0 and
                value[2:] == [mode, os.geteuid(), os.getegid()])

    if (type(slot) is not dict or set(slot) != {"root", "files"}
            or not valid_identity(slot["root"], stat.S_IFDIR | 0o700)):
        raise ValueError("invalid sealed slot identity")
    files = slot["files"]
    hashes = {ARCHIVE: intent["artifactSha256"], PLAN: hashlib.sha256(plan_bytes(intent)).hexdigest()}
    if type(files) is not dict or set(files) != set(hashes):
        raise ValueError("incomplete sealed slot record")
    for name, expected in hashes.items():
        entry = files[name]
        if (type(entry) is not list or len(entry) != 2 or entry[1] != expected
                or not valid_identity(entry[0], stat.S_IFREG | 0o444)):
            raise ValueError("invalid sealed input record")
    if files[PLAN][0][:2] == files[ARCHIVE][0][:2]:
        raise ValueError("sealed files share an identity")

def fingerprint(s):
    return (s.st_dev,s.st_ino,s.st_mode,s.st_uid,s.st_gid,s.st_nlink,s.st_size,s.st_ctime_ns,s.st_mtime_ns)

def identity(s):
    return (s.st_dev,s.st_ino,s.st_mode,s.st_uid,s.st_gid)

def digest_fd(fd,uid,max_size,dest=None):
    before=os.fstat(fd)
    if (not stat.S_ISREG(before.st_mode) or before.st_uid!=uid or before.st_gid!=os.getegid()
            or before.st_nlink!=1 or before.st_mode&0o7022 or not 0<before.st_size<=max_size):
        raise ValueError("input not trusted")
    d=hashlib.sha256()
    total=0
    while True:
        data=os.read(fd,65536)
        if not data: break
        total+=len(data)
        if total>before.st_size:
            raise ValueError("input grew")
        d.update(data)
        if dest is not None:
            view=memoryview(data)
            while view:
                n=os.write(dest,view)
                if n<1: raise ValueError("input write failed")
                view=view[n:]
    if total!=before.st_size or fingerprint(os.fstat(fd))!=fingerprint(before):
        raise ValueError("input changed during verification")
    return d.hexdigest(),identity(before)

def open_checked(path):
    if not path.is_absolute() or path.resolve(strict=True)!=path:
        raise ValueError("unsafe path")
    return os.open(path,os.O_RDONLY|NOFOLLOW)

class SealedSlot:
    """One operation. The parent supplies fixed trusted paths and a live lock capability."""
    def __init__(self,root,source,pins,assert_lease):
        self.root,self.source=Path(root),Path(source)
        self.pins={Path(k):v for k,v in pins.items()}
        self.assert_lease=assert_lease
        self.uid=os.geteuid()
        self.scope=None
        self.root_id=None
        self.files={}

    def assert_pins(self,i):
        try:
            if self.assert_lease(i) is not True or not self.pins:
                return False
            for path,expected in self.pins.items():
                fd=open_checked(path)
                try:
                    if digest_fd(fd,self.uid,MAX*4)[0]!=expected:return False
                finally:os.close(fd)
            return self.assert_lease(i) is True
        except (OSError,ValueError):
            return False

    def _root(self):
        if not self.root.is_absolute() or self.root.resolve(strict=True)!=self.root:
            raise ValueError("slot path not trusted")
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|NOFOLLOW)
        s=os.fstat(fd)
        if s.st_uid!=self.uid or s.st_gid!=os.getegid() or stat.S_IMODE(s.st_mode)!=0o700 or (
            self.root_id is not None and self.root_id!=identity(s)
        ):
            os.close(fd)
            raise ValueError("slot identity changed")
        return fd

    def stage(self,i):
        if self.scope is not None or not self.assert_pins(i):
            return False
        self.scope=dict(i) # never reallocate this slot on an uncertain result
        root=None
        try:
            root=self._root()
            self.root_id=identity(os.fstat(root))
            if os.listdir(root):return False
            def write(name,producer):
                fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|NOFOLLOW,0o600,dir_fd=root)
                try:
                    expected=producer(fd)
                    os.fchmod(fd,0o444)
                    os.fsync(fd)
                    self.files[name]=(identity(os.fstat(fd)),expected)
                finally:os.close(fd)
            def copy(fd):
                source=open_checked(self.source)
                try:
                    hashed,_=digest_fd(source,self.uid,MAX,fd)
                    if hashed!=i["artifactSha256"]:raise ValueError("artifact digest mismatch")
                    return hashed
                finally:os.close(source)
            def plan(fd):
                raw=plan_bytes(i)
                if os.write(fd,raw)!=len(raw):raise ValueError("plan write incomplete")
                return hashlib.sha256(raw).hexdigest()
            write(ARCHIVE,copy)
            write(PLAN,plan)
            os.fsync(root)
            return self.recheck(i)
        except (OSError,ValueError,KeyError):
            return False
        finally:
            if root is not None:os.close(root)

    def _check(self,root):
        if set(os.listdir(root))!={ARCHIVE,PLAN} or set(self.files)!={ARCHIVE,PLAN}:
            return False
        for name,(original,expected) in self.files.items():
            fd=os.open(name,os.O_RDONLY|NOFOLLOW,dir_fd=root)
            try:
                hashed,observed=digest_fd(fd,self.uid,MAX if name==ARCHIVE else 512)
                if observed!=original or hashed!=expected:return False
            finally:os.close(fd)
        return True

    def recheck(self,i):
        if self.scope!=i or not self.assert_pins(i):return False
        try:
            root=self._root()
            try:return self._check(root) and self.assert_lease(i) is True
            finally:os.close(root)
        except (OSError,ValueError):
            return False

    def cleanup(self,i):
        if self.scope!=i or not self.assert_pins(i):return False
        try:
            root=self._root()
            try:
                if not self._check(root) or self.assert_lease(i) is not True:return False
                for name in (PLAN,ARCHIVE):
                    if identity(os.stat(name,dir_fd=root,follow_symlinks=False))!=self.files[name][0]:
                        return False
                    os.unlink(name,dir_fd=root)
                os.fsync(root)
                return not os.listdir(root)
            finally:os.close(root)
        except (OSError,ValueError):
            return False
