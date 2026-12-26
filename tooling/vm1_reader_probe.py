"""One fixed local API proof for a newly started VM1 reader.

Only the independently trusted parent can authenticate the request. The
controller cannot provide an address, socket, sender, challenge or response.
"""
from contextlib import ExitStack
from http.client import HTTPResponse, HTTPException
import os
from pathlib import Path
import secrets
import select
import socket
import stat
import time

from maintenance_with_sealed_slot import PRIVATE_LEDGER, DIGEST, SHA, matches
from sealed_pid1 import INVOCATION
from vm1_authority import document, require
from vm1_ledger import online_files
from vm1_provision import NODE

ENDPOINT = ("127.0.0.1", 9381)
WAIT = 2.0


def holds(process, matches_file):
    with os.scandir(process / "fd") as entries:
        for entry in entries:
            try:
                if matches_file(entry.stat()):
                    return True
            except FileNotFoundError:
                continue
    return False


def owner(process):
    # All three live SQLite inodes must belong to this reader. Compare only
    # metadata, never open its descriptors, database or credentials.
    if not NODE.samefile(process / "exe"):
        return None
    try:
        rows = online_files(PRIVATE_LEDGER)
    except ValueError as error:
        if isinstance(error.__cause__, FileNotFoundError):
            return None
        raise
    if rows[0][2] != process.stat().st_uid:
        return None
    for stamp in rows:
        if not holds(process, lambda row: (row.st_dev, row.st_ino, row.st_uid, row.st_gid) == stamp):
            return None
    return rows


def tcp_owner(process, uid, remote, state):
    local = "0100007F:%04X" % ENDPOINT[1]
    with open("/proc/self/net/tcp", encoding="ascii") as table:
        for line in table:
            fields = line.split()
            if fields[1:4] == [local, remote, state]:
                require(int(fields[7]) == uid)
                inode = int(fields[9])
                return inode > 0 and holds(process, lambda row: stat.S_ISSOCK(row.st_mode) and row.st_ino == inode)
    return False


def accepted(process, peer, uid):
    # Only the kernel entry for the accepted end of this exact connection
    # counts. A LISTEN entry or a different socket held by the same UID cannot
    # authorize disclosure. Both hosts are the fixed IPv4 loopback address.
    require(peer.getpeername() == ENDPOINT and peer.getsockname()[0] == "127.0.0.1")
    remote = "0100007F:%04X" % peer.getsockname()[1]
    return tcp_owner(process, uid, remote, "01")


def read_response(peer, maximum):
    with HTTPResponse(peer) as response:
        response.begin()
        require(response.status == 200 and response.version == 11
                and response.getheader("Cache-Control") == "no-store"
                and response.getheader("Content-Type") == "application/json; charset=utf-8"
                and response.getheader("Content-Encoding") is None
                and response.getheader("Location") is None)
        length, transfer = response.getheader("Content-Length"), response.getheader("Transfer-Encoding")
        require((length is None and transfer == "chunked") or
                (transfer is None and length is not None and length.isdecimal() and 0 < int(length) <= maximum))
        raw = response.read(maximum + 1)
        require(len(raw) <= maximum and (length is None or int(length) == len(raw)))
        return document(raw)


def exchange(pid, current, request, *, before_connect=None):
    require(type(pid) is str and pid.isascii() and pid.isdecimal()
            and 1 < int(pid) < 2**31 and pid == str(int(pid)))
    require(current() is True)
    process = Path("/proc") / pid
    with ExitStack() as stack:
        handle = os.pidfd_open(int(pid))
        stack.callback(os.close, handle)
        lifetime = select.poll()
        lifetime.register(handle, select.POLLIN)

        def live():
            require(current() is True and not lifetime.poll(0))
            return owner(process)

        # Type=simple may be active before Node opens either file or
        # listener. Wait only for local observations, never retry a GET.
        deadline = time.monotonic() + WAIT
        while True:
            require(not lifetime.poll(0))
            stamp = owner(process)
            if stamp and tcp_owner(process, stamp[0][2], "00000000:0000", "0A"):
                break
            require(time.monotonic() < deadline)
            time.sleep(0.01)
        require(live() == stamp)
        if before_connect is not None:
            before_connect()
            require(live() == stamp)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as peer:
            peer.settimeout(WAIT)
            peer.connect(ENDPOINT)
            deadline = time.monotonic() + WAIT
            while not accepted(process, peer, stamp[0][2]):
                require(time.monotonic() < deadline)
                time.sleep(0.01)
            require(live() == stamp and accepted(process, peer, stamp[0][2]))
            result = request(peer)
            require(live() == stamp)
            return result


def check_response(peer, expected):
    value = read_response(peer, 2048)
    require(type(value["schema"]) is int and value == expected)


def verify(pid, invocation, source, manifest, current, send):
    """Reject stale replies and any failure. No second authenticated request."""
    try:
        require(matches(INVOCATION, invocation) and invocation != "0"*32
                and matches(SHA, source) and matches(DIGEST, manifest))

        def health(peer):
            challenge = secrets.token_hex(32)
            send(peer, challenge)
            check_response(peer, dict(sourceCommit=source, manifestSha256=manifest, invocationId=invocation,
                                      challenge=challenge, schema=5, planning="off", control="off",
                                      trustedExecution="off", workerReservation="absent"))
            return True

        return exchange(pid, current, health)
    except (OSError, HTTPException, ValueError, KeyError, IndexError, OverflowError, RecursionError):
        return False
