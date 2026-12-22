#!/usr/bin/python3
"""One fixed GitHub App token issuer. No deployment approval API."""
import base64, datetime, json, os, pwd, socket, struct, subprocess, sys, time, urllib.request, urllib.error
APP=6316999
INSTALLATION=195378620
REPO=1379020190
API="https://api.github.com"
REPORT_USER="mcp-vm2-report-authority"
def require(ok):
    if not ok: raise ValueError("precondition")
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): raise ValueError("redirect")
def request(path, bearer, method="GET", body=None):
    require(path in (f"/app/installations/{INSTALLATION}/access_tokens", "/installation/repositories?per_page=2"))
    headers={"Accept":"application/vnd.github+json","Authorization":"Bearer "+bearer,
             "X-GitHub-Api-Version":"2026-03-10","User-Agent":"mcp-vm2-report-token"}
    data=None
    if body is not None:
        data=json.dumps(body,separators=(",",":")).encode(); headers["Content-Type"]="application/json"
    opener=urllib.request.build_opener(NoRedirect())
    with opener.open(urllib.request.Request(API+path,data=data,method=method,headers=headers),timeout=10) as r:
        require(r.status==(201 if method=="POST" else 200))
        raw=r.read(262145); require(len(raw)<=262144)
        return json.loads(raw)
def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=")
def jwt():
    p=os.path.join(os.environ["CREDENTIALS_DIRECTORY"],"app-key")
    require(os.path.isfile(p) and 0<os.path.getsize(p)<=8192)
    now=int(time.time())
    msg=b64(b'{"alg":"RS256","typ":"JWT"}')+b"."+b64(json.dumps({"iat":now-60,"exp":now+480,"iss":str(APP)},separators=(",",":")).encode())
    out=subprocess.run(["/usr/bin/openssl","dgst","-sha256","-sign",p],input=msg,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5,check=True)
    require(128<=len(out.stdout)<=1024)
    return (msg+b"."+b64(out.stdout)).decode("ascii")
def mint():
    value=request(f"/app/installations/{INSTALLATION}/access_tokens",jwt(),"POST",{"repository_ids":[REPO],"permissions":{"actions":"read","metadata":"read"}})
    require(value.get("permissions")=={"actions":"read","metadata":"read"})
    token=value.get("token"); require(isinstance(token,str) and 20<=len(token)<=4096 and token.isascii() and token.isprintable() and not any(c.isspace() for c in token))
    expiry=datetime.datetime.fromisoformat(value["expires_at"].replace("Z","+00:00"))
    remaining=(expiry-datetime.datetime.now(datetime.timezone.utc)).total_seconds()
    require(30<remaining<=3700)
    scope=request("/installation/repositories?per_page=2",token)
    require(scope.get("total_count")==1 and len(scope.get("repositories",[]))==1 and scope["repositories"][0].get("id")==REPO)
    return token,expiry.isoformat()
def main():
    sock=socket.fromfd(0,socket.AF_UNIX,socket.SOCK_STREAM)
    try:
        pid,uid,gid=struct.unpack("3i",sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize("3i")))
        require(uid==pwd.getpwnam(REPORT_USER).pw_uid and uid>0)
        token,expiry=mint()
        sock.sendall(json.dumps({"token":token,"expires_at":expiry,"permissions":{"actions":"read","metadata":"read"},"repository_id":REPO},separators=(",",":")).encode()+b"\n")
    finally: sock.close()
if __name__=="__main__":
    try: main()
    except Exception: sys.stderr.write("VM2_REPORT_TOKEN_DENIED\n"); sys.exit(1)
