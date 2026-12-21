"""Integration fixture only: real Unix UID and PID 1, never a product listener."""
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import socket
import stat
import subprocess
import tempfile
import uuid

from maintenance_with_sealed_slot import pointer_intent, read_pointer_record, save_receipt
from sealed_admin_journal import locked_admin_journal
from sealed_admin_observer import SealedAdminObserver
from sealed_admin_policy import ControllerPolicy
from sealed_admin_transport import serve_bound_request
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


DENIED_CLIENT = """
import errno, socket, sys
with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as s:
    s.settimeout(3)
    try:
        s.connect(sys.argv[1])
    except OSError as e:
        sys.exit(0 if e.errno in (errno.EACCES,errno.EPERM) else 2)
sys.exit(1)
"""


PRIVATE_DENIED_CLIENT = """
import errno, os, sys

def require_denied(target, flags):
    try:
        fd=os.open(target,flags|os.O_NOFOLLOW|os.O_NONBLOCK,0o600)
    except OSError as e:
        if e.errno in (errno.EACCES,errno.EPERM): return
        raise
    os.close(fd)
    raise ValueError("private fixture operation unexpectedly permitted")

uid,control,policy,receipt,create=sys.argv[1:]
if os.getuid()!=int(uid) or os.geteuid()!=int(uid) or int(uid)<=0:
    raise ValueError("wrong fixture identity")
with open(control,"rb") as f:
    if f.read(64)!=b"mcp-synthetic-dac-control":
        raise ValueError("positive traversal not proven")
for target in (policy,receipt):
    require_denied(target,os.O_RDONLY)
    require_denied(target,os.O_WRONLY)
require_denied(create,os.O_WRONLY|os.O_CREAT|os.O_EXCL)
"""


def verify_private_boundary(private, state, policy, receipt, identities):
    st=state.lstat()
    require(stat.S_ISDIR(st.st_mode) and (st.st_uid,st.st_gid,stat.S_IMODE(st.st_mode))==(0,0,0o700),
            "private state ownership")
    def observe(path, expected_mode):
        st=path.lstat()
        require(stat.S_ISREG(st.st_mode) and (st.st_uid,st.st_gid,st.st_nlink)==(0,0,1)
                and stat.S_IMODE(st.st_mode)==expected_mode and 0<st.st_size<=4096,"private file ownership")
        return (st.st_dev,st.st_ino,hashlib.sha256(path.read_bytes()).digest())

    before=(observe(policy,0o400),observe(receipt,0o640))
    probe=state/"forbidden-create-fixture"
    require(not probe.exists() and not probe.is_symlink(),"unexpected probe file")
    control=private/"public-dac-control"
    with control.open("xb") as f:
        f.write(b"mcp-synthetic-dac-control")
        os.fchmod(f.fileno(),0o444)
    for identity,user_id in identities:
        p=subprocess.run(("/usr/sbin/runuser","-u",identity,"--","/usr/bin/python3","-I","-c",
                          PRIVATE_DENIED_CLIENT,str(user_id),str(control),str(policy),str(receipt),str(probe)),
                         stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                         timeout=6,check=False)
        require(p.returncode==0,"private state denial not proven")
    require(not probe.exists() and not probe.is_symlink() and
            before==(observe(policy,0o400),observe(receipt,0o640)),"private state changed")
    control.unlink()
    print("VM1_COORDINATOR_PRIVATE_STATE_PROOF: producer and controller denied, positive traversal and intact bytes")


def require(condition, name):
    if not condition:
        raise ValueError(name)


def send_as(listener, path, identity, request, uid, policy, group, *, admit_group=False):
    cmd=("/usr/sbin/runuser","-u",identity)
    if admit_group:
        cmd+=("-g",grp.getgrgid(group).gr_name)
    client = subprocess.Popen(
        (*cmd,"--", "/usr/bin/python3", "-I", "-c", CLIENT, str(path),
         json.dumps(request, separators=(",", ":"))),
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        with listener.accept()[0] as peer:
            require(client.wait(timeout=6) == 0, "connector process")
            return serve_bound_request(peer, path=path, expected_gid=group,
                                       expected_uid=uid, perform=policy.perform)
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
    controller=pwd.getpwnam(caller)
    uid,group=controller.pw_uid,controller.pw_gid
    producer=pwd.getpwnam(wrong)
    require(uid>0 and group>0 and producer.pw_uid not in (0,uid)
            and group not in os.getgrouplist(wrong,producer.pw_gid), "distinct fixture identities")
    plan = {**release_plan, "operationId":str(uuid.uuid4())}
    digest = hashlib.sha256(repr(sorted(plan.items())).encode()).hexdigest()
    intent = pointer_intent(plan, digest)
    state = Path(tempfile.mkdtemp(dir=LOCK, prefix="sealed-admin-"))
    receipt = state / (plan["operationId"] + ".json")
    save_receipt(receipt, {**intent, "status":"running", "phase":"reserved"})
    private_policy=state/"policy-fixture"
    with private_policy.open("xb") as f:
        f.write(b"synthetic authority policy, no credentials")
        os.fchmod(f.fileno(),0o400)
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
        # Only the controller's fixture group gets socket DAC access.
        # Traversal does not allow modification of the directory or journal.
        LOCK.chmod(0o711)
        try:
            Path(private).chmod(0o711)
            verify_private_boundary(Path(private),state,private_policy,receipt,
                                    ((wrong,producer.pw_uid),(caller,uid)))
            with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
                listener.bind(str(path))
                os.chown(path,0,group)
                path.chmod(0o660)
                listener.listen(1)
                deny=subprocess.run(("/usr/sbin/runuser","-u",wrong,"--","/usr/bin/python3","-I","-c",
                                     DENIED_CLIENT,str(path)),timeout=5,check=False,
                                    stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                require(deny.returncode==0,"producer denied by socket DAC")
                listener.settimeout(7)
                start = {**request, "action":"verify_start"}

                with locked_admin_journal(state, plan["operationId"], digest, permitted) as lease:
                    observer, policy = bind(lease)
                    require(slot.stage(intent) and observer.arm(), "staging and baseline")
                    require(send_as(listener, path, wrong, start, uid, policy, group, admit_group=True) == "blocked", "wrong UID")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "sealed_ready", "wrong UID wrote")
                    authorized = False
                    require(send_as(listener, path, caller, start, uid, policy, group) == "blocked", "revocation")
                    require(calls == [], "blocked action dispatched")
                    authorized = True
                    require(send_as(listener, path, caller, start, uid, policy, group) == "dispatched", "real start")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "start_claimed", "durable claim")
                # Re-open the journal without accepting the prior return code as proof.
                with locked_admin_journal(state, plan["operationId"], digest, permitted) as lease:
                    observer, policy = bind(lease)
                    require(send_as(listener, path, caller, start, uid, policy, group) == "blocked", "replay")
                    require(observer.reconcile(), "fresh PID 1 invocation")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "sealed_exited", "positive readback")
                    stop = {**request, "action":"verify_stop"}
                    require(send_as(listener, path, caller, stop, uid, policy, group) == "dispatched", "real stop")
                    require(observer.reconcile(), "verified idle state")
                    require(read_pointer_record(receipt)["sealedAdminPhase"] == "sealed_stopped", "idle readback")
                    require(slot.cleanup(intent), "verified input cleanup")
                require(calls == [("start","--",UNIT), ("stop","--",UNIT)], "exact effects")
        finally:
            LOCK.chmod(0o700)
    private_policy.unlink()
    receipt.unlink()
    (state / "maintenance.lock").unlink()
    state.rmdir()
    print("VM1_COORDINATOR_SOCKET_SCOPE_PROOF: group DAC plus kernel UID, exact root-owned endpoint")
    print("VM1_SEALED_ADMIN_PEER_PROOF: kernel UID, revocation, durable claim, PID 1 and cleanup")
