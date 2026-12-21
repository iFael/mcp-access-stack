"""Independent readback of ordinary fixture bytes. No installation."""
import hashlib
import json
from pathlib import Path
import re
import stat
import sys
import tarfile

archive, out, commit, digest = sys.argv[1:]
root = Path(out)
if root != Path("/run/mcp-vm1-stage-ci") or root.resolve(strict=True) != root:
    raise ValueError("unexpected fixture output")
if hashlib.sha256(Path(archive).read_bytes()).hexdigest() != digest:
    raise ValueError("fixture digest")
if {p.name for p in root.iterdir()} != {"receipt.json", "candidate"}:
    raise ValueError("stage output")
receipt = root / "receipt.json"
s = receipt.lstat()
if not stat.S_ISREG(s.st_mode) or stat.S_IMODE(s.st_mode) != 0o600 or s.st_nlink != 1 or (
        s.st_uid <= 0 or s.st_gid <= 0 or not 1 <= s.st_size <= 512):
    raise ValueError("receipt identity")
candidate = root / "candidate"
c = candidate.lstat()
if not stat.S_ISDIR(c.st_mode) or (c.st_uid, c.st_gid) != (s.st_uid, s.st_gid):
    raise ValueError("candidate identity")
r = json.loads(receipt.read_bytes())
if set(r) != {"status", "sourceCommit", "artifactSha256", "stageFingerprint"} or (
        r["status"] != "staged" or r["sourceCommit"] != commit or r["artifactSha256"] != digest or
        not re.fullmatch(r"[a-f0-9]{64}", r["stageFingerprint"])):
    raise ValueError("receipt binding")
with tarfile.open(archive, mode="r:gz") as package:
    members = {m.name:m for m in package.getmembers()}
    files={}
    for p in candidate.rglob("*"):
        rel = p.relative_to(candidate).as_posix()
        d = p.lstat()
        if (d.st_uid,d.st_gid)!=(s.st_uid,s.st_gid):
            raise ValueError("wrong file owner")
        if stat.S_ISDIR(d.st_mode):
            continue
        if not stat.S_ISREG(d.st_mode) or d.st_nlink != 1 or rel not in members or not members[rel].isfile():
            raise ValueError("foreign stage data")
        if d.st_size != members[rel].size or p.read_bytes() != package.extractfile(members[rel]).read():
            raise ValueError("stage byte mismatch")
        files[rel] = True
    if set(files) != set(members):
        raise ValueError("incomplete stage")
