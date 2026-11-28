#!/usr/bin/python3
"""Host-root enrolled socket for the two fixed credential-service actions."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import struct
import subprocess
import sys

HELPER = Path("/usr/local/libexec/mcp-v3-root-credential-qualification")
HELPER_SHA = "04d5b7c6c0ddeb7adfd89a730ba1d39d0af73da070a218fde575f2b87dadff3b"
PIN = "af3a9dc4d67ed2cbd18d246c1eb1e4d22b5022a387f6546a234969a5fd440e61"
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", re.I)
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C", "LC_ALL": "C"}

def validate(request):
    if (not isinstance(request, dict) or set(request) != {"action", "operationId", "expectedUnitSha256"}
            or request["action"] not in ("install", "start")
            or request["expectedUnitSha256"] != PIN
            or not isinstance(request["operationId"], str)
            or not UUID.fullmatch(request["operationId"])):
        raise ValueError("invalid_request")
    return request

def verify_helper():
    for path in (HELPER, *HELPER.parents):
        info = path.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("untrusted_helper")
        if path == HELPER:
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 65536:
                raise ValueError("untrusted_helper")
        elif not stat.S_ISDIR(info.st_mode):
            raise ValueError("untrusted_helper")
    if hashlib.sha256(HELPER.read_bytes()).hexdigest() != HELPER_SHA:
        raise ValueError("untrusted_helper")

def run_helper(action):
    verify_helper()
    return subprocess.run([str(HELPER), action], cwd="/", env=ENV,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=35, check=True).stdout

def dispatch(request, run=run_helper):
    validate(request)
    expected = {"scope": "credential-qualification",
                "status": "installed" if request["action"] == "install" else "active"}
    raw = run(request["action"])
    if len(raw) > 512 or json.loads(raw) != expected:
        raise ValueError("invalid_receipt")
    return {**expected, "operationId": request["operationId"]}

def peer_uid(fd):
    with socket.fromfd(fd, socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        return struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[1]

def main():
    try:
        if os.geteuid() != 0 or sys.argv[1:] or peer_uid(sys.stdin.fileno()) != pwd.getpwnam("mcp-access-stack").pw_uid:
            raise ValueError("unauthorized_peer")
        raw = sys.stdin.buffer.read(4097)
        if len(raw) > 4096:
            raise ValueError("request_too_large")
        print(json.dumps(dispatch(json.loads(raw)), separators=(",", ":")))
        return 0
    except Exception:
        # A helper failure may have changed host state. No secrets or raw errors.
        print('{"status":"outcome_unknown"}')
        return 1

if __name__ == "__main__":
    sys.exit(main())
