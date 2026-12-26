"""Read-only PID 1 observations bound to the durable claim and boot."""
import re
import subprocess

from sealed_pid1 import INVOCATION, PROPS, UNIT, idle, parse_readback

SHOW = ("show", "--all", "--no-pager", "--property=" + ",".join(PROPS), "--", UNIT)
BOOT = re.compile(r"[0-9a-f]{32}")


class SealedAdminObserver:
    def __init__(self, journal, system, assert_pins, boot_id, *, transient_fixture=False):
        self.journal = journal
        self.system = system
        self.assert_pins = assert_pins
        self.boot_id = boot_id
        self.transient_fixture = transient_fixture is True

    def _snapshot(self):
        boot = self.boot_id()
        if (type(boot) is not str or not BOOT.fullmatch(boot) or boot == "0"*32
                or self.assert_pins() is not True):
            raise ValueError("untrusted boot or pins")
        rc, result = self.system(*SHOW)
        if rc != 0 or self.boot_id() != boot or self.assert_pins() is not True:
            raise ValueError("untrusted systemd observation")
        return boot, (parse_readback(result, transient_fixture=True)
                      if self.transient_fixture else parse_readback(result))

    def arm(self):
        try:
            boot, state = self._snapshot()
            return idle(state) and self.journal.arm(
                anchor={"boot":boot, "previous":state["InvocationID"]}
            )
        except (OSError, ValueError, subprocess.SubprocessError):
            return False

    def _observe(self, phase, anchor, last):
        boot, state = self._snapshot()
        if (boot != anchor["boot"] or state["MainPID"] != "0"
                or state["Job"] not in ("", "0")):
            return None
        inv = state["InvocationID"]
        if phase == "start_claimed":
            if inv in ("", "0"*32, anchor["previous"]) or state["ExecMainCode"] != "1":
                return None
            outcome = tuple(state[k] for k in ("ActiveState", "SubState", "Result", "ExecMainStatus"))
            if outcome == ("active", "exited", "success", "0"):
                return "sealed_exited", inv
            if outcome == ("failed", "failed", "exit-code", "47"):
                return "sealed_rejected_47", inv
        elif (type(last) is str and INVOCATION.fullmatch(last) and last != "0"*32
                and idle(state) and state["SubState"] == "dead" and inv in ("", last)):
            return ("sealed_reset" if phase == "reset_claimed" else "sealed_stopped"), last
        return None

    def reconcile(self):
        try:
            return self.journal.reconcile_bound(self._observe)
        except (KeyError, OSError, ValueError, subprocess.SubprocessError):
            return False
