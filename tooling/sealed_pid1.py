"""Controller-side sealed preparation. No registration or default live wiring."""
import re
import subprocess

from maintenance_with_sealed_slot import pointer_intent

UNIT="mcp-v3-oracle-sealed-preparer.service"
PROPS=("Id","LoadState","FragmentPath","DropInPaths","NeedDaemonReload","Type","RemainAfterExit",
       "ActiveState","SubState","MainPID","Job","Result","ExecMainCode","ExecMainStatus","InvocationID")
INVOCATION=re.compile(r"[0-9a-f]{32}")

def fixed_systemctl(*args):
    """Private adapter, callable only with fixed exact argv from approved wiring."""
    show=("show","--all","--no-pager","--property="+",".join(PROPS),"--",UNIT)
    if args not in (show,*((verb,"--",UNIT) for verb in ("start","stop","reset-failed"))):
        raise ValueError("unsupported operation")
    r=subprocess.run(("/usr/bin/systemctl",*args),cwd="/",env={"PATH":"/usr/bin:/bin","LANG":"C","LC_ALL":"C"},
                     stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=55,check=False)
    if len(r.stdout)>8192:
        raise ValueError("unit response bound")
    return r.returncode,r.stdout.decode("utf-8")

def parse_readback(out, transient_fixture=False):
    if not isinstance(out,str) or len(out)>8192 or not out.endswith("\n"):
        raise ValueError("unit response bound")
    p={}
    for line in out.splitlines():
        key,sep,val=line.partition("=")
        if not sep or key in p or key not in PROPS:
            raise ValueError("unit response malformed")
        p[key]=val
    if set(p)!=set(PROPS) or any(p[k]!=v for k,v in {
        "Id":UNIT,"LoadState":"loaded","FragmentPath":("/run/systemd/system/" if transient_fixture else "/etc/systemd/system/")+UNIT,"DropInPaths":"",
        "NeedDaemonReload":"no","Type":"oneshot","RemainAfterExit":"yes",
    }.items()):
        raise ValueError("unit is not the installed pinned template")
    inv=p["InvocationID"]
    if inv!="" and not INVOCATION.fullmatch(inv):
        raise ValueError("invocation is invalid")
    return p

def idle(s):
    return s["ActiveState"]=="inactive" and s["MainPID"]=="0" and s["Job"] in ("","0")

class SealedPID1:
    """All callbacks supplied by the trusted parent under the same maintenance lock.
    The parent owns input staging, pin/lease verification, and precise cleanup.
    """
    def __init__(self,system,assert_pins,stage,recheck,cleanup,*,transient_fixture=False):
        self.transient_fixture=transient_fixture is True
        self.system,self.assert_pins,self.stage,self.recheck,self.cleanup=system,assert_pins,stage,recheck,cleanup

    def qualify_sealed(self,plan,digest):
        i=pointer_intent(plan,digest)
        unknown={**i,"status":"outcome_unknown","cleanupConfirmed":False,
                 "invocationId":"","previousInvocationId":""}
        try:
            def show():
                if self.assert_pins(i) is not True:
                    raise ValueError("unit or worker pin changed")
                rc,out=self.system("show","--all","--no-pager","--property="+",".join(PROPS),"--",UNIT)
                if rc!=0:
                    raise ValueError("unit unreadable")
                return parse_readback(out,self.transient_fixture)

            def action(verb):
                return self.system(verb,"--",UNIT)[0]

            before=show()
            if not idle(before) or self.stage(i) is not True or self.recheck(i) is not True:
                return unknown
            rc=action("start")
            after=show()
            inv=after["InvocationID"]
            if (not inv or inv in ("0"*32,before["InvocationID"]) or after["MainPID"]!="0"
                    or after["Job"] not in ("","0") or after["ExecMainCode"]!="1"):
                return unknown
            if rc==0 and (after["ActiveState"],after["SubState"],after["Result"],after["ExecMainStatus"])==(
                "active","exited","success","0"):
                status="passed"
            elif rc!=0 and (after["ActiveState"],after["Result"],after["ExecMainStatus"])==(
                "failed","exit-code","47"):
                if action("reset-failed")!=0:
                    return unknown
                status="rejected"
            else:
                return unknown
            if action("stop")!=0 or not idle(show()) or self.recheck(i) is not True or self.cleanup(i) is not True:
                return unknown
            return {**i,"status":status,"cleanupConfirmed":True,"invocationId":inv,
                    "previousInvocationId":before["InvocationID"]}
        except Exception:
            # Leave ambiguous input and state for reconciliation, never a retry or installation.
            return unknown
