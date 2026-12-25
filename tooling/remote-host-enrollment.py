#!/usr/bin/python3
"""Fixed owner-SSH enrollment capsule, executed only from a verified companion.

This deployment-specific capsule stages exact release bytes, never arbitrary
files or commands. It does not install a general root shell.
"""
import base64
import ctypes
import tarfile
import fcntl
import hashlib
import secrets
import importlib.util
import pwd
import json
import os
from pathlib import Path
import re
import resource
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request

HOSTS = {
    "primary": ("mcp-access-stack", "ocid1.instance.oc1.sa-saopaulo-1.antxeljrlxbvmxicyznuewg2r7ians7gdgkt6z6tijvjhtmkqoxbb5c5wjja", "10.0.0.137"),
    "auxiliary": ("mcp-access-stack-free-2", "ocid1.instance.oc1.sa-saopaulo-1.antxeljrlxbvmxica7iotvhxgndlcnt3nvll6iszcnq4dokh7a4kchvtyc5a", "10.0.0.144"),
}
INSTALLER = "deploy/linux/Install-McpV3RemoteHostAdmin.sh"
PREVIOUS_INSTALLER_PIN = "b952aff69144eddfe4db123b07071735da3d693f0a6d96996553243be0a0e1e3"
PINS = {
    INSTALLER: "bbfac67fda14d35065fae39afe8b05e3945a5a734eb6c54109b05900a3083b6b",
    "deploy/linux/mcp-v3-remote-host-admin.socket": "c537ee9f04842da4f8d9fbda4d49bc9c958416d53f7e47107eb7cab1ec4cafb3",
    "deploy/linux/mcp-v3-remote-host-admin@.service": "7f43c149fac703d4a09e2c309d25d238cf15c40818550e3cb0b16cb4b08c2723",
    "deploy/linux/mcp-v3-remote-host-admin-shell": "535e93bb4b1c00209f86967e5e1358cb62eed15a239ed9cdc4ec784f03d330b4",
    "deploy/linux/mcp-v3-remote-host-admin.sudoers": "4b90929c2492618a0c5784d357fd7e626f4f67e7dbb17df48f488d7e44994708",
    "tooling/remote-host-admin.py": "302c44ae35791dfa3ed84bbbc39df3c684682763e245ca6598ed0f9bcb9265bf",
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
REHEARSAL_APPROVALS = CONFIG.parent / "git-receipt-rehearsal"
REHEARSAL_PHASES = ("inspect_receipt_rehearsal_approval", "issue_receipt_rehearsal_approval")
RECONCILIATION_APPROVALS = CONFIG.parent / "git-receipt-reconciliation"
RECONCILIATION_PHASES = ("inspect_receipt_reconciliation_approval", "issue_receipt_reconciliation_approval")
PENDING_READ_PHASE = "read_pending_receipt_reconciliation"
MAINTENANCE_PHASES = ("inspect_runtime_maintenance_approval", "issue_runtime_maintenance_approval")
MAINTENANCE_HELPER = Path("/usr/local/libexec/mcp-v3-oracle-runtime-maintenance.py")
MAINTENANCE_HELPER_PINS = (
    "cf4f4992391e16309386f0ff01047277b4febaef71bdfabb7737c17f7b1e60a2",
    "bfc00e47c3116dac1674a8b486dfd1ab47b5d6469a2ee8b769c24e93014197a6",
)
MAINTENANCE_CONFIG = CONFIG / "oracle-runtime-maintenance.json"
MAINTENANCE_ARCHIVE = Path("/var/lib/mcp-v3-oracle-runtime-maintenance/enrollments")
PENDING_REPORT_LIMIT = 65536
PENDING_INSPECTION_FAILURES = ("approval_unavailable", "scope_unverified", "snapshot_unavailable",
                               "verification_unavailable", "staging_unavailable", "restore_unavailable",
                               "assessment_unavailable", "cleanup_unavailable")
REHEARSAL_ID_PREFIXES = {"ownerId": "usr_", "repositoryId": "repo_", "materializationId": "mat_"}
REHEARSAL_LIFETIME_MS = 30 * 60 * 1000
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
NODE_ROOT = Path("/opt/mcp-access-stack/node-v26.10.0-linux-x64")
NODE_ARCHIVE_SHA256 = "ca70e9e349de048b9522abb3adc05b3bd6f43c5ffd3ec57916c7da292f59f022"
NODE_ARCHIVE_URL = "https://nodejs.org/dist/v26.10.0/node-v26.10.0-linux-x64.tar.xz"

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

def maintenance_plan(request):
    raw = request["plan"]
    if not isinstance(raw, str) or len(raw) > 4096:
        raise ValueError("invalid_maintenance_plan")
    plan = json.loads(raw, object_pairs_hook=unique_object)
    fields = ("operationId", "expectedCurrentSha", "sourceCommitSha", "artifactSha256",
              "expiresAtUnixSeconds", "pauseChannel")
    if (not isinstance(plan, dict) or set(plan) != set(fields)
            or plan["operationId"] != request["operationId"]
            or any(not isinstance(plan[name], str) or not re.fullmatch(r"[a-f0-9]{40}", plan[name])
                   for name in ("expectedCurrentSha", "sourceCommitSha"))
            or plan["expectedCurrentSha"] == plan["sourceCommitSha"]
            or not isinstance(plan["artifactSha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", plan["artifactSha256"])
            or type(plan["expiresAtUnixSeconds"]) is not int or not 0 < plan["expiresAtUnixSeconds"] <= 9007199254740991
            or type(plan["pauseChannel"]) is not bool):
        raise ValueError("invalid_maintenance_plan")
    canonical = json.dumps({name: plan[name] for name in fields}, separators=(",", ":"))
    if raw != canonical or hashlib.sha256(raw.encode()).hexdigest() != request["planSha256"]:
        raise ValueError("maintenance_plan_binding")
    return plan


def validate(request):
    if not isinstance(request, dict):
        raise ValueError("invalid_request")
    phase = request.get("phase")
    if phase in MAINTENANCE_PHASES:
        if (set(request) != {"phase", "target", "operationId", "plan", "planSha256"}
                or request["target"] != "primary" or not isinstance(request["operationId"], str)
                or not UUID.fullmatch(request["operationId"])):
            raise ValueError("invalid_maintenance_approval")
        maintenance_plan(request)
        return request
    if phase in (*REHEARSAL_PHASES, *RECONCILIATION_PHASES, PENDING_READ_PHASE):
        fields = {"phase", "target", "operationId", *REHEARSAL_ID_PREFIXES}
        if (set(request) != fields or request["target"] != "primary"
                or not isinstance(request["operationId"], str) or not UUID.fullmatch(request["operationId"])
                or any(not isinstance(request[field], str)
                       or not request[field].startswith(prefix)
                       or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
                                           request[field][len(prefix):])
                       for field, prefix in REHEARSAL_ID_PREFIXES.items())):
            raise ValueError("invalid_receipt_rehearsal_approval")
        return request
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
    if phase in ("inspect_credentials", "bootstrap_credentials", "diagnose_credentials",
                 "repair_node_credentials", "status_node_repair_credentials"):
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

def publish(path, data, mode=0o600, gid=None):
    trusted_directory(path.parent, create=True)
    if path.exists() or path.is_symlink():
        if (trusted_bytes(path) != data or stat.S_IMODE(path.lstat().st_mode) != mode
                or (gid is not None and path.lstat().st_gid != gid)):
            raise ValueError("existing_file_drift")
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".enrollment-", delete=False) as stage:
        temp = Path(stage.name)
        try:
            if gid is not None:
                os.fchown(stage.fileno(), 0, gid)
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
    if (trusted_bytes(path) != data or stat.S_IMODE(path.lstat().st_mode) != mode
            or (gid is not None and path.lstat().st_gid != gid)):
        raise ValueError("publication_mismatch")

def stage(request):
    for name in PINS:
        path = ROOT / name
        if name == INSTALLER and (path.exists() or path.is_symlink()):
            trusted_directory(path.parent)
            previous = hashlib.sha256(trusted_bytes(path)).hexdigest() == PREVIOUS_INSTALLER_PIN
            if previous and stat.S_IMODE(path.lstat().st_mode) == 0o600:
                continue
        publish(path, base64.b64decode(request["artifacts"][name], validate=True))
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
    path = ROOT / INSTALLER
    trusted_directory(path.parent)
    if (stat.S_IMODE(path.lstat().st_mode) != 0o600 or
            hashlib.sha256(trusted_bytes(path)).hexdigest() not in (PINS[INSTALLER], PREVIOUS_INSTALLER_PIN)):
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

def node_tree_matches(reference, fd):
    """Compare an untrusted existing directory by descriptors, never following links."""
    if set(os.listdir(fd)) != {p.name for p in reference.iterdir()}:
        return False
    for expected in reference.iterdir():
        info = expected.lstat()
        actual = os.stat(expected.name, dir_fd=fd, follow_symlinks=False)
        if info.st_uid != 0 or info.st_gid != 0 or stat.S_IFMT(info.st_mode) != stat.S_IFMT(actual.st_mode):
            return False
        if stat.S_ISLNK(info.st_mode):
            if os.readlink(expected.name, dir_fd=fd) != os.readlink(expected):
                return False
            continue
        if info.st_mode & 0o7022 or stat.S_IMODE(info.st_mode) != stat.S_IMODE(actual.st_mode):
            return False
        if stat.S_ISDIR(info.st_mode):
            child = os.open(expected.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            try:
                if not node_tree_matches(expected, child):
                    return False
            finally:
                os.close(child)
        elif stat.S_ISREG(info.st_mode):
            if actual.st_nlink != 1 or actual.st_size != info.st_size:
                return False
            child = os.open(expected.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(child, "rb") as file, expected.open("rb") as official:
                observed = os.fstat(file.fileno())
                if (not stat.S_ISREG(observed.st_mode) or observed.st_nlink != 1
                        or observed.st_size != info.st_size):
                    return False
                remaining = info.st_size
                while remaining:
                    size = min(remaining, 1048576)
                    data = file.read(size)
                    if len(data) != size or data != official.read(size):
                        return False
                    remaining -= size
                if file.read(1):
                    return False
        else:
            return False
    return True

def exchange_node_directories(first, second):
    # Atomic same-filesystem replacement. The old installation remains intact
    # under a root-only directory; running processes keep their open files.
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(-100, os.fsencode(first), -100, os.fsencode(second), 2) != 0:
        raise OSError(ctypes.get_errno(), "node_exchange_failed")
    for parent in (first.parent, second.parent):
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

def node_repair_status(stage, operation_id):
    if not stage.exists() and not stage.is_symlink():
        return "not_found"
    try:
        trusted_directory(stage)
        if stat.S_IMODE(stage.lstat().st_mode) != 0o700:
            return "outcome_unknown"
        record = json.loads(trusted_bytes(stage / "receipt.json", 2048))
        if record.get("operationId") != operation_id:
            return "operation_conflict"
        if set(record) != {"operationId", "original", "candidate", "binarySha256"}:
            return "outcome_unknown"
        def identity(path):
            info = path.lstat()
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError("node_directory")
            return [info.st_dev, info.st_ino]
        if identity(NODE_ROOT) != record["candidate"] or identity(stage / NODE_ROOT.name) != record["original"]:
            return "outcome_unknown"
        trusted_directory(NODE_ROOT / "bin")
        binary = NODE_ROOT / "bin/node"
        info = binary.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
                or info.st_mode & 0o7022 or not info.st_mode & 0o111 or info.st_nlink != 1):
            return "outcome_unknown"
        with binary.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != record["binarySha256"]:
                return "outcome_unknown"
        trusted_directory(Path("/usr/local/bin"))
        if Path("/usr/local/bin/node").resolve(strict=True) != binary:
            return "outcome_unknown"
        return "repaired"
    except Exception:
        return "outcome_unknown"

def extract_node_archive(archive, stage):
    with tarfile.open(archive, "r:xz") as bundle:
        members = bundle.getmembers()
        if (len(members) > 20000 or sum(m.size for m in members) > 536870912
                or len({m.name for m in members}) != len(members)
                or any(not (m.name == NODE_ROOT.name or m.name.startswith(NODE_ROOT.name + "/"))
                       or not (m.isdir() or m.isfile() or m.issym())
                       or (m.isdir() and m.mode != 0o755)
                       or (m.isfile() and m.mode not in (0o644, 0o755)) for m in members)):
            return False
        bundle.extractall(stage, members=members, filter="data")
        # data_filter deliberately omits directory modes/ownership. Restore
        # only the safe modes of the pinned archive in the private stage.
        for member in members:
            if member.issym():
                continue
            path = stage / member.name
            if path.is_symlink():
                return False
            path.chmod(member.mode, follow_symlinks=False)
    return True

def repair_node_runtime(stage, operation_id):
    # Only the observed ownership defect is repairable. Never bless existing
    # files by chown, execute the old runtime, or modify a shared symlink.
    if credential_install_preflight() != "node_version_owner_untrusted":
        return "blocked"
    trusted_directory(NODE_ROOT.parent)
    trusted_directory(Path("/usr/local/bin"))
    if Path("/usr/local/bin/node").resolve(strict=True) != NODE_ROOT / "bin/node":
        return "blocked"
    stage.mkdir(mode=0o700)  # persistent one-shot reservation; never reused
    try:
        archive = stage / "node.tar.xz"
        subprocess.run(["/usr/bin/curl", "--fail", "--silent", "--show-error",
                        "--proto", "=https", "--connect-timeout", "10", "--max-time", "90",
                        "--max-filesize", "67108864", "--output", str(archive), NODE_ARCHIVE_URL],
                       cwd="/", env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=95, check=True)
        with archive.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != NODE_ARCHIVE_SHA256:
                return "blocked"
        if not extract_node_archive(archive, stage):
            return "blocked"
        candidate = stage / NODE_ROOT.name
        trusted_directory(candidate / "bin")
        current_fd = os.open(NODE_ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            original = os.fstat(current_fd)
            if original.st_uid == 0 or stat.S_IMODE(original.st_mode) != stat.S_IMODE(candidate.lstat().st_mode):
                return "blocked"
            if not node_tree_matches(candidate, current_fd):
                return "blocked"
            new = candidate.lstat()
            with (candidate / "bin/node").open("rb") as file:
                binary_digest = hashlib.file_digest(file, "sha256").hexdigest()
            record = {"operationId": operation_id, "original": [original.st_dev, original.st_ino],
                      "candidate": [new.st_dev, new.st_ino], "binarySha256": binary_digest}
            publish(stage / "receipt.json", json.dumps(record, separators=(",", ":")).encode())
            observed = NODE_ROOT.lstat()
            if (observed.st_dev, observed.st_ino) != (original.st_dev, original.st_ino):
                return "outcome_unknown"
            exchange_node_directories(NODE_ROOT, candidate)
        finally:
            os.close(current_fd)
        return node_repair_status(stage, operation_id)
    except Exception:
        return "outcome_unknown"

def load_admin():
    trusted_directory(ADMIN_PROGRAM.parent)
    accepted_broker_digests = {PINS["tooling/remote-host-admin.py"], "b25f1637042f9b3ed93ea87ff1c1e6c94bf682f5f5731ed35396c0684916703d"}
    if hashlib.sha256(trusted_bytes(ADMIN_PROGRAM)).hexdigest() not in accepted_broker_digests:
        raise ValueError("admin_program_drift")
    spec = importlib.util.spec_from_file_location("host_admin", ADMIN_PROGRAM)
    admin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(admin)
    admin.verify_helper()
    return admin

def inspect_pending_receipts(operation_id):
    # The existing root enrollment channel only supplies the host namespace.
    # Never execute release-owned code with root privileges or inherited secrets.
    if not UUID.fullmatch(operation_id):
        raise ValueError("invalid_operation")
    account = pwd.getpwnam("mcp-access-stack")
    if account.pw_uid <= 0 or account.pw_gid <= 0:
        raise ValueError("invalid_runtime_identity")
    def limit_output():
        resource.setrlimit(resource.RLIMIT_FSIZE, (PENDING_REPORT_LIMIT, PENDING_REPORT_LIMIT))
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(
            [str(NODE_ROOT / "bin/node"),
             "/var/lib/mcp-access-stack/current/tooling/oracle-git-receipt-rehearsal.mjs",
             "--pending", operation_id],
            cwd="/srv/mcp-access-stack", user=account.pw_uid, group=account.pw_gid,
            extra_groups=[], umask=0o077, preexec_fn=limit_output,
            env={"PATH": "/usr/bin:/bin", "HOME": account.pw_dir, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"},
            stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL, timeout=85)
        output.flush()
        if os.fstat(output.fileno()).st_size >= PENDING_REPORT_LIMIT:
            return {"status": "blocked", "reason": "report_unavailable"}
        output.seek(0)
        try:
            report = json.loads(output.read(PENDING_REPORT_LIMIT), object_pairs_hook=unique_object)
        except (ValueError, UnicodeError):
            return {"status": "blocked", "reason": "report_invalid"}
        if isinstance(report, dict):
            if result.returncode == 0 and report.get("status") == "inspected":
                return report
            if result.returncode == 1 and set(report) == {"status", "reason"} and report["status"] == "blocked" and report["reason"] in PENDING_INSPECTION_FAILURES:
                return report
        return {"status": "blocked", "reason": "report_invalid"}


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
        if phase in (*MAINTENANCE_PHASES, *REHEARSAL_PHASES, *RECONCILIATION_PHASES, PENDING_READ_PHASE, "inspect", "inspect_swap", "grant_swap", "inspect_credentials", "bootstrap_credentials", "diagnose_credentials", "repair_node_credentials", "status_node_repair_credentials", "inspect_credential_key", "provision_credential_key") and not (self.state / "lock").exists():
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
            if phase in MAINTENANCE_PHASES:
                return self.runtime_maintenance_approval(request)
            if phase in (*REHEARSAL_PHASES, *RECONCILIATION_PHASES):
                return self.receipt_rehearsal_approval(request)
            if phase == PENDING_READ_PHASE:
                return self.read_pending_receipt_reconciliation(request)
            if phase in ("inspect_swap", "grant_swap"):
                return self.swap_grant(request)
            if phase == "diagnose_credentials":
                return self.credential_diagnose(request)
            if phase in ("repair_node_credentials", "status_node_repair_credentials"):
                return self.credential_node_repair(request)
            if phase in ("inspect_credentials", "bootstrap_credentials"):
                return self.credential_bootstrap(request)
            if phase in ("inspect_credential_key", "provision_credential_key"):
                return self.credential_key(request)
            return self.locked(request)

    def primary_enrollment_active(self):
        if not self.path.exists():
            return False
        enrollment = json.loads(trusted_bytes(self.path, 2048), object_pairs_hook=unique_object)
        if (set(enrollment) != {"operationId", "target", "status", "publicKey", "peerKeySha256"}
                or enrollment["operationId"] != INVENTORY_ID or enrollment["target"] != "primary"
                or enrollment["status"] != "active"
                or not re.fullmatch(r"[0-9a-f]{64}", enrollment["peerKeySha256"])):
            return False
        public_key(enrollment["publicKey"])
        return True

    def runtime_maintenance_approval(self, request):
        if not self.primary_enrollment_active():
            return self.receipt(request, "blocked")
        plan = maintenance_plan(request)
        raw = request["plan"].encode()
        pin = request["planSha256"]
        now = int(time.time())
        if not now < plan["expiresAtUnixSeconds"] <= now + 2700:
            return self.receipt(request, "blocked")
        trusted_directory(MAINTENANCE_CONFIG.parent)
        if MAINTENANCE_CONFIG.exists() or MAINTENANCE_CONFIG.is_symlink():
            current = trusted_bytes(MAINTENANCE_CONFIG, 4096)
            if stat.S_IMODE(MAINTENANCE_CONFIG.lstat().st_mode) != 0o644:
                return self.receipt(request, "blocked")
            if current == raw:
                return self.receipt(request, "authorized", planSha256=pin)
            previous = json.loads(current, object_pairs_hook=unique_object)
            if previous.get("operationId") == request["operationId"]:
                return self.receipt(request, "operation_conflict")
            if type(previous.get("expiresAtUnixSeconds")) is not int or previous["expiresAtUnixSeconds"] > now:
                return self.receipt(request, "blocked")
        reservation = MAINTENANCE_ARCHIVE / (request["operationId"] + ".json")
        if reservation.exists() or reservation.is_symlink():
            trusted_directory(reservation.parent)
            saved = trusted_bytes(reservation, 4096)
            return self.receipt(request, "outcome_unknown" if saved == raw else "operation_conflict")
        try:
            trusted_directory(MAINTENANCE_HELPER.parent)
            helper_ready = (stat.S_IMODE(MAINTENANCE_HELPER.lstat().st_mode) == 0o755
                            and hashlib.sha256(trusted_bytes(MAINTENANCE_HELPER)).hexdigest() in MAINTENANCE_HELPER_PINS)
        except (OSError, ValueError):
            helper_ready = False
        if not helper_ready:
            return self.receipt(request, "blocked")
        if request["phase"] == MAINTENANCE_PHASES[0]:
            return self.receipt(request, "not_found")
        result = subprocess.run(["/usr/bin/python3", "-I", "-B", str(MAINTENANCE_HELPER), "enroll", pin],
                                cwd="/", env=ENV, input=raw, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=70, check=False)
        inspected = self.runtime_maintenance_approval({**request, "phase": MAINTENANCE_PHASES[0]})
        if inspected["status"] == "authorized":
            return inspected
        if result.returncode == 1 and result.stdout == b'{"status":"busy"}\n' and inspected["status"] == "not_found":
            return self.receipt(request, "busy")
        return self.receipt(request, "outcome_unknown")

    def receipt_rehearsal_approval(self, request):
        if not self.primary_enrollment_active():
            return self.receipt(request, "blocked")
        pending = request["phase"] in RECONCILIATION_PHASES
        path = (RECONCILIATION_APPROVALS if pending else REHEARSAL_APPROVALS) / (request["operationId"] + ".json")
        binding = {"operationId": request["operationId"], "workspaceId": "mcp-access-stack",
                   "hostId": "mcp-access-stack", "workspaceRoot": "/srv/mcp-access-stack",
                   "stateRoot": "/var/lib/mcp-access-stack",
                   **{field: request[field] for field in REHEARSAL_ID_PREFIXES}}
        if pending:
            binding["purpose"] = "pending-receipt-reconciliation"
        timestamp = int(time.time() * 1000)
        gid = pwd.getpwnam("mcp-access-stack").pw_gid
        if path.exists() or path.is_symlink():
            trusted_directory(path.parent)
            raw = trusted_bytes(path, 4096)
            info = path.lstat()
            if stat.S_IMODE(info.st_mode) != 0o640 or info.st_gid != gid:
                return self.receipt(request, "blocked")
            plan = json.loads(raw, object_pairs_hook=unique_object)
            if not isinstance(plan, dict) or set(plan) != {*binding, "issuedAtMs", "expiresAtMs"}:
                return self.receipt(request, "blocked")
            if any(plan[field] != value for field, value in binding.items()):
                return self.receipt(request, "operation_conflict")
            issued, expires = plan["issuedAtMs"], plan["expiresAtMs"]
            valid = (type(issued) is int and type(expires) is int
                     and issued <= timestamp < expires <= issued + REHEARSAL_LIFETIME_MS)
            return self.receipt(request, "authorized" if valid else "blocked")
        if request["phase"] in ("inspect_receipt_rehearsal_approval", "inspect_receipt_reconciliation_approval"):
            return self.receipt(request, "not_found")
        plan = {**binding, "issuedAtMs": timestamp, "expiresAtMs": timestamp + REHEARSAL_LIFETIME_MS}
        publish(path, json.dumps(plan, separators=(",", ":")).encode(), mode=0o640, gid=gid)
        return self.receipt(request, "authorized")

    def read_pending_receipt_reconciliation(self, request):
        inspect = {**request, "phase": "inspect_receipt_reconciliation_approval"}
        observed = self.receipt_rehearsal_approval(inspect)
        if observed["status"] != "authorized":
            return observed
        try:
            report = inspect_pending_receipts(request["operationId"])
            scope = {"source": "oracle", "hostId": "mcp-access-stack", "workspaceId": "mcp-access-stack",
                     **{field: request[field] for field in REHEARSAL_ID_PREFIXES}}
            if self.receipt_rehearsal_approval(inspect)["status"] != "authorized":
                return self.receipt(request, "blocked", receiptDiagnostic="approval_unavailable")
            if report.get("status") == "blocked":
                reason = report.get("reason")
                if reason not in (*PENDING_INSPECTION_FAILURES, "report_invalid", "report_unavailable"):
                    reason = "report_invalid"
                return self.receipt(request, "blocked", receiptDiagnostic=reason)
            if report.get("status") != "inspected" or report.get("scope") != scope:
                return self.receipt(request, "blocked", receiptDiagnostic="report_invalid")
            return self.receipt(request, "inspected", report=report)
        except Exception:
            return self.receipt(request, "blocked", receiptDiagnostic="report_unavailable")

    def credential_diagnose(self, request):
        observed = self.credential_bootstrap({**request, "phase": "inspect_credentials"})
        if observed["status"] != "bootstrap_installed":
            return observed
        diagnostic = credential_install_preflight()
        return self.receipt(request, "bootstrap_installed" if diagnostic == "host_preconditions_pass" else "blocked",
                            diagnostic=diagnostic)

    def credential_node_repair(self, request):
        observed = self.credential_bootstrap({**request, "phase": "inspect_credentials"})
        if observed["status"] != "bootstrap_installed":
            return observed
        operation_id = request["operationId"]
        stage = NODE_ROOT.parent / (".credential-node-repair-" + operation_id)
        status = node_repair_status(stage, operation_id)
        if status != "not_found" or request["phase"] == "status_node_repair_credentials":
            return self.receipt(request, status)
        return self.receipt(request, repair_node_runtime(stage, operation_id))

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
