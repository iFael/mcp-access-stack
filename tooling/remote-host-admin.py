#!/usr/bin/python3
"""Closed host administration protocol: protected broker and restricted SSH endpoint.

The shared workspace agent never receives an SSH key, command, hostname or path.
Both host identities and the transport are independently enrolled by host root.
"""
import base64
import fcntl
import hashlib
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import selectors
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

ACCOUNT = "mcp-v3-host-admin"
HOSTS = {"primary": "mcp-access-stack", "auxiliary": "mcp-access-stack-free-2"}
CONFIG = Path("/etc/mcp-access-stack/remote-host-admin")
STATE = Path("/var/lib/mcp-v3-remote-host-admin")
HELPER = Path("/usr/local/libexec/mcp-v3-oracle-admin.py")
HELPER_SHA = "a427cfb01111c8b6584bc2998ad54bec5b0640afd6d413c7c061f1366d2f8376"
RUNTIME_HELPER = Path("/usr/local/libexec/mcp-v3-oracle-runtime-maintenance.py")
RUNTIME_DIGEST = re.compile(r"[a-f0-9]{64}")
RUNTIME_SHA = re.compile(r"[a-f0-9]{40}")
SWAP_BYTES = 4294967296
SWAP_ENTRY = ["/swapfile", "none", "swap", "sw", "0", "0"]
COMMAND = "mcp-v3-host-admin"
HELPER_ARGS = ["/usr/bin/python3", "-I", str(HELPER), "ensure-swap-4g"]
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C", "LC_ALL": "C", "HOME": "/nonexistent"}
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", re.I)
BOUND = ("workspaceId", "target", "operation", "operationId")
MAX_WIRE = 4096
MAX_NUMBER = 2**53 - 1
PRIVATE_NETWORKS = tuple(ipaddress.IPv4Network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


class EnrollmentRequired(Exception):
    pass


def unique_object(pairs):
    value = {}
    for name, item in pairs:
        if name in value:
            raise ValueError("duplicate_field")
        value[name] = item
    return value


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique_object)


def validate(request):
    if not isinstance(request, dict):
        raise ValueError("invalid_request")
    runtime = request.get("operation") == "maintain_oracle_runtime"
    keys = set(BOUND) | {"action"}
    if runtime and request.get("action") != "inspect":
        keys.add("planSha256")
    if (set(request) != keys
            or request["workspaceId"] != "mcp-access-stack"
            or request["target"] not in HOSTS
            or not isinstance(request["operationId"], str) or not UUID.fullmatch(request["operationId"])):
        raise ValueError("invalid_request")
    if request["operation"] == "inventory" and request["action"] == "inspect":
        return request
    if (request["operation"] == "ensure_swap_4g" and request["target"] == "auxiliary"
            and request["action"] in ("inspect", "submit", "status")):
        return request
    if (runtime and request["target"] == "primary"
            and request["action"] in ("inspect", "submit", "status")
            and (request["action"] == "inspect" or matches(RUNTIME_DIGEST, request["planSha256"]))):
        return request
    raise ValueError("invalid_operation")


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def receipt(request, status, **fields):
    return {**{key: request[key] for key in BOUND}, "status": status, **fields}


def validate_receipt(request, value):
    validate(request)
    if not isinstance(value, dict) or any(value.get(key) != request[key] for key in BOUND):
        raise ValueError("receipt_binding")
    status = value.get("status")
    keys = set(BOUND) | {"status"}
    if request["operation"] == "maintain_oracle_runtime":
        return validate_runtime_receipt(request, value, keys)
    if status == "ready" and request["action"] == "inspect":
        if request["operation"] == "inventory":
            keys.add("inventory")
            inventory = value.get("inventory")
            numeric = ("memoryBytes", "swapBytes", "rootTotalBytes", "rootAvailableBytes")
            if (not isinstance(inventory, dict) or set(inventory) != set(numeric) | {"hostname"}
                    or inventory["hostname"] != HOSTS[request["target"]]
                    or any(type(inventory[key]) is not int or not 0 <= inventory[key] <= MAX_NUMBER for key in numeric)
                    or inventory["memoryBytes"] == 0 or inventory["rootTotalBytes"] == 0
                    or inventory["rootAvailableBytes"] > inventory["rootTotalBytes"]):
                raise ValueError("invalid_inventory")
    elif (status == "succeeded" and request["operation"] == "ensure_swap_4g"
          and request["action"] in ("submit", "status")):
        keys.add("swapBytes")
        if type(value.get("swapBytes")) is not int or value["swapBytes"] != SWAP_BYTES:
            raise ValueError("invalid_swap_receipt")
    elif status == "not_found" and request["action"] == "status":
        pass
    elif status == "operation_conflict" and request["action"] in ("submit", "status"):
        pass
    elif status in ("blocked", "busy", "enrollment_required", "unavailable", "outcome_unknown"):
        pass
    else:
        raise ValueError("invalid_status")
    if set(value) != keys:
        raise ValueError("unexpected_receipt_fields")
    return value


def validate_runtime_receipt(request, value, keys):
    status, action = value["status"], request["action"]
    details = value.get("maintenance")
    if details is None:
        if status not in ("blocked", "busy", "not_found", "operation_conflict",
                          "enrollment_required", "unavailable", "outcome_unknown") or set(value) != keys:
            raise ValueError("invalid runtime status")
        if (status == "not_found" and action != "status") or (status == "operation_conflict" and action == "inspect"):
            raise ValueError("invalid runtime action")
        return value
    detail_keys = {"planSha256", "artifactSha256", "sourceCommitSha", "expectedCurrentSha", "expiresAtUnixSeconds"}
    if (set(value) != keys | {"maintenance"} or not isinstance(details, dict)
            or not matches(RUNTIME_DIGEST, details.get("planSha256"))
            or not matches(RUNTIME_DIGEST, details.get("artifactSha256"))
            or not matches(RUNTIME_SHA, details.get("sourceCommitSha"))
            or not matches(RUNTIME_SHA, details.get("expectedCurrentSha"))
            or type(details.get("expiresAtUnixSeconds")) is not int
            or not 0 < details["expiresAtUnixSeconds"] <= MAX_NUMBER
            or details["sourceCommitSha"] == details["expectedCurrentSha"]
            or (action != "inspect" and details["planSha256"] != request["planSha256"])):
        raise ValueError("invalid runtime binding")
    if action == "inspect":
        if status != "ready" or set(details) != detail_keys:
            raise ValueError("invalid runtime approval")
        return value
    phases = ("queued", "reserved", "pausing", "paused", "snapshot_verified", "installing")
    permitted = {"running": phases, "outcome_unknown": phases, "blocked": ("reserved",),
                 "failed": ("reader_restored",), "succeeded": ("prepared",)}
    if set(details) != detail_keys | {"phase"} or details["phase"] not in permitted.get(status, ()):
        raise ValueError("invalid runtime phase")
    return value


def runtime_maintenance(request):
    try:
        trusted_root_file(RUNTIME_HELPER, limit=64 * 1024)
        spec = importlib.util.spec_from_file_location("mcp_runtime_maintenance", RUNTIME_HELPER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        result = module.broker_request(request)
    except FileNotFoundError as error:
        raise EnrollmentRequired("runtime maintenance is not enrolled") from error
    return receipt(request, **result)


def bounded_read(path, limit):
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("file_too_large")
    return raw


def trusted_root_file(path, mode=None, gid=None, limit=65536):
    for parent in path.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("untrusted_parent")
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
            or info.st_mode & 0o022 or info.st_size > limit
            or (mode is not None and stat.S_IMODE(info.st_mode) != mode)
            or (gid is not None and info.st_gid != gid)):
        raise ValueError("untrusted_file")
    return info


def read_inventory():
    data = {}
    for line in bounded_read(Path("/proc/meminfo"), 65536).decode("ascii").splitlines():
        fields = line.split()
        if len(fields) == 3 and fields[0] in ("MemTotal:", "SwapTotal:") and fields[2] == "kB":
            data[fields[0]] = int(fields[1]) * 1024
    disk = os.statvfs("/")
    return {"hostname": socket.gethostname(), "memoryBytes": data["MemTotal:"],
            "swapBytes": data["SwapTotal:"], "rootTotalBytes": disk.f_blocks * disk.f_frsize,
            "rootAvailableBytes": disk.f_bavail * disk.f_frsize}


def private_address(value):
    if not isinstance(value, str):
        raise ValueError("invalid_target")
    address = ipaddress.IPv4Address(value)
    if str(address) != value or not any(address in network for network in PRIVATE_NETWORKS):
        raise ValueError("invalid_target")
    return value


def ssh_arguments(address):
    address = private_address(address)
    return [
        "/usr/bin/ssh", "-F", "/dev/null", "-T",
        "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UserKnownHostsFile=" + str(CONFIG / "known_hosts"),
        "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "UpdateHostKeys=no",
        "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
        "-o", "PreferredAuthentications=publickey", "-o", "PasswordAuthentication=no",
        "-o", "KbdInteractiveAuthentication=no", "-o", "GSSAPIAuthentication=no",
        "-o", "NumberOfPasswordPrompts=0", "-o", "ConnectTimeout=5",
        "-o", "ConnectionAttempts=1", "-o", "ServerAliveInterval=5",
        "-o", "ServerAliveCountMax=2", "-o", "ClearAllForwardings=yes",
        "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ControlMaster=no",
        "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "PermitLocalCommand=no",
        "-o", "EscapeChar=none", "-i", str(CONFIG / "identity"), "--",
        ACCOUNT + "@" + address, COMMAND,
    ]


def enrolled_target():
    gid = pwd.getpwnam(ACCOUNT).pw_gid
    try:
        for name in ("target.json", "known_hosts", "identity"):
            trusted_root_file(CONFIG / name, mode=0o640, gid=gid)
    except FileNotFoundError as error:
        raise EnrollmentRequired() from error
    target = decode(bounded_read(CONFIG / "target.json", MAX_WIRE))
    if not isinstance(target, dict) or set(target) != {"address"}:
        raise ValueError("invalid_target")
    address = private_address(target["address"])
    # No hashed/aliased/wildcard host entries, external config or TOFU.
    fields = bounded_read(CONFIG / "known_hosts", MAX_WIRE).decode("ascii").split()
    if len(fields) != 3 or fields[:2] != [address, "ssh-ed25519"]:
        raise ValueError("invalid_host_pin")
    key = base64.b64decode(fields[2], validate=True)
    prefix = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"
    if not key.startswith(prefix) or len(key) != len(prefix) + 32:
        raise ValueError("invalid_host_pin")
    return address


def ssh_exchange(request):
    address = enrolled_target()
    payload = json.dumps(request, separators=(",", ":")).encode()
    with subprocess.Popen(ssh_arguments(address), cwd="/", env=ENV,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            # The request is bounded and fits in one pipe buffer.
            process.stdin.write(payload)
            process.stdin.close()
            deadline = time.monotonic() + 35
            output = bytearray()
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise TimeoutError("transport_timeout")
                    part = os.read(process.stdout.fileno(), MAX_WIRE + 1 - len(output))
                    if not part:
                        break
                    output.extend(part)
                    if len(output) > MAX_WIRE:
                        raise ValueError("receipt_too_large")
            if process.wait(timeout=max(0.1, deadline - time.monotonic())) != 0:
                raise ValueError("transport_failed")
            return decode(output)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()


def authorized_swap_id():
    # Independent enrollment binds this one desired-state operation. A new
    # transport cannot silently bypass the OCI issuer's unresolved ledger.
    path = CONFIG / "swap-operation.json"
    try:
        trusted_root_file(path, mode=0o640, gid=pwd.getpwnam(ACCOUNT).pw_gid)
    except FileNotFoundError as error:
        raise EnrollmentRequired() from error
    record = decode(bounded_read(path, MAX_WIRE))
    if (not isinstance(record, dict) or set(record) != {"operationId"}
            or not isinstance(record["operationId"], str) or not UUID.fullmatch(record["operationId"])):
        raise ValueError("invalid_operation_enrollment")
    return record["operationId"]


def observe_swap():
    # Independent read-only postcondition; no parsing of helper stdout alone.
    fstab = Path("/etc/fstab")
    trusted_root_file(fstab)
    entries = [line.split() for line in bounded_read(fstab, 65536).decode("utf-8").splitlines()
               if line.strip() and not line.lstrip().startswith("#")]
    entries = [line for line in entries if len(line) >= 3 and line[2] == "swap"]
    active = [line.split()[0] for line in bounded_read(Path("/proc/swaps"), 65536).decode("ascii").splitlines()[1:]
              if line.strip()]
    swapfile = Path("/swapfile")
    if not swapfile.exists() and not swapfile.is_symlink() and not entries and not active:
        return "absent"
    try:
        info = trusted_root_file(swapfile, mode=0o600, limit=SWAP_BYTES)
    except (ValueError, OSError):
        return "partial"
    return "active" if info.st_size == SWAP_BYTES and entries == [SWAP_ENTRY] and active == ["/swapfile"] else "partial"


def verify_helper():
    trusted_root_file(HELPER)
    if hashlib.sha256(bounded_read(HELPER, 65536)).hexdigest() != HELPER_SHA:
        raise ValueError("untrusted_helper")


def helper_ready():
    verify_helper()
    return subprocess.run(["/usr/bin/sudo", "-n", "-l", "--", *HELPER_ARGS], cwd="/", env=ENV,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          timeout=5, check=False).returncode == 0


def run_helper():
    verify_helper()
    result = subprocess.run(["/usr/bin/sudo", "-n", "--", *HELPER_ARGS], cwd="/", env=ENV,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=120, check=True)
    if len(result.stdout) > 512:
        raise ValueError("invalid_helper_receipt")
    return decode(result.stdout)


class SwapOperation:
    """A durable single operation slot; loss of transport never repeats sudo."""

    def __init__(self, state=STATE, observe=observe_swap, run=run_helper, ready=helper_ready, authorize=authorized_swap_id):
        self.state, self.observe, self.run, self.ready, self.authorize = state, observe, run, ready, authorize
        self.path = state / "swap.json"

    @staticmethod
    def private(info):
        return (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600)

    def execute(self, request):
        validate(request)
        if request["operation"] != "ensure_swap_4g":
            raise ValueError("invalid_operation")
        try:
            if self.authorize() != request["operationId"]:
                return receipt(request, "blocked" if request["action"] == "inspect" else "operation_conflict")
            info = self.state.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise ValueError("untrusted_state")
            fd = os.open(self.state / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
            with os.fdopen(fd, "r+b") as lock:
                if not self.private(os.fstat(lock.fileno())):
                    raise ValueError("untrusted_lock")
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return receipt(request, "busy")
                return self.locked(request)
        except EnrollmentRequired:
            return receipt(request, "enrollment_required")
        except Exception:
            return receipt(request, "unavailable" if request["action"] == "inspect" else "outcome_unknown")

    def locked(self, request):
        action = request["action"]
        if action == "inspect":
            return receipt(request, "ready" if self.ready() and self.observe() in ("absent", "active") else "blocked")
        if self.path.exists() or self.path.is_symlink():
            if not self.private(self.path.lstat()):
                raise ValueError("untrusted_ledger")
            record = decode(bounded_read(self.path, MAX_WIRE))
            if (not isinstance(record, dict) or set(record) != {"operationId"}
                    or not isinstance(record["operationId"], str) or not UUID.fullmatch(record["operationId"])):
                raise ValueError("invalid_ledger")
            if record["operationId"] != request["operationId"]:
                return receipt(request, "operation_conflict")
            return self.reconcile(request)
        if action == "status":
            return receipt(request, "not_found")
        observation = self.observe()
        if observation not in ("absent", "active") or not self.ready():
            return receipt(request, "blocked")
        # Save BEFORE calling the fixed root operation; no retry even after
        # a lost response, process crash, or different operation identifier.
        self.save(request["operationId"])
        if observation == "absent":
            if self.run() != {"status": "active", "bytes": SWAP_BYTES}:
                return receipt(request, "outcome_unknown")
        return self.reconcile(request)

    def save(self, operation_id):
        with tempfile.NamedTemporaryFile(dir=self.state, prefix=".receipt-", delete=False) as stage:
            path = Path(stage.name)
            try:
                stage.write(json.dumps({"operationId": operation_id}, separators=(",", ":")).encode())
                stage.flush()
                os.fsync(stage.fileno())
                os.link(path, self.path)
            finally:
                path.unlink(missing_ok=True)
        directory = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def reconcile(self, request):
        if self.observe() == "active":
            return receipt(request, "succeeded", swapBytes=SWAP_BYTES)
        return receipt(request, "outcome_unknown")


def endpoint(request, hostname, read_inventory=read_inventory, swap=None):
    validate(request)
    if hostname != HOSTS["auxiliary"] or request["target"] != "auxiliary":
        raise ValueError("wrong_host")
    result = (receipt(request, "ready", inventory=read_inventory())
              if request["operation"] == "inventory" else (swap or SwapOperation()).execute(request))
    return validate_receipt(request, result)


def broker(request, hostname, read_inventory=read_inventory, remote=ssh_exchange,
           maintenance=runtime_maintenance):
    validate(request)
    if hostname != HOSTS["primary"]:
        raise ValueError("wrong_host")
    try:
        if request["operation"] == "maintain_oracle_runtime":
            result = maintenance(request)
        else:
            result = (receipt(request, "ready", inventory=read_inventory())
                      if request["target"] == "primary" else remote(request))
        return validate_receipt(request, result)
    except EnrollmentRequired:
        return receipt(request, "enrollment_required")
    except Exception:
        return receipt(request, "unavailable" if request["action"] == "inspect" else "outcome_unknown")


def peer_uid(fd):
    with socket.fromfd(fd, socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        return struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[1]


def main():
    try:
        if os.geteuid() == 0 or os.geteuid() != pwd.getpwnam(ACCOUNT).pw_uid:
            raise ValueError("invalid_identity")
        mode = sys.argv[1:]
        if mode == ["broker"]:
            if peer_uid(sys.stdin.fileno()) != pwd.getpwnam("mcp-access-stack").pw_uid:
                raise ValueError("unauthorized_peer")
        elif mode == ["endpoint"]:
            if os.environ.get("SSH_ORIGINAL_COMMAND") != COMMAND:
                raise ValueError("unauthorized_command")
        else:
            raise ValueError("invalid_mode")
        raw = sys.stdin.buffer.read(MAX_WIRE + 1)
        if len(raw) > MAX_WIRE:
            raise ValueError("request_too_large")
        request = validate(decode(raw))
        result = (broker if mode == ["broker"] else endpoint)(request, socket.gethostname())
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except Exception:
        # A malformed or unauthorized response never includes raw diagnostics.
        print('{"status":"unavailable"}')
        return 1


if __name__ == "__main__":
    sys.exit(main())
