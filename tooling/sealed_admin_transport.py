"""One private Unix request. No listener, elevation, or live registration here."""
import json
from pathlib import Path
import stat
import socket
import struct

CREDENTIALS = struct.Struct("=iII")
MAX_REQUEST_BYTES = 256


def _unique_pairs(pairs):
    data = {}
    for key, value in pairs:
        if key in data:
            raise ValueError("duplicate request field")
        data[key] = value
    return data


def serve_request(peer, *, expected_uid, perform):
    """Receive one packet from a trusted listener's accepted socket."""
    if type(expected_uid) is not int or expected_uid <= 0:
        return "blocked"
    try:
        if (peer.family != socket.AF_UNIX
                or peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET):
            return "blocked"
        pid, uid, _ = CREDENTIALS.unpack(
            peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size)
        )
        if pid <= 0 or uid != expected_uid:
            return "blocked"
        peer.settimeout(1.0)
        raw, ancillary, flags, _ = peer.recvmsg(MAX_REQUEST_BYTES, 0)
        if not raw or ancillary or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
            return "blocked"
        request = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_pairs)
        if (type(request) is not dict or set(request) != {"action", "operationId", "planSha256"}
                or any(type(v) is not str for v in request.values())):
            return "blocked"
    except (ValueError, OSError, RecursionError, struct.error):
        return "blocked"
    return perform(request, peer_uid=uid)

def serve_bound_request(peer, *, path, expected_gid, expected_uid, perform):
    """Check a trusted supervisor's named Unix endpoint before reading a request."""
    if (type(expected_gid) is not int or expected_gid<=0 or type(expected_uid) is not int
            or expected_uid<=0 or not isinstance(path, Path) or not path.is_absolute()
            or ".." in path.parts):
        return "blocked"
    try:
        if peer.family!=socket.AF_UNIX or peer.getsockname()!=str(path):
            return "blocked"
        # Only root may replace the endpoint, through every ancestor.
        for parent in path.parents:
            info=parent.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or (info.st_mode&0o022)!=0:
                return "blocked"
        endpoint=path.lstat()
        if (not stat.S_ISSOCK(endpoint.st_mode) or (endpoint.st_uid,endpoint.st_gid,endpoint.st_nlink)
                !=(0,expected_gid,1) or stat.S_IMODE(endpoint.st_mode)!=0o660):
            return "blocked"
    except (OSError, ValueError):
        return "blocked"
    return serve_request(peer,expected_uid=expected_uid,perform=perform)
