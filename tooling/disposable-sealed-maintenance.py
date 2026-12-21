"""Hosted-runner integration only. No product service or deployment command."""
import hashlib
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time
import uuid

from maintenance_with_sealed_slot import PausePreconditionChanged, read_pointer_record, run_maintenance
from sealed_pid1 import SealedPID1, fixed_systemctl
from sealed_slot import SealedSlot
from sealed_admin_ci import exercise

ENV={"GITHUB_ACTIONS":"true","RUNNER_ENVIRONMENT":"github-hosted","RUNNER_OS":"Linux",
     "GITHUB_EVENT_NAME":"pull_request","GITHUB_REPOSITORY":"iFael/mcp-access-stack",
     "GITHUB_BASE_REF":"main","GITHUB_HEAD_REF":"validation/vm1-unprivileged-stage"}
INBOX=Path("/var/lib/mcp-vm1-sealed-input")
WORKER=Path("/usr/local/libexec/mcp-vm1-sealed-preparer")
LOCK=Path("/run/mcp-vm1-controller-ci.lock")

class Fixture:
    def __init__(self,state,source,pins,revoke):
        self.state,self.source,self.pins,self.revoke=state,source,pins,revoke
        self.revoked=False
        self.pause_observed=False
    def preflight(self,plan):return False
    def qualify_sealed(self,plan,digest,lease):
        inputs=SealedSlot(INBOX,self.source,self.pins,lease)
        result=SealedPID1(fixed_systemctl,inputs.assert_pins,inputs.stage,inputs.recheck,
                         inputs.cleanup,transient_fixture=True).qualify_sealed(plan,digest)
        self.revoked=self.revoke
        return result
    def qualify(self,plan,digest):
        return {**plan,"planSha256":digest,"status":"passed","cleanupConfirmed":True,"stageFingerprint":"1"*64}
    def pause(self,plan,channel_was_active):
        if channel_was_active is not False or list(INBOX.iterdir()):
            raise ValueError()
        readback=read_pointer_record(self.state/(plan["operationId"]+".json"))
        if readback.get("phase")!="pausing" or not re.fullmatch(r"[a-f0-9]{32}",readback.get("sealedInvocationId","")):
            raise ValueError()
        self.pause_observed=True
        raise PausePreconditionChanged("fixture: would pause, no service effect")
    def prepare_qualified(self,*_):raise ValueError()
    def restore_previous(self,*_):return False

def main():
    if os.geteuid()!=0 or any(os.environ.get(k)!=v for k,v in ENV.items()) or (
        Path("/proc/1/comm").read_text()!="systemd\n"
    ):
        raise ValueError()
    work,pin,nodepin=sys.argv[1:]
    work=Path(work)
    if (work.resolve(strict=True)!=work or not re.fullmatch(r"mcp-sealed-fixture\.[A-Za-z0-9]{8}",work.name)
        or not all(re.fullmatch(r"[a-f0-9]{64}",x) for x in (pin,nodepin))):
        raise ValueError()
    held=LOCK.lstat()
    if not stat.S_ISDIR(held.st_mode) or held.st_uid!=0 or stat.S_IMODE(held.st_mode)!=0o700:
        raise ValueError()
    source_commit=os.environ["EXPECTED_HEAD_SHA"]
    if not re.fullmatch(r"[a-f0-9]{40}",source_commit) or source_commit=="1"*40:raise ValueError()
    pins={
        Path("/run/systemd/system/mcp-v3-oracle-sealed-preparer.service"):
         "afa1c27d807465872a36c07d78679b6b3a42fff74f6d54456128e7d48759bacd",
        WORKER/"preparer-worker.mjs":"1f1d2ee86eb6ee0113dbf1894300db9046894fffb1f2fdf1016b2d74ff2e99c1",
        WORKER/"preparer-contract.mjs":"df5a17874c650258c295ab7cbff9e75bb386a9e891b8548607c7275edeba6d0f",
        WORKER/"node":nodepin,
    }
    for revoke in (False,True):
        state=Path(tempfile.mkdtemp(dir=work,prefix="sealed-maintenance-"))
        plan=dict(operationId=str(uuid.uuid4()),expectedCurrentSha="1"*40,sourceCommitSha=source_commit,
                  artifactSha256=pin,expiresAtUnixSeconds=int(time.time())+90)
        digest=hashlib.sha256(repr(sorted(plan.items())).encode()).hexdigest()
        runtime=Fixture(state,work/"maintenance-fixture.tar.gz",pins,revoke)
        done=run_maintenance(plan,digest,state,runtime,lambda:not runtime.revoked)
        if (done.get("status")!="blocked" or done.get("phase")!="reserved" or list(INBOX.iterdir())
            or runtime.pause_observed==revoke or not re.fullmatch(r"[a-f0-9]{32}",done.get("sealedInvocationId",""))):
            raise ValueError()
        for name in (plan["operationId"]+".json","maintenance.lock"):
            (state/name).unlink()
        state.rmdir()
    exercise(work, work/"maintenance-fixture.tar.gz", pins, plan)
    print("VM1_SEALED_MAINTENANCE_PROOF: real PID1 receipts, owned cleanup, simulated pause, revocation blocked")

if __name__=="__main__":
    try:main()
    except Exception:sys.exit("VM1_SEALED_MAINTENANCE_UNCONFIRMED")
