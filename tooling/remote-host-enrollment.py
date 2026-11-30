#!/usr/bin/python3
"""Fixed owner-SSH enrollment capsule, executed only from a verified companion.

This deployment-specific capsule stages exact release bytes, never arbitrary
files or commands. It does not install a general root shell.
"""
import base64
import fcntl
import hashlib
import secrets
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
CREDENTIAL_ROOT = Path("/opt/mcp-access-stack/credential-qualification/current")
CREDENTIAL_CONFIG = Path("/etc/mcp-access-stack/credentials")
CREDENTIAL_SOCKET = Path("/run/mcp-v3-credential-provision.sock")
CREDENTIAL_INSTALLER = "deploy/linux/Install-McpV3CredentialQualificationBootstrap.sh"
CREDENTIAL_RUNTIME = "services/mcp-gateway/dist/credentials/qualification-runtime.js"
CREDENTIAL_ENTRY = "services/mcp-gateway/dist/credentials/qualification-service-cli.js"
CREDENTIAL_PINS = {
    "deploy/linux/Install-McpV3CredentialQualificationBootstrap.sh": "37c392d31359668038180857b815c4847c25b006978446ddc0eb75d8901a0c39",
    "deploy/linux/mcp-v3-root-credential-qualification": "04d5b7c6c0ddeb7adfd89a730ba1d39d0af73da070a218fde575f2b87dadff3b",
    "tooling/credential-service-dispatcher.py": "d683f9d332e22044e81ce6154d34cbba4407b71d0df4634d72ec5be98caa4e4f",
    "deploy/linux/mcp-v3-credential-provision.socket": "ed96f51fa8d4d437778d36bee7973ab9c566d91c78876e0c0f2a44148e6d9f6e",
    "deploy/linux/mcp-v3-credential-provision@.service": "8a62933cfff1c56ae6ba48ab79dc4b2e58dddacd7a4323c66e746695fb37151a",
    "deploy/linux/mcp-v3-credential-qualification.service": "af3a9dc4d67ed2cbd18d246c1eb1e4d22b5022a387f6546a234969a5fd440e61",
    "services/mcp-gateway/dist/credentials/qualification-runtime.js": "0df47cd36d156afc400089204ed701c99a86a8aad04e71fd0d494d97b205a5c3",
}
CREDENTIAL_TARGETS = {
    "deploy/linux/mcp-v3-root-credential-qualification": (Path("/usr/local/libexec/mcp-v3-root-credential-qualification"), 0o755),
    "tooling/credential-service-dispatcher.py": (Path("/usr/local/libexec/mcp-v3-credential-service-dispatcher.py"), 0o755),
    "deploy/linux/mcp-v3-credential-provision.socket": (Path("/etc/systemd/system/mcp-v3-credential-provision.socket"), 0o644),
    "deploy/linux/mcp-v3-credential-provision@.service": (Path("/etc/systemd/system/mcp-v3-credential-provision@.service"), 0o644),
}
CREDENTIAL_LEGACY_SUDO = Path("/etc/sudoers.d/mcp-v3-credential-qualification")
CREDENTIAL_UNIT = Path("/etc/systemd/system/mcp-v3-credential-qualification.service")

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
    if phase in ("inspect_credential_key", "provision_credential_key"):
        if (set(request) != {"phase", "target", "operationId", "ownerUserId", "wrappingKey"}
                or request["target"] != "primary"
                or not isinstance(request["operationId"], str) or not UUID.fullmatch(request["operationId"])
                or not isinstance(request["ownerUserId"], str)
                or not re.fullmatch(r"usr_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", request["ownerUserId"])
                or not isinstance(request["wrappingKey"], str) or len(request["wrappingKey"]) > 768):
            raise ValueError("invalid_credential_key_enrollment")
        der = base64.b64decode(request["wrappingKey"], validate=True)
        # Exact SPKI DER for the 3072-bit RSA key generated by Edge.
        if len(der) != 422 or base64.b64encode(der).decode() != request["wrappingKey"]:
            raise ValueError("invalid_credential_key_enrollment")
        return request
    if phase in ("inspect_credentials", "bootstrap_credentials", "diagnose_credentials"):
        fields = {"phase", "target", "operationId"}
        if phase == "bootstrap_credentials":
            fields.add("artifacts")
        if (set(request) != fields or request["target"] != "primary"
                or not isinstance(request["operationId"], str) or not UUID.fullmatch(request["operationId"])):
            raise ValueError("invalid_credential_bootstrap")
        if phase == "bootstrap_credentials":
            artifacts = request["artifacts"]
            if not isinstance(artifacts, dict) or set(artifacts) != set(CREDENTIAL_PINS):
                raise ValueError("invalid_credential_artifacts")
            for name, pin in CREDENTIAL_PINS.items():
                value = artifacts[name]
                if not isinstance(value, str) or len(value) > MAX_INPUT:
                    raise ValueError("invalid_credential_artifact")
                if hashlib.sha256(base64.b64decode(value, validate=True)).hexdigest() != pin:
                    raise ValueError("credential_artifact_mismatch")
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

def publish(path, data, mode=0o600):
    trusted_directory(path.parent, create=True)
    if path.exists() or path.is_symlink():
        if trusted_bytes(path) != data or stat.S_IMODE(path.lstat().st_mode) != mode:
            raise ValueError("existing_file_drift")
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".enrollment-", delete=False) as stage:
        temp = Path(stage.name)
        try:
            os.fchmod(stage.fileno(), mode)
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
    if trusted_bytes(path) != data or stat.S_IMODE(path.lstat().st_mode) != mode:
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

def credential_artifact_path(name):
    return CREDENTIAL_ROOT / (CREDENTIAL_ENTRY if name == CREDENTIAL_RUNTIME else name)

def credential_bootstrap_install():
    path = credential_artifact_path(CREDENTIAL_INSTALLER)
    trusted_directory(path.parent)
    if hashlib.sha256(trusted_bytes(path)).hexdigest() != CREDENTIAL_PINS[CREDENTIAL_INSTALLER]:
        raise ValueError("credential_installer_mismatch")
    result = subprocess.run(["/bin/bash", str(path)], cwd="/", env=ENV,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=30, check=True)
    if len(result.stdout) > 1024 or json.loads(result.stdout) != {
            "status": "bootstrap_installed", "scope": "credential-qualification"}:
        raise ValueError("invalid_credential_bootstrap_receipt")

def credential_bootstrap_observed():
    # Never inspect or transport secret contents. This checks only the
    # protected non-secret artifacts, effective units and socket.
    for name, pin in CREDENTIAL_PINS.items():
        path = credential_artifact_path(name)
        trusted_directory(path.parent)
        if (hashlib.sha256(trusted_bytes(path)).hexdigest() != pin
                or stat.S_IMODE(path.lstat().st_mode) != (0o644 if name == CREDENTIAL_RUNTIME else 0o600)):
            raise ValueError("credential_artifact_drift")
    if (trusted_bytes(CREDENTIAL_ROOT / "package.json") != b'{"type":"module"}\n'
            or stat.S_IMODE((CREDENTIAL_ROOT / "package.json").lstat().st_mode) != 0o644):
        raise ValueError("credential_runtime_metadata")
    for name, (path, mode) in CREDENTIAL_TARGETS.items():
        trusted_directory(path.parent)
        if (hashlib.sha256(trusted_bytes(path)).hexdigest() != CREDENTIAL_PINS[name]
                or stat.S_IMODE(path.lstat().st_mode) != mode or path.lstat().st_gid != 0):
            raise ValueError("credential_target_drift")
    trusted_directory(CREDENTIAL_CONFIG)
    if CREDENTIAL_LEGACY_SUDO.exists() or CREDENTIAL_LEGACY_SUDO.is_symlink():
        raise ValueError("legacy_credential_authority")
    for unit, path in (
        ("mcp-v3-credential-provision.socket", CREDENTIAL_TARGETS["deploy/linux/mcp-v3-credential-provision.socket"][0]),
        ("mcp-v3-credential-provision@enrollment.service", CREDENTIAL_TARGETS["deploy/linux/mcp-v3-credential-provision@.service"][0]),
    ):
        check = subprocess.run(["/usr/bin/systemctl", "show", unit, "-p", "FragmentPath,DropInPaths,LoadState,NeedDaemonReload,ActiveState"],
                               cwd="/", env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, timeout=5, check=True)
        if len(check.stdout) > 4096:
            raise ValueError("invalid_credential_unit")
        properties = dict(line.split("=", 1) for line in check.stdout.decode("ascii").splitlines())
        if (properties.get("FragmentPath") != str(path) or properties.get("DropInPaths") != ""
                or properties.get("LoadState") != "loaded" or properties.get("NeedDaemonReload") != "no"
                or (unit.endswith(".socket") and properties.get("ActiveState") != "active")):
            raise ValueError("credential_unit_drift")
    trusted_directory(CREDENTIAL_SOCKET.parent)
    info = CREDENTIAL_SOCKET.lstat()
    if (not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0
            or info.st_gid != pwd.getpwnam("mcp-access-stack").pw_gid
            or stat.S_IMODE(info.st_mode) != 0o660):
        raise ValueError("credential_socket_drift")

def credential_install_preflight():
    """Read only host preconditions; never run the helper or read key contents.
    A pass is not evidence about the systemd sandbox or a prior failed run.
    """
    stage = "runtime_untrusted"
    try:
        trusted_directory(CREDENTIAL_ROOT)
        def walk_error(error):
            raise error
        for directory, dirs, files in os.walk(CREDENTIAL_ROOT, followlinks=False, onerror=walk_error):
            for name in dirs + files:
                info = (Path(directory) / name).lstat()
                if (info.st_uid != 0 or info.st_mode & 0o022 or
                        not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))):
                    return stage
        stage = "node_untrusted"
        node = Path("/opt/mcp-access-stack/node-v26.10.0-linux-x64/bin/node")
        # Shared ancestors are still checked; distinguish only fixed paths,
        # without returning filesystem metadata or accepting caller paths.
        trusted_directory(node.parent.parent.parent)
        trusted_directory(Path("/usr/local"))
        for directory, stage, owner_stage in (
            (node.parent.parent, "node_version_directory_untrusted", "node_version_owner_untrusted"),
            (node.parent, "node_bin_directory_untrusted", "node_bin_owner_untrusted"),
            (Path("/usr/local/bin"), "node_link_directory_untrusted", "node_link_directory_owner_untrusted"),
        ):
            info = directory.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o022:
                return stage
            if info.st_uid != 0:
                return owner_stage
        stage = "node_binary_untrusted"
        info = node.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o022 or not info.st_mode & 0o111:
            return stage
        if info.st_uid != 0:
            return "node_binary_owner_untrusted"
        stage = "node_link_untrusted"
        if Path("/usr/local/bin/node").resolve(strict=True) != node:
            return stage
        stage = "config_untrusted"
        trusted_directory(CREDENTIAL_CONFIG)
        for name, stage in (("qualification.env", "owner_metadata_untrusted"),
                            ("qualification-hmac", "key_metadata_untrusted")):
            info = (CREDENTIAL_CONFIG / name).lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
                    or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600):
                return stage
        stage = "unit_untrusted"
        trusted_directory(CREDENTIAL_UNIT.parent)
        if CREDENTIAL_UNIT.exists() or CREDENTIAL_UNIT.is_symlink():
            if hashlib.sha256(trusted_bytes(CREDENTIAL_UNIT, 8192)).hexdigest() != CREDENTIAL_PINS["deploy/linux/mcp-v3-credential-qualification.service"]:
                return stage
        return "host_preconditions_pass"
    except Exception:
        return stage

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
        if phase in ("inspect", "inspect_swap", "grant_swap", "inspect_credentials", "bootstrap_credentials", "diagnose_credentials", "inspect_credential_key", "provision_credential_key") and not (self.state / "lock").exists():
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
            if phase in ("inspect_swap", "grant_swap"):
                return self.swap_grant(request)
            if phase == "diagnose_credentials":
                return self.credential_diagnose(request)
            if phase in ("inspect_credentials", "bootstrap_credentials"):
                return self.credential_bootstrap(request)
            if phase in ("inspect_credential_key", "provision_credential_key"):
                return self.credential_key(request)
            return self.locked(request)

    def credential_diagnose(self, request):
        observed = self.credential_bootstrap({**request, "phase": "inspect_credentials"})
        if observed["status"] != "bootstrap_installed":
            return observed
        diagnostic = credential_install_preflight()
        return self.receipt(request, "bootstrap_installed" if diagnostic == "host_preconditions_pass" else "blocked",
                            diagnostic=diagnostic)

    def credential_key(self, request):
        # Host root generates the key. Only an RSA-OAEP ciphertext under the
        # authenticated Edge's one-use wrapping key leaves the protected host.
        base = {"phase": "inspect_credentials", "target": "primary", "operationId": request["operationId"]}
        if self.credential_bootstrap(base)["status"] != "bootstrap_installed":
            return self.receipt(request, "blocked")
        trusted_directory(CREDENTIAL_CONFIG)
        marker = self.state / "credential-key.json"
        public_path = self.state / "credential-wrapping-key.der"
        receipt_path = self.state / "credential-wrapped-key.bin"
        key_path = CREDENTIAL_CONFIG / "qualification-hmac"
        owner_path = CREDENTIAL_CONFIG / "qualification.env"
        public_key_bytes = base64.b64decode(request["wrappingKey"], validate=True)
        binding = json.dumps({"operationId": request["operationId"], "ownerUserId": request["ownerUserId"],
                              "wrappingKey": request["wrappingKey"]}, separators=(",", ":")).encode()
        owner = ("MCP_CREDENTIAL_QUALIFICATION_OWNER=" + request["ownerUserId"] + "\n").encode()
        def exists(path):
            return path.exists() or path.is_symlink()
        if exists(marker):
            if trusted_bytes(marker, 2048) != binding:
                return self.receipt(request, "operation_conflict")
            if not all(exists(path) for path in (public_path, receipt_path, key_path, owner_path)):
                return self.receipt(request, "outcome_unknown")
            for path in (public_path, receipt_path, key_path, owner_path):
                if stat.S_IMODE(path.lstat().st_mode) != 0o600 or path.lstat().st_gid != 0:
                    return self.receipt(request, "blocked")
            if (trusted_bytes(public_path, 768) != public_key_bytes or trusted_bytes(owner_path, 128) != owner
                    or not re.fullmatch(rb"[0-9a-f]{64}\n", trusted_bytes(key_path, 65))):
                return self.receipt(request, "operation_conflict")
            wrapped = trusted_bytes(receipt_path, 384)
            if len(wrapped) != 384:
                return self.receipt(request, "outcome_unknown")
            return self.receipt(request, "key_provisioned", wrappedKey=base64.b64encode(wrapped).decode())
        if any(exists(path) for path in (public_path, receipt_path, key_path, owner_path)):
            return self.receipt(request, "operation_conflict")
        if request["phase"] == "inspect_credential_key":
            return self.receipt(request, "not_found")
        publish(marker, binding)
        try:
            publish(public_path, public_key_bytes)
            secret = secrets.token_bytes(32)
            wrapped = subprocess.run(
                ["/usr/bin/openssl", "pkeyutl", "-encrypt", "-pubin", "-keyform", "DER",
                 "-inkey", str(public_path), "-pkeyopt", "rsa_padding_mode:oaep",
                 "-pkeyopt", "rsa_oaep_md:sha256", "-pkeyopt", "rsa_mgf1_md:sha256"],
                cwd="/", env=ENV, input=secret, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, timeout=10, check=True).stdout
            if len(wrapped) != 384:
                raise ValueError("credential_wrap_failed")
            publish(key_path, secret.hex().encode() + b"\n")
            publish(owner_path, owner)
            publish(receipt_path, wrapped)
            return self.credential_key({**request, "phase": "inspect_credential_key"})
        except Exception:
            return self.receipt(request, "outcome_unknown")

    def credential_bootstrap(self, request):
        # Only the active primary enrollment may install this fixed socket.
        if not self.path.exists():
            return self.receipt(request, "blocked")
        old = json.loads(trusted_bytes(self.path, 2048), object_pairs_hook=unique_object)
        if (set(old) != {"operationId", "target", "status", "publicKey", "peerKeySha256"}
                or old["operationId"] != INVENTORY_ID or old["target"] != "primary"
                or old["status"] != "active" or not re.fullmatch(r"[0-9a-f]{64}", old["peerKeySha256"])):
            return self.receipt(request, "blocked")
        public_key(old["publicKey"])
        marker = self.state / "credential-bootstrap.json"
        record = json.dumps({"operationId": request["operationId"]}, separators=(",", ":")).encode()
        def exists(path):
            return path.exists() or path.is_symlink()
        if exists(marker):
            if trusted_bytes(marker) != record:
                return self.receipt(request, "operation_conflict")
            try:
                credential_bootstrap_observed()
                return self.receipt(request, "bootstrap_installed")
            except Exception:
                return self.receipt(request, "outcome_unknown")
        # No automatic adoption, replacement or parallel legacy privilege path.
        if any(exists(path) for path in (CREDENTIAL_ROOT, CREDENTIAL_SOCKET, CREDENTIAL_UNIT,
                                        CREDENTIAL_LEGACY_SUDO, *(p for p, _ in CREDENTIAL_TARGETS.values()))):
            return self.receipt(request, "blocked")
        trusted_directory(CREDENTIAL_ROOT.parent if exists(CREDENTIAL_ROOT.parent) else CREDENTIAL_ROOT.parent.parent)
        trusted_directory(CREDENTIAL_CONFIG.parent)
        if exists(CREDENTIAL_CONFIG):
            trusted_directory(CREDENTIAL_CONFIG)
        if request["phase"] == "inspect_credentials":
            return self.receipt(request, "not_found")
        publish(marker, record)
        try:
            if not exists(CREDENTIAL_CONFIG):
                CREDENTIAL_CONFIG.mkdir(mode=0o700)
            trusted_directory(CREDENTIAL_CONFIG)
            for name in CREDENTIAL_PINS:
                data = base64.b64decode(request["artifacts"][name], validate=True)
                publish(credential_artifact_path(name), data, mode=0o644 if name == CREDENTIAL_RUNTIME else 0o600)
            publish(CREDENTIAL_ROOT / "package.json", b'{"type":"module"}\n', mode=0o644)
            credential_bootstrap_install()
            credential_bootstrap_observed()
            return self.receipt(request, "bootstrap_installed")
        except Exception:
            return self.receipt(request, "outcome_unknown")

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
        # Fixed non-secret runtime directories must be traversable by the
        # DynamicUser; all secret and state files use explicit restrictive modes.
        os.umask(0o022)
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
