"""Hosted-runner integration only. No product service or deployment command."""
from contextlib import contextmanager
import hashlib
import os
import pwd
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
import uuid

from maintenance_with_sealed_slot import PausePreconditionChanged, read_pointer_record, run_with_coordinator
from sealed_pid1 import SealedPID1, fixed_systemctl
from sealed_slot import SealedSlot
from sealed_admin_ci import exercise

ENV={"GITHUB_ACTIONS":"true","RUNNER_ENVIRONMENT":"github-hosted","RUNNER_OS":"Linux",
     "GITHUB_EVENT_NAME":"pull_request","GITHUB_REPOSITORY":"iFael/mcp-access-stack",
     "GITHUB_BASE_REF":"main","GITHUB_HEAD_REF":os.environ.get("GITHUB_HEAD_REF","")}
INBOX=Path("/var/lib/mcp-vm1-sealed-input")
WORKER=Path("/usr/local/libexec/mcp-vm1-sealed-preparer")
LOCK=Path("/run/mcp-vm1-controller-ci.lock")

def stage_evidence(plan, digest, commit, artifact, output):
    if plan["sourceCommitSha"]!=commit or plan["artifactSha256"]!=artifact:
        raise ValueError("wrong fixture binding")
    match=re.fullmatch(rb"VM1_STAGE_CI_VERIFIED_FINGERPRINT ([a-f0-9]{64})\nVM1_UNPRIVILEGED_STAGE_FULL_PROOF\n",output)
    if not match:
        raise ValueError("unconfirmed disposable stage")
    return {**plan,"planSha256":digest,"status":"passed","cleanupConfirmed":True,
            "stageFingerprint":match[1].decode("ascii")}


def run_stage(work, artifact, node, nodepin, account):
    runner=Path(__file__).resolve().parent
    repo=runner.parent
    # The child has the original CI runner identity, not the supervisor's UID.
    env={**ENV,"PATH":"/usr/bin:/bin",
         "EXPECTED_HEAD_SHA":os.environ["EXPECTED_HEAD_SHA"],"RUNNER_TEMP":str(work.parent)}
    p=subprocess.run(("/usr/bin/bash",str(runner/"vm1-stage-ci-run-stage-proof.sh"),
                      str(work),artifact,str(node),nodepin),cwd=repo,env=env,
                     user=account.pw_uid,group=account.pw_gid,
                     extra_groups=os.getgrouplist(account.pw_name,account.pw_gid),
                     stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                     timeout=65,check=False)
    if p.returncode!=0:
        for line in p.stdout.splitlines()[:12]:
            if re.fullmatch(rb"VM1_STAGE_CI_DIAGNOSTIC result=[a-z-]+ code=[0-9a-z]+ status=[0-9a-z]+ active=[a-z]+",line):
                print(line.decode("ascii"),flush=True)
        raise ValueError("disposable stage failed")
    return p.stdout


READER_UNIT="mcp-v3-oracle-stage-ci-reader.service"
READER_UNIT_PATH=Path("/run/systemd/system")/READER_UNIT
READER_CONTENT=b"""[Unit]
Description=MCP isolated CI reader witness

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/true
DynamicUser=yes
NoNewPrivileges=yes
PrivateNetwork=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
TimeoutStartSec=10s
TimeoutStopSec=10s
"""
READER_FACTS=("LoadState","FragmentPath","DropInPaths","ActiveState","SubState","InvocationID","MainPID","Result")


def reader_systemctl(*args):
    return subprocess.run(("/usr/bin/systemctl",*args),env={"PATH":"/usr/bin:/bin","LC_ALL":"C"},
                          stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                          timeout=15,check=True,text=True).stdout


class ReaderFixture:
    def observe(self):
        raw=reader_systemctl("show","--no-pager",*("-p"+p for p in READER_FACTS),"--",READER_UNIT)
        pairs=[line.split("=",1) for line in raw.splitlines()]
        if any(len(p)!=2 for p in pairs) or len(pairs)!=len(READER_FACTS):
            raise ValueError("untrusted fixture state")
        facts=dict(pairs)
        if set(facts)!=set(READER_FACTS):
            raise ValueError("incomplete fixture state")
        return facts

    def verify(self):
        st=READER_UNIT_PATH.lstat()
        if (not stat.S_ISREG(st.st_mode) or (st.st_uid,st.st_gid,st.st_nlink)!=(0,0,1)
                or stat.S_IMODE(st.st_mode)!=0o644 or (st.st_dev,st.st_ino)!=self.identity
                or READER_UNIT_PATH.read_bytes()!=READER_CONTENT):
            raise ValueError("fixture definition changed")
        facts=self.observe()
        if facts["LoadState"]!="loaded" or facts["FragmentPath"]!=str(READER_UNIT_PATH) or facts["DropInPaths"]:
            raise ValueError("fixture loading changed")
        return facts

    def active(self):
        status=self.verify()
        invocation=status["InvocationID"]
        if ((status["ActiveState"],status["SubState"],status["Result"],status["MainPID"])
               !=("active","exited","success","0") or not re.fullmatch(r"[a-f0-9]{32}",invocation)
                or invocation=="0"*32):
            raise ValueError("fixture not active")
        return invocation

    def idle(self):
        status=self.verify()
        if (status["ActiveState"],status["SubState"],status["MainPID"])!=("inactive","dead","0"):
            raise ValueError("fixture not idle")

    def start(self):
        self.idle()
        reader_systemctl("start","--",READER_UNIT)
        return self.active()

    def stop(self,expected):
        if self.active()!=expected:
            raise PausePreconditionChanged("fixture invocation changed")
        reader_systemctl("stop","--",READER_UNIT)
        self.idle()


@contextmanager
def fixture_reader():
    reader=ReaderFixture()
    if reader.observe()["LoadState"]!="not-found":
        raise ValueError("fixture name occupied")
    fd=os.open(READER_UNIT_PATH,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o644)
    with os.fdopen(fd,"wb") as stream:
        os.fchmod(stream.fileno(),0o644)
        stream.write(READER_CONTENT)
        stream.flush()
        st=os.fstat(stream.fileno())
        reader.identity=(st.st_dev,st.st_ino)
    reader_systemctl("daemon-reload")
    reader.start()
    yield reader
    reader.stop(reader.active())
    READER_UNIT_PATH.unlink()
    reader_systemctl("daemon-reload")
    if reader.observe()["LoadState"]!="not-found" or READER_UNIT_PATH.exists() or READER_UNIT_PATH.is_symlink():
        raise ValueError("fixture cleanup not confirmed")


class Fixture:
    def __init__(self,state,source,pins,revoke,commit,artifact,stage,reader):
        self.state,self.source,self.pins,self.revoke=state,source,pins,revoke
        self.commit,self.artifact,self.stage,self.reader=commit,artifact,stage,reader
        self.revoked=False
        self.stage_count=0
        self.pause_observed=False
        self.restore_observed=False
    def preflight(self,plan):
        self.prior_invocation=self.reader.active()
        return True
    def qualify_sealed(self,plan,digest,lease):
        inputs=SealedSlot(INBOX,self.source,self.pins,lease)
        result=SealedPID1(fixed_systemctl,inputs.assert_pins,inputs.stage,inputs.recheck,
                         inputs.cleanup,transient_fixture=True).qualify_sealed(plan,digest)
        self.revoked=self.revoke
        return result
    def qualify(self,plan,digest):
        if self.stage_count or self.revoked or plan["sourceCommitSha"]!=self.commit or plan["artifactSha256"]!=self.artifact:
            raise ValueError("invalid fixture stage request")
        self.stage_count+=1
        proof=stage_evidence(plan,digest,self.commit,self.artifact,self.stage())
        print("VM1_UNPRIVILEGED_STAGE_FULL_PROOF")
        return proof
    def pause(self,plan,channel_was_active):
        if channel_was_active is not True or list(INBOX.iterdir()):
            raise ValueError()
        readback=read_pointer_record(self.state/(plan["operationId"]+".json"))
        if readback.get("phase")!="pausing" or not re.fullmatch(r"[a-f0-9]{32}",readback.get("sealedInvocationId","")):
            raise ValueError()
        if self.reader.active()!=self.prior_invocation:
            raise PausePreconditionChanged("fixture invocation changed")
        self.reader.stop(self.prior_invocation)
        self.pause_observed=True
    def snapshot(self,_):
        if not self.pause_observed:
            raise ValueError("fixture did not reach pause")
        raise ValueError("injected fixture snapshot fault")
    def prepare_qualified(self,*_):raise ValueError()
    def verify_prepared(self,*_):raise ValueError()
    def restore_previous(self,plan,channel_was_active):
        readback=read_pointer_record(self.state/(plan["operationId"]+".json"))
        if channel_was_active is not True or not self.pause_observed or readback.get("phase")!="paused":
            return False
        restored=self.reader.start()
        self.restore_observed=restored!=self.prior_invocation
        return self.restore_observed

def main():
    if os.geteuid()!=0 or not ENV["GITHUB_HEAD_REF"] or any(os.environ.get(k)!=v for k,v in ENV.items()) or (
        Path("/proc/1/comm").read_text()!="systemd\n"
    ):
        raise ValueError()
    work,pin,nodepin,nodearg=sys.argv[1:]
    work=Path(work)
    if (work.resolve(strict=True)!=work or not re.fullmatch(r"mcp-sealed-fixture\.[A-Za-z0-9]{8}",work.name)
        or not all(re.fullmatch(r"[a-f0-9]{64}",x) for x in (pin,nodepin))):
        raise ValueError()
    runner=work.lstat()
    if not stat.S_ISDIR(runner.st_mode) or runner.st_uid==0 or stat.S_IMODE(runner.st_mode)!=0o700:
        raise ValueError()
    account=pwd.getpwuid(runner.st_uid)
    if account.pw_gid==0:
        raise ValueError()
    node=Path(nodearg)
    if not node.is_absolute() or node.resolve(strict=True)!=node or (
        hashlib.sha256(node.read_bytes()).hexdigest()!=nodepin
    ):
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
    with fixture_reader() as reader:
        for revoke in (False,True):
            state=Path(tempfile.mkdtemp(dir=work,prefix="sealed-maintenance-"))
            plan=dict(operationId=str(uuid.uuid4()),expectedCurrentSha="1"*40,sourceCommitSha=source_commit,
                      artifactSha256=pin,pauseChannel=True,expiresAtUnixSeconds=int(time.time())+90)
            digest=hashlib.sha256(repr(sorted(plan.items())).encode()).hexdigest()
            before=reader.active()
            runtime=Fixture(state,work/"maintenance-fixture.tar.gz",pins,revoke,source_commit,pin,
                            lambda: run_stage(work,pin,node,nodepin,account),reader)
            done=run_with_coordinator(plan,digest,state,runtime,lambda:not runtime.revoked)
            after=reader.active()
            expected=("blocked","reserved",0,False,False) if revoke else ("failed","reader_restored",1,True,True)
            observed=(done.get("status"),done.get("phase"),runtime.stage_count,
                      runtime.pause_observed,runtime.restore_observed)
            if (observed!=expected or list(INBOX.iterdir())
                or not re.fullmatch(r"[a-f0-9]{32}",done.get("sealedInvocationId",""))
                or run_with_coordinator(plan,digest,state,runtime,lambda:not runtime.revoked)!=done
                or runtime.stage_count!=expected[2] or reader.active()!=after
                or (after==before) is not revoke):
                raise ValueError()
            for name in (plan["operationId"]+".json","maintenance.lock"):
                (state/name).unlink()
            if not revoke:
                (state/"snapshots").rmdir()
            state.rmdir()
    exercise(work, work/"maintenance-fixture.tar.gz", pins, plan)
    print("VM1_SEALED_MAINTENANCE_PROOF: real PID1 receipts and unprivileged staging, synthetic reader stopped/restored with fresh invocation after injected snapshot fault, revocation and replay blocked; explicit coordinator binding")

if __name__=="__main__":
    try:main()
    except Exception:sys.exit("VM1_SEALED_MAINTENANCE_UNCONFIRMED")
