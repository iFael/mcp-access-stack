"""Authenticated read-only checks for the independent VM1 parent.

Only trusted in-process capabilities may supply the existing local read
authority and a fresh Update Center list_runs call. No file, environment,
command, public route, endpoint argument, retry or alternate transport.
"""
from base64 import urlsafe_b64encode
import json
import os
from pathlib import Path
import socket
import stat
import time
from uuid import uuid4

from maintenance_with_sealed_slot import DIGEST, UUID, matches
from sealed_pid1 import INVOCATION
from vm1_authority import compact, digest, require
from vm1_ledger import latest_public
import vm1_reader_probe as probe

WAIT = 10.0
MAX_BYTES = 256 * 1024


def valid_service(row):
    return (type(row) is tuple and len(row) == 2 and type(row[0]) is str
            and row[0].isascii() and row[0].isdecimal() and 1 < int(row[0]) < 2**31
            and row[0] == str(int(row[0])) and matches(INVOCATION, row[1]) and row[1] != "0"*32)


def cursor(created, run):
    return urlsafe_b64encode(compact(dict(createdAt=created, runId=run))).rstrip(b"=").decode("ascii")


def validate_page(page, rows):
    require(type(page) is dict and set(page) == {"runs", "nextCursor", "hasMore"}
            and type(page["runs"]) is list and len(page["runs"]) == min(1, len(rows))
            and page["hasMore"] is (len(rows) > 1))
    if rows:
        head = rows[0]
        item = page["runs"][0]
        require(type(item) is dict and matches(UUID, head["runId"]) and head["status"] in ("succeeded", "failed")
                and type(item.get("steps")) is list and type(item.get("gates")) is list
                and all(type(item.get(k)) is type(v) and item[k] == v for k, v in head.items()))
    expected = cursor(rows[0]["createdAt"], rows[0]["runId"]) if len(rows) > 1 else None
    require(page["nextCursor"] == expected)
    raw = json.dumps(page, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    require(len(raw) <= MAX_BYTES)
    return digest(raw)


def sockets(pid):
    process = Path("/proc") / pid
    uid = process.stat().st_uid
    held = set()
    with os.scandir(process / "fd") as entries:
        for entry in entries:
            try:
                row = entry.stat()
            except FileNotFoundError:
                continue
            if stat.S_ISSOCK(row.st_mode):
                held.add(row.st_ino)
    for table in ("tcp", "tcp6"):
        with (process / "net" / table).open(encoding="ascii") as stream:
            for line in stream:
                fields = line.split()
                if fields[3] == "01" and int(fields[9]) in held:
                    require(int(fields[7]) == uid)
                    yield fields[1], fields[2], int(fields[9])


def connected(channel):
    # Only wait for kernel readiness, never replay the authenticated RPC.
    deadline = time.monotonic() + WAIT
    while True:
        ids = [inode for _, remote, inode in sockets(channel) if remote.endswith(":01BB")]
        if ids:
            require(len(ids) == 1)
            return ids[0]
        require(time.monotonic() < deadline)
        time.sleep(0.05)


def paired(api, channel):
    server = "0100007F:%04X" % probe.ENDPOINT[1]
    clients = {local for local, remote, _ in sockets(channel)
               if remote == server and local.startswith("0100007F:")}
    return any(local == server and remote in clients for local, remote, _ in sockets(api))


class Readback:
    def __init__(self, supply, list_runs):
        require(callable(supply) and callable(list_runs))
        self._supply = supply
        self._list_runs = list_runs

    def _send(self, connection, path, headers=b""):
        require(type(connection) is socket.socket and connection.family == socket.AF_INET
                and connection.getpeername() == probe.ENDPOINT
                and connection.getsockname()[0] == "127.0.0.1")
        value = self._supply()
        require(type(value) is bytes and 32 <= len(value) <= 2048 and all(33 <= b <= 126 for b in value))
        connection.sendall(b"GET " + path + b" HTTP/1.1\r\nHost: 127.0.0.1:9381\r\n"
                           b"Connection: close\r\nAuthorization: Bearer " + value + b"\r\n" + headers + b"\r\n")

    def send_health(self, connection, challenge):
        require(matches(DIGEST, challenge))
        self._send(connection, b"/internal/v1/runtime-health", b"X-MCP-Challenge: " + challenge.encode() + b"\r\n")

    def serving(self, api, channel, current):
        require(valid_service(api) and (channel is None or
                (valid_service(channel) and api[0] != channel[0] and api[1] != channel[1])))
        require(current() is True)
        rows = []

        def settled():
            reader, recent = latest_public()
            require(reader == api)
            rows.extend(recent)

        # A fresh valid cursor beyond all real entries selects the latest
        # public row without ever guessing or disclosing a real operation ID.
        marker = cursor("9999-12-31T23:59:59.999Z", str(uuid4()))

        def local(peer):
            self._send(peer, b"/internal/v1/runs?limit=1&cursor=" + marker.encode())
            return validate_page(probe.read_response(peer, MAX_BYTES), rows)

        direct = probe.exchange(api[0], current, local, before_connect=settled)
        if channel is not None:
            session = connected(channel[0])
            require(current() is True)
            start = time.monotonic()
            remote = self._list_runs(limit=1, cursor=marker)
            require(time.monotonic() - start <= WAIT and validate_page(remote, rows) == direct
                    and paired(api[0], channel[0]) and connected(channel[0]) == session)
        require(current() is True and latest_public() == (api, rows) and current() is True)
        return True
