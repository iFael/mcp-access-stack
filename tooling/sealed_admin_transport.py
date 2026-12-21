"""One private Unix request. No listener, elevation, or live registration here."""
import json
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
