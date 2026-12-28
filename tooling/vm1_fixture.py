"""Disposable non-root fixture for sealed maintenance. No systemd or host calls."""
from contextlib import closing
import io
import json
import os
from pathlib import Path
import re
import socket
import struct
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import API, CHANNEL, pointer_intent, read_pointer_record
from sealed_admin_observer import SHOW
from sealed_admin_transport import serve_request
from sealed_pid1 import UNIT
from vm1_authority import ADMIN, PURPOSE, REPOSITORY, Authority, compact, digest, protected_bytes, require
from vm1_ledger import check_v5
from vm1_package import REQUIRED, STATIC_PINS, prepare_files

REPO = Path(__file__).resolve().parents[1]
STORAGE = REPO / "services/oracle-release-orchestrator/src/storage"
LINUX = REPO / "deploy/linux"
NOW = 1_800_000_000
OLD, NEW = "1" * 40, "2" * 40


def startup_blueprint():
    # The legacy reader registers this data literal after applying migrations.
    # Parse only the fixture's simple object keys and trailing commas, without
    # loading any executable code from the release.
    source = (STORAGE.parent / "workflows/beta80-sequence.v1.ts").read_text()
    literal = source.split("beta80ReleaseBlueprint: ReleaseWorkflowBlueprint = ", 1)[1].strip().removesuffix(";")
    quoted = re.sub(r"(?m)^(\s*)(\w+):", r'\1"\2":', literal)
    data = json.loads(re.sub(r",(\s*[\]}])", r"\1", quoted))
    definition = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return data["id"], data["version"], digest(definition.encode()), definition


def migrated(path):
    schema = (STORAGE / "sqlite-release-ledger.ts").read_text()
    sql = re.search(r"CREATE TABLE IF NOT EXISTS schema_migrations [^;]+;", schema)[0]
    migrations = re.findall(r"version: (\d+),\s*sql: " + chr(96) + "([^" + chr(96) + "]+)" + chr(96),
                            (STORAGE / "migrations.ts").read_text())
    path.touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute(sql)
        for version, migration in migrations[:5]:
            db.executescript(migration)
            db.execute("INSERT INTO schema_migrations VALUES(?,?,?)",
                       (int(version), digest(migration.encode()), "fixture"))
        db.commit()


def ledger(path):
    migrated(path)
    with closing(sqlite3.connect(path)) as db:
        db.execute("INSERT INTO workflow_blueprints VALUES(?,?,?,?,'fixture')", startup_blueprint())
        db.commit()
    check_v5(path)


def package(source):
    data = {name: (REPO / name).read_bytes() if name.endswith(".service") else b"{}\n" for name in REQUIRED}
    data["services/oracle-release-orchestrator/dist/server.js"] = b"// inert " + source.encode()
    entries = [dict(path=k, sizeBytes=len(v), sha256=digest(v)) for k, v in sorted(data.items())]
    data["manifest.json"] = compact(dict(schemaVersion=1, sourceCommit=source, minimumNodeMajor=26,
                                        product="mcp-v3-update-control-oracle-runtime", files=entries,
                                        dependencies={"@mcp-access-stack/update-control-contract": "0.1.0",
                                                      "ws": "8.21.0"}))
    return data


def pack(data):
    output = io.BytesIO()
    with tarfile.open(mode="w:gz", fileobj=output, format=tarfile.USTAR_FORMAT) as archive:
        for name, content in sorted(data.items()):
            entry = tarfile.TarInfo(name)
            entry.size = len(content)
            archive.addfile(entry, io.BytesIO(content))
    return output.getvalue()


class Packet:
    def __init__(self, host):
        self.uid = os.getuid()
        self.host = host
        # Host tests simulate a separate policy group. The unprivileged
        # packet still originates from the real test user's primary group.
        self.sender_gid = os.getgid()
        self.group = self.sender_gid
        self.actions = ["verify_start", "verify_stop"]

    def receive(self, perform):
        # Positive case exercises a named socket and a different process.
        # This user-owned fixture is deliberately ineligible for serve_bound_request.
        path = self.host.root / "controller.sock"
        request = compact(self.host.request(self.actions.pop(0)))
        client = ("import socket,sys; s=socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET); "
                  "s.settimeout(3); s.connect(sys.argv[1]); s.sendall(sys.stdin.buffer.read(257)); s.close()")
        with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            listener.settimeout(4)
            listener.bind(str(path))
            try:
                listener.listen(1)
                with subprocess.Popen([sys.executable, "-I", "-B", "-c", client, str(path)],
                                      stdin=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"}) as child:
                    child.communicate(input=request, timeout=5)
                    require(child.returncode == 0)
                    with listener.accept()[0] as peer:
                        pid, _, _ = struct.unpack("=iII", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                        require(pid == child.pid and pid != os.getpid() and peer.getsockname() == str(path))
                        return serve_request(peer, expected_uid=self.uid,
                                             expected_gid=self.sender_gid, perform=perform)
            finally:
                path.unlink()

    def send(self, raw, perform):
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with a, b:
            b.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            a.sendall(raw)
            return serve_request(b, expected_uid=self.uid, expected_gid=self.sender_gid, perform=perform)


class Crash(BaseException):
    pass


class Host:
    maintenance = None

    def __init__(self, root):
        require(os.geteuid() != 0 and root.is_absolute() and root.resolve() == root)
        self.root = root
        for name in ("state", "runtime", "artifacts", "decisions", "administration", "slot", "pins"):
            (root / name).mkdir(mode=0o700)
            setattr(self, name, root / name)
        self.pins = {}
        for name, pin in STATIC_PINS.items():
            path = root / "pins" / name
            source = (LINUX / "mcp-v3-oracle-sealed-maintenance-deny.rules" if name.endswith(".rules")
                      else (LINUX if name.endswith(".service") else REPO / "tooling") / name)
            data = source.read_bytes()
            require(digest(data) == pin)
            path.write_bytes(data)
            self.pins[path] = pin
        # The verifier's Node binary is a pin witness only and never launched.
        node = root / "pins/node"
        node.write_bytes(b"inert verifier node")
        self.pins[node] = digest(node.read_bytes())
        self.ledger = root / "orchestrator.sqlite"
        ledger(self.ledger)
        self.writer = None
        self.now = NOW
        self.owner = "usr_" + str(uuid4())
        self.authority = Authority(self.decisions, self.administration, self.owner, self.ledger,
                                   self.read, lambda: self.now * 10**9)
        self.previous, self.candidate = package(OLD), package(NEW)
        (self.runtime / "releases").mkdir()
        prepare_files(self.runtime / "releases" / OLD, self.previous, lambda: None)
        self.current = self.runtime / "current"
        self.current.symlink_to("releases/" + OLD)
        self.archive = self.artifacts / (NEW + ".tar.gz")
        self.archive.write_bytes(pack(self.candidate))
        self.plan = dict(operationId=str(uuid4()), expectedCurrentSha=OLD, sourceCommitSha=NEW,
                         artifactSha256=digest(self.archive.read_bytes()), expiresAtUnixSeconds=NOW + 120,
                         pauseChannel=True)
        self.approve()
        self.endpoint = Packet(self)
        # Synthetic distinct roles; no setuid, group or permission changes.
        self.roles = dict(controller_uid=self.endpoint.uid, controller_gid=self.endpoint.group,
                          producer_uid=45001, authority_uid=45002, producer_gids=[45003],
                          read_uid=45004, release_uid=45005)
        self.events = []
        self.services = {API: "active", CHANNEL: "active"}
        self.boot = "a" * 32
        self.invocation = ""
        self.worker = "idle"
        self.controls = dict(schema=5, planning="off", control="off", dispatch="off",
                             trustedExecution="off", workerReservation="absent", legacy="denied",
                             pendingJobs="none", otherWriters="denied")
        self.hook = lambda event: None
        self.reject = False
        self.compatible = True
        self.fenced = False

    def approve(self):
        self.op = self.plan["operationId"]
        self.path = self.state / (self.op + ".json")
        self.plan_file = self.decisions / (self.op + ".json")
        self.plan_file.touch(mode=0o600)
        self.plan_file.write_bytes(compact(self.plan) + b"\n")
        self.pin = digest(self.plan_file.read_bytes())
        decision_id = str(uuid4())
        self.decision_path = self.decisions / (decision_id + ".json")
        self.grant_path = self.administration / "active.json"
        self.subject = dict(**pointer_intent(self.plan, self.pin), decisionId=decision_id, ownerId=self.owner,
                            repositoryId=REPOSITORY, ledgerPath=str(self.ledger),
                            continuitySha256=digest(b"synthetic membership for this fixture"),
                            manifestSha256=digest(self.candidate["manifest.json"]),
                            previousManifestSha256=digest(self.previous["manifest.json"]),
                            pinsSha256=digest(compact(sorted((p.name, v) for p, v in self.pins.items()))))
        self.issue()

    def issue(self, purpose=PURPOSE):
        dates = dict(issuedAt=NOW * 1000, expiresAt=self.plan["expiresAtUnixSeconds"] * 1000)
        self.decision = dict(self.subject, purpose=purpose, **dates)
        self.decision_path.touch(mode=0o600)
        self.decision_path.write_bytes(compact(self.decision))
        self.grant = dict(self.subject, kind=ADMIN, approvalId=str(uuid4()), **dates,
                          decisionSha256=digest(self.decision_path.read_bytes()))
        self.grant_path.touch(mode=0o600)
        self.grant_path.write_bytes(compact(self.grant))

    def read(self, path):
        def local(directory):
            require(directory in (self.decisions, self.administration)
                    and directory.resolve() == directory and stat.S_IMODE(directory.stat().st_mode) == 0o700)
        return protected_bytes(path, directory=local)

    def request(self, action):
        return dict(operationId=self.op, planSha256=self.pin, action=action)

    def receipt(self):
        return read_pointer_record(self.path)

    def bind_maintenance(self, coordinator):
        require(coordinator.host is self and coordinator.lease(coordinator.intent))

    @property
    def lock_root(self):
        return self.state

    def isolated(self):
        return self.root.is_dir() and all(p.resolve().is_relative_to(self.root) for p in (
            self.ledger, self.runtime, self.artifacts, self.state, self.slot))

    def effective_controls(self):
        return self.controls

    def boot_id(self):
        return self.boot

    def observe(self, unit):
        return self.services[unit]

    def close(self):
        if self.writer is not None:
            self.writer.close()
            self.writer = None

    def healthy(self, source):
        # Match the active API: one canonical WAL connection. SQLite performs
        # its ordinary final checkpoint on stop; no sidecar is manually removed.
        if self.writer is None and self.services[API] == "active":
            self.writer = sqlite3.connect(self.ledger.as_uri() + "?mode=rw", uri=True, timeout=0)
            self.writer.execute("SELECT count(*) FROM schema_migrations").fetchone()
        return self.services[API] == "active" and os.readlink(self.current) == "releases/" + source

    def event(self, name):
        self.events.append(name)
        self.hook(name)

    def system(self, *args):
        if args == SHOW:
            self.hook("show")
            values = {"idle": ("inactive", "dead", "success", "0"), "ok": ("active", "exited", "success", "0"),
                      "bad": ("failed", "failed", "exit-code", "47")}[self.worker]
            return 0, (f"Id={UNIT}\nLoadState=loaded\nFragmentPath=/etc/systemd/system/{UNIT}\n"
                       "DropInPaths=\nNeedDaemonReload=no\nType=oneshot\nRemainAfterExit=yes\n"
                       f"ActiveState={values[0]}\nSubState={values[1]}\nMainPID=0\nJob=0\nResult={values[2]}\n"
                       f"ExecMainCode=1\nExecMainStatus={values[3]}\nInvocationID={self.invocation}\n")
        verb, separator, unit = args
        require((separator, unit) == ("--", UNIT))
        require(self.receipt()["sealedAdminPhase"] == {
            "start": "start_claimed", "stop": "stop_claimed", "reset-failed": "reset_claimed"}[verb])
        if verb == "start":
            sealed = json.loads((self.slot / "plan.json").read_bytes())
            require(sealed == dict(sourceCommit=NEW, artifactSha256=digest((self.slot / "archive.tar.gz").read_bytes())))
            self.invocation = uuid4().hex
            self.worker = "bad" if self.reject else "ok"
        else:
            require(verb == ("reset-failed" if self.worker == "bad" else "stop"))
            self.worker = "idle"
        self.event(verb)
        return int(self.worker == "bad"), ""

    def qualify_stage(self, intent, manifest):
        require(not list(self.slot.iterdir()))
        self.event("stage")
        # Fixed non-root worker, disposable staging tree, no import from the archive.
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            output = subprocess.run(
                [sys.executable, "-I", "-B", str(Path(__file__).resolve()), work, str(self.archive)],
                input=compact(dict(intent, manifestSha256=manifest)), capture_output=True, timeout=10,
                env={"PATH": "/usr/bin:/bin"}, check=True)
        require(not Path(work).exists())
        return dict(intent, status="passed", cleanupConfirmed=True, stageFingerprint=output.stdout.decode())

    def stop_channel(self):
        require(self.receipt()["phase"] == "pausing")
        self.services[CHANNEL] = "inactive"
        self.event("pause-channel")

    def stop_api(self):
        require(self.services[CHANNEL] == "inactive")
        self.close()
        self.services[API] = "inactive"
        self.event("pause-api")

    def fence_units(self):
        require(set(self.services.values()) == {"inactive"})
        self.hook("fence")
        self.fenced = True

    def units_fenced(self):
        return self.fenced

    def unfence_units(self):
        self.hook("unfence")
        self.fenced = False

    def prepared(self, target):
        require(os.readlink(self.current) == "releases/" + target)
        self.event("prepared")
        return True

    def rollback_compatible(self, source):
        return source == OLD and self.compatible

    def start_previous_api(self):
        require(not self.fenced and os.readlink(self.current) == "releases/" + OLD)
        self.services[API] = "active"
        self.event("restore-api")

    def start_previous_channel(self):
        require(self.healthy(OLD))
        self.services[CHANNEL] = "active"
        self.event("restore-channel")


if __name__ == "__main__":
    from vm1_package import inspect_archive, verify_tree
    work, source = map(Path, sys.argv[1:])
    require(os.geteuid() != 0 and source.parent == work.parent / "artifacts")
    scope = json.loads(sys.stdin.buffer.read(4096))
    entries = inspect_archive(source, scope)
    stage = work / "candidate"
    prepare_files(stage, entries, lambda: None)
    verify_tree(stage, scope["sourceCommitSha"], scope["manifestSha256"])
    info = stage.stat()
    sys.stdout.write(digest(compact([scope, info.st_dev, info.st_ino, info.st_ctime_ns])))
