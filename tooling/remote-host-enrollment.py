#!/usr/bin/python3
"""Fixed owner-SSH enrollment capsule, executed only from a verified companion.

This deployment-specific capsule stages exact release bytes, never arbitrary
files or commands. It does not install a general root shell.
"""
import base64
import fcntl
import hashlib
import importlib.util
import pwd
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import tempfile
import urllib.request

HOSTS = {
    "primary": ("mcp-access-stack", "ocid1.instance.oc1.sa-saopaulo-1.antxeljrlxbvmxicyznuewg2r7ians7gdgkt6z6tijvjhtmkqoxbb5c5wjja", "10.0.0.137"),
    "auxiliary": ("mcp-access-stack-free-2", "ocid1.instance.oc1.sa-saopaulo-1.antxeljrlxbvmxica7iotvhxgndlcnt3nvll6iszcnq4dokh7a4kchvtyc5a", "10.0.0.144"),
}
PINS = {
    "deploy/linux/Install-McpV3RemoteHostAdmin.sh": "e004a088a6f421c2bf6983ec880769316b8d3749ca74ccc74d756c4d80cfdfaf",
    "deploy/linux/mcp-v3-remote-host-admin.socket": "c537ee9f04842da4f8d9fbda4d49bc9c958416d53f7e47107eb7cab1ec4cafb3",
    "deploy/linux/mcp-v3-remote-host-admin@.service": "7f43c149fac703d4a09e2c309d25d238cf15c40818550e3cb0b16cb4b08c2723",
    "deploy/linux/mcp-v3-remote-host-admin-shell": "535e93bb4b1c00209f86967e5e1358cb62eed15a239ed9cdc4ec784f03d330b4",
    "deploy/linux/mcp-v3-remote-host-admin.sudoers": "4b90929c2492618a0c5784d357fd7e626f4f67e7dbb17df48f488d7e44994708",
    "tooling/remote-host-admin.py": "b25f1637042f9b3ed93ea87ff1c1e6c94bf682f5f5731ed35396c0684916703d",
}
ROOT = Path("/opt/mcp-access-stack/remote-host-admin/enrollment")
STATE = Path("/var/lib/mcp-v3-remote-host-enrollment")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C", "LC_ALL": "C", "HOME": "/root"}
MAX_INPUT = 131072
# The only separately authorized desired-state migration. The old OCI
# operation remains preserved; granting is not submitting or replaying it.
SWAP_ID = "f66b469e-efcc-4c7b-831a-7c1975c711f3"
INVENTORY_ID = "70cf105c-8bfd-45af-9384-099203f03099"
CONFIG = Path("/etc/mcp-access-stack/remote-host-admin")
SUDOERS = Path("/etc/sudoers.d/mcp-v3-remote-host-admin")
ADMIN_PROGRAM = Path("/usr/local/libexec/mcp-v3-remote-host-admin.py")

def public_key(value):
    if not isinstance(value, str) or len(value) > 256:
        raise ValueError("invalid_public_key")
    parts = value.split(" ")
    if len(parts) != 2 or parts[0] != "ssh-ed25519":
        raise ValueError("invalid_public_key")
    key = base64.b64decode(parts[1], validate=True)
    prefix = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"
    if not key.startswith(prefix) or len(key) != len(prefix) + 32:
        raise ValueError("invalid_public_key")
    return value

def unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate_field")
        value[key] = item
    return value

def validate(request):
    if not isinstance(request, dict):
        raise ValueError("invalid_request")
    phase = request.get("phase")
    if phase in ("inspect_swap", "grant_swap"):
        if request != {"phase": phase, "target": "auxiliary", "operationId": SWAP_ID}:
            raise ValueError("invalid_swap_grant")
        return request
    fields = {"phase", "target", "operationId"}
    if phase in ("prepare", "activate"):
        fields.add("artifacts")
    if phase == "activate":
        fields.add("peerKey")
    if (set(request) != fields or phase not in ("inspect", "prepare", "activate")
            or not isinstance(request["target"], str) or request["target"] not in HOSTS
            or not isinstance(request["operationId"], str) or not UUID.fullmatch(request["operationId"])):
        raise ValueError("invalid_request")
    if phase != "inspect":
        artifacts = request["artifacts"]
        if not isinstance(artifacts, dict) or set(artifacts) != set(PINS):
            raise ValueError("invalid_artifacts")
        for path, pin in PINS.items():
            if not isinstance(artifacts[path], str) or len(artifacts[path]) > MAX_INPUT:
                raise ValueError("invalid_artifact")
            data = base64.b64decode(artifacts[path], validate=True)
            if hashlib.sha256(data).hexdigest() != pin:
                raise ValueError("artifact_mismatch")
    if phase == "activate":
        public_key(request["peerKey"])
    return request

def verify_host(target):
    hostname, instance, _ = HOSTS[target]
    if socket.gethostname() != hostname:
        raise ValueError("wrong_host")
    request = urllib.request.Request("http://169.254.169.254/opc/v2/instance/",
                                     headers={"Authorization": "Bearer Oracle"})
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5) as response:
        data = response.read(65537)
    if len(data) > 65536 or json.loads(data).get("id") != instance:
        raise ValueError("wrong_instance")

def trusted_directory(path, create=False):
    for parent in reversed((path, *path.parents)):
        if not parent.exists() and not parent.is_symlink() and create:
            parent.mkdir(mode=0o755)
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("untrusted_directory")

def trusted_bytes(path, limit=MAX_INPUT):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
            or info.st_mode & 0o022 or info.st_size > limit):
        raise ValueError("untrusted_file")
    return path.read_bytes()

def publish(path, data):
    trusted_directory(path.parent, create=True)
    if path.exists() or path.is_symlink():
        if trusted_bytes(path) != data:
            raise ValueError("existing_file_drift")
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".enrollment-", delete=False) as stage:
        temp = Path(stage.name)
        try:
            stage.write(data)
            stage.flush()
            os.fsync(stage.fileno())
            os.link(temp, path)
        finally:
            temp.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    if trusted_bytes(path) != data:
        raise ValueError("publication_mismatch")

def stage(request):
    for name in PINS:
        publish(ROOT / name, base64.b64decode(request["artifacts"][name], validate=True))
    if request["phase"] == "activate":
        target = request["target"]
        if target == "primary":
            publish(ROOT / "auxiliary-address", (HOSTS["auxiliary"][2] + "\n").encode())
            publish(ROOT / "auxiliary-host.pub", (request["peerKey"] + "\n").encode())
        else:
            publish(ROOT / "primary-address", (HOSTS["primary"][2] + "\n").encode())
            publish(ROOT / "client.pub", (request["peerKey"] + "\n").encode())
            # This first enrollment only establishes inventory. The swap
            # grant is a separate, independently reconciled operation.
            if (ROOT / "swap-operation.json").exists() or (ROOT / "swap-operation.json").is_symlink():
                raise ValueError("unexpected_swap_grant")

def run_installer(phase):
    path = ROOT / "deploy/linux/Install-McpV3RemoteHostAdmin.sh"
    if hashlib.sha256(trusted_bytes(path)).hexdigest() != PINS["deploy/linux/Install-McpV3RemoteHostAdmin.sh"]:
        raise ValueError("installer_mismatch")
    result = subprocess.run(["/bin/bash", str(path), phase], cwd="/", env=ENV,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=30, check=True)
    if len(result.stdout) > 1024:
        raise ValueError("invalid_installer_receipt")
    return json.loads(result.stdout)

def load_admin():
    trusted_directory(ADMIN_PROGRAM.parent)
    if hashlib.sha256(trusted_bytes(ADMIN_PROGRAM)).hexdigest() != PINS["tooling/remote-host-admin.py"]:
        raise ValueError("admin_program_drift")
    spec = importlib.util.spec_from_file_location("host_admin", ADMIN_PROGRAM)
    admin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(admin)
    admin.verify_helper()
    return admin

class Enrollment:
    def __init__(self, state=STATE, stage_files=stage, install=run_installer):
        self.state, self.stage_files, self.install = state, stage_files, install
        self.path = state / "receipt.json"

    def save(self, value):
        with tempfile.NamedTemporaryFile(dir=self.state, prefix=".receipt-", delete=False) as stage_file:
            path = Path(stage_file.name)
            try:
                stage_file.write(json.dumps(value, separators=(",", ":")).encode())
                stage_file.flush()
                os.fsync(stage_file.fileno())
                os.replace(path, self.path)
            finally:
                path.unlink(missing_ok=True)
        directory = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def receipt(self, request, status, **fields):
        return {"operationId": request["operationId"], "target": request["target"], "status": status, **fields}

    def execute(self, request):
        validate(request)
        phase = request["phase"]
        # Status does not create any state.
        if not self.state.exists() and not self.state.is_symlink():
            if phase == "inspect":
                return self.receipt(request, "not_found")
            if phase != "prepare":
                return self.receipt(request, "blocked")
            trusted_directory(self.state.parent)
            self.state.mkdir(mode=0o700)
        trusted_directory(self.state)
        if stat.S_IMODE(self.state.lstat().st_mode) != 0o700:
            raise ValueError("untrusted_state")
        if phase in ("inspect", "inspect_swap", "grant_swap") and not (self.state / "lock").exists():
            return self.receipt(request, "not_found")
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        if phase in ("prepare", "activate"):
            flags |= os.O_CREAT
        fd = os.open(self.state / "lock", flags, 0o600)
        with os.fdopen(fd, "r+b") as lock:
            info = os.fstat(lock.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600:
                raise ValueError("untrusted_lock")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return self.receipt(request, "busy")
            return self.swap_grant(request) if phase in ("inspect_swap", "grant_swap") else self.locked(request)

    def swap_grant(self, request):
        # Same enrollment lock and exact active receipt; no change to peer
        # keys, original receipt, or previously deployed broker artifacts.
        if not self.path.exists():
            return self.receipt(request, "blocked")
        old = json.loads(trusted_bytes(self.path, 2048), object_pairs_hook=unique_object)
        if (set(old) != {"operationId", "target", "status", "publicKey", "peerKeySha256"}
                or old["operationId"] != INVENTORY_ID or old["target"] != "auxiliary"
                or old["status"] != "active" or not re.fullmatch(r"[0-9a-f]{64}", old["peerKeySha256"])):
            return self.receipt(request, "blocked")
        public_key(old["publicKey"])
        admin = load_admin()
        record = json.dumps({"operationId": SWAP_ID}, separators=(",", ":")).encode()
        dispatch = self.state / "swap-grant.json"
        staged = ROOT / "swap-operation.json"
        installed = CONFIG / "swap-operation.json"
        def exists(path):
            return path.exists() or path.is_symlink()
        def observed():
            paths = (dispatch, staged, installed, SUDOERS)
            if not any(exists(path) for path in paths):
                return "not_found"
            if not all(exists(path) for path in paths):
                return "outcome_unknown"
            for path in paths:
                trusted_directory(path.parent)
            if (trusted_bytes(dispatch) != record or trusted_bytes(staged) != record
                    or trusted_bytes(installed) != record
                    or hashlib.sha256(trusted_bytes(SUDOERS)).hexdigest() != PINS["deploy/linux/mcp-v3-remote-host-admin.sudoers"]):
                return "operation_conflict"
            admin.trusted_root_file(installed, mode=0o640, gid=pwd.getpwnam(admin.ACCOUNT).pw_gid)
            admin.trusted_root_file(SUDOERS, mode=0o440, gid=0)
            check = subprocess.run(["/usr/sbin/runuser", "-u", admin.ACCOUNT, "--",
                                    "/usr/bin/sudo", "-n", "-l", "--", *admin.HELPER_ARGS],
                                   cwd="/", env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=5, check=False)
            return "granted" if check.returncode == 0 else "outcome_unknown"
        status = observed()
        if status != "not_found":
            return self.receipt(request, status)
        # Do not grant if another execution already left any swap state.
        # No command invocation of the swap helper here.
        if admin.observe_swap() != "absent" or exists(admin.STATE / "swap.json"):
            return self.receipt(request, "blocked")
        if request["phase"] == "inspect_swap":
            return self.receipt(request, "not_found")
        publish(dispatch, record)
        try:
            publish(staged, record)
            result = self.install("activate")
            if result != {"status": "installed", "capability": "remote_host_admin", "role": "mcp-access-stack-free-2"}:
                raise ValueError("invalid_grant_receipt")
            return self.receipt(request, observed())
        except Exception:
            return self.receipt(request, "outcome_unknown")

    def locked(self, request):
        phase = request["phase"]
        binding = {"operationId": request["operationId"], "target": request["target"]}
        old = None
        if self.path.exists() or self.path.is_symlink():
            old = json.loads(trusted_bytes(self.path, 2048))
            if not isinstance(old, dict) or old.get("target") != request["target"]:
                raise ValueError("invalid_receipt")
            if old.get("operationId") != request["operationId"]:
                return self.receipt(request, "operation_conflict")
            state = old.get("status")
            if state in ("preparing", "activating"):
                return self.receipt(request, "outcome_unknown")
            if state not in ("prepared", "active"):
                raise ValueError("invalid_receipt")
            public_key(old.get("publicKey"))
            expected = set(binding) | {"status", "publicKey"}
            if state == "active":
                expected.add("peerKeySha256")
                digest = old.get("peerKeySha256")
                if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
                    raise ValueError("invalid_receipt")
                if phase == "activate" and hashlib.sha256(request["peerKey"].encode()).hexdigest() != digest:
                    return self.receipt(request, "operation_conflict")
            if set(old) != expected:
                raise ValueError("invalid_receipt")
            if phase in ("inspect", "prepare") or state == "active":
                return old
        elif phase != "prepare":
            return self.receipt(request, "not_found" if phase == "inspect" else "blocked")
        self.save({**binding, "status": "preparing" if phase == "prepare" else "activating"})
        try:
            self.stage_files(request)
            result = self.install(phase)
            role = HOSTS[request["target"]][0]
            if phase == "prepare":
                if set(result) != {"status", "role", "publicKey"} or result["status"] != "prepared" or result["role"] != role:
                    raise ValueError("invalid_prepare_receipt")
                value = self.receipt(request, "prepared", publicKey=public_key(result["publicKey"]))
            else:
                if result != {"status": "installed", "capability": "remote_host_admin", "role": role}:
                    raise ValueError("invalid_activate_receipt")
                value = self.receipt(request, "active", publicKey=old["publicKey"],
                                     peerKeySha256=hashlib.sha256(request["peerKey"].encode()).hexdigest())
            self.save(value)
            return value
        except Exception:
            return self.receipt(request, "outcome_unknown")

def main():
    try:
        if os.geteuid() != 0 or sys.argv[1:]:
            raise ValueError("invalid_authority")
        raw = sys.stdin.buffer.read(MAX_INPUT + 1)
        if len(raw) > MAX_INPUT:
            raise ValueError("input_too_large")
        request = validate(json.loads(raw, object_pairs_hook=unique_object))
        verify_host(request["target"])
        print(json.dumps(Enrollment().execute(request), separators=(",", ":")))
        return 0
    except Exception:
        print('{"status":"outcome_unknown"}')
        return 1

if __name__ == "__main__":
    sys.exit(main())
