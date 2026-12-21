import json
import os
import re
import selectors
import time

MAX_FRAME=4096
FIELDS=("operationId","planSha256","sourceCommitSha","artifactSha256")

def _unique(pairs):
    out={}
    for key,value in pairs:
        if key in out:
            raise ValueError("duplicate field")
        out[key]=value
    return out

class QualificationPipe:
    """Only the trusted parent may hand this a child with private pipes."""
    def __init__(self, child, identity, timeout=5):
        if not 0 < timeout <= 180 or child.stdin is None or child.stdout is None:
            raise ValueError("qualification pipe capabilities unavailable")
        self.child=child
        self.identity={k:identity[k] for k in FIELDS}
        self.timeout=timeout
        self.proof=None
        self.phase="new"

    def _exchange(self, message):
        try:
            data=json.dumps(message,separators=(",",":")).encode("utf-8")+b"\n"
            if len(data)>MAX_FRAME:
                raise ValueError("request too large")
            fi,fo=self.child.stdin.fileno(),self.child.stdout.fileno()
            os.set_blocking(fi,False)
            os.set_blocking(fo,False)
            deadline=time.monotonic()+self.timeout
            with selectors.DefaultSelector() as ready:
                ready.register(fi,selectors.EVENT_WRITE)
                while data:
                    if not ready.select(max(0,deadline-time.monotonic())):
                        raise TimeoutError()
                    wrote=os.write(fi,data)
                    data=data[wrote:]
                ready.unregister(fi)
                ready.register(fo,selectors.EVENT_READ)
                response=bytearray()
                while True:
                    remaining=deadline-time.monotonic()
                    if remaining<=0 or not ready.select(remaining):
                        raise TimeoutError()
                    chunk=os.read(fo,MAX_FRAME+1)
                    if not chunk:
                        raise ValueError("child closed channel")
                    response.extend(chunk)
                    if len(response)>MAX_FRAME:
                        raise ValueError("response too large")
                    if b"\n" in response:
                        if response.count(b"\n")!=1 or response[-1]!=10:
                            raise ValueError("unexpected trailing bytes")
                        out=json.loads(response,object_pairs_hook=_unique)
                        if not isinstance(out,dict):
                            raise ValueError("response invalid")
                        return out
        except Exception:
            self.phase="uncertain"
            raise ValueError("qualification pipe outcome requires reconciliation") from None

    def qualify(self):
        if self.phase!="new":
            raise ValueError("qualification pipe is not reusable")
        out=self._exchange({"op":"qualify"})
        proof=out.get("proof")
        if set(out)!={"ok","proof"} or out.get("ok") is not True or not isinstance(proof,dict) or any(
            proof.get(k)!=self.identity[k] for k in FIELDS
        ):
            self.phase="uncertain"
            raise ValueError("qualification proof does not match")
        status=proof.get("status")
        extras={"stageFingerprint"} if status=="passed" else set()
        if set(proof)!=set(FIELDS)|{"status","cleanupConfirmed"}|extras or status not in (
                "passed","rejected","outcome_unknown") or type(proof.get("cleanupConfirmed")) is not bool:
            self.phase="uncertain"
            raise ValueError("qualification proof is invalid")
        if status=="passed" and (proof["cleanupConfirmed"] is not True or
            not isinstance(proof.get("stageFingerprint"),str) or
            re.fullmatch(r"[a-f0-9]{64}",proof["stageFingerprint"]) is None):
            self.phase="uncertain"
            raise ValueError("qualification proof is incomplete")
        self.proof=dict(proof)
        self.phase="qualified" if status=="passed" else "closed"
        return dict(proof)

    def consume(self, proof):
        if self.phase!="qualified" or proof!=self.proof:
            raise ValueError("qualification proof is not consumable")
        self.phase="uncertain" # no retry if writing or delivery was ambiguous
        out=self._exchange({"op":"consume","proof":proof})
        if out!={"ok":True,"status":"prepared"} or self.child.wait(timeout=self.timeout)!=0:
            raise ValueError("qualification consume outcome requires reconciliation")
        if self.child.stdout.read(1) not in (None,b""):
            raise ValueError("qualification consume returned trailing data")
        self.phase="closed"
        return "prepared"

