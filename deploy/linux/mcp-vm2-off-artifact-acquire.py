#!/usr/bin/python3
"""Fixed signed VM2 OFF artifact pull-only helper. No install, shell, token or URL log."""
import contextlib, hashlib, http.client, importlib.util, ipaddress, json, os, pathlib, pwd, re, socket, ssl, stat, struct, sys, tempfile, time, urllib.parse, zipfile, fcntl

ROOT=pathlib.Path("/opt/mcp-vm2-browser-only")
CONF=pathlib.Path("/etc/mcp-vm2")
STATE=pathlib.Path("/var/lib/mcp-vm2-launch-broker")
BROKER=ROOT/"bootstrap/mcp-vm2-launch-broker.py"
SELF=ROOT/"bootstrap/mcp-vm2-off-artifact-acquire.py"
UNIT=pathlib.Path("/etc/systemd/system/mcp-vm2-off-artifact-acquire@.service")
SCOPE=CONF/"off-artifact-acquisition.v1.json"
OPERATIONS=STATE/"off-acquisition-operations"
DOMAIN=b"mcp-vm2-off-acquire/v1\n"
KEYS=("version","kind","operationId","policyRevision","priorIntent","priorIntentSha256","priorGeneration",
      "artifact","catalogContractRevision","zipLength","zipSha256","urlSha256","issuedAtMs","expiresAtMs")
HEX=re.compile(r"[a-f0-9]{64}")
UUID=re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
ARTIFACT=("repositoryId","sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256","runId","runAttempt","artifactId")
MAX_ARCHIVE=128*1024*1024
MAX_ZIP=MAX_ARCHIVE+1024*1024
CHUNK=64*1024

class Refused(Exception):pass
def need(x):
    if not x:raise Refused()
def exact(x,keys):return type(x) is dict and set(x)==set(keys)
def match(x,rx):return type(x) is str and re.fullmatch(rx,x) is not None
def integer(x,min=1):return type(x) is int and min<=x<=2**53-1
def digest(x):return hashlib.sha256(x).hexdigest()
def compact(x):return json.dumps(x,separators=(",",":"),ensure_ascii=True,allow_nan=False).encode("ascii")
def safe_url(raw):
    # Location itself is a one-minute artifact-only bearer. Never emit it.
    need(type(raw) is str and 1<=len(raw)<=4096 and raw.isascii() and all(33<=ord(c)<=126 for c in raw))
    u=urllib.parse.urlsplit(raw);host=u.hostname or ""
    need(u.scheme=="https" and u.username is None and u.password is None and u.port in (None,443) and
         not u.fragment and u.path.startswith("/") and bool(u.query) and
         host==host.lower() and match(host,r"[a-z0-9.-]+") and
         any(host.endswith(suffix) and len(host)>len(suffix) for suffix in
             (".blob.core.windows.net",".actions.githubusercontent.com",".githubusercontent.com")) and
         not host.startswith(".") and ".." not in host)
    return host,u.path+"?"+u.query

BLOCK_V4=tuple(ipaddress.ip_network(x) for x in ("0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16",
    "172.16.0.0/12","192.0.0.0/24","192.0.2.0/24","192.88.99.0/24","192.168.0.0/16","198.18.0.0/15",
    "198.51.100.0/24","203.0.113.0/24","224.0.0.0/4","240.0.0.0/4","168.63.129.16/32"))
GLOBAL_V6=ipaddress.ip_network("2000::/3")
BLOCK_V6=tuple(ipaddress.ip_network(x) for x in ("2001::/23","2001:db8::/32","2002::/16","3fff::/20"))
def public_unicast(value):
    try:
        if "%" in value:return False
        a=ipaddress.ip_address(value)
        return (a.version==4 and all(a not in net for net in BLOCK_V4)) or (a.version==6 and a in GLOBAL_V6 and all(a not in net for net in BLOCK_V6))
    except (ValueError,TypeError):return False

class FixedHttps(http.client.HTTPSConnection):
    def __init__(self,host,address,timeout):
        super().__init__(host,port=443,timeout=timeout,context=ssl.create_default_context())
        self.address=address
    def connect(self):
        # Resolve once, accept only public IPs, connect pinned address with
        # authentic original DNS TLS SNI. No proxy, no redirect, no re-resolution.
        raw=socket.create_connection((self.address,443),self.timeout)
        try:
            peer=raw.getpeername()[0]
            need(public_unicast(peer) and ipaddress.ip_address(peer)==ipaddress.ip_address(self.address))
            self.sock=self._context.wrap_socket(raw,server_hostname=self.host)
        except BaseException:raw.close();raise

def pull_zip(raw,path,expected_size,expected_sha,deadline,now):
    host,target=safe_url(raw)
    need(integer(expected_size) and expected_size<=MAX_ZIP and match(expected_sha,HEX) and now()<deadline)
    addresses=sorted({item[4][0] for item in socket.getaddrinfo(host+".",443,type=socket.SOCK_STREAM)})
    need(addresses and all(public_unicast(a) for a in addresses) and now()<deadline)
    conn=FixedHttps(host,addresses[0],max(.1,min(10,(deadline-now())/1000)))
    total=0;h=hashlib.sha256()
    try:
        conn.request("GET",target,headers={"Accept":"application/zip","User-Agent":"mcp-vm2-off-artifact-pull"})
        response=conn.getresponse()
        need(response.status==200 and response.headers.get("Location") is None and
             response.headers.get("Content-Encoding") in (None,"identity"))
        length=response.headers.get("Content-Length")
        need(length is None or length==str(expected_size))
        with path.open("xb") as f:
            os.fchmod(f.fileno(),0o400)
            while True:
                need(now()<deadline)
                block=response.read(min(CHUNK,expected_size-total+1))
                if not block:break
                total+=len(block);need(total<=expected_size)
                h.update(block);f.write(block)
            need(total==expected_size and h.hexdigest()==expected_sha and now()<deadline)
            f.flush();os.fsync(f.fileno())
    finally:conn.close()

def extract_verified_members(zip_path,stage,artifact):
    source=artifact["sourceCommit"]
    manifest="mcp-vm2-browser-only-off.manifest.json"
    bundle="mcp-vm2-browser-only-off.manifest.bundle.json"
    archive="mcp-vm2-browser-only-off-"+source+".tar.gz"
    expected={manifest:(4096,artifact["manifestSha256"],None),bundle:(256*1024,artifact["bundleSha256"],None),
              archive:(MAX_ARCHIVE,artifact["archiveSha256"],artifact["archiveLength"])}
    with zipfile.ZipFile(zip_path) as z:
        infos=z.infolist();need(len(infos)==3 and set(i.filename for i in infos)==set(expected))
        for info in infos:
            cap,sha,length=expected[info.filename]
            mode=(info.external_attr>>16)&0o170000
            need(not info.is_dir() and mode in (0,stat.S_IFREG) and not info.flag_bits&1 and
                 info.compress_type in (zipfile.ZIP_STORED,zipfile.ZIP_DEFLATED) and 0<info.file_size<=cap and
                 (length is None or info.file_size==length))
            h=hashlib.sha256();n=0
            with z.open(info) as inp,(stage/info.filename).open("xb") as out:
                os.fchmod(out.fileno(),0o400)
                while block:=inp.read(CHUNK):
                    n+=len(block);need(n<=cap and n<=info.file_size);h.update(block);out.write(block)
                need(n==info.file_size and h.hexdigest()==sha)
                out.flush();os.fsync(out.fileno())
    return archive

def plan_bytes(b,p):
    need(exact(p,KEYS) and type(p["version"]) is int and p["version"]==1 and p["kind"]=="acquire-off-artifact" and
         match(p["operationId"],UUID) and integer(p["policyRevision"]) and integer(p["priorGeneration"]) and
         all(match(p[k],HEX) for k in ("priorIntentSha256","catalogContractRevision","zipSha256","urlSha256")) and integer(p["zipLength"]) and
         p["zipLength"]<=MAX_ZIP and integer(p["issuedAtMs"]) and integer(p["expiresAtMs"]) and
         0<p["expiresAtMs"]-p["issuedAtMs"]<=60_000)
    old=p["priorIntent"];old_body=b.intent_bytes(old)
    need(old["version"]==2 and digest(old_body)==p["priorIntentSha256"] and old["operationId"]!=p["operationId"] and
         old["policyRevision"]==p["policyRevision"] and old["priorGeneration"]+1==p["priorGeneration"] and p["issuedAtMs"]>=old["expiresAtMs"])
    a=p["artifact"]
    need(exact(a,ARTIFACT) and a["repositoryId"]=="1379020190" and match(a["sourceCommit"],r"[a-f0-9]{40}") and
         a["sourceCommit"]!=old["binding"]["sourceCommit"] and all(match(a[k],HEX) for k in ("archiveSha256","manifestSha256","bundleSha256")) and
         a["archiveSha256"]!=old["binding"]["archiveSha256"] and integer(a["archiveLength"]) and a["archiveLength"]<=MAX_ARCHIVE and
         match(a["runId"],r"[1-9][0-9]{0,19}") and match(a["artifactId"],r"[1-9][0-9]{0,19}") and
         type(a["runAttempt"]) is int and a["runAttempt"]==1)
    canonical={k:p[k] for k in KEYS};canonical["priorIntent"]=b.parse(old_body[len(b.BOOT_DOMAIN):])
    canonical["artifact"]={k:a[k] for k in ARTIFACT}
    return DOMAIN+compact(canonical)

def load_broker():
    # Fixed root-owned source, not a caller-selected Python file. Initial
    # administrative scope independently pins its exact SHA and this helper/unit.
    spec=importlib.util.spec_from_file_location("mcp_vm2_acquire_broker",BROKER)
    need(spec and spec.loader)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
def verify_scope(b):
    v=b.parse(b.read(SCOPE,4096,0o600))
    need(exact(v,("schemaVersion","enabled","maintenanceEnabled","helperSha256","brokerSha256","unitSha256")) and
         type(v["schemaVersion"]) is int and v["schemaVersion"]==1 and v["enabled"] is True and v["maintenanceEnabled"] is True and
         all(match(v[k],HEX) for k in ("helperSha256","brokerSha256","unitSha256")) and
         digest(b.read(SELF,512*1024))==v["helperSha256"] and digest(b.read(BROKER,512*1024))==v["brokerSha256"] and
         digest(b.read(UNIT,16*1024))==v["unitSha256"])
    return v
def flush(path):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:os.fsync(fd)
    finally:os.close(fd)
def record(path,row):
    data=compact(row)+b"\n";need(path.parent==OPERATIONS and len(data)<=4096)
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    with os.fdopen(fd,"wb") as f:
        f.write(data);f.flush();os.fsync(f.fileno())
    flush(OPERATIONS)
def replace_root_file(path,data,mode):
    fd,tmp=tempfile.mkstemp(prefix=".vm2-maintenance-",dir=path.parent)
    try:
        with os.fdopen(fd,"wb") as out:
            os.fchmod(out.fileno(),mode);out.write(data);out.flush();os.fsync(out.fileno())
        os.replace(tmp,path);flush(path.parent)
    finally:
        pathlib.Path(tmp).unlink(missing_ok=True)

def maintenance_close(b,policy,old,artifact,scope,uid,op,plan_sha,prior_pin,now,deadline):
    # Called only after actual independent artifact verification, under both
    # exclusive locks. Fence old boot before the first operational mutation.
    active=OPERATIONS/"maintenance.active.json";pin=CONF/"off-artifact-verifier/policy.v1.json"
    need(verify_scope(b)==scope and b.load_policy(uid)==policy and now()<deadline)
    if os.path.lexists(active):
        previous=b.parse(b.read(active,4096,0o600))
        need(b.acquisition_maintenance_allows_boot(old,previous))
    masked=b.UNIT_FILE.is_symlink()
    if masked:
        b.prove_masked_off_preinstall(old)
    else:
        b.validate_host(policy,pwd.getpwnam(b.ACCOUNT),now())
        unit=b.read(b.UNIT_FILE,65536)
        need(digest(unit)==old["unitSha256"])
        fd=os.open(OPERATIONS/(op+".unit.before"),os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o400)
        with os.fdopen(fd,"wb") as f:
            f.write(unit);f.flush();os.fsync(f.fileno())
        flush(OPERATIONS)
    need(b.read(pin,4096)==prior_pin and now()<deadline)
    marker={"version":1,"operationId":op,"planSha256":plan_sha,"sourceCommit":artifact["sourceCommit"],
            "archiveSha256":artifact["archiveSha256"]}
    record(OPERATIONS/(op+".maintenance.json"),marker)
    replace_root_file(active,compact(marker)+b"\n",0o600)
    if not masked:
        # The fixed target already has a root-owned file. Never force-mask an
        # arbitrary service; exact bytes and OFF state are rechecked above.
        b.systemd_off()
        need(b.read(b.UNIT_FILE,65536)==unit)
        temporary=b.UNIT_FILE.parent/(".vm2-mask-"+op)
        os.symlink("/dev/null",temporary)
        try:
            os.replace(temporary,b.UNIT_FILE);flush(b.UNIT_FILE.parent)
        finally:
            temporary.unlink(missing_ok=True)
        b.command([str(b.SYSTEMCTL),"--system","daemon-reload"],5)
    b.prove_masked_off_preinstall(old)
    need(b.read(pin,4096)==prior_pin and now()<deadline)
    mode=stat.S_IMODE(pin.lstat().st_mode)
    need(pin.lstat().st_gid==0 and mode in (0o400,0o444,0o600,0o644))
    expected={"repositoryId":artifact["repositoryId"],"sourceCommit":artifact["sourceCommit"]}
    replace_root_file(pin,compact(expected)+b"\n",mode)
    need(b.parse(b.read(pin,4096))==expected)
    b.prove_masked_off_preinstall(old)

def acquire(b,req,uid,now):
    need(exact(req,("plan","signature","downloadUrl")))
    p=req["plan"];body=plan_bytes(b,p);a=p["artifact"]
    need(compact(p)==body[len(DOMAIN):] and match(req["signature"],r"[a-f0-9]{128}") and
         p["issuedAtMs"]<=now()<p["expiresAtMs"])
    url=req["downloadUrl"];safe_url(url);need(digest(url.encode("ascii"))==p["urlSha256"])
    scope=verify_scope(b);policy=b.load_policy(uid)
    key=b.read(CONF/"launch-issuer.spki.der",44,0o644)
    need(digest(key)==policy["issuerSpkiSha256"]);b.verify_signature(key,body,req["signature"])
    runtime=pwd.getpwnam(b.ACCOUNT)
    with b.locked(STATE/"operation.lock",fcntl.LOCK_EX,0o600):
        state=b.validate_state(b.parse(b.read(STATE/"slot.json",2*1024*1024,0o600)))
        old=p["priorIntent"]["binding"]
        need(policy["schemaVersion"]==2 and policy["enabled"] is True and policy["binding"]==old and policy["policyRevision"]==p["policyRevision"] and
             not os.path.lexists(STATE/"off-install-operations/active.json"))
        # Exact previously terminal launch; the planned package is not current.
        q={"nonce":p["operationId"],"priorIntent":p["priorIntent"],"priorIntentSha256":p["priorIntentSha256"],"priorGeneration":p["priorGeneration"]}
        future={**old,"sourceCommit":a["sourceCommit"],"archiveSha256":a["archiveSha256"]}
        b.transition_prior(q,{**policy,"binding":future},state)
        with b.locked(ROOT/"maintenance.lock",fcntl.LOCK_EX,0o440,runtime.pw_gid):
            if b.UNIT_FILE.is_symlink():b.prove_masked_off_preinstall(old)
            else:b.validate_host(policy,runtime,now())
            prior_pin=b.read(CONF/"off-artifact-verifier/policy.v1.json",4096)
            need(b.parse(prior_pin)=={"repositoryId":a["repositoryId"],"sourceCommit":old["sourceCommit"]})
            host=b.parse(b.read(CONF/"off-install-policy.v1.json",4096))
            verifier=ROOT/"bootstrap/browser-only-vm2-off-artifact.mjs"
            slot=b.parse(b.read(CONF/"snap-browser.json",4096))
            need(exact(host,("schemaVersion","enabled","machineId","uid","gid","nodeSha256","verifierSha256")) and host["schemaVersion"]==1 and
                 host.get("enabled") is False and host.get("machineId")==policy["machineId"] and host.get("uid")==runtime.pw_uid and host.get("gid")==runtime.pw_gid and
                 slot.get("uid")==runtime.pw_uid and slot.get("slotId")=="auxiliary" and slot.get("ownerScope")==old["ownerUserId"] and
                 digest(b.read(b.NODE,192*1024*1024))==host.get("nodeSha256") and digest(b.read(verifier,512*1024))==host.get("verifierSha256"))
            b.trusted_dir(OPERATIONS);st=OPERATIONS.lstat();need(st.st_gid==0 and stat.S_IMODE(st.st_mode)==0o700)
            quarantine=ROOT/"quarantine";b.trusted_dir(quarantine);need(stat.S_IMODE(quarantine.lstat().st_mode)==0o700)
            name="candidate-"+a["sourceCommit"]+"-"+a["archiveSha256"][:16]
            destination=quarantine/name
            need(not os.path.lexists(destination) and now()<p["expiresAtMs"])
            plan_sha=digest(body);op=p["operationId"]
            record(OPERATIONS/(op+".json"),{"version":1,"state":"claimed-no-repeat","operationId":op,"planSha256":plan_sha,"artifactId":a["artifactId"],"zipSha256":p["zipSha256"]})
            # Only exact archive members ever written, no arbitrary upload/path.
            with tempfile.TemporaryDirectory(prefix="acquire-",dir=quarantine) as tmp:
                temp=pathlib.Path(tmp);z=temp/"candidate.zip";stage=temp/"files";stage.mkdir(mode=0o700)
                pull_zip(url,z,p["zipLength"],p["zipSha256"],p["expiresAtMs"],now)
                archive=extract_verified_members(z,stage,a)
                need(now()<p["expiresAtMs"])
                proof=b.parse(b.command([str(b.NODE),str(verifier),"verify-next",str(stage),old["sourceCommit"],a["sourceCommit"]],max(1,min(30,(p["expiresAtMs"]-now())//1000))))
                need(proof.get("status")=="verified-off-artifact-only" and proof.get("sourceCommit")==a["sourceCommit"] and
                     proof.get("archiveLength")==a["archiveLength"] and proof.get("archiveSha256")==a["archiveSha256"] and
                     proof.get("archiveName")==archive and now()<p["expiresAtMs"])
                maintenance_close(b,policy,old,a,scope,uid,op,plan_sha,prior_pin,now,p["expiresAtMs"])
                need(verify_scope(b)==scope and b.load_policy(uid)==policy and not os.path.lexists(destination) and now()<p["expiresAtMs"])
                flush(stage);os.rename(stage,destination);flush(quarantine)
            result={"version":1,"status":"candidate-verified-off","operationId":op,"planSha256":plan_sha,"artifact":a,"catalogContractRevision":p["catalogContractRevision"],"candidate":name}
            record(OPERATIONS/(op+".result.json"),result)
            return result

def main():
    need(sys.platform=="linux" and sys.flags.isolated and len(sys.argv)==1 and os.geteuid()==os.getegid()==0 and pathlib.Path(__file__)==SELF)
    # Load protected pinned broker code only from root-owned fixed bootstrap.
    for p in (BROKER,SELF,SCOPE,UNIT):
        st=p.lstat();need(stat.S_ISREG(st.st_mode) and st.st_uid==0 and st.st_nlink==1 and not st.st_mode&0o022)
        for parent in p.parents:
            s=parent.lstat();need(stat.S_ISDIR(s.st_mode) and s.st_uid==0 and not s.st_mode&0o022)
    # Verify root-pinned bootstrap digest before executing any imported code.
    def unique(pairs):
        row=dict(pairs);need(len(row)==len(pairs));return row
    with os.fdopen(os.open(SCOPE,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC),"rb") as f:
        st=os.fstat(f.fileno());need(st.st_uid==st.st_gid==0 and stat.S_IMODE(st.st_mode)==0o600 and 0<st.st_size<=4096)
        configured=json.loads(f.read(4097),object_pairs_hook=unique)
    need(exact(configured,("schemaVersion","enabled","maintenanceEnabled","helperSha256","brokerSha256","unitSha256")) and configured["schemaVersion"]==1 and configured["enabled"] is True and configured["maintenanceEnabled"] is True)
    with os.fdopen(os.open(BROKER,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC),"rb") as f:
        st=os.fstat(f.fileno());need(st.st_uid==0 and st.st_nlink==1 and 0<st.st_size<=512*1024)
        need(digest(f.read(512*1024+1))==configured["brokerSha256"])
    b=load_broker();need(verify_scope(b)==configured)
    with socket.socket(fileno=0) as conn:
        need(conn.family==socket.AF_UNIX and conn.type==socket.SOCK_STREAM)
        _,uid,_=struct.unpack("3i",conn.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize("3i")))
        authority=pwd.getpwnam(b.AUTHORITY)
        need(uid==authority.pw_uid and uid>0 and authority.pw_shell in ("/usr/sbin/nologin","/sbin/nologin"))
        conn.settimeout(2)
        with conn.makefile("rb") as f:
            data=f.readline(8193);need(0<len(data)<=8192 and data.endswith(b"\n") and not f.read(1))
        try:
            req=b.parse(data);need(compact(req)+b"\n"==data)
            result=acquire(b,req,uid,lambda:time.time_ns()//1_000_000)
        except BaseException:
            # No raw error, URL, plan, token, path or network detail output.
            with contextlib.suppress(OSError):conn.sendall(b'{"status":"reconciliation-required"}\n')
            return 2
        conn.sendall(compact(result)+b"\n");return 0
if __name__=="__main__":
    try:sys.exit(main())
    except BaseException:sys.exit(2)
