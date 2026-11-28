#!/opt/mcp-access-stack/oracle-admin/venv/bin/python3 -I
"""OCI issuer for an independently enrolled, restricted auxiliary-VM operation.

Run as the dedicated unprivileged issuer account, not the workspace agent.
The SDK, target configuration and credential files are installed independently.
No caller-selected OCIDs, paths, scripts, shell, keys or OCI parameters.
"""
import configparser
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import struct
import sys
import tempfile

ACCOUNT = "mcp-v3-oracle-issuer"
CONFIG = Path("/etc/mcp-access-stack/oracle-admin")
STATE = Path("/var/lib/mcp-v3-oracle-admin-issuer")
OPERATION = "ensure_swap_4g"
SCRIPT = "#!/bin/bash\nexec /usr/bin/sudo -n /usr/bin/python3 -I /usr/local/libexec/mcp-v3-oracle-admin.py ensure-swap-4g\n"
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
COMMAND = re.compile(r"ocid1\.instanceagentcommand\.[A-Za-z0-9._-]{1,480}")
INSTANCE = re.compile(r"ocid1\.instance\.oc1\.sa-saopaulo-1\.[A-Za-z0-9._-]{1,480}")
COMPARTMENT = re.compile(r"ocid1\.(?:compartment|tenancy)\.[A-Za-z0-9._-]{1,480}")
BASE = {"workspaceId": "mcp-access-stack", "target": "auxiliary", "operation": OPERATION}


def validate(request):
    if (not isinstance(request, dict) or set(request) != set(BASE) | {"action", "operationId"}
            or any(request.get(key) != value for key, value in BASE.items())
            or request["action"] not in ("inspect", "submit", "status")
            or not isinstance(request["operationId"], str) or not UUID.fullmatch(request["operationId"])):
        raise ValueError("invalid_request")
    return request


def receipt(request, status, **fields):
    return {**BASE, "operationId": request["operationId"], "status": status, **fields}


def private_file(path, owner):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner
            or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_size > 65536):
        raise ValueError("untrusted_file")


class Issuer:
    def __init__(self, state, instance, compartment, provider):
        self.state = state
        self.instance = instance
        self.compartment = compartment
        self.provider = provider
        self.path = state / "auxiliary-swap-4g.json"

    def save(self, record):
        with tempfile.NamedTemporaryFile(dir=self.state, prefix=".receipt-", delete=False) as stage:
            path = Path(stage.name)
            try:
                stage.write(json.dumps(record, separators=(",", ":")).encode())
                stage.flush()
                os.fsync(stage.fileno())
                os.replace(path, self.path)
                directory = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                path.unlink(missing_ok=True)

    def execute(self, request):
        validate(request)
        info = self.state.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            return receipt(request, "unavailable")
        fd = os.open(self.state / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "r+b") as lock:
            info = os.fstat(lock.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
                return receipt(request, "unavailable")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return receipt(request, "busy")
            return self.locked(request)

    def locked(self, request):
        if request["action"] == "inspect":
            try:
                self.provider.inspect(self.instance, self.compartment)
                return receipt(request, "issuer_read_ready")
            except Exception as error:
                return receipt(request, "permission_required" if getattr(error, "status", None) in (401, 403, 404) else "unavailable")
        record = None
        if self.path.exists() or self.path.is_symlink():
            private_file(self.path, os.geteuid())
            record = json.loads(self.path.read_text())
            if (set(record) != {"operationId", "instanceId", "compartmentId", "commandId"}
                    or record["instanceId"] != self.instance or record["compartmentId"] != self.compartment):
                return receipt(request, "outcome_unknown")
            if record["operationId"] != request["operationId"]:
                # This fixed desired-state operation has one durable slot.
                # A new UUID must not bypass an unknown or active operation.
                return receipt(request, "operation_conflict")
            command_id = record["commandId"]
            if command_id is None:
                try:
                    command_id = self.provider.find(self.instance, self.compartment, request["operationId"])
                    if not isinstance(command_id, str) or not COMMAND.fullmatch(command_id):
                        return receipt(request, "outcome_unknown")
                    record["commandId"] = command_id
                    self.save(record)
                except Exception:
                    return receipt(request, "outcome_unknown")
            if not isinstance(command_id, str) or not COMMAND.fullmatch(command_id):
                return receipt(request, "outcome_unknown")
            return self.reconcile(request, command_id)
        if request["action"] == "status":
            return receipt(request, "not_found")
        record = {"operationId": request["operationId"], "instanceId": self.instance,
                  "compartmentId": self.compartment, "commandId": None}
        # Persist BEFORE the one external mutation. If the create response is
        # lost, do not create again, even after restart or a new operation ID.
        self.save(record)
        try:
            command_id = self.provider.create(self.instance, self.compartment, request["operationId"])
            if not isinstance(command_id, str) or not COMMAND.fullmatch(command_id):
                return receipt(request, "outcome_unknown")
            record["commandId"] = command_id
            self.save(record)
            return receipt(request, "submitted", commandId=command_id)
        except Exception:
            return receipt(request, "outcome_unknown")

    def reconcile(self, request, command_id):
        try:
            execution = self.provider.get(command_id, self.instance)
            if execution.instance_agent_command_id != command_id or execution.instance_id != self.instance:
                return receipt(request, "outcome_unknown", commandId=command_id)
            if execution.lifecycle_state in ("ACCEPTED", "IN_PROGRESS"):
                return receipt(request, "running", commandId=command_id)
            if execution.lifecycle_state != "SUCCEEDED":
                # A failed/canceled command may already have mutated the host.
                return receipt(request, "outcome_unknown", commandId=command_id)
            content = execution.content
            if content.output_type != "TEXT" or content.exit_code != 0 or not isinstance(content.text, str) or len(content.text) > 512:
                return receipt(request, "outcome_unknown", commandId=command_id)
            value = json.loads(content.text)
            if value != {"status": "active", "bytes": 4294967296}:
                return receipt(request, "outcome_unknown", commandId=command_id)
            return receipt(request, "succeeded", commandId=command_id, swapBytes=4294967296)
        except Exception:
            return receipt(request, "outcome_unknown", commandId=command_id)


class OciProvider:
    def __init__(self, sdk, config):
        self.models = sdk.compute_instance_agent.models
        self.no_retry = sdk.retry.NoneRetryStrategy()
        self.client = sdk.compute_instance_agent.ComputeInstanceAgentClient(
            config, timeout=(5, 15), retry_strategy=self.no_retry)

    def inspect(self, instance, compartment):
        self.client.list_instance_agent_command_executions(
            compartment, instance, limit=1, retry_strategy=self.no_retry)

    def create(self, instance, compartment, operation_id):
        m = self.models
        response = self.client.create_instance_agent_command(
            m.CreateInstanceAgentCommandDetails(
                compartment_id=compartment,
                execution_time_out_in_seconds=300,
                target=m.InstanceAgentCommandTarget(instance_id=instance),
                content=m.InstanceAgentCommandContent(
                    source=m.InstanceAgentCommandSourceViaTextDetails(source_type="TEXT", text=SCRIPT),
                    output=m.InstanceAgentCommandOutputViaTextDetails(output_type="TEXT")),
                display_name="mcp-v3-auxiliary-swap-" + operation_id),
            opc_request_id=operation_id, opc_retry_token=operation_id,
            retry_strategy=self.no_retry)
        data = response.data
        if data.target.instance_id != instance or data.compartment_id != compartment:
            raise ValueError("target_mismatch")
        return data.id

    def find(self, instance, compartment, operation_id):
        # Recovery is read-only, target-scoped and bounded. Absence or incomplete
        # pagination is never treated as proof the creation did not happen.
        name = "mcp-v3-auxiliary-swap-" + operation_id
        response = self.client.list_instance_agent_command_executions(
            compartment, instance, limit=100, retry_strategy=self.no_retry)
        if response.headers.get("opc-next-page"):
            return None
        matches = [entry for entry in response.data
                   if entry.display_name == name and entry.instance_id == instance]
        if len(matches) != 1:
            return None
        command_id = matches[0].instance_agent_command_id
        if not isinstance(command_id, str) or not COMMAND.fullmatch(command_id):
            return None
        command = self.client.get_instance_agent_command(command_id, retry_strategy=self.no_retry).data
        if (command.id != command_id or command.display_name != name
                or command.target.instance_id != instance or command.compartment_id != compartment
                or command.execution_time_out_in_seconds != 300
                or command.content.source.source_type != "TEXT" or command.content.source.text != SCRIPT
                or command.content.output.output_type != "TEXT"):
            return None
        return command_id

    def get(self, command_id, instance):
        return self.client.get_instance_agent_command_execution(
            command_id, instance, retry_strategy=self.no_retry).data


def enrolled():
    account = pwd.getpwnam(ACCOUNT)
    uid = account.pw_uid
    if os.geteuid() != uid or uid == 0 or sys.argv[1:]:
        raise ValueError("invalid_identity")
    # Root-owned immutable parent directories; only the dedicated account may
    # read its configuration/key and write the separately protected ledger.
    for folder in (CONFIG.parent.parent, CONFIG.parent, CONFIG, STATE.parent):
        info = folder.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("untrusted_directory")
    for name in ("targets.json", "oci-config", "oci-key.pem"):
        info = (CONFIG / name).lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != account.pw_gid
                or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o640 or info.st_size > 65536):
            raise ValueError("untrusted_config")
    target = json.loads((CONFIG / "targets.json").read_text())
    if set(target) != {"instanceId", "compartmentId"} or not INSTANCE.fullmatch(target["instanceId"]) or not COMPARTMENT.fullmatch(target["compartmentId"]):
        raise ValueError("invalid_target")
    os.environ.clear()
    os.environ.update({"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C", "HOME": str(STATE)})
    import oci
    parser = configparser.ConfigParser(interpolation=None)
    parser.read_string((CONFIG / "oci-config").read_text())
    config = dict(parser.defaults())
    if (parser.sections() or config.get("region") != "sa-saopaulo-1" or config.get("key_file") != str(CONFIG / "oci-key.pem")
            or set(config) != {"user", "fingerprint", "tenancy", "region", "key_file"}):
        raise ValueError("invalid_issuer_config")
    config["log_requests"] = False
    return Issuer(STATE, target["instanceId"], target["compartmentId"], OciProvider(oci, config))


def peer_uid(fd):
    with socket.fromfd(fd, socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        return struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[1]


def main():
    try:
        if peer_uid(sys.stdin.fileno()) != pwd.getpwnam("mcp-access-stack").pw_uid:
            raise ValueError("unauthorized_peer")
        raw = sys.stdin.buffer.read(4097)
        if len(raw) > 4096:
            raise ValueError("request_too_large")
        request = validate(json.loads(raw))
    except Exception:
        print('{"status":"invalid_request"}')
        return 1
    try:
        issuer = enrolled()
    except Exception:
        print(json.dumps(receipt(request, "permission_required"), separators=(",", ":")))
        return 0
    try:
        result = issuer.execute(request)
    except Exception:
        result = receipt(request, "outcome_unknown")
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
