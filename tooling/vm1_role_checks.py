"""Read-only checks for five fixed, inactive service identities on the first VM1."""
import errno
import grp
import os
from pathlib import Path
import pwd
import socket
import stat
import struct
import subprocess

from sealed_slot import fingerprint
from vm1_authority import digest, protected_directory, require
from vm1_package import read_file
from vm1_provision import exists, pinned

ROLES = tuple(("mcp-vm1-" + name, 870 + index) for index, name in
              enumerate(("controller", "producer", "stage", "authority", "release")))
IDS = frozenset(n for _, n in ROLES)
LIBS = {
    "libnss_systemd.so.2": "3d6ce4ca24d0001182accbe820df2f3fb9f4eb8035356ce6f214c966805bf5eb",
    "systemd/libsystemd-shared-255.so": "cdc32d0d168e15bcf35707fb8b35a79a0326337a44c1b9306ae97c9f4cde22b6",
    "libsystemd.so.0.38.0": "b10be60fc80ea6910df1b253658e638bd29f3d1aeeb3798006fc66972366cb94",
}


def platform():
    for name in ("/run/userdb", "/usr/local/lib/userdb", "/usr/lib/userdb", "/nonexistent"):
        require(not exists(Path(name)))
    for name, pin in LIBS.items():
        path = Path("/usr/lib/x86_64-linux-gnu") / name
        protected_directory(path.parent)
        pinned(path, pin, 0o644)
    require(Path("/usr/lib/x86_64-linux-gnu/libsystemd.so.0").resolve(strict=True)
            == Path("/usr/lib/x86_64-linux-gnu/libsystemd.so.0.38.0"))
    rows = read_file(Path("/etc/nsswitch.conf"), 32768, published=True)
    for key in (b"passwd:", b"group:"):
        require([s.split() for s in rows.splitlines() if s.strip().startswith(key)] == [[key,b"files",b"systemd"]])
    files = []
    for name in ("/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/usr/bin/passwd",
                 "/usr/bin/sudo", "/usr/sbin/nologin"):
        path = Path(name)
        protected_directory(path.parent)
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == info.st_gid == 0 and not info.st_mode & 0o022)
        files.append(fingerprint(info))
    return digest(rows), files


def names(present):
    for name, number in ROLES:
        queries = ((pwd.getpwnam, name), (pwd.getpwuid, number), (grp.getgrnam, name), (grp.getgrgid, number))
        if not present:
            for fn, value in queries:
                try:
                    fn(value)
                except KeyError:
                    continue
                raise ValueError("occupied identity")
        else:
            u, other, g, alias = (fn(key) for fn, key in queries)
            require(u == other and g == alias and (u.pw_name, u.pw_uid, u.pw_gid) == (name, number, number)
                    and (u.pw_shell, u.pw_dir) == ("/usr/sbin/nologin", "/nonexistent")
                    and (g.gr_name, g.gr_gid) == (name, number) and not g.gr_mem
                    and set(os.getgrouplist(name, number)) == {number})
    allowed = dict(ROLES) if present else {}
    for u in pwd.getpwall():
        if u.pw_name.startswith(("mcp-vm1-", "mcp-v3-vm1-")) or {u.pw_uid, u.pw_gid} & IDS:
            require(allowed.get(u.pw_name) == u.pw_uid == u.pw_gid)
    for g in grp.getgrall():
        require(not set(g.gr_mem).intersection(dict(ROLES)))
        if g.gr_name.startswith(("mcp-vm1-", "mcp-v3-vm1-")) or g.gr_gid in IDS:
            require(allowed.get(g.gr_name) == g.gr_gid and not g.gr_mem)


def _status(args):
    p = subprocess.run(args, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, cwd="/",
                       stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
    require(p.returncode == 0 and not p.stderr)
    return p.stdout.decode("ascii")


def locked():
    # Neither command attempts a login, supplies credentials or runs a command as a role.
    for name, _ in ROLES:
        require(_status(("/usr/bin/passwd", "-S", name)).split()[:2] == [name, "L"])
        require(_status(("/usr/bin/sudo", "-n", "-l", "-U", name)) ==
                f"User {name} is not allowed to run sudo on {socket.gethostname()}.\n")


def idle():
    for pid in Path("/proc").iterdir():
        if not pid.name.isdigit():
            continue
        try:
            tids = list((pid / "task").iterdir())
        except (FileNotFoundError, ProcessLookupError):
            continue
        for tid in tids:
            try:
                with (tid / "status").open("rb") as status:
                    fields = (b"Uid:", b"Gid:", b"Groups:")
                    rows = [line.split() for line in status if line.startswith(fields)]
            except (FileNotFoundError, ProcessLookupError):
                continue
            require(tuple(row[0] for row in rows) == fields
                    and not any(int(item) in IDS for row in rows for item in row[1:]))


def _acl(raw):
    require(raw[:4] == b"\x02\x00\x00\x00" and len(raw) % 8 == 4)
    for tag, _, numeric in struct.iter_unpack("<HHI", raw[4:]):
        require(tag in (1,2,4,8,16,32) and not (tag in (2,8) and numeric in IDS))


def _ownership(path, info):
    require(info.st_uid not in IDS and info.st_gid not in IDS)
    if stat.S_ISLNK(info.st_mode):
        return
    for key in ("system.posix_acl_access", "system.posix_acl_default"):
        if key.endswith("default") and not stat.S_ISDIR(info.st_mode):
            continue
        try:
            raw = os.getxattr(path, key, follow_symlinks=False)
        except OSError as error:
            if error.errno in (errno.ENODATA, errno.ENOTSUP):
                continue
            raise
        _acl(raw)


def inventory(root, scratch):
    """Only ownership and ACL metadata. Never follow a link or open a file body."""
    def uncertain(error):
        if not isinstance(error, FileNotFoundError):
            raise error

    for folder, dirs, files, fd in os.fwalk(root, onerror=uncertain):
        if folder == str(root):
            dirs[:] = [name for name in dirs if name not in ("proc", "sys")]
        for name in (*dirs, *files):
            if os.path.join(folder, name) == str(scratch):
                # Separately checked by exact inode, ownership and emptiness.
                continue
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                _ownership(f"/proc/self/fd/{fd}/{name}", info)
            except FileNotFoundError:
                continue
