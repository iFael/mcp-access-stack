"""Bind the narrow systemd controller to the existing durable maintenance receipt."""
from contextlib import contextmanager
from pathlib import Path
import stat

from maintenance_with_sealed_slot import pointer_maintenance_lock, read_pointer_record, save_receipt
from sealed_admin_policy import OP, SHA, ROUTES

CLAIMS={"verify_start":"start_claimed","verify_reset_expected":"reset_claimed","verify_stop":"stop_claimed"}
READBACKS={
    "start_claimed":frozenset(("sealed_exited","sealed_rejected_47")),
    "reset_claimed":frozenset(("sealed_exited",)),
    "stop_claimed":frozenset(("sealed_stopped",)),
}

class AdminJournal:
    def __init__(self,path,op,digest,held,authorize):
        self.path,self.op,self.digest=path,op,digest
        self.held,self.authorize=held,authorize

    def _read(self):
        if self.held() is not True:
            raise ValueError("maintenance lease not held")
        r=read_pointer_record(self.path)
        if (r.get("operationId")!=self.op or r.get("planSha256")!=self.digest
            or r.get("status")!="running" or r.get("phase")!="reserved"):
            raise ValueError("maintenance receipt does not authorize sealed admin")
        return r

    def assert_lease(self,receipt):
        r=self._read()
        if receipt.get("operationId")!=self.op or receipt.get("planSha256")!=self.digest:
            return False
        # A revoked start remains unexecuted. Reset/stop may finish only to
        # reconcile this same already-claimed execution, not run a new one.
        return receipt.get("phase")!="sealed_ready" or self.authorize(r) is True

    def arm(self, *, anchor=None):
        r=self._read()
        if "sealedAdminPhase" in r or self.authorize(r) is not True:
            return False
        r["sealedAdminPhase"]="sealed_ready"
        if anchor is not None:
            r["sealedAdminAnchor"]=anchor
        save_receipt(self.path,r)
        return self._read().get("sealedAdminPhase")=="sealed_ready"

    def load_receipt(self,operation):
        if operation!=self.op:
            raise ValueError("operation does not match")
        r=self._read()
        return {"operationId":self.op,"planSha256":self.digest,"phase":r.get("sealedAdminPhase")}

    def claim(self,expected,action):
        r=self._read()
        if (action not in ROUTES or self.load_receipt(self.op)!=expected
                or r.get("sealedAdminPhase")!=ROUTES[action][0] or not self.assert_lease(expected)):
            return False
        committed=CLAIMS[action]
        r["sealedAdminPhase"]=committed
        save_receipt(self.path,r)
        return self._read().get("sealedAdminPhase")==committed

    def confirm(self,next_phase,verify_readback):
        # This method is available only inside the trusted PID 1 observer.
        # It is not an action in the delegated request vocabulary.
        r=self._read()
        phase=r.get("sealedAdminPhase")
        if ("sealedAdminAnchor" in r or next_phase not in READBACKS.get(phase,())
                or verify_readback(next_phase) is not True):
            return False
        if self._read()!=r:
            return False
        r["sealedAdminPhase"]=next_phase
        save_receipt(self.path,r)
        return self._read().get("sealedAdminPhase")==next_phase

    def reconcile_bound(self, observe):
        """Apply evidence only from the trusted observer, never from a request."""
        r=self._read()
        anchor=r.get("sealedAdminAnchor")
        phase=r.get("sealedAdminPhase")
        allowed={
            "start_claimed": ("sealed_exited", "sealed_rejected_47"),
            "reset_claimed": ("sealed_reset",),
            "stop_claimed": ("sealed_stopped",),
        }
        if type(anchor) is not dict or phase not in allowed:
            return False
        observation=observe(phase,dict(anchor),r.get("sealedAdminObservedInvocation"))
        if observation is None:
            return False
        next_phase,invocation=observation
        if next_phase not in allowed[phase] or self._read()!=r:
            return False
        r["sealedAdminPhase"]=next_phase
        r["sealedAdminObservedInvocation"]=invocation
        save_receipt(self.path,r)
        return self._read()==r


@contextmanager
def locked_admin_journal(state,operation,digest,authorize):
    state=Path(state)
    if not OP.fullmatch(operation) or not SHA.fullmatch(digest):
        raise ValueError("invalid maintenance binding")
    with pointer_maintenance_lock(state):
        key=state/"maintenance.lock"
        observed=key.lstat()
        active=True
        def held():
            if not active:
                return False
            now=key.lstat()
            return (stat.S_ISREG(now.st_mode) and now.st_uid==observed.st_uid and
                    now.st_nlink==1 and stat.S_IMODE(now.st_mode)==0o600 and
                    (now.st_dev,now.st_ino)==(observed.st_dev,observed.st_ino))
        try:
            yield AdminJournal(state/(operation+".json"),operation,digest,held,authorize)
        finally:
            active=False
