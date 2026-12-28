"""One private Unix request. No listener, elevation, or live registration here."""
import json
import os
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


def listener_ready(listener, path):
    """Pass credentials must already be enabled when the first packet arrives."""
    timeout = listener.gettimeout()
    return (listener.family == socket.AF_UNIX and listener.getsockname() == str(path)
            and listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET
            and listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1
            and listener.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1
            and not listener.get_inheritable() and timeout is not None and 0 < timeout <= 60)


def serve_request(peer, *, expected_uid, expected_gid, perform):
    """Receive one packet from a trusted listener's accepted socket."""
    if any(type(n) is not int or n <= 0 for n in (expected_uid, expected_gid)):
        return "blocked"
    try:
        if (peer.family != socket.AF_UNIX or peer.get_inheritable()
                or peer.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET
                or peer.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) != 1):
            return "blocked"
        connection = peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size)
        pid, uid, gid = CREDENTIALS.unpack(connection)
        if pid <= 0 or (uid, gid) != (expected_uid, expected_gid):
            return "blocked"
        peer.settimeout(1.0)
        # Connection credentials identify the opener. Require the kernel to
        # identify the very same process and account on this message too.
        raw, ancillary, flags, _ = peer.recvmsg(
            MAX_REQUEST_BYTES, socket.CMSG_SPACE(CREDENTIALS.size), socket.MSG_CMSG_CLOEXEC)
        if ancillary != [(socket.SOL_SOCKET, socket.SCM_CREDENTIALS, connection)]:
            for level, kind, data in ancillary:
                if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS):
                    for (fd,) in struct.iter_unpack("i", data):
                        os.close(fd)
            return "blocked"
        if not raw or flags not in (0, socket.MSG_CMSG_CLOEXEC):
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
    return serve_request(peer, expected_uid=expected_uid, expected_gid=expected_gid, perform=perform)
