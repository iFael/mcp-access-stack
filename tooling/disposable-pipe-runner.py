"""Runner-only Python parent. No production maintenance call or credentials."""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import uuid
from qualification_pipe import QualificationPipe

BRANCH="validation/vm1-qualification-pipe"
PINS={"GITHUB_ACTIONS":"true","RUNNER_ENVIRONMENT":"github-hosted","GITHUB_EVENT_NAME":"pull_request",
      "RUNNER_OS":"Linux","GITHUB_REPOSITORY":"iFael/mcp-access-stack","GITHUB_BASE_REF":"main",
      "GITHUB_HEAD_REF":BRANCH}

def main():
    if os.geteuid()!=0 or any(os.environ.get(k)!=v for k,v in PINS.items()) or (
        Path("/proc/1/comm").read_text()!="systemd\n"
    ):
        raise ValueError("runner guard")
    node, artifact, digest=sys.argv[1:]
    source=os.environ.get("EXPECTED_HEAD_SHA","")
    if not Path(node).is_absolute() or not Path(artifact).is_absolute() or (
        Path(artifact).name!="vm1-qualification-fixture.tar.gz"
    ) or not re.fullmatch(r"[a-f0-9]{40}",source) or not re.fullmatch(r"[a-f0-9]{64}",digest):
        raise ValueError("fixture identity")
    op=str(uuid.uuid4())
    plan=hashlib.sha256("\n".join((BRANCH,op,source,digest)).encode()).hexdigest()
    identity=dict(operationId=op,planSha256=plan,sourceCommitSha=source,artifactSha256=digest)
    worker=Path(__file__).resolve().with_name("disposable-pipe-worker.mjs")
    env={**PINS,"EXPECTED_HEAD_SHA":source,"PATH":"/usr/bin:/bin","LANG":"C","LC_ALL":"C"}
    with subprocess.Popen([node,str(worker),artifact,digest,op],cwd="/",env=env,
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0) as child:
        try:
            pipe=QualificationPipe(child,identity,timeout=70)
            proof=pipe.qualify()
            if proof["status"]!="passed" or pipe.consume(proof)!="prepared":
                raise ValueError("receipt not accepted")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
    print("VM1_STATIC_PIPE_FIXTURE_PROOF: Python, Node, pinned systemd, inert consume")

if __name__=="__main__":
    try:
        main()
    except Exception:
        sys.exit("VM1_STATIC_PIPE_FIXTURE_UNCONFIRMED")
