"""Controller-side sealed preparation. No registration or default live wiring."""
import re
import subprocess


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
