"""One sealed verifier transaction inside the independent supervisor's lease."""
from dataclasses import dataclass
from pathlib import Path
import socket

from maintenance_with_sealed_slot import read_pointer_record
from sealed_admin_journal import AdminJournal
from sealed_admin_observer import SealedAdminObserver
from sealed_admin_policy import ControllerPolicy, UNIT
from sealed_admin_transport import serve_bound_request
from sealed_pid1 import INVOCATION, idle
from sealed_slot import SealedSlot
from vm1_authority import require
from vm1_package import check_pins


@dataclass(frozen=True)
class PrivateEndpoint:
    """Existing, privately provisioned listener. Never bind or change its mode."""
    listener: object
    path: Path
    group: int
    uid: int

    def receive(self, perform):
        require(self.listener.family == socket.AF_UNIX and self.listener.getsockname() == str(self.path)
                and self.listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
                and self.listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1
                and self.listener.gettimeout() is not None and 0 < self.listener.gettimeout() <= 60)
        with self.listener.accept()[0] as peer:
            return serve_bound_request(peer, path=self.path, expected_gid=self.group,
                                       expected_uid=self.uid, perform=perform)


class Verifier:
    def __init__(self, coordinator, save):
        self.c = coordinator
        self.host = coordinator.host
        self.intent = coordinator.intent
        self.slot = SealedSlot(self.host.slot, coordinator.archive, self.host.pins, coordinator.lease)
        self.journal = AdminJournal(coordinator.path, self.intent["operationId"], self.intent["planSha256"],
                                    self.held, self.authorized, save=save)
        self.observer = SealedAdminObserver(self.journal, self.host.system, self.pinned, self.host.boot_id)
        self.policy = ControllerPolicy(controller_uid=self.host.endpoint.uid,
                                       load_receipt=self.journal.load_receipt,
                                       assert_lease=self.journal.assert_lease,
                                       claim=self.journal.claim, dispatch=self.dispatch)

    def held(self):
        if not self.c.lease(self.intent):
            return False
        read_pointer_record(self.c.path, expected=self.c.record)
        return True

    def pinned(self):
        check_pins(self.host.pins, self.c.binding)
        return self.held() and self.slot.recheck(self.intent)

    def authorized(self, record):
        return record == self.c.record and self.pinned() and self.c.authorized()

    def dispatch(self, verb, separator, unit):
        # After durable claim, recheck the same boot and invocation immediately
        # before the fixed action. A transport failure never implies no effect.
        record = self.journal._read()
        boot, state = self.observer._snapshot()
        anchor = record["sealedAdminAnchor"]
        require(boot == anchor["boot"] and (separator, unit) == ("--", UNIT))
        if verb == "start":
            require(record["sealedAdminPhase"] == "start_claimed" and idle(state)
                    and state["InvocationID"] == anchor["previous"] and self.authorized(record))
        else:
            phase = {"stop": "stop_claimed", "reset-failed": "reset_claimed"}[verb]
            observed = self.observer._observe("start_claimed", anchor, None)
            expected = "sealed_exited" if verb == "stop" else "sealed_rejected_47"
            require(record["sealedAdminPhase"] == phase and
                    observed == (expected, record["sealedAdminObservedInvocation"]))
        return self.host.system(verb, separator, unit)[0]

    def request(self):
        result = self.host.endpoint.receive(self.policy.perform)
        require(result in ("dispatched", "outcome_unknown") and self.observer.reconcile())

    def run(self):
        require(self.c.authorized() and self.slot.stage(self.intent))
        current = self.journal._read()
        current["sealedSlot"] = {"root": list(self.slot.root_id),
                                 "files": {k: [list(i), pin] for k, (i, pin) in self.slot.files.items()}}
        self.journal.save(self.c.path, current)
        require(self.observer.arm())
        self.request()
        return self.finish()

    def finish(self):
        record = self.journal._read()
        if record["sealedAdminPhase"] in ("sealed_exited", "sealed_rejected_47"):
            self.request()
        record = self.journal._read()
        result = {"sealed_stopped": "passed", "sealed_reset": "rejected"}[record["sealedAdminPhase"]]
        last = record["sealedAdminObservedInvocation"]
        anchor = record["sealedAdminAnchor"]
        boot, state = self.observer._snapshot()
        require(boot == anchor["boot"] and idle(state) and state["SubState"] == "dead"
                and state["InvocationID"] in ("", last) and self.slot.cleanup(self.intent))
        return {**self.intent, "status": result, "cleanupConfirmed": True, "invocationId": last,
                "previousInvocationId": anchor["previous"]}

    def reconcile(self):
        # A restarted supervisor can only observe and finish cleanup. It never
        # requests start or resumes the candidate, even with a fresh decision.
        record = self.journal._read()
        slot = record["sealedSlot"]
        phase = record["sealedAdminPhase"]
        anchor = record["sealedAdminAnchor"]
        if phase in ("sealed_reset", "sealed_stopped") and not any(self.host.slot.iterdir()):
            # Crash between confirmed cleanup and the outer receipt update.
            # An empty slot alone does not prove a completed invocation.
            check_pins(self.host.pins, self.c.binding)
            last = record["sealedAdminObservedInvocation"]
            require(INVOCATION.fullmatch(last) is not None and last not in ("0" * 32, anchor["previous"]))
            observer = SealedAdminObserver(self.journal, self.host.system, self.held, self.host.boot_id)
            boot, state = observer._snapshot()
            require(boot == anchor["boot"] and idle(state) and state["SubState"] == "dead"
                    and state["InvocationID"] in ("", last))
            return
        self.slot.scope = dict(self.intent)
        self.slot.root_id = tuple(slot["root"])
        self.slot.files = {k: (tuple(i), pin) for k, (i, pin) in slot["files"].items()}
        if phase == "sealed_ready":
            boot, state = self.observer._snapshot()
            require(boot == anchor["boot"] and idle(state) and state["InvocationID"] == anchor["previous"]
                    and self.slot.cleanup(self.intent))
            return
        if phase in ("start_claimed", "stop_claimed", "reset_claimed"):
            require(self.observer.reconcile())
        self.finish()
