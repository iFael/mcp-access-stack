"""Bind the narrow systemd controller to the existing durable maintenance receipt."""
from maintenance_with_sealed_slot import read_pointer_record
from sealed_admin_policy import ROUTES

CLAIMS={"verify_start":"start_claimed","verify_reset_expected":"reset_claimed","verify_stop":"stop_claimed"}

class AdminJournal:
    def __init__(self,path,op,digest,held,authorize,*,save):
        self.save = save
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

    def arm(self, *, anchor):
        r=self._read()
        if "sealedAdminPhase" in r or self.authorize(r) is not True:
            return False
        r["sealedAdminPhase"]="sealed_ready"
        if anchor is not None:
            r["sealedAdminAnchor"]=anchor
        self.save(self.path,r)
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
        self.save(self.path,r)
        return self._read().get("sealedAdminPhase")==committed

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
        self.save(self.path,r)
        return self._read()==r
