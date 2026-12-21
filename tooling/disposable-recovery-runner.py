"""Disposable runner proof. No production service commands or credentials."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import uuid

from maintenance_with_pointer import run_maintenance, recover_pointer_intent, pointer_intent
from pointer_bridge import drive_pointer_child

ENV={"GITHUB_ACTIONS":"true","RUNNER_ENVIRONMENT":"github-hosted","RUNNER_OS":"Linux",
     "GITHUB_EVENT_NAME":"pull_request","GITHUB_REPOSITORY":"iFael/mcp-access-stack",
     "GITHUB_BASE_REF":"main","GITHUB_HEAD_REF":"validation/vm1-pointer-recovery"}

class DisposableRecovery:
    def __init__(self,root,node,archive,plan,digest):
        self.root,self.node,self.archive,self.plan=root,node,archive,plan
        self.intent=pointer_intent(plan,digest)
        self.current=root/"current"

    def launch(self,mode):
        worker=Path(__file__).resolve().with_name("disposable-recovery-worker.mjs")
        return subprocess.Popen([self.node,str(worker),str(self.root),mode,str(self.archive),*self.intent.values()],
            env={**ENV,"EXPECTED_HEAD_SHA":self.plan["sourceCommitSha"],"PATH":"/usr/bin:/bin","LANG":"C","LC_ALL":"C"},
            cwd="/",stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,bufsize=0)

    def preflight(self, plan): return False
    def pause(self, *_): pass  # no product service exists on runner
    def snapshot(self,destination):
        with destination.open("xb") as f:
            f.write(b"fixture only\n")
            f.flush()
            os.fsync(f.fileno())
        return hashlib.sha256(b"fixture only\n").hexdigest()
    def qualify(self, plan, digest):
        # The shell reaches this stage only after the static unit verified the
        # exact pinned fixture. This object is not a production approval.
        return {**self.intent,"status":"passed","cleanupConfirmed":True,
                "stageFingerprint":hashlib.sha256(b"fixture only\n").hexdigest()}

    def prepare_qualified(self,plan,proof,journal):
        with self.launch("lost-ack") as child:
            drive_pointer_child(child,mode="switch",guard=lambda:True,
                authorized=lambda:time.time()<plan["expiresAtUnixSeconds"],
                read=lambda:journal.read_intent(plan["operationId"])==self.intent,
                record=lambda:journal.record_intent(self.intent),timeout=45)

    def verify_prepared(self,plan): raise ValueError("positive acknowledgement not expected")
    def restore_previous(self,*_): return False  # let the new worker reconcile
    def recover_qualified_pointer(self,plan,intent,context):
        previous_snapshot=self.root/"snapshots"/(plan["operationId"]+".sqlite")
        if intent!=self.intent or context["channelWasActive"] is not False or (
            hashlib.sha256(previous_snapshot.read_bytes()).hexdigest()!=context["snapshotSha256"]
        ):
            return False
        with self.launch("rollback") as child:
            drive_pointer_child(child,mode="rollback",guard=lambda:True,authorized=lambda:False,
                                read=lambda:intent==self.intent,timeout=45)
        return os.readlink(self.current)=="releases/"+plan["expectedCurrentSha"]

def main():
    if os.geteuid()!=0 or any(os.environ.get(k)!=v for k,v in ENV.items()) or (
        Path("/proc/1/comm").read_text()!="systemd\n"
    ):
        raise ValueError()
    node,work,artifact_pin=sys.argv[1:]
    work=Path(work)
    if not Path(node).is_absolute() or work.resolve(strict=True)!=work or not re.fullmatch(
        r"mcp-vm1-fence\.[A-Za-z0-9]{8}",work.name
    ):
        raise ValueError()
    held=Path("/run/mcp-vm1-controller-ci.lock").lstat()
    if not stat.S_ISDIR(held.st_mode) or held.st_uid!=0 or stat.S_IMODE(held.st_mode)!=0o700:
        raise ValueError()
    archive=work/"vm1-qualification-fixture.tar.gz"
    if not re.fullmatch(r"[a-f0-9]{64}",artifact_pin) or hashlib.sha256(
        archive.read_bytes()
    ).hexdigest()!=artifact_pin:
        raise ValueError()
    source=os.environ.get("EXPECTED_HEAD_SHA","")
    if not re.fullmatch(r"[a-f0-9]{40}",source) or source=="1"*40: raise ValueError()
    root=work/"pointer-recovery"
    root.mkdir(mode=0o700)
    bound=root.lstat()
    (root/"inbox").mkdir(mode=0o700)
    previous=root/"releases"/("1"*40)
    previous.mkdir(parents=True,mode=0o755)
    (previous/"fixture").write_text("trusted previous fixture\n")
    (root/"current").symlink_to("releases/"+previous.name)
    plan=dict(operationId=str(uuid.uuid4()),expectedCurrentSha=previous.name,sourceCommitSha=source,
              artifactSha256=artifact_pin,expiresAtUnixSeconds=int(time.time())+120)
    digest=hashlib.sha256(repr(sorted(plan.items())).encode()).hexdigest()
    runtime=DisposableRecovery(root,node,archive,plan,digest)
    result=run_maintenance(plan,digest,root,runtime,lambda:time.time()<plan["expiresAtUnixSeconds"])
    if result["status"]!="outcome_unknown" or os.readlink(runtime.current)!="releases/"+source:
        raise ValueError()
    recovered=recover_pointer_intent(plan,digest,root,DisposableRecovery(root,node,archive,plan,digest))
    if recovered.get("phase")!="reader_restored" or os.readlink(runtime.current)!="releases/"+previous.name:
        raise ValueError()
    final=root.lstat()
    if not stat.S_ISDIR(final.st_mode) or (bound.st_dev,bound.st_ino)!=(final.st_dev,final.st_ino):
        raise ValueError()
    shutil.rmtree(root)
    if root.exists() or root.is_symlink():raise ValueError()
    print("VM1_POINTER_RECOVERY_FULL_PROOF: exact fixture, PID1 idle pins, durable swap and restore, cleanup")

if __name__=="__main__":
    try:main()
    except Exception:sys.exit("VM1_POINTER_RECOVERY_UNCONFIRMED")
