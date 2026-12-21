"""Bounded policy for a dedicated admin process. No socket or grants are installed."""
import re
from types import MappingProxyType

UNIT="mcp-v3-oracle-sealed-preparer.service"
ROUTES=MappingProxyType({
    "verify_start":("sealed_ready","start"),
    "verify_reset_expected":("sealed_rejected_47","reset-failed"),
    "verify_stop":("sealed_exited","stop"),
})
OP=re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
SHA=re.compile(r"[a-f0-9]{64}")

class ControllerPolicy:
    def __init__(self,*,controller_uid,load_receipt,assert_lease,claim,dispatch):
        if type(controller_uid) is not int or controller_uid<=0:
            raise ValueError("dedicated unprivileged controller required")
        self.uid,self.load_receipt,self.assert_lease,self.claim,self.dispatch=(
            controller_uid,load_receipt,assert_lease,claim,dispatch)

    def perform(self,request,*,peer_uid):
        # peer_uid must come from the transport's authenticated peer, not JSON.
        if type(peer_uid) is not int or peer_uid!=self.uid or type(request) is not dict or (
            set(request)!={"action","operationId","planSha256"} or any(type(v) is not str for v in request.values())
        ):
            return "blocked"
        action,operation,digest=(request[k] for k in ("action","operationId","planSha256"))
        if action not in ROUTES or not OP.fullmatch(operation) or not SHA.fullmatch(digest):
            return "blocked"
        phase,verb=ROUTES[action]
        try:
            receipt=self.load_receipt(operation)
            if (type(receipt) is not dict or receipt.get("phase")!=phase or
                receipt.get("operationId")!=operation or receipt.get("planSha256")!=digest or
                self.assert_lease(receipt) is not True):
                return "blocked"
        except Exception:
            return "blocked"
        try:
            # The durable CAS binds the lease, exact operation and receipt.
            # Never retry a claimed effect automatically if dispatch is uncertain.
            if self.claim(dict(receipt),action) is not True:
                return "blocked"
            if self.assert_lease(receipt) is not True:
                return "outcome_unknown"
            rc=self.dispatch(verb,"--",UNIT)
            return "dispatched" if type(rc) is int and rc==0 else "outcome_unknown"
        except Exception:
            return "outcome_unknown"
