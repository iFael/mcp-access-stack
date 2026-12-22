#!/usr/bin/python3
"""Unprivileged transport for the sole VM2 browser launch socket. No command execution."""
import http.client
import json
import os
import re
import socket
import ssl
import stat
import struct
import time
from pathlib import Path
from urllib.parse import urlsplit

RELAY_PATH = "/internal/vm2-launch/v1/relay"
SOCKET_PATH = "/run/mcp-vm2-launch-broker.sock"
MAX_FRAME = 8192
NETWORK_SECONDS = 5
HOST_OBSERVE_SECONDS = 20
HOST_LAUNCH_SECONDS = 30
IDLE_SECONDS = 5
MIN_BACKOFF_SECONDS = 5
MAX_BACKOFF_SECONDS = 60
UUID_V4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
LOWER_HEX_64 = re.compile(r"[0-9a-f]{64}")
LOWER_HEX_128 = re.compile(r"[0-9a-f]{128}")
HOSTNAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")


def fields(value, names):
    return type(value) is dict and value.keys() == set(names)


def unique(pairs):
    document = {}
    for key, value in pairs:
        if key in document:
            raise ValueError("duplicate member")
        document[key] = value
    return document


def no_constant(_):
    raise ValueError("invalid constant")


def parse(data):
    if not 0 < len(data) <= MAX_FRAME:
        raise ValueError("invalid frame length")
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique, parse_constant=no_constant)


def encode(value):
    result = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if not 0 < len(result) <= MAX_FRAME:
        raise ValueError("invalid frame length")
    return result


def credential(directory, name, limit):
    f = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        info = os.fstat(f)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o022 or not 0 < info.st_size <= limit:
            raise ValueError("invalid credential metadata")
        raw = os.read(f, limit + 1)
        if len(raw) != info.st_size:
            raise ValueError("invalid credential size")
        result = raw.decode("ascii")
        return result[:-1] if result.endswith("\n") else result
    finally:
        os.close(f)


def config():
    directory = Path(os.environ["CREDENTIALS_DIRECTORY"])
    origin = credential(directory, "edge-origin", 257)
    token = credential(directory, "relay-token", 65)
    parsed = urlsplit(origin)
    if (not HOSTNAME.fullmatch(parsed.hostname or "") or origin != "https://" + parsed.hostname
            or not LOWER_HEX_64.fullmatch(token)):
        raise ValueError("invalid relay configuration")
    return parsed.hostname, token


def epoch_ms():
    return time.time_ns() // 1_000_000


def accepted_job(value):
    if (not fields(value, ("version", "requestId", "issuedAtMs", "expiresAtMs", "kind", "payload"))
            or type(value["version"]) is not int or value["version"] != 1
            or type(value["requestId"]) is not str or not UUID_V4.fullmatch(value["requestId"])):
        return False
    issued, expiry, now = value["issuedAtMs"], value["expiresAtMs"], epoch_ms()
    if (type(issued) is not int or type(expiry) is not int or not 0 < issued < expiry
            or not 0 < expiry - issued <= 60000 or issued > now + 2000 or expiry <= now):
        return False
    payload = value["payload"]
    if value["kind"] == "observe-off":
        if not fields(payload, ("status",)) or not fields(payload["status"], ("operationId", "intentSha256", "connectionGeneration")):
            return False
        prior = payload["status"]
        generation = prior["connectionGeneration"]
        return type(generation) is int and (generation == 0 and prior["operationId"] is None
            and prior["intentSha256"] is None or 0 < generation <= (2**53 - 1)
            and type(prior["operationId"]) is str and type(prior["intentSha256"]) is str
            and LOWER_HEX_64.fullmatch(prior["intentSha256"]))
    if value["kind"] == "launch":
        return (fields(payload, ("intent", "signature")) and type(payload["intent"]) is dict
            and payload["intent"].get("expiresAtMs") == expiry and type(payload["signature"]) is str
            and bool(LOWER_HEX_128.fullmatch(payload["signature"])))
    return False


def post(host, token, tls, body, expect_body):
    encoded = encode(body)
    conn = http.client.HTTPSConnection(host, port=443, timeout=NETWORK_SECONDS, context=tls)
    try:
        conn.request("POST", RELAY_PATH, body=encoded, headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Cache-Control": "no-store",
        })
        reply = conn.getresponse()
        if reply.status == 204:
            return None
        if not expect_body or reply.status != 200 or reply.getheader("Content-Type") != "application/json":
            raise OSError("relay refused")
        # Require an identity-encoded bounded frame, with no redirects/proxies.
        if reply.getheader("Content-Encoding", "identity") != "identity":
            raise ValueError("invalid content encoding")
        return parse(reply.read(MAX_FRAME + 1))
    finally:
        conn.close()


def send_to_host(job):
    # Root's reply is trusted only on the fixed, kernel-credential-checked socket.
    # Once sending begins, any transport error is an unknown effect, not retryable.
    expires_at_ms = job["expiresAtMs"]
    local_cap = HOST_OBSERVE_SECONDS if job["kind"] == "observe-off" else HOST_LAUNCH_SECONDS
    deadline = time.monotonic() + min(local_cap, (expires_at_ms - epoch_ms()) / 1000)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("expired")
        client.settimeout(remaining)
        client.connect(SOCKET_PATH)
        pid, uid, _gid = struct.unpack("=iii", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("=iii")))
        if pid <= 0 or uid != 0:
            raise PermissionError("wrong peer")
        remaining = deadline - time.monotonic()
        if remaining <= 0 or epoch_ms() >= expires_at_ms:
            raise TimeoutError("expired")
        client.settimeout(remaining)
        client.sendall(encode(job["payload"]) + b"\n")
        client.shutdown(socket.SHUT_WR)
        result = bytearray()
        while len(result) <= MAX_FRAME:
            budget = deadline - time.monotonic()
            if budget <= 0:
                raise TimeoutError("host response expired")
            client.settimeout(budget)
            chunk = client.recv(MAX_FRAME + 1 - len(result))
            if not chunk:
                break
            result.extend(chunk)
        if epoch_ms() >= expires_at_ms or not result.endswith(b"\n") or result.count(b"\n") != 1:
            raise ValueError("invalid host response frame")
        return parse(result[:-1])


def run():
    if os.geteuid() == 0:
        raise SystemExit("vm2-launch-relay: refusing root")
    try:
        edge_host, token = config()
    except (OSError, KeyError, ValueError):
        raise SystemExit("vm2-launch-relay: configuration unavailable") from None
    tls = ssl.create_default_context()
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    backoff = MIN_BACKOFF_SECONDS
    while True:
        try:
            job = post(edge_host, token, tls, {"version": 1, "kind": "poll"}, True)
            backoff = MIN_BACKOFF_SECONDS
            if job is None:
                time.sleep(IDLE_SECONDS)
                continue
            if not accepted_job(job):
                raise ValueError("invalid relay job")
            try:
                outcome = send_to_host(job)
            except (OSError, ValueError, TypeError):
                outcome = {"status": "reconciliation-required"}
            # Poll claimed this request durably. No repeat of the UDS request or
            # acknowledgement, even if the connection failed or the agent restarts.
            post(edge_host, token, tls, {"version": 1, "kind": "finish",
                "requestId": job["requestId"], "result": outcome}, False)
        except (OSError, http.client.HTTPException, ValueError, TypeError):
            time.sleep(backoff)
            backoff = min(MAX_BACKOFF_SECONDS, backoff * 2)


if __name__ == "__main__":
    run()
