"""Independent VM1 administrator. Install an inert verification unit only.

The entrypoint is a separately verified, root-owned bundle. No controller,
socket, service start, privilege grant or change to Polkit is provided.
"""
import grp
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import zipfile

from maintenance_with_sealed_slot import (
    API, CHANNEL, LEGACY_FIELDS, RUNTIME, STATE, UUID, pointer_maintenance_lock, read_pointer_record,
    sync_directory, validate_checkpoint,
)
from sealed_pid1 import INVOCATION, PROPS, UNIT, idle, parse_readback
from sealed_slot import MAX, digest_fd, fingerprint, open_checked
from vm1_authority import digest, protected_directory, require
from vm1_package import STATIC_PINS, publish_directory, verify_tree

BUNDLE = Path("/opt/mcp-access-stack/remote-host-admin/sealed-preparer/verify.pyz")
NODE = Path("/opt/mcp-access-stack/node-v26.10.0-linux-x64/bin/node")
NODE_PIN = "ab9c8eecf9f82d6693cdc3accced17034065c8d96213b0aa76a7e803d20ae1da"
# Independently observed baseline for the first legacy-to-sealed enrollment.
# No receipt can supply or change this reference.
LEGACY_RELEASE = ("1e9cf46ad49287450d03ca697655e141abc89aed",
                  "b39795f997c9b101ea0531b60e73afdef6ca6b0df728f3d66f956bf697e0f3d6")
LEGACY_GROUP = 986
ORIGINAL_POINTER = "f8bc5caf320c0bb30a483a80d7976e6cd0119d9ed676d2f4a5a3cde8a709f221"
POLICY = "01-mcp-v3-oracle-runtime-maintenance.rules"
SCRIPTS = ("preparer-worker.mjs", "preparer-contract.mjs")
PAYLOAD = (UNIT, *SCRIPTS)
ACTIONS = ("inspect", "install", "rollback")
REVERSE = ("WantedBy", "RequiredBy", "RequisiteOf", "BoundBy", "UpheldBy", "TriggeredBy")
UNIT_ROOTS = ("etc/systemd/system.control", "run/systemd/system.control", "run/systemd/transient",
              "run/systemd/generator.early", "etc/systemd/system", "etc/systemd/system.attached",
              "run/systemd/system", "run/systemd/system.attached", "run/systemd/generator",
              "usr/local/lib/systemd/system", "usr/lib/systemd/system", "run/systemd/generator.late")
LEGACY = "mcp-v3-oracle-runtime-maintenance@*.service"
QUIET = (("list-units", "--state=active,activating,reloading,deactivating,failed",
          "--no-legend", "--plain", "--no-pager", "--", LEGACY),
         ("list-jobs", "--no-legend", "--no-pager", "--", LEGACY, UNIT, API, CHANNEL))
PENDING = {"install_reload_required": "install", "rollback_reload_required": "rollback",
           "cleanup_required": "rollback"}
READER_PROPS = ("Id", "LoadState", "FragmentPath", "DropInPaths", "NeedDaemonReload",
                "ActiveState", "SubState", "MainPID", "Job", "InvocationID", "Result")


def enrolled_group():
    return grp.getgrnam("mcp-v3-host-admin").gr_gid


def run_system(*args):
    # No arguments are accepted from the operator or the payload.
    queries = [("show", "--all", "--no-pager", "--property=" + ",".join(props), "--", name)
               for name, props in ((UNIT, PROPS), (UNIT, REVERSE), (API, READER_PROPS), (CHANNEL, READER_PROPS))]
    require(args in [*queries, *QUIET, ("daemon-reload",), ("is-enabled", "--", UNIT)])
    result = subprocess.run(("/usr/bin/systemctl", *args), stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd="/", timeout=45,
                            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, check=False)
    require(len(result.stdout) <= 8192)
    return result.returncode, result.stdout.decode("utf-8")


def show(name, props):
    rc, raw = run_system("show", "--all", "--no-pager", "--property=" + ",".join(props), "--", name)
    require(raw.endswith("\n"))
    row = {}
    for line in raw.splitlines():
        key, sep, value = line.partition("=")
        require(sep == "=" and key in props and key not in row)
        row[key] = value
    require(row.keys() == set(props) and row["Id"] == name and row["DropInPaths"] == ""
            and row["Job"] in ("", "0"))
    return rc, row, raw


class Manager:
    def settled(self):
        for query in QUIET:
            require(run_system(*query) == (0, ""))

    def readers(self):
        identities = []
        for name in (API, CHANNEL):
            rc, row, _ = show(name, READER_PROPS)
            require(rc == 0 and row["LoadState"] == "loaded" and row["NeedDaemonReload"] == "no"
                    and row["FragmentPath"] == "/etc/systemd/system/" + name
                    and row["ActiveState"] == "active" and row["SubState"] == "running"
                    and row["Result"] == "success" and row["MainPID"].isdecimal() and int(row["MainPID"]) > 0
                    and INVOCATION.fullmatch(row["InvocationID"]) is not None and row["InvocationID"] != "0" * 32)
            identities.append((row["MainPID"], row["InvocationID"]))
        require(all(a != b for a, b in zip(*identities)))
        return tuple(identities)

    def worker(self):
        rc, row, raw = show(UNIT, PROPS)
        if row["LoadState"] == "not-found":
            require(rc in (0, 4) and not row["FragmentPath"] and idle(row))
            return "absent"
        require(rc == 0 and idle(row) and row["SubState"] == "dead")
        if row["NeedDaemonReload"] == "yes":
            require(row["LoadState"] == "loaded" and row["Type"] == "oneshot"
                    and row["RemainAfterExit"] == "yes"
                    and row["FragmentPath"] == "/etc/systemd/system/" + UNIT)
            return "stale"
        parse_readback(raw)
        require(run_system("is-enabled", "--", UNIT) == (0, "static\n"))
        code, edges = run_system("show", "--all", "--no-pager", "--property=" + ",".join(REVERSE), "--", UNIT)
        require(code == 0 and edges.endswith("\n")
                and sorted(edges.splitlines()) == sorted(key + "=" for key in REVERSE))
        return "idle"

    def reload(self):
        require(run_system("daemon-reload") == (0, ""))


def exists(path):
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False


def pinned(path, expected, mode, destination=None):
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and stat.S_IMODE(before.st_mode) == mode)
    fd = open_checked(path)
    try:
        actual, _ = digest_fd(fd, os.geteuid(), MAX * 4, destination)
        require(actual == expected and fingerprint(before) == fingerprint(path.lstat())
                == fingerprint(os.fstat(fd)))
    finally:
        os.close(fd)


def write_new(path, content, mode):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as out:
        out.write(content)
        out.flush()
        os.fchmod(out.fileno(), mode)
        os.fsync(out.fileno())


def legacy_records(folder, *, original=False):
    successes, observed = [], []
    state = folder.lstat()
    with os.scandir(folder) as entries:
        for item in entries:
            if not item.name.endswith(".json"):
                continue
            path = folder / item.name
            require(UUID.fullmatch(path.stem) is not None)
            before = path.lstat()
            receipt = read_pointer_record(path)
            validate_checkpoint(receipt, allow_legacy=True)
            require(receipt["operationId"] == path.stem
                    and fingerprint(before) == fingerprint(path.lstat()))
            if original or receipt["status"] == "succeeded":
                require(stat.S_IMODE(state.st_mode) == 0o750 and before.st_gid == state.st_gid
                        and receipt.keys() <= LEGACY_FIELDS and receipt["expiresAtUnixSeconds"] < int(time.time())
                        and type(receipt.get("channelWasActive", False)) is bool
                        and (not receipt.get("channelWasActive") or receipt.get("pauseChannel") is True))
            if receipt["status"] == "succeeded":
                # Never classify a pending sealed handover as historical.
                require(receipt["phase"] == "prepared")
                successes.append(receipt["sourceCommitSha"])
            else:
                require(receipt["status"] in ("failed", "blocked"))
            observed.append((item.name, fingerprint(before)))
    return sorted(observed), successes


def checked_current(path, source, manifest, *, origin=False):
    """Only the original, independently observed predecessor may have the old group."""
    info = path.lstat()
    # The production entrypoints require root:root. Never reinterpret a
    # legacy service's effective group as the normal publication group.
    require(os.geteuid() != 0 or os.getegid() == 0)
    target = "releases/" + source
    require(stat.S_ISLNK(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
            and os.readlink(path) == target)
    if info.st_gid != os.getegid():
        require(origin is True and path == RUNTIME / "current" and (source, manifest) == LEGACY_RELEASE
                and info.st_gid == LEGACY_GROUP == enrolled_group())
        # chgrp would invalidate the process launch proof. A new link to
        # identical bytes must not inherit the old link's exception.
        stamp = (info.st_ino, info.st_mode, info.st_nlink, info.st_size, info.st_ctime_ns, info.st_mtime_ns)
        raw = "vm1-legacy-current-v1\n" + target + "\n" + ",".join(map(str, stamp)) + "\n"
        require(digest(raw.encode("ascii")) == ORIGINAL_POINTER)
        protected_directory(path.parent)
        protected_directory(STATE)
        state = STATE.lstat()
        lock = (STATE / "maintenance.lock").lstat()
        require(stat.S_IMODE(state.st_mode) == 0o750 and state.st_gid == LEGACY_GROUP
                and stat.S_ISREG(lock.st_mode) and stat.S_IMODE(lock.st_mode) == 0o600
                and lock.st_uid == os.geteuid() and lock.st_gid == LEGACY_GROUP and lock.st_nlink == 1)
        _, successes = legacy_records(STATE, original=True)
        require(successes.count(source) == 1 and fingerprint(STATE.lstat()) == fingerprint(state)
                and fingerprint((STATE / "maintenance.lock").lstat()) == fingerprint(lock))
    require(fingerprint(path.lstat()) == fingerprint(info))
    return info


class Provision:
    def __init__(self, root, data, manager):
        self.check = "entry"
        self.root, self.data, self.manager = root, data, manager
        self.node = root / NODE.relative_to("/")
        self.policy = root / "etc/polkit-1/rules.d" / POLICY
        self.unit = root / "etc/systemd/system" / UNIT
        self.readers = {name: self.unit.parent / name for name in (API, CHANNEL)}
        self.worker = root / "usr/local/libexec/mcp-vm1-sealed-preparer"
        self.retired = self.worker.with_name(".mcp-vm1-sealed-preparer.retired")
        self.slot = root / "var/lib/mcp-vm1-sealed-input"
        self.state = root / STATE.relative_to("/")

    def directory(self, path, mode=None):
        require(path.is_absolute() and path.resolve(strict=True) == path)
        for folder in (path, *path.parents):
            info = folder.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
                    and not info.st_mode & 0o7022)
            if folder == path and mode is not None:
                require(stat.S_IMODE(info.st_mode) == mode and info.st_gid == os.getegid())
            if folder == self.root:
                return
        raise ValueError("unexpected parent")

    def legacy_release(self):
        self.check = "legacy_release"
        source, manifest = LEGACY_RELEASE
        root = self.root / RUNTIME.relative_to("/")
        self.directory(root, 0o755)
        self.directory(root / "releases", 0o755)
        link = root / "current"
        before = checked_current(link, source, manifest, origin=True)
        verify_tree(root / "releases" / source, source, manifest)
        require(fingerprint(before) == fingerprint(link.lstat()))
        return fingerprint(before)

    def history(self):
        self.check = "receipts"
        observed, successes = legacy_records(self.state) if exists(self.state) else ([], [])
        if not successes:
            link = self.root / RUNTIME.relative_to("/") / "current"
            if exists(link):
                require(link.lstat().st_gid == os.getegid())
            return observed, None
        require(LEGACY_RELEASE[0] in successes and exists(self.state / "maintenance.lock"))
        return observed, self.legacy_release()

    def prerequisites(self):
        self.check = "directories"
        for folder in (self.unit.parent, self.worker.parent, self.slot.parent, self.policy.parent,
                       self.node.parent):
            self.directory(folder)
        # The existing legacy service may have created a 0750 StateDirectory.
        # Keep it intact. The coordinator independently requires a private
        # 0700 directory before maintenance and cannot run through this tool.
        self.check = "state"
        self.directory(self.state.parent)
        has_state = exists(self.state)
        if has_state:
            self.directory(self.state)
            state = self.state.lstat()
            if stat.S_IMODE(state.st_mode) == 0o750:
                require(state.st_gid == enrolled_group())
            else:
                self.directory(self.state, 0o700)
            lock = self.state / "maintenance.lock"
            if exists(lock):
                info = lock.lstat()
                require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                        and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600)
        self.check = "unit_paths"
        for prefix in UNIT_ROOTS:
            folder = self.root / prefix
            if not exists(folder):
                continue
            self.directory(folder)
            require(not exists(folder / (UNIT + ".d")))
            if folder != self.unit.parent:
                require(not exists(folder / UNIT))
            with os.scandir(folder) as entries:
                for item in entries:
                    if item.name.endswith((".wants", ".requires", ".upholds")):
                        require(not exists(folder / item.name / UNIT))
        self.check = "policy"
        pinned(self.policy, STATIC_PINS[POLICY], 0o644)
        self.check = "reader_files"
        for name in (API, CHANNEL):
            pinned(self.readers[name], STATIC_PINS[name], 0o644)
        self.check = "payload"
        require(self.data.keys() == set(PAYLOAD) and
                all(digest(self.data[name]) == STATIC_PINS[name] for name in PAYLOAD))
        self.check = "node"
        pinned(self.node, NODE_PIN, 0o755)
        self.check = "jobs"
        self.manager.settled()
        self.check = "readers"
        if not has_state:
            require(not any(exists(f) for f in (self.worker, self.retired, self.slot, self.unit)))
        history = self.history()
        self.check = "readers"
        return self.manager.readers(), history

    def worker_files(self, directory, *, partial=False):
        self.directory(directory, 0o755)
        names = {f.name for f in directory.iterdir()}
        order = (*SCRIPTS, "node")
        require(names == set(order) or
                (partial and any(names == set(order[i:]) for i in (1, 2, 3))))
        for name in order:
            if name in names:
                if name == "node":
                    pinned(directory / name, NODE_PIN, 0o555)
                else:
                    pinned(directory / name, STATIC_PINS[name], 0o444)
        return [name for name in order if name in names]

    def observe(self):
        self.check = "worker_state"
        state = self.manager.worker()
        self.check = "worker_files"
        if exists(self.retired):
            require(state == "absent" and not any(exists(f) for f in (self.worker, self.slot, self.unit)))
            self.worker_files(self.retired, partial=True)
            return "cleanup_required"
        if not exists(self.worker):
            require(state == "absent" and not exists(self.unit) and not exists(self.slot))
            return "absent"
        self.worker_files(self.worker)
        if exists(self.slot):
            self.directory(self.slot, 0o700)
            require(not any(self.slot.iterdir()))
        if not exists(self.unit):
            if state in ("idle", "stale"):
                require(exists(self.slot))
                return "rollback_reload_required"
            require(state == "absent")
            return "staged"
        pinned(self.unit, STATIC_PINS[UNIT], 0o644)
        if state == "absent":
            require(exists(self.slot))
            return "install_reload_required"
        require(state == "idle" and exists(self.slot))
        return "installed_inactive"

    def stage_worker(self):
        self.check = "stage"
        stage = Path(tempfile.mkdtemp(prefix=".vm1-preparer-", dir=self.worker.parent))
        try:
            with os.fdopen(os.open(stage / "node", os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                                    os.O_NOFOLLOW, 0o600), "wb") as node:
                pinned(self.node, NODE_PIN, 0o755, node.fileno())
                os.fchmod(node.fileno(), 0o555)
                os.fsync(node.fileno())
            for name in SCRIPTS:
                write_new(stage / name, self.data[name], 0o444)
            stage.chmod(0o755)
            sync_directory(stage)
            self.worker_files(stage)
            publish_directory(stage, self.worker)
            sync_directory(self.worker.parent)
        finally:
            if exists(stage):
                shutil.rmtree(stage)

    def publish_unit(self):
        self.check = "publication"
        # Unit last. Never overwrite another unit, even if it appeared after inspect.
        with tempfile.TemporaryDirectory(prefix=".vm1-unit-", dir=self.unit.parent) as temp:
            stage = Path(temp) / UNIT
            write_new(stage, self.data[UNIT], 0o644)
            pinned(stage, STATIC_PINS[UNIT], 0o644)
            publish_directory(stage, self.unit)
        sync_directory(self.unit.parent)

    def remove(self, state, guard):
        if state == "installed_inactive":
            pinned(self.unit, STATIC_PINS[UNIT], 0o644)
            self.unit.unlink()
            sync_directory(self.unit.parent)
        if state in ("installed_inactive", "rollback_reload_required"):
            guard()
            self.check = "reload"
            self.manager.reload()
            require(self.manager.worker() == "absent")
        guard()
        if state != "cleanup_required":
            require(self.observe() == "staged")
            if exists(self.slot):
                self.slot.rmdir()
                sync_directory(self.slot.parent)
            self.worker_files(self.worker)
            publish_directory(self.worker, self.retired)
            sync_directory(self.worker.parent)
        require(self.observe() == "cleanup_required")
        for name in self.worker_files(self.retired, partial=True):
            (self.retired / name).unlink()
            sync_directory(self.retired)
        self.retired.rmdir()
        sync_directory(self.worker.parent)

    def run(self, action):
        require(action in ACTIONS)
        baseline = self.prerequisites()
        initial = self.observe()
        expected = "installed_inactive" if action == "install" else "absent"
        if action == "inspect" or initial == expected:
            return initial
        require(PENDING.get(initial, action) == action)
        self.check = "lock"
        if not exists(self.state):
            require(initial == "absent" and action == "install")
            self.state.mkdir(mode=0o700)
            self.directory(self.state, 0o700)
            sync_directory(self.state.parent)
        with pointer_maintenance_lock(self.state) as lock:
            def guard():
                require(self.prerequisites() == baseline and
                        os.path.samestat(lock, (self.state / "maintenance.lock").lstat()))

            guard()
            require(self.observe() == initial)
            if action == "install":
                if initial == "absent":
                    self.stage_worker()
                if not exists(self.slot):
                    self.slot.mkdir(mode=0o700)
                    sync_directory(self.slot.parent)
                guard()
                if initial != "install_reload_required":
                    require(self.observe() == "staged")
                    self.publish_unit()
                pinned(self.unit, STATIC_PINS[UNIT], 0o644)
                guard()
                self.check = "reload"
                self.manager.reload()
            else:
                self.remove(initial, guard)
            guard()
            require(self.observe() == expected)
            return expected


def main(args):
    tx = None
    check = "entry"
    try:
        require(len(args) == 1 and args[0] in ACTIONS and sys.flags.isolated == 1
                and sys.dont_write_bytecode and sys.platform == "linux"
                and os.getuid() == os.geteuid() == os.getgid() == os.getegid() == 0
                and socket.gethostname() == "mcp-access-stack" and os.uname().machine == "x86_64"
                and Path(sys.argv[0]) == BUNDLE)
        protected_directory(BUNDLE.parent)
        info = BUNDLE.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == info.st_gid == 0
                and stat.S_IMODE(info.st_mode) == 0o400)
        with zipfile.ZipFile(BUNDLE, "r") as archive:
            data = {name: archive.read("payload/" + name) for name in PAYLOAD}
        tx = Provision(Path("/"), data, Manager())
        status = tx.run(args[0])
        check = "complete"
    except Exception:
        if tx is not None:
            check = tx.check
        status = "blocked" if args == ["inspect"] else "inspect_required"
    print(json.dumps({"status": status, "check": check, "activation": False, "maintenanceAuthorized": False}))
    return 0 if status in ("absent", "staged", "installed_inactive") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
