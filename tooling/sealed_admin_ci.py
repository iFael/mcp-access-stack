"""Integration fixture only: real Unix UID and PID 1, never a product listener."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import socket
import subprocess
import tempfile
import uuid

from maintenance_with_sealed_slot import pointer_intent, read_pointer_record, save_receipt
from sealed_admin_journal import locked_admin_journal
from sealed_admin_observer import SealedAdminObserver
from sealed_admin_policy import ControllerPolicy
from sealed_admin_transport import serve_request
from sealed_pid1 import UNIT, fixed_systemctl
from sealed_slot import SealedSlot

BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
LOCK = Path("/run/mcp-vm1-controller-ci.lock")
CLIENT = """
import socket, sys
with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as s:
    s.settimeout(5)
    s.connect(sys.argv[1])
    s.sendall(sys.argv[2].encode('ascii'))
"""


def require(condition, name):
    if not condition:
        raise ValueError(name)


def send_as(listener, path, identity, request, uid, policy):
    client = subprocess.Popen(
        ("/usr/sbin/runuser", "-u", identity, "--", "/usr/bin/python3", "-I", "-c",
         CLIENT, str(path), json.dumps(request, separators=(",", ":"))),
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        with listener.accept()[0] as peer:
            require(client.wait(timeout=6) == 0, "connector process")
            return serve_request(peer, expected_uid=uid, perform=policy.perform)
    finally:
        if client.poll() is None:
            client.kill()
            client.wait()


def exercise(work, source, pins, release_plan):
    require(os.geteuid() == 0
            and Path("/proc/1/comm").read_text() == "systemd\n"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("GITHUB_EVENT_NAME") == "pull_request"
            and os.environ.get("GITHUB_REPOSITORY") == "iFael/mcp-access-stack"
            and os.environ.get("GITHUB_HEAD_REF") == "validation/vm1-unprivileged-stage",
            "disposable PR runner")
    caller, wrong = "nobody", "daemon"
    uid = pwd.getpwnam(caller).pw_uid
    require(uid > 0 and pwd.getpwnam(wrong).pw_uid not in (0, uid), "distinct fixture identities")
    plan = {**release_plan, "operationId":str(uuid.uuid4())}
    digest = hashlib.sha256(repr(sorted(plan.items())).encode()).hexdigest()
    intent = pointer_intent(plan, digest)
    state = Path(tempfile.mkdtemp(dir=work, prefix="sealed-admin-"))
    receipt = state / (plan["operationId"] + ".json")
    save_receipt(receipt, {**intent, "status":"running", "phase":"reserved"})
    request = {k:intent[k] for k in ("operationId", "planSha256")}
    authorized = True
    calls = []
    lease = None

    def permitted(_):
        return authorized

    def lock_held(_):
        return lease is not None and lease.held() is True

    slot = SealedSlot(Path("/var/lib/mcp-vm1-sealed-input"), source, pins, lock_held)

    def dispatch(*args):
        require(slot.recheck(intent), "slot changed after authorization")
        calls.append(args)
        return fixed_systemctl(*args)[0]

    def bind(journal):
        observer = SealedAdminObserver(journal, fixed_systemctl, lambda:slot.assert_pins(intent),
                                       lambda:BOOT_ID.read_text().strip().replace("-", ""),
                                       transient_fixture=True)
        policy = ControllerPolicy(controller_uid=uid, load_receipt=journal.load_receipt,
                                  assert_lease=journal.assert_lease, claim=journal.claim,
                                  dispatch=dispatch)
        return observer, policy

    # Open only a local socket under the root-owned disposable lock.
    with tempfile.TemporaryDirectory(prefix="peer-", dir=LOCK) as private:
        path = Path(private) / "controller.sock"
        # Permit both fixture users to connect, to exercise the kernel UID check.
        # Neither can write the root-owned listener directory or the journal.
        LOCK.chmod(0o711)
        try:
            Path(private).chmod(0o711)
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
                listener.bind(str(path))
                path.chmod(0o666)
                listener.listen(1)
                listener.settimeout(7)
                start = {**request, "action":"verify_start"}

                with locked_admin_journal(state, plan["operationId"], digest, permitted) as lease:
                    observer, policy = bind(lease)
                    require(slot.stage(intent) and observer.arm(), "staging and baseline")
                    require(send_as(listener, path, wrong, start, uid, policy) == "blocked", "wrong UID")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "sealed_ready", "wrong UID wrote")
                    authorized = False
                    require(send_as(listener, path, caller, start, uid, policy) == "blocked", "revocation")
                    require(calls == [], "blocked action dispatched")
                    authorized = True
                    require(send_as(listener, path, caller, start, uid, policy) == "dispatched", "real start")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "start_claimed", "durable claim")
                # Re-open the journal without accepting the prior return code as proof.
                with locked_admin_journal(state, plan["operationId"], digest, permitted) as lease:
                    observer, policy = bind(lease)
                    require(send_as(listener, path, caller, start, uid, policy) == "blocked", "replay")
                    require(observer.reconcile(), "fresh PID 1 invocation")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "sealed_exited", "positive readback")
                    stop = {**request, "action":"verify_stop"}
                    require(send_as(listener, path, caller, stop, uid, policy) == "dispatched", "real stop")
                    require(observer.reconcile(), "verified idle state")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "sealed_stopped", "idle readback")
                    require(slot.cleanup(intent), "verified input cleanup")
                require(calls == [("start","--",UNIT), ("stop","--",UNIT)], "exact effects")
        finally:
            LOCK.chmod(0o700)
    receipt.unlink()
    (state / "maintenance.lock").unlink()
    state.rmdir()
    print("VM1_SEALED_ADMIN_PEER_PROOF: kernel UID, revocation, durable claim, PID 1 and cleanup")
