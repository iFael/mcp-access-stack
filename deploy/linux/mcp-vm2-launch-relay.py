#!/usr/bin/python3
"""Unprivileged transport for the sole VM2 browser launch socket. No command execution."""
import hashlib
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
ACQUIRE_SOCKET_PATH = "/run/mcp-vm2-off-artifact-acquire.sock"
MAX_FRAME = 8192
NETWORK_SECONDS = 5
HOST_OBSERVE_SECONDS = 20
HOST_RELEASE_GRANT_SECONDS = 34
HOST_INSTALL_STATUS_SECONDS = 8
HOST_ACQUIRE_SECONDS = 55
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


# These checks only decode/compare transport frames. The fixed root broker
# independently validates its policy, original intent/signature, physical OFF,
# durable receipt and migration evidence. No relay-supplied field grants authority.
MAX_SAFE_INTEGER = 2**53 - 1
LOWER_HEX_40 = re.compile(r"[0-9a-f]{40}")
RUNTIME_ID = re.compile(r"rt_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
PROFILE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
DECIMAL_ID = re.compile(r"[1-9][0-9]{0,19}")
BOOT_FIELDS = ("slotId", "slotRevision", "ownerUserId", "registrationId",
    "runtimeId", "keyFingerprint", "mcpClientId", "profileId", "sourceCommit",
    "archiveSha256", "launcherSha256", "unitSha256", "browserProfile")
NATIVE_PREFIX = ("version", "operationId", "kind", "policyRevision", "binding", "priorGeneration")
RECOVERY_PREDECESSOR_FIELDS = ("kind", "operationId", "intentSha256",
    "hostQuiescentSha256", "terminalSha256")
PLACEMENT_FIELDS = ("version", "kind", "operationId", "intentSha256", "hostQuiescentSha256",
    "terminalSha256", "binding", "issuerSpkiSha256", "artifact", "approvedMigrationSha256")
ARTIFACT_FIELDS = ("repositoryId", "sourceCommit", "archiveLength", "archiveSha256",
    "manifestSha256", "bundleSha256", "runId", "runAttempt", "artifactId")


def matched(value, pattern):
    return type(value) is str and bool(pattern.fullmatch(value))


def integer(value, minimum=1, maximum=MAX_SAFE_INTEGER):
    return type(value) is int and minimum <= value <= maximum


def tagged_uuid(value, prefix):
    return type(value) is str and value.startswith(prefix) and bool(UUID_V4.fullmatch(value[len(prefix):]))


def boot_binding(value):
    return (fields(value, BOOT_FIELDS) and value["slotId"] == "auxiliary"
        and integer(value["slotRevision"]) and tagged_uuid(value["ownerUserId"], "usr_")
        and tagged_uuid(value["registrationId"], "brg_")
        and matched(value["runtimeId"], RUNTIME_ID)
        and tagged_uuid(value["mcpClientId"], "mcp-")
        and matched(value["profileId"], PROFILE_ID) and matched(value["sourceCommit"], LOWER_HEX_40)
        and all(matched(value[k], LOWER_HEX_64) for k in
            ("keyFingerprint", "archiveSha256", "launcherSha256", "unitSha256"))
        and value["browserProfile"] == "personal-public-https-v1")


def native_intent_digest(value):
    # Interoperate byte-for-byte with the shared V2/V3 canonical dialects;
    # existing V1/V2 launch forwarding is unchanged.
    if type(value) is not dict or not integer(value.get("version"), 2, 3):
        return None
    version = value["version"]
    keys = NATIVE_PREFIX + (("priorChallengeExpiresAtMs",) if version == 2 else ("predecessor",)) + ("issuedAtMs", "expiresAtMs")
    if (not fields(value, keys) or not matched(value["operationId"], UUID_V4)
        or not integer(value["policyRevision"]) or not boot_binding(value["binding"])
        or not integer(value["priorGeneration"], 0, MAX_SAFE_INTEGER - 1)
        or not integer(value["issuedAtMs"]) or not integer(value["expiresAtMs"])
        or not 0 < value["expiresAtMs"] - value["issuedAtMs"] <= 60000):
        return None
    generation = value["priorGeneration"]
    if version == 2:
        prior_expiry = value["priorChallengeExpiresAtMs"]
        if (value["kind"] not in ("start", "relaunch") or not integer(prior_expiry, 0)
            or (value["kind"] == "start" and (generation != 0 or prior_expiry != 0))
            or (value["kind"] == "relaunch" and (generation == 0 or not 0 < prior_expiry <= value["issuedAtMs"]))):
            return None
    else:
        predecessor = value["predecessor"]
        if (value["kind"] != "recovery-relaunch" or generation == 0
            or not fields(predecessor, RECOVERY_PREDECESSOR_FIELDS)
            or predecessor["kind"] != "failed-before-peer"
            or not matched(predecessor["operationId"], UUID_V4)
            or predecessor["operationId"] == value["operationId"]
            or not all(matched(predecessor[k], LOWER_HEX_64) for k in
                ("intentSha256", "hostQuiescentSha256", "terminalSha256"))):
            return None
    canonical = {k: value[k] for k in keys}
    canonical["binding"] = {k: value["binding"][k] for k in BOOT_FIELDS}
    if version == 3:
        canonical["predecessor"] = {k: value["predecessor"][k] for k in RECOVERY_PREDECESSOR_FIELDS}
    raw = encode(canonical)
    if raw != encode(value):
        return None
    return hashlib.sha256(("mcp-vm2-launch-intent/v" + str(version) + "\n").encode("ascii") + raw).hexdigest()


def recovery_placement_approval(value):
    if (not fields(value, PLACEMENT_FIELDS) or type(value["version"]) is not int
        or value["version"] != 1 or value["kind"] != "approved-recovery-placement"
        or not matched(value["operationId"], UUID_V4) or not boot_binding(value["binding"])
        or not all(matched(value[k], LOWER_HEX_64) for k in
            ("intentSha256", "hostQuiescentSha256", "terminalSha256", "issuerSpkiSha256", "approvedMigrationSha256"))):
        return False
    a, b = value["artifact"], value["binding"]
    return (fields(a, ARTIFACT_FIELDS) and a["repositoryId"] == "1379020190"
        and a["sourceCommit"] == b["sourceCommit"] and a["archiveSha256"] == b["archiveSha256"]
        and integer(a["archiveLength"], 1, 128 * 1024 * 1024)
        and all(matched(a[k], LOWER_HEX_64) for k in ("manifestSha256", "bundleSha256"))
        and matched(a["runId"], DECIMAL_ID) and matched(a["artifactId"], DECIMAL_ID)
        and type(a["runAttempt"]) is int and a["runAttempt"] == 1)


def accepted_recovery_reply(job, result):
    if fields(result, ("status",)) and result["status"] in ("blocked", "reconciliation-required"):
        return True
    kind, payload = job["kind"], job["payload"]
    observed = result.get("observedAtMs") if type(result) is dict else None
    if (not integer(observed) or not job["issuedAtMs"] - 2000 <= observed < job["expiresAtMs"]
        or observed > epoch_ms() + 2000):
        return False
    # The authenticated job is fresh; the inner immutable receipt keeps its
    # original timestamp and commitment. Only the fixed root broker may return
    # this typed re-observation after repeating its physical readback.
    if fields(result, ("version", "kind", "observedAtMs", "receipt")):
        wrapper = {"observe-failed-quiescent": "host-failed-quiescent-readback",
                   "observe-recovery-placement": "recovery-placement-readback"}.get(kind)
        if (wrapper is None or type(result["version"]) is not int or result["version"] != 1
            or result["kind"] != wrapper or type(result["receipt"]) is not dict):
            return False
        receipt_time = result["receipt"].get("observedAtMs")
        if not integer(receipt_time) or receipt_time > observed:
            return False
        result, observed = result["receipt"], receipt_time
    if kind == "observe-failed-quiescent":
        q, i = payload["failedQuiescent"], payload["failedQuiescent"]["intent"]
        return (fields(result, ("version", "kind", "operationId", "intentSha256", "policyRevision",
            "binding", "connectionGeneration", "intentExpiresAtMs", "observedAtMs", "reason"))
            and type(result["version"]) is int and result["version"] == 1
            and result["kind"] == "host-failed-quiescent" and result["reason"] == "startup-exit-before-peer"
            and result["operationId"] == i["operationId"] and result["intentSha256"] == q["intentSha256"]
            and integer(result["policyRevision"]) and result["policyRevision"] == i["policyRevision"]
            and boot_binding(result["binding"]) and result["binding"] == i["binding"]
            and integer(result["connectionGeneration"]) and result["connectionGeneration"] == q["connectionGeneration"]
            and integer(result["intentExpiresAtMs"]) and result["intentExpiresAtMs"] == i["expiresAtMs"]
            and observed >= i["expiresAtMs"])
    if kind == "observe-recovery-placement":
        q = payload["recoveryPlacement"]
        return (fields(result, ("version", "kind", "operationId", "intentSha256", "hostQuiescentSha256",
            "terminalSha256", "binding", "issuerSpkiSha256", "artifactAttestationSha256",
            "approvedMigrationSha256", "observedAtMs"))
            and type(result["version"]) is int and result["version"] == 1 and result["kind"] == "recovery-placement-off"
            and all(result[k] == q[k] for k in ("operationId", "intentSha256", "hostQuiescentSha256",
                "terminalSha256", "issuerSpkiSha256", "approvedMigrationSha256"))
            and boot_binding(result["binding"]) and result["binding"] == q["binding"]
            and result["artifactAttestationSha256"] == q["artifact"]["bundleSha256"])
    if kind == "launch" and payload["intent"].get("version") == 3:
        i = payload["intent"]
        return (fields(result, ("version", "kind", "operationId", "intentSha256", "observedAtMs"))
            and type(result["version"]) is int and result["version"] == 1 and result["kind"] == "host-claimed"
            and result["operationId"] == i["operationId"] and result["intentSha256"] == native_intent_digest(i)
            and observed >= i["issuedAtMs"])
    return False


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
    if value["kind"] == "observe-failed-quiescent":
        if not fields(payload, ("failedQuiescent",)) or not fields(payload["failedQuiescent"],
            ("intent", "intentSha256", "connectionGeneration")):
            return False
        q = payload["failedQuiescent"]
        digest = native_intent_digest(q["intent"])
        return (digest is not None and digest == q["intentSha256"]
            and integer(q["connectionGeneration"]) and q["connectionGeneration"] == q["intent"]["priorGeneration"] + 1
            and q["intent"]["expiresAtMs"] <= now)
    if value["kind"] == "observe-recovery-placement":
        return fields(payload, ("recoveryPlacement",)) and recovery_placement_approval(payload["recoveryPlacement"])
    if value["kind"] == "observe-off":
        if not fields(payload, ("status",)) or not fields(payload["status"], ("operationId", "intentSha256", "connectionGeneration")):
            return False
        prior = payload["status"]
        generation = prior["connectionGeneration"]
        return type(generation) is int and (generation == 0 and prior["operationId"] is None
            and prior["intentSha256"] is None or 0 < generation <= (2**53 - 1)
            and type(prior["operationId"]) is str and type(prior["intentSha256"]) is str
            and LOWER_HEX_64.fullmatch(prior["intentSha256"]))
    if value["kind"] in ("observe-release-transition", "observe-release-pending-grant"):
        field = "releasePendingGrant" if value["kind"] == "observe-release-pending-grant" else "releaseTransition"
        if not fields(payload, (field,)) or not fields(payload[field],
                ("nonce", "priorIntent", "priorIntentSha256", "priorGeneration")):
            return False
        q = payload[field]
        intent, generation = q["priorIntent"], q["priorGeneration"]
        return (type(q["nonce"]) is str and bool(UUID_V4.fullmatch(q["nonce"]))
            and type(q["priorIntentSha256"]) is str and bool(LOWER_HEX_64.fullmatch(q["priorIntentSha256"]))
            and type(generation) is int and 0 < generation <= (2**53 - 1)
            and fields(intent, ("version", "operationId", "kind", "policyRevision", "binding",
                "priorGeneration", "priorChallengeExpiresAtMs", "issuedAtMs", "expiresAtMs"))
            and type(intent["version"]) is int and intent["version"] == 2
            and type(intent["operationId"]) is str and bool(UUID_V4.fullmatch(intent["operationId"]))
            and intent["operationId"] != q["nonce"]
            and type(intent["priorGeneration"]) is int and intent["priorGeneration"] == generation - 1)
    if value["kind"] == "acquire-off-artifact":
        if not fields(payload, ("plan", "signature", "downloadUrl")):
            return False
        plan, sig, url = payload["plan"], payload["signature"], payload["downloadUrl"]
        return (fields(plan, ("version", "kind", "operationId", "policyRevision", "priorIntent", "priorIntentSha256",
                "priorGeneration", "artifact", "catalogContractRevision", "zipLength", "zipSha256", "urlSha256",
                "issuedAtMs", "expiresAtMs"))
            and type(plan["version"]) is int and plan["version"] == 1 and plan["kind"] == "acquire-off-artifact"
            and plan["issuedAtMs"] == issued and plan["expiresAtMs"] == expiry and type(plan["operationId"]) is str
            and bool(UUID_V4.fullmatch(plan["operationId"])) and type(sig) is str and bool(LOWER_HEX_128.fullmatch(sig))
            and type(url) is str and 1 <= len(url) <= 4096 and url.startswith("https://")
            and all(33 <= ord(c) <= 126 for c in url))
    if value["kind"] == "prepare-off-grant":
        if not fields(payload, ("offPrepare",)) or not fields(payload["offPrepare"], ("intent", "signature")):
            return False
        wire = payload["offPrepare"]
        intent, signature = wire["intent"], wire["signature"]
        return (fields(intent, ("version", "kind", "operationId", "policyRevision", "acquisitionOperationId",
                "acquisitionPlanSha256", "priorIntent", "priorIntentSha256", "priorGeneration", "artifact",
                "catalogContractRevision", "issuedAtMs", "expiresAtMs"))
            and type(intent["version"]) is int and intent["version"] == 1 and intent["kind"] == "prepare-off-install-grant"
            and intent["expiresAtMs"] == expiry and type(intent["operationId"]) is str
            and bool(UUID_V4.fullmatch(intent["operationId"])) and type(signature) is str
            and bool(LOWER_HEX_128.fullmatch(signature)))
    if value["kind"] == "observe-prepare-off-grant":
        if not fields(payload, ("offPrepareStatus",)) or not fields(payload["offPrepareStatus"], ("operationId", "intentSha256")):
            return False
        q = payload["offPrepareStatus"]
        return (type(q["operationId"]) is str and bool(UUID_V4.fullmatch(q["operationId"]))
            and type(q["intentSha256"]) is str and bool(LOWER_HEX_64.fullmatch(q["intentSha256"])))
    if value["kind"] == "install-off":
        if not fields(payload, ("offInstall",)) or not fields(payload["offInstall"], ("intent", "signature")):
            return False
        wire = payload["offInstall"]
        intent, signature = wire["intent"], wire["signature"]
        return (fields(intent, ("version", "kind", "operationId", "policyRevision", "priorIntent", "priorIntentSha256",
                "priorGeneration", "candidateKey", "grantSha256", "artifact", "issuedAtMs", "expiresAtMs"))
            and type(intent["version"]) is int and intent["version"] == 1 and intent["kind"] == "install-off"
            and intent["expiresAtMs"] == expiry and type(intent["operationId"]) is str
            and bool(UUID_V4.fullmatch(intent["operationId"])) and type(signature) is str
            and bool(LOWER_HEX_128.fullmatch(signature)))
    if value["kind"] == "observe-install-off":
        if not fields(payload, ("offInstallStatus",)) or not fields(payload["offInstallStatus"],
                ("operationId", "intentSha256", "candidateKey", "grantSha256")):
            return False
        q = payload["offInstallStatus"]
        return (type(q["operationId"]) is str and bool(UUID_V4.fullmatch(q["operationId"]))
            and all(type(q[k]) is str and LOWER_HEX_64.fullmatch(q[k])
                    for k in ("intentSha256", "candidateKey", "grantSha256")))
    if value["kind"] == "launch":
        if not (fields(payload, ("intent", "signature")) and type(payload["intent"]) is dict
            and payload["intent"].get("expiresAtMs") == expiry and matched(payload["signature"], LOWER_HEX_128)):
            return False
        intent = payload["intent"]
        if intent.get("version") == 3:
            return native_intent_digest(intent) is not None and intent["issuedAtMs"] <= now + 2000
        return True  # Legacy V1/V2 transport; broker independently validates exact dialect.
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
    local_cap = (HOST_LAUNCH_SECONDS if job["kind"] in ("launch", "install-off", "prepare-off-grant") else
                 HOST_RELEASE_GRANT_SECONDS if job["kind"] == "observe-release-pending-grant" else
                 HOST_INSTALL_STATUS_SECONDS if job["kind"] in ("observe-install-off", "observe-prepare-off-grant") else
                 HOST_ACQUIRE_SECONDS if job["kind"] == "acquire-off-artifact" else HOST_OBSERVE_SECONDS)
    deadline = time.monotonic() + min(local_cap, (expires_at_ms - epoch_ms()) / 1000)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("expired")
        client.settimeout(remaining)
        # Two fixed root-owned sockets, selected only by the validated kind.
        client.connect(ACQUIRE_SOCKET_PATH if job["kind"] == "acquire-off-artifact" else SOCKET_PATH)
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
        reply = parse(result[:-1])
        if (job["kind"] in ("observe-failed-quiescent", "observe-recovery-placement")
            or job["kind"] == "launch" and job["payload"]["intent"].get("version") == 3):
            if not accepted_recovery_reply(job, reply):
                raise ValueError("invalid recovery response")
        return reply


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
            finally:
                if job["kind"] == "acquire-off-artifact":
                    # Neither raw URL nor response bodies are printed/copied to disk.
                    job["payload"].pop("downloadUrl", None)
            # Exactly one acknowledgement. Acquisition uses its independent
            # immutable Edge/host journal and memory-only completion path.
            kind = "finish-acquire" if job["kind"] == "acquire-off-artifact" else "finish"
            post(edge_host, token, tls, {"version": 1, "kind": kind,
                "requestId": job["requestId"], "result": outcome}, False)
        except (OSError, http.client.HTTPException, ValueError, TypeError):
            time.sleep(backoff)
            backoff = min(MAX_BACKOFF_SECONDS, backoff * 2)


if __name__ == "__main__":
    run()
