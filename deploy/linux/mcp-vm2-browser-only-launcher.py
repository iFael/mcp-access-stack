#!/usr/bin/python3
"""Trusted VM2 launcher; provision immutably outside current, never from it.

Deployment remains masked/OFF. This source does not install the wrapper,
authorize a lease, enable a unit, or make a new start after revocation.
If cleanup cannot be proved, remain unhealthy and retain the shared OFD.
Recover through protected operator inspection of the exact launch and slot.
A timeout, a dispatch result, or a manually cleared marker is not evidence.
"""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import stat
import subprocess
import sys
import time

ROOT = Path("/opt/mcp-vm2-browser-only")
BOOTSTRAP = ROOT / "bootstrap/mcp-vm2-browser-only-launcher.py"
NODE = Path("/usr/bin/node")
UNIT = "mcp-vm2-browser-only.service"
CREDENTIALS_DIRECTORY = "/run/credentials/" + UNIT
CGROUP = "/system.slice/" + UNIT
CGROUP_PATH = Path("/sys/fs/cgroup") / CGROUP.lstrip("/")
SLOT_CONFIG = Path("/etc/mcp-vm2/snap-browser.json")
ACCOUNT = "mcp-vm2-browser-only"
SYSTEM_OWNER = 0
ENTRY = "services/mcp-gateway/dist/browser-only-vm2-cli.js"
INVENTORY = "browser-only-worker-fixture-manifest.json"
SOURCE = re.compile(r"release-([0-9a-f]{40})-[0-9a-f]{64}")
SHA = re.compile(r"[0-9a-f]{64}")
SAFE = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/"}
NOFOLLOW = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
FD = 3
SHUTDOWN_SECONDS = 25
QUIET_RETRY_SECONDS = 5


class Refused(Exception):
    pass


def need(condition):
    if not condition:
        raise Refused()


def inode(meta):
    return meta.st_dev, meta.st_ino


def trusted(path, *, file=False, sealed=False):
    for item in (*reversed(path.parents), path):
        info = item.lstat()
        need(info.st_uid == SYSTEM_OWNER and not info.st_mode & 0o022)
        if file and item == path:
            need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
            if sealed:
                need(stat.S_IMODE(info.st_mode) == 0o444)
        else:
            need(stat.S_ISDIR(info.st_mode))
    return info


def bounded(path, limit, *, sealed=False):
    info = trusted(path, file=True, sealed=sealed)
    with os.fdopen(os.open(path, NOFOLLOW), "rb") as handle:
        need(inode(os.fstat(handle.fileno())) == inode(info) and 0 < info.st_size <= limit)
        data = handle.read(limit + 1)
        need(len(data) == info.st_size and inode(path.lstat()) == inode(info))
        return data


def record(data):
    def unique(entries):
        result = dict(entries)
        need(len(result) == len(entries))
        return result
    value = json.loads(data, object_pairs_hook=unique)
    need(isinstance(value, dict))
    return value


@contextlib.contextmanager
def maintenance(root, group):
    trusted(root)
    path = root / "maintenance.lock"
    try:
        fd = os.open(path, NOFOLLOW)
    except OSError as error:
        raise Refused() from error
    try:
        pinned = os.fstat(fd)
        need(stat.S_ISREG(pinned.st_mode) and pinned.st_uid == SYSTEM_OWNER and pinned.st_gid == group and
             pinned.st_nlink == 1 and stat.S_IMODE(pinned.st_mode) == 0o440)
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except OSError as error:
            raise Refused() from error
        named = path.lstat()
        need(inode(named) == inode(pinned) and named.st_mode == pinned.st_mode and
             named.st_nlink == 1 and named.st_uid == SYSTEM_OWNER and named.st_gid == group)
        yield fd
    finally:
        # No LOCK_UN: an independently inherited open-file description may
        # still be held by the Gateway if the wrapper is terminated externally.
        os.close(fd)


def select_release(root):
    trusted(root / "releases")
    current = root / "current"
    named = current.lstat()
    need(stat.S_ISLNK(named.st_mode) and named.st_uid == SYSTEM_OWNER and named.st_nlink == 1)
    target = os.readlink(current)
    kind = SOURCE.fullmatch(target.removeprefix("releases/"))
    need(kind is not None and target == "releases/" + kind.group(0) and inode(current.lstat()) == inode(named))
    release = root / target
    trusted(release)
    inventory = record(bounded(release / INVENTORY, 4 * 1024 * 1024, sealed=True))
    need(inventory.get("schemaVersion") == 4 and inventory.get("sourceCommit") == kind.group(1) and
         inventory.get("kind") == "browser-only-worker-ci-fixture" and
         inventory.get("vm2Runtime") == "off-only-no-authority" and isinstance(inventory.get("files"), dict))
    digest = inventory["files"].get(ENTRY, "")
    need(isinstance(digest, str) and SHA.fullmatch(digest) and
         hashlib.sha256(bounded(release / ENTRY, 64 * 1024 * 1024, sealed=True)).hexdigest() == digest)
    return release


def start_gateway(release, shared):
    # FD 3 must be obtained from our fixed file. Never consume an inherited
    # FD or replace an unexplained one (service is not socket activated).
    need(shared == FD and not os.get_inheritable(shared))
    # The Gateway verifies the cgroup and read-only credential mount again.
    # Only the protected deployment may opt in to desktop input; the OFF
    # proof never inherits this setting or any other service environment.
    need(os.environ.get("CREDENTIALS_DIRECTORY") == CREDENTIALS_DIRECTORY)
    env = {**SAFE, "CREDENTIALS_DIRECTORY": CREDENTIALS_DIRECTORY}
    if os.environ.get("MCP_VM2_DESKTOP_INPUT_ENABLED") == "true":
        env["MCP_VM2_DESKTOP_INPUT_ENABLED"] = "true"
    return subprocess.Popen(
        [str(NODE), str(release / ENTRY), "--run-protected-installed"],
        cwd="/", env=env, pass_fds=(FD,), stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def only_wrapper():
    own = Path("/proc/self/cgroup").read_bytes().splitlines()
    need(own == [("0::" + CGROUP).encode("ascii")])
    directory = os.open(CGROUP_PATH, NOFOLLOW | os.O_DIRECTORY)
    try:
        need(inode(CGROUP_PATH.lstat()) == inode(os.fstat(directory)))
        with os.scandir(directory) as names:
            if any(item.is_dir(follow_symlinks=False) for item in names):
                return False
        with os.fdopen(os.open("cgroup.procs", NOFOLLOW, dir_fd=directory), "rb") as handle:
            raw = handle.read(4097)
        return len(raw) <= 4096 and set(raw.split()) == {str(os.getpid()).encode("ascii")}
    finally:
        os.close(directory)


def prove_quiescent(release, owner):
    try:
        if not only_wrapper():
            return False
        # This is the existing no-start slot proof. Supervisor, not this
        # wrapper, owns and clears its durable marker after attempt cleanup.
        result = subprocess.run(
            [str(NODE), str(release / ENTRY), "--check-installed-slot-off"], cwd="/",
            env={**SAFE, "MCP_VM2_OWNER_SCOPE": owner}, close_fds=True, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8, check=False,
        )
        return result.returncode == 0 and result.stdout == b"VM2_BROWSER_ONLY_VERIFIED_OFF\n" and only_wrapper()
    except (OSError, Refused, subprocess.SubprocessError):
        return False


def blocked(message="VM2_BROWSER_ONLY_LAUNCHER_BLOCKED"):
    # Fixed messages only. A journald failure must not discard the lease.
    try:
        print(message, file=sys.stderr, flush=True)
    except OSError:
        pass


def pause():
    time.sleep(QUIET_RETRY_SECONDS)


def reap_and_prove(child, release, owner, retire):
    token = until = None
    warned = False
    try:
        if child.poll() is None:
            try:
                token = os.pidfd_open(child.pid)
            except OSError:
                blocked("VM2_BROWSER_ONLY_GATEWAY_EXIT_UNCONFIRMED")
                warned = True
        while child.poll() is None:
            if retire() and until is None:
                until = time.monotonic() + SHUTDOWN_SECONDS
                if token is not None:
                    # Only the exact Gateway our wrapper spawned; no unit,
                    # process group, Chrome PID or generic host action.
                    try:
                        signal.pidfd_send_signal(token, signal.SIGTERM)
                    except OSError:
                        pass
            if until is not None and time.monotonic() >= until and not warned:
                blocked("VM2_BROWSER_ONLY_GATEWAY_EXIT_UNCONFIRMED")
                warned = True
            time.sleep(0.25)
        waiting_for_slot = False
        while not prove_quiescent(release, owner):
            if not waiting_for_slot:
                blocked("VM2_BROWSER_ONLY_SLOT_OFF_UNCONFIRMED")
                waiting_for_slot = True
            pause()
        if warned or waiting_for_slot:
            blocked("VM2_BROWSER_ONLY_QUIESCENCE_CONFIRMED")
        return child.returncode
    finally:
        if token is not None:
            os.close(token)


def execute(root, group, owner, retire):
    with maintenance(root, group) as fd:
        release = select_release(root)
        if retire():
            return 2
        child = start_gateway(release, fd)
        return 0 if reap_and_prove(child, release, owner, retire) == 0 else 2


def configured_owner(uid):
    slot = record(bounded(SLOT_CONFIG, 4096))
    owner = slot.get("ownerScope", "")
    need(type(slot.get("schemaVersion")) is int and slot["schemaVersion"] == 1 and
         type(slot.get("uid")) is int and slot["uid"] == uid and slot.get("slotId") == "auxiliary" and
         isinstance(owner, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,159}", owner))
    return owner


def main():
    need(sys.platform == "linux" and sys.flags.isolated and len(sys.argv) == 1 and os.geteuid() > 0 and
         hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"))
    uid, gid = os.geteuid(), os.getegid()
    account = pwd.getpwnam(ACCOUNT)
    need(account.pw_uid == uid and account.pw_gid == gid > 0 and account.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin"))
    need(Path(__file__) == BOOTSTRAP)
    trusted(BOOTSTRAP, file=True)
    trusted(NODE, file=True)
    need(only_wrapper())
    owner = configured_owner(uid)
    retire = False
    def on_signal(*_):
        nonlocal retire
        retire = True
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    return execute(ROOT, gid, owner, lambda: retire)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, KeyError, Refused, UnicodeError, ValueError, subprocess.SubprocessError):
        blocked()
        sys.exit(2)
