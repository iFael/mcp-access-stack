"""Fixed systemd operations for the independent VM1 supervisor.

No command line, registration, elevation or default authorization. The trusted
parent supplies a live, receipt-bound lease for the exact effect. Only units
managed by PID 1 are covered. Independent writer exclusion remains mandatory.
"""
import os
from pathlib import Path
import stat
import subprocess
import tempfile

from maintenance_with_sealed_slot import API, CHANNEL, DIGEST, UUID, matches, sync_directory
from sealed_admin_observer import BOOT
from sealed_pid1 import INVOCATION
from vm1_authority import compact, digest, protected_directory, require
from vm1_package import STATIC_PINS, publish_directory
from vm1_provision import READER_PROPS, exists, pinned, write_new

UNITS = (API, CHANNEL)
DIRECTORY = Path("/etc/systemd/system")
FILE = "90-mcp-vm1-reader-fence.conf"
PROPERTIES = (*READER_PROPS, "ControlPID", "Type", "DynamicUser", "RefuseManualStart",
              "Transient", "Names", "TriggeredBy", "UnitFileState")


def show(name):
    require(name in UNITS)
    return "show", "--all", "--no-pager", "--property=" + ",".join(PROPERTIES), "--", name


class ReaderUnits:
    directory = DIRECTORY

    def __init__(self, operation, plan_hash, anchor, lease):
        require(matches(UUID, operation) and matches(DIGEST, plan_hash)
                and matches(BOOT, anchor) and anchor != "0" * 32 and callable(lease))
        self.scope = operation, plan_hash, anchor
        self.lease = lease

    @staticmethod
    def boot_id():
        value = Path("/proc/sys/kernel/random/boot_id").read_text("ascii")
        require(value.endswith("\n") and matches(UUID, value[:-1]))
        return value[:-1].replace("-", "")

    @staticmethod
    def manager(*args):
        allowed = [show(name) for name in UNITS]
        allowed.extend((action, "--", name) for name in UNITS for action in ("start", "stop"))
        require(args in [*allowed, ("daemon-reload",)])
        answer = subprocess.run(("/usr/bin/systemctl", *args), stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=55, cwd="/",
                                env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"}, check=False)
        require(len(answer.stdout) <= 8192)
        return answer.returncode, answer.stdout.decode("utf-8")

    def _permit(self, effect):
        require(self.boot_id() == self.scope[2] and self.lease(*self.scope, effect) is True
                and self.boot_id() == self.scope[2])

    def path(self, name):
        require(name in UNITS)
        return self.directory / (name + ".d") / FILE

    def _bytes(self, name):
        # A manual start must be refused; a start pulled in via a dependency
        # must fail its condition even after a fresh boot, as long as this
        # exact persistent drop-in exists. No runtime marker lives in /run.
        marker = digest(compact([*self.scope, name]))
        return (f"# VM1 reader fence {marker}\n[Unit]\nRefuseManualStart=yes\n"
                f"ConditionPathExists=!{self.path(name)}\n").encode("ascii")

    def _disk(self, name):
        path = self.path(name)
        if self.directory == DIRECTORY:
            require(os.geteuid() == os.getegid() == 0)
            protected_directory(self.directory)
        info = self.directory.lstat()
        require(self.directory.resolve(strict=True) == self.directory and stat.S_ISDIR(info.st_mode)
                and info.st_uid == os.geteuid() and not info.st_mode & 0o7022)
        pinned(self.directory / name, STATIC_PINS[name], 0o644)
        if not exists(path.parent):
            return False
        info = path.parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
                and info.st_gid == os.getegid() and stat.S_IMODE(info.st_mode) == 0o755)
        with os.scandir(path.parent) as listing:
            names = {entry.name for entry in listing}
        require(names <= {FILE})
        if not names:
            return False
        pinned(path, digest(self._bytes(name)), 0o644)
        return True

    def _state(self, name, *, transition=False):
        disk = self._disk(name)
        code, raw = self.manager(*show(name))
        require(code == 0 and raw.endswith("\n") and len(raw) <= 8192)
        row = {}
        for line in raw.splitlines():
            key, sep, value = line.partition("=")
            require(sep == "=" and key in PROPERTIES and key not in row)
            row[key] = value
        require(set(row) == set(PROPERTIES))
        fixed = dict(Id=name, Names=name, LoadState="loaded", FragmentPath=str(self.directory / name),
                     Result="success", ControlPID="0", Type="simple", DynamicUser="yes",
                     TriggeredBy="", Transient="no", UnitFileState="enabled")
        require(all(row[k] == v for k, v in fixed.items()) and row["Job"] in ("", "0")
                and row["DropInPaths"] in ("", str(self.path(name))))
        loaded = bool(row["DropInPaths"])
        require(row["RefuseManualStart"] == ("yes" if loaded else "no"))
        if disk != loaded:
            require(transition and row["NeedDaemonReload"] in ("yes", "no"))
        else:
            require(row["NeedDaemonReload"] == "no")
        active = row["ActiveState"]
        if active == "active":
            require(not (disk or loaded) and row["SubState"] == "running"
                    and row["MainPID"].isascii() and row["MainPID"].isdigit() and int(row["MainPID"]) > 0
                    and matches(INVOCATION, row["InvocationID"]) and row["InvocationID"] != "0" * 32)
        else:
            require(active == "inactive" and row["SubState"] == "dead" and row["MainPID"] == "0")
        require(self._disk(name) == disk)
        return active, disk, loaded, row["MainPID"], row["InvocationID"]

    def observe(self, name):
        return self._state(name)[0]

    def observe_recovery(self, name):
        # A crash can separate publication/removal from daemon-reload. This
        # can prove inactivity for recovery, never the state of the fence.
        require(self.boot_id() == self.scope[2])
        state = self._state(name, transition=True)[0]
        require(self.boot_id() == self.scope[2])
        return state

    def _pair(self, *, transition=False):
        boot = self.boot_id()
        rows = tuple(self._state(name, transition=transition) for name in UNITS)
        require(self.boot_id() == boot and all(self._disk(name) == row[1] for name, row in zip(UNITS, rows)))
        if all(row[0] == "active" for row in rows):
            require(rows[0][3] != rows[1][3] and rows[0][4] != rows[1][4])
        return rows

    def units_fenced(self):
        first, second = self._pair()
        require(first[1] == second[1])
        return first[1]

    def _stopped(self):
        rows = self._pair(transition=True)
        require(all(row[0] == "inactive" for row in rows))
        return rows

    def _set(self, target):
        effect = "fence" if target else "unfence"
        self._stopped()
        for name in UNITS:
            if self._disk(name) == target:
                continue
            path = self.path(name)
            self._permit(effect)
            self._stopped()
            if target:
                if not exists(path.parent):
                    path.parent.mkdir(mode=0o755)
                    path.parent.chmod(0o755)
                    sync_directory(self.directory)
                require(not self._disk(name))
                # The staging directory is a sibling of the drop-in directory.
                # A crash must never leave an installable partial *.conf in it.
                with tempfile.TemporaryDirectory(prefix=".mcp-fence-", dir=self.directory) as owned:
                    temp = Path(owned) / "content"
                    write_new(temp, self._bytes(name), 0o644)
                    pinned(temp, digest(self._bytes(name)), 0o644)
                    self._permit(effect)
                    self._stopped()
                    publish_directory(temp, path)
            else:
                require(self._disk(name))
                path.unlink()
            sync_directory(path.parent)
            require(self._disk(name) == target)
        rows = self._stopped()
        require(all(row[1] == target for row in rows))
        if any(row[2] != target for row in rows):
            self._permit(effect)
            require(self._stopped() == rows)
            require(self.manager("daemon-reload") == (0, ""))
        require(all(row[:3] == ("inactive", target, target) for row in self._pair())
                and self.boot_id() == self.scope[2])

    def fence_units(self):
        self._set(True)

    def unfence_units(self):
        self._set(False)

    def _move(self, name, verb, before, effect, *, channel_fenced=False):
        expected = self._pair()
        require(all(row[:3] == (state, held, held)
                    for row, state, held in zip(expected, before, (False, channel_fenced))))
        self._permit(effect)
        require(self._pair() == expected)
        require(self.manager(verb, "--", name) == (0, ""))
        after = self._pair()
        index = UNITS.index(name)
        require(after[1-index] == expected[1-index] and self.boot_id() == self.scope[2])
        require(after[index][:3] == ("active" if verb == "start" else "inactive", False, False))
        if verb == "start":
            require(after[index][4] != expected[index][4])

    def stop_channel(self):
        self._move(CHANNEL, "stop", ("active", "active"), "stop_channel")

    def stop_api(self):
        self._move(API, "stop", ("active", "inactive"), "stop_api")

    def start_previous_api(self):
        self._move(API, "start", ("inactive", "inactive"), "start_previous_api")

    def start_previous_channel(self):
        self._move(CHANNEL, "start", ("active", "inactive"), "start_previous_channel")

    def release_one(self, name):
        # Open only the API first. The channel remains blocked on disk and
        # in PID 1 until the independent parent has verified the live API.
        require(name in UNITS)
        effect = "release_api" if name == API else "release_channel"
        before = self._pair()
        index = UNITS.index(name)
        peer = before[1-index]
        require(before[index][:3] == ("inactive", True, True))
        require(peer[:3] == (("inactive", True, True) if name == API else ("active", False, False)))
        self._permit(effect)
        require(self._pair() == before)
        self.path(name).unlink()
        sync_directory(self.path(name).parent)
        rows = self._pair(transition=True)
        require(rows[1-index] == peer and rows[index][:3] == ("inactive", False, True))
        self._permit(effect)
        require(self._pair(transition=True) == rows and self.manager("daemon-reload") == (0, ""))
        final = self._pair()
        require(final[1-index] == peer and final[index][:3] == ("inactive", False, False)
                and self.boot_id() == self.scope[2])

    def start_released_api(self):
        self._move(API, "start", ("inactive", "inactive"), "start_api", channel_fenced=True)

    def start_released_channel(self):
        self._move(CHANNEL, "start", ("active", "inactive"), "start_channel")

    def stop_released_api(self, *, channel_fenced):
        self._move(API, "stop", ("active", "inactive"), "stop_api", channel_fenced=channel_fenced)
