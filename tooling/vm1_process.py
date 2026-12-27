"""Bind each reader observation to its launched process and immutable runtime.

The trusted caller supplies freshly read PID 1 rows on both sides. Never
take the PID, release, identity, program or check from the controller.
"""
from contextlib import ExitStack
import os
from pathlib import Path
import select
import stat
import time

from maintenance_with_sealed_slot import API, CHANNEL, DIGEST, RUNTIME, SHA, matches
from sealed_pid1 import INVOCATION
from sealed_slot import fingerprint
from vm1_authority import require
from vm1_exclusion import reader_worker_view
from vm1_package import plain_access, verify_tree
from vm1_provision import NODE, checked_current
from vm1_stage import principal

PROC = Path("/proc")
SCRIPTS = {API: "server.js", CHANNEL: "oracle-channel-connector-server.js"}


def traversable(directory):
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_mode & 0o111 == 0o111)
    plain_access(directory)


def started(proc):
    # /proc/PID/stat field 22 is in clock ticks since boot. The comm field
    # may contain spaces and parentheses. Round down, sampling wall time
    # first, so uncertain ordering of launch and file changes is refused.
    ticks = int((proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()[19])
    boot_ns = ticks * 1_000_000_000 // os.sysconf("SC_CLK_TCK")
    now = time.time_ns()
    uptime = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
    require(0 < boot_ns <= uptime)
    return now - uptime + boot_ns


def account(proc, unit, roles):
    fields = {}
    with (proc / "status").open("rb") as stream:
        for line in stream:
            key, _, value = line.partition(b":")
            if key in (b"Uid", b"Gid", b"Groups", b"NoNewPrivs", b"CapEff", b"CapBnd"):
                require(key not in fields)
                fields[key] = value.split()
    uid = int(fields[b"Uid"][0])
    require(principal(uid) and fields[b"Uid"] == fields[b"Gid"] == [str(uid).encode()] * 4
            and fields[b"Groups"] == [str(uid).encode()]
            and fields[b"NoNewPrivs"] == [b"1"]
            and fields[b"CapEff"] == fields[b"CapBnd"] == [b"0"*16])
    require((unit == API) == (uid == roles["read_uid"]))
    require(uid not in (roles["authority_uid"], roles["controller_uid"], roles["producer_uid"],
                        roles["release_uid"], roles["stage_uid"], roles["stage_gid"],
                        roles["controller_gid"], *roles["producer_gids"]))
    return uid


def launched(proc, unit, tree, roles):
    require((proc / "cgroup").read_bytes() == ("0::/system.slice/" + unit + "\n").encode())
    script = Path("services/oracle-release-orchestrator/dist") / SCRIPTS[unit]
    entry = RUNTIME / "current" / script
    expected = b"node\0" + os.fsencode(entry) + b"\0"
    # Only compare the fixed invocation. Never read environ, print arguments
    # or accept user-supplied flags. Confirm the executable in the kernel.
    with (proc / "cmdline").open("rb", buffering=0) as stream:
        require(stream.read(len(expected) + 1) == expected)
    require((proc / "exe").samefile(NODE) and (proc / "cwd").samefile("/")
            and (proc / "root").samefile("/")
            and (proc / "root" / entry.relative_to("/")).samefile(tree / script))
    return account(proc, unit, roles)


def observe(rows, roles, source, manifest, check, *, origin=False, stopping=None):
    require(matches(SHA, source) and matches(DIGEST, manifest)
            and len(rows) == 2 and rows[0][0] == "active" and rows[1][0] in ("active", "inactive"))
    if stopping is not None:
        from vm1_reader_units import reversal_rows
        require(not origin and reversal_rows(stopping) == rows)
    if rows[1][0] == "active":
        require(rows[0][3] != rows[1][3] and rows[0][4] != rows[1][4])
    tree = RUNTIME / "releases" / source
    current = RUNTIME / "current"
    active = []
    lifetime = select.poll()
    with ExitStack() as stack:
        for unit, row in zip((API, CHANNEL), rows):
            if row[0] == "inactive":
                require(row[3] == "0")
                continue
            pid = row[3]
            require((not (row[1] or row[2]) or stopping is not None)
                    and matches(INVOCATION, row[4]) and row[4] != "0"*32
                    and pid.isascii() and pid.isdecimal() and 1 < int(pid) < 2**31 and pid == str(int(pid)))
            handle = os.pidfd_open(int(pid))
            stack.callback(os.close, handle)
            lifetime.register(handle, select.POLLIN)
            active.append((PROC / pid, unit))
        before = min(started(proc) for proc, _ in active)

        def identity():
            require(not lifetime.poll(0))
            link = checked_current(current, source, manifest, origin=origin)
            node = NODE.lstat()
            require(max(link.st_ctime_ns, node.st_ctime_ns) < before)
            users = tuple(launched(proc, unit, tree, roles) for proc, unit in active)
            view = reader_worker_view(PROC / rows[0][3])
            verify_tree(tree, source, manifest, before=before)
            require(not lifetime.poll(0))
            return fingerprint(link), fingerprint(node), users, view

        prior = identity()
        require(check() is True and identity() == prior)
        if stopping is not None:
            require(reversal_rows(stopping) == rows)
        return True
