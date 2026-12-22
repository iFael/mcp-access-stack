#!/usr/bin/python3
"""VM2 report-only worker: read-only token and exact candidate; no signing or approval."""
import datetime,hashlib,io,json,os,pwd,socket,sys,urllib.request,urllib.error,urllib.parse,zipfile
REPO=1379020190
BASE="https://api.github.com/repos/iFael/mcp-access-stack"
SOCKET="/run/mcp-vm2-report-token.sock"
CONFIG="/etc/mcp-vm2-report-authority/target.json"
def require(ok):
    if not ok: raise ValueError("precondition")
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None
opener=urllib.request.build_opener(NoRedirect())
def read_response(response,limit):
    with response:
        data=response.read(limit+1); require(len(data)<=limit); return data
def api(path,token):
    request=urllib.request.Request(BASE+path,headers={**({"Authorization":"Bearer "+token} if token else {}),"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2026-03-10","User-Agent":"mcp-vm2-report-only"})
    response=opener.open(request,timeout=12); require(response.status==200)
    return json.loads(read_response(response,2000000))
def archive(aid,token):
    # Never forward App bearer to the download URL.
    request=urllib.request.Request(BASE+f"/actions/artifacts/{aid}/zip",headers={"Authorization":"Bearer "+token,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2026-03-10","User-Agent":"mcp-vm2-report-only"})
    try:
        response=opener.open(request,timeout=12)
    except urllib.error.HTTPError as e:
        require(e.code==302); location=e.headers.get("Location"); e.close()
    except ValueError:
        raise
    else:
        response.close(); raise ValueError("expected redirect")
    loc=urllib.parse.urlsplit(location or "")
    host=loc.hostname or ""
    require(loc.scheme=="https" and loc.username is None and loc.password is None and loc.port in (None,443) and (host.endswith(".blob.core.windows.net") or host.endswith(".actions.githubusercontent.com") or host.endswith(".githubusercontent.com")))
    return read_response(opener.open(urllib.request.Request(location,headers={"User-Agent":"mcp-vm2-report-only"}),timeout=20),16000000)
def artifact_redirect(aid,token):
    # Return a one-minute artifact-only Location to an explicitly authorized
    # in-memory handoff. Never emit, persist or forward the App bearer.
    request=urllib.request.Request(BASE+f"/actions/artifacts/{aid}/zip",headers={"Authorization":"Bearer "+token,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2026-03-10","User-Agent":"mcp-vm2-report-only"})
    try:
        response=opener.open(request,timeout=12)
    except urllib.error.HTTPError as e:
        require(e.code==302); location=e.headers.get("Location"); e.close()
    except ValueError:
        raise
    else:
        response.close(); raise ValueError("expected redirect")
    loc=urllib.parse.urlsplit(location or "")
    host=loc.hostname or ""
    require(loc.scheme=="https" and loc.username is None and loc.password is None and loc.port in (None,443) and (host.endswith(".blob.core.windows.net") or host.endswith(".actions.githubusercontent.com") or host.endswith(".githubusercontent.com")))
    require(type(location) is str and 1<=len(location)<=4096 and location.isascii() and all(33<=ord(c)<=126 for c in location) and not loc.fragment and bool(loc.query))
    return location

def verified_final_artifact_redirect(expected,token):
    """Not called by signing-only/report main. Only a separately authorized
    producer with already independently verified exact signed final artifact
    bytes can request its one-minute in-memory download capability."""
    require(type(expected) is dict and set(expected)=={"sourceCommit","runId","artifactId","zipLength","zipSha256"} and
        type(expected["sourceCommit"]) is str and len(expected["sourceCommit"])==40 and all(c in "0123456789abcdef" for c in expected["sourceCommit"]) and
        all(type(expected[k]) is str and 0<len(expected[k])<=15 and expected[k].isdigit() and expected[k][0]!="0" for k in ("runId","artifactId")) and
        type(expected["zipLength"]) is int and 0<expected["zipLength"]<=129*1024*1024 and
        type(expected["zipSha256"]) is str and len(expected["zipSha256"])==64 and all(c in "0123456789abcdef" for c in expected["zipSha256"]))
    sha=expected["sourceCommit"];run=int(expected["runId"]);aid=int(expected["artifactId"])
    r=api(f"/actions/runs/{run}",token);a=api(f"/actions/artifacts/{aid}",token);branch=api("/branches/main",None);wr=a["workflow_run"]
    require(branch["protected"] is True and branch["commit"]["sha"]==sha and r["id"]==run and r["path"]==".github/workflows/vm2-browser-only-off.yml" and
        r["head_sha"]==sha and r["head_branch"]=="main" and r["event"]=="push" and r["status"]=="completed" and r["conclusion"]=="success" and r["run_attempt"]==1 and
        r["repository"]["id"]==REPO and r["head_repository"]["id"]==REPO and a["id"]==aid and a["name"]=="mcp-vm2-browser-only-off-signed-"+sha and
        not a["expired"] and datetime.datetime.fromisoformat(a["expires_at"].replace("Z","+00:00"))>datetime.datetime.now(datetime.timezone.utc) and
        wr["repository_id"]==REPO and wr["head_repository_id"]==REPO and wr["id"]==run and wr["head_sha"]==sha and wr["head_branch"]=="main" and
        a["size_in_bytes"]==expected["zipLength"] and a["digest"]=="sha256:"+expected["zipSha256"])
    issued=int(datetime.datetime.now(datetime.timezone.utc).timestamp()*1000)
    url=artifact_redirect(aid,token)
    require(int(datetime.datetime.now(datetime.timezone.utc).timestamp()*1000)<issued+60_000)
    return {"downloadUrl":url,"urlSha256":digest(url.encode("ascii")),"issuedAtMs":issued,"expiresAtMs":issued+60_000}

def receive():
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
        s.settimeout(30); s.connect(SOCKET)
        data=b""
        while b"\n" not in data and len(data)<8192:
            chunk=s.recv(8192-len(data))
            if not chunk: break
            data+=chunk
    require(data.endswith(b"\n") and data.count(b"\n")==1)
    value=json.loads(data); require(set(value)=={"token","expires_at","permissions","repository_id"})
    require(value["permissions"]=={"actions":"read","metadata":"read"} and value["repository_id"]==REPO)
    expiry=datetime.datetime.fromisoformat(value["expires_at"])
    require((expiry-datetime.datetime.now(datetime.timezone.utc)).total_seconds()>30)
    token=value["token"]; require(isinstance(token,str) and 20<=len(token)<=4096 and token.isascii() and token.isprintable() and not any(c.isspace() for c in token))
    return token
def digest(data): return hashlib.sha256(data).hexdigest()
def verify(config,token):
    sha=config["source_commit"]; ci=config["ci_run"]; run=config["producer_run"]; aid=config["artifact_id"]
    a=api(f"/actions/artifacts/{aid}",token); c=api(f"/actions/runs/{ci}",token); r=api(f"/actions/runs/{run}",token); branch=api("/branches/main",None); inv=api(f"/actions/runs/{run}/artifacts",token); wr=a["workflow_run"]
    require(branch["protected"] is True and branch["commit"]["sha"]==sha and c["id"]==ci and r["id"]==run and c["path"]==".github/workflows/ci.yml" and r["path"]==".github/workflows/vm2-browser-only-off.yml")
    require(all(x["head_sha"]==sha and x["head_branch"]=="main" and x["event"]=="push" and x["status"]=="completed" and x["conclusion"]=="success" and x["run_attempt"]==1 and x["repository"]["id"]==REPO and x["head_repository"]["id"]==REPO for x in (c,r)))
    require(a["id"]==aid and a["name"]=="mcp-vm2-browser-only-off-unsigned-"+sha and not a["expired"] and datetime.datetime.fromisoformat(a["expires_at"].replace("Z","+00:00"))>datetime.datetime.now(datetime.timezone.utc) and wr["repository_id"]==REPO and wr["head_repository_id"]==REPO and wr["id"]==run and wr["head_sha"]==sha and inv["total_count"]==1 and inv["artifacts"][0]["id"]==aid and inv["artifacts"][0]["digest"]==a["digest"])
    jobs=api(f"/actions/runs/{run}/attempts/1/jobs",token); by={j["name"]:j["conclusion"] for j in jobs["jobs"]}
    require(jobs["total_count"]==4 and by=={"preflight":"success","bundle":"success","authorize_attestation":"skipped","attest":"skipped"})
    blob=archive(aid,token); require(len(blob)==a["size_in_bytes"] and "sha256:"+digest(blob)==a["digest"])
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        mn="mcp-vm2-browser-only-off.manifest.json"; tn="mcp-vm2-browser-only-off-"+sha+".tar.gz"
        require(sorted(z.namelist())==sorted([mn,tn]) and 0<z.getinfo(mn).file_size<=8192 and 0<z.getinfo(tn).file_size<=16000000)
        mb=z.read(mn); tar=z.read(tn); th=digest(tar)
        canonical={"schemaVersion":1,"kind":"mcp-vm2-browser-only-off","target":"auxiliary","runtime":"browser-only-node-linux-x64","activation":"off","sourceCommit":sha,"archiveName":tn,"archiveLength":len(tar),"archiveSha256":th}
        require(mb==(json.dumps(canonical,separators=(",",":"))+"\n").encode())
    return {"artifact_verified":True,"metadata_verified":True,"download_from_github":True,"artifact_id":aid,"source_commit":sha,"zip_sha256":a["digest"],"archive_sha256":th,"manifest_sha256":digest(mb),"zip_bytes":len(blob),"archive_bytes":len(tar)}
def main():
    require(socket.gethostname()=="mcp-access-stack" and os.geteuid()==pwd.getpwnam("mcp-vm2-report-authority").pw_uid and os.geteuid()>0)
    with open(CONFIG,"rb") as f: raw=f.read(4097)
    require(len(raw)<=4096); config=json.loads(raw)
    require(set(config)=={"source_commit","ci_run","producer_run","artifact_id"} and isinstance(config["source_commit"],str) and len(config["source_commit"])==40 and all(c in "0123456789abcdef" for c in config["source_commit"]) and all(type(config[k]) is int and config[k]>0 for k in ("ci_run","producer_run","artifact_id")))
    result=verify(config,receive())
    print(json.dumps({"status":"report_only","approval_sent":False,"permits_signing":False,"activation_enabled":False,**result},separators=(",",":")))
if __name__=="__main__":
    try: main()
    except Exception as e:
        print(json.dumps({"status":"report_only","artifact_verified":False,"approval_sent":False,"permits_signing":False,"activation_enabled":False,"reason":type(e).__name__},separators=(",",":"))); sys.exit(1)
