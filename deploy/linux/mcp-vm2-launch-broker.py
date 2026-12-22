#!/usr/bin/python3
"""VM2 host launch authority. Install separately from the OFF application package."""
import contextlib
import fcntl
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
import tempfile
import time

ROOT = Path("/opt/mcp-vm2-browser-only")
CONF = Path("/etc/mcp-vm2")
STATE = Path("/var/lib/mcp-vm2-launch-broker")
BROKER = ROOT / "bootstrap/mcp-vm2-launch-broker.py"
AUTHORITY = "mcp-vm2-launch-authority"
ACCOUNT = "mcp-vm2-browser-only"
UNIT = ACCOUNT + ".service"
UNIT_FILE = Path("/etc/systemd/system") / UNIT
LAUNCHER = ROOT / "bootstrap/mcp-vm2-browser-only-launcher.py"
NODE = Path("/usr/bin/node")
OPENSSL = Path("/usr/bin/openssl")
SYSTEMCTL = Path("/usr/bin/systemctl")
ENTRY = "services/mcp-gateway/dist/browser-only-vm2-cli.js"
DOMAIN = b"mcp-vm2-launch-intent/v1\n"
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/"}
OPEN = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
MAX_SAFE = 2**53 - 1
MAX_INTENT_MS = 60_000
MAX_HISTORY = 4096
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
RUNTIME = re.compile(r"rt_[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
SITE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
PROFILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
BINDING = ("slotId", "slotRevision", "ownerUserId", "registrationId", "runtimeId", "keyFingerprint",
           "mcpClientId", "siteId", "sitePolicyRevision", "originSha256", "profileId", "sourceCommit",
           "archiveSha256", "launcherSha256", "unitSha256")
INTENT = ("version", "operationId", "kind", "policyRevision", "binding", "priorGeneration",
          "priorChallengeExpiresAtMs", "issuedAtMs", "expiresAtMs")
PIN = ("schemaVersion", "enabled", "policyRevision", "machineId", "submitterUid", "issuerSpkiSha256",
       "snapPolicySha256", "enrollmentSha256", "binding")


class Refused(Exception):
    pass


class Uncertain(Refused):
    pass


def need(condition):
    if not condition:
        raise Refused()


def exact(row, keys):
    return type(row) is dict and set(row) == set(keys)


def integer(x, minimum=0):
    return type(x) is int and minimum <= x <= MAX_SAFE


def match(x, rx):
    return type(x) is str and re.fullmatch(rx, x) is not None


def hexstr(x, n):
    return match(x, "[a-f0-9]{" + str(n) + "}")


def compact(row):
    return json.dumps(row, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii")


def parse(buf):
    def unique(pairs):
        row = dict(pairs)
        need(len(row) == len(pairs))
        return row
    return json.loads(buf.decode("ascii"), object_pairs_hook=unique, parse_constant=lambda _: need(False))


def sha(buf):
    return hashlib.sha256(buf).hexdigest()


def bound(binding):
    need(exact(binding, BINDING) and binding["slotId"] == "auxiliary" and
         all(integer(binding[k], 1) for k in ("slotRevision", "sitePolicyRevision")) and
         all(match(binding[k], prefix + UUID.pattern) for k, prefix in
             (("ownerUserId", "usr_"), ("registrationId", "brg_"), ("mcpClientId", "mcp-"))) and
         match(binding["runtimeId"], RUNTIME) and match(binding["siteId"], SITE) and
         match(binding["profileId"], PROFILE) and
         hexstr(binding["sourceCommit"], 40) and
         all(hexstr(binding[k], 64) for k in
             ("keyFingerprint", "originSha256", "archiveSha256", "launcherSha256", "unitSha256")))
    return {k: binding[k] for k in BINDING}


def intent_bytes(v):
    need(exact(v, INTENT) and type(v["version"]) is int and v["version"] == 1 and
         match(v["operationId"], UUID) and v["kind"] in ("start", "relaunch") and
         integer(v["policyRevision"], 1) and integer(v["priorGeneration"]) and
         v["priorGeneration"] < MAX_SAFE and integer(v["priorChallengeExpiresAtMs"]) and
         integer(v["issuedAtMs"], 1) and integer(v["expiresAtMs"], 1) and
         0 < v["expiresAtMs"] - v["issuedAtMs"] <= MAX_INTENT_MS)
    prior = v["priorGeneration"]
    need((v["kind"] == "start" and prior == v["priorChallengeExpiresAtMs"] == 0) or
         (v["kind"] == "relaunch" and prior > 0 and 0 < v["priorChallengeExpiresAtMs"] <= v["issuedAtMs"]))
    row = {k: bound(v[k]) if k == "binding" else v[k] for k in INTENT}
    return DOMAIN + compact(row)


def active_intent(v, policy, now):
    need(policy["enabled"] is True and v["policyRevision"] == policy["policyRevision"] and
         v["binding"] == policy["binding"] and v["issuedAtMs"] <= now < v["expiresAtMs"])


def receipt(kind, op, digest, at, generation=None):
    row = {"version": 1, "kind": kind, "operationId": op, "intentSha256": digest, "observedAtMs": at}
    if generation is not None:
        row["connectionGeneration"] = generation
    return row


def validate_state(s):
    need(exact(s, ("schemaVersion", "generation", "phase", "activeOperationId", "lastIssuedAtMs", "history")) and
         type(s["schemaVersion"]) is int and s["schemaVersion"] == 1 and integer(s["generation"]) and
         integer(s["lastIssuedAtMs"]) and s["phase"] in ("off", "dispatching", "claimed") and
         type(s["history"]) is dict and len(s["history"]) <= MAX_HISTORY)
    a = s["activeOperationId"]
    need((s["phase"] == "off" and a is None) or (match(a, UUID) and a in s["history"]))
    if s["generation"] == 0:
        need(s["phase"] == "off" and a is None and not s["history"] and s["lastIssuedAtMs"] == 0)
        return s
    need(len(s["history"]) == s["generation"] and s["lastIssuedAtMs"] > 0)
    latest = None
    generations = set()
    for op, row in s["history"].items():
        need(match(op, UUID) and exact(row, ("intentSha256", "generation", "hostClaimed", "slotOff")) and
             hexstr(row["intentSha256"], 64) and integer(row["generation"], 1) and
             row["generation"] <= s["generation"] and row["generation"] not in generations)
        generations.add(row["generation"])
        if row["generation"] == s["generation"]:
            latest = op
        for field, kind in (("hostClaimed", "host-claimed"), ("slotOff", "slot-off")):
            r = row[field]
            if r is None:
                continue
            need(type(r) is dict and integer(r.get("observedAtMs"), 1) and
                 r == receipt(kind, op, row["intentSha256"], r["observedAtMs"],
                              row["generation"] if field == "slotOff" else None))
        if row["generation"] < s["generation"]:
            need(row["hostClaimed"] is not None and row["slotOff"] is not None)
    row = s["history"][latest]
    if s["phase"] == "off":
        need(row["hostClaimed"] is not None and row["slotOff"] is not None)
    else:
        need(a == latest and row["slotOff"] is None and
             (row["hostClaimed"] is None) == (s["phase"] == "dispatching"))
    return s


def submit(v, body, policy, state, save, assert_off, dispatch, now):
    """Called inside the exclusive state lock and shared installed-release lock."""
    active_intent(v, policy, now())
    op = v["operationId"]
    digest = sha(body)
    prior = state["history"].get(op)
    if prior is not None:
        need(prior["intentSha256"] == digest)
        if prior["hostClaimed"] is None:
            raise Uncertain()
        return prior["hostClaimed"]
    if state["phase"] == "dispatching":
        raise Uncertain()
    need(state["phase"] == "off" and state["generation"] == v["priorGeneration"] and
         v["issuedAtMs"] > state["lastIssuedAtMs"] and len(state["history"]) < MAX_HISTORY)
    assert_off()
    active_intent(v, policy, now())
    generation = state["generation"] + 1
    state["phase"], state["activeOperationId"], state["generation"] = "dispatching", op, generation
    state["lastIssuedAtMs"] = v["issuedAtMs"]
    item = {"intentSha256": digest, "generation": generation, "hostClaimed": None, "slotOff": None}
    state["history"][op] = item
    try:
        save(state)  # Never call systemd unless the reservation is durable.
        active_intent(v, policy, now())
        dispatch()
        at = now()
        active_intent(v, policy, at)
        item["hostClaimed"] = receipt("host-claimed", op, digest, at)
        state["phase"] = "claimed"
        save(state)
        return item["hostClaimed"]
    except (Refused, OSError, subprocess.SubprocessError) as e:
        raise Uncertain() from e


def status(q, policy, state, save, assert_off, now):
    need(exact(q, ("operationId", "intentSha256", "connectionGeneration")) and integer(q["connectionGeneration"]))
    op, digest, gen = q["operationId"], q["intentSha256"], q["connectionGeneration"]
    if state["phase"] == "dispatching":
        raise Uncertain()
    if gen == 0:
        need(op is None and digest is None and state["generation"] == 0 and policy["enabled"] is True)
        assert_off()
        return {"version": 1, "kind": "host-off", "policyRevision": policy["policyRevision"],
                "binding": policy["binding"], "connectionGeneration": 0, "observedAtMs": now()}
    need(match(op, UUID) and hexstr(digest, 64) and gen == state["generation"])
    item = state["history"].get(op)
    need(item is not None and item["intentSha256"] == digest and item["generation"] == gen and
         item["hostClaimed"] is not None)
    assert_off()
    if state["phase"] == "off":
        need(item["slotOff"] is not None)
        # This is a fresh OFF observation, not evidence that Edge's old WSS ticket expired.
        out = receipt("slot-off", op, digest, now(), gen)
        return out
    need(state["phase"] == "claimed" and state["activeOperationId"] == op)
    out = receipt("slot-off", op, digest, now(), gen)
    item["slotOff"] = out
    state["phase"], state["activeOperationId"] = "off", None
    save(state)
    return out


def trusted_dir(p):
    need(p.is_absolute())
    for d in (*reversed(p.parents), p):
        st = d.lstat()
        need(stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022)


@contextlib.contextmanager
def trusted_file(p, *, mode=None):
    trusted_dir(p.parent)
    with os.fdopen(os.open(p, OPEN), "rb") as f:
        a, b = os.fstat(f.fileno()), p.lstat()
        need(stat.S_ISREG(a.st_mode) and a.st_uid == 0 and a.st_nlink == 1 and not a.st_mode & 0o022 and
             (mode is None or stat.S_IMODE(a.st_mode) == mode) and (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino))
        yield f, a
        b = p.lstat()
        need((a.st_dev, a.st_ino, a.st_size, a.st_mtime_ns, a.st_ctime_ns) ==
             (b.st_dev, b.st_ino, b.st_size, b.st_mtime_ns, b.st_ctime_ns))


def read(p, limit, mode=None):
    with trusted_file(p, mode=mode) as (f, a):
        need(0 < a.st_size <= limit)
        b = f.read(limit + 1)
        need(len(b) == a.st_size)
        return b


@contextlib.contextmanager
def locked(p, how, mode, gid=None):
    with trusted_file(p, mode=mode) as (f, a):
        need(gid is None or a.st_gid == gid)
        fcntl.flock(f, how | fcntl.LOCK_NB)
        b = p.lstat()
        need((a.st_dev, a.st_ino) == (b.st_dev, b.st_ino))
        yield


def write_state(s):
    # Same locked root directory, temp mode0600, then atomic and durable publication.
    buf = compact(s) + b"\n"
    need(len(buf) <= 2 * 1024 * 1024)
    fd, path = tempfile.mkstemp(dir=STATE, prefix=".slot.")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(buf)
            f.flush()
            os.fsync(f.fileno())
        os.replace(path, STATE / "slot.json")
        d = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(d)
        finally:
            os.close(d)
    finally:
        Path(path).unlink(missing_ok=True)


def command(args, timeout, *, uid=None, gid=None, pass_fds=()):
    # All executable paths and actions are hardcoded. No shell, args from user or raw output.
    opts = {} if uid is None else {"user": uid, "group": gid, "extra_groups": []}
    p = subprocess.run(args, timeout=timeout, check=False, env=ENV, cwd="/",
                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                       pass_fds=pass_fds, **opts)
    need(p.returncode == 0 and len(p.stdout) <= 4096)
    return p.stdout


def verify_signature(key, body, signature):
    need(hexstr(signature, 128) and len(key) == 44 and key.startswith(bytes.fromhex("302a300506032b6570032100")))
    with trusted_file(OPENSSL):
        fds = []
        try:
            for data in (key, body, bytes.fromhex(signature)):
                fd = os.memfd_create("mcp-vm2-launch-verification", os.MFD_CLOEXEC)
                fds.append(fd)
                need(os.write(fd, data) == len(data))
                os.lseek(fd, 0, os.SEEK_SET)
            a, b, c = ("/proc/self/fd/" + str(fd) for fd in fds)
            command([str(OPENSSL), "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", a,
                     "-rawin", "-in", b, "-sigfile", c], 3, pass_fds=tuple(fds))
        finally:
            for fd in fds:
                os.close(fd)


def systemd_off():
    want = {"LoadState": "loaded", "ActiveState": "inactive", "SubState": "dead", "MainPID": "0",
            "FragmentPath": str(UNIT_FILE), "DropInPaths": "", "TriggeredBy": "", "NeedDaemonReload": "no",
            "User": ACCOUNT, "Restart": "no"}
    extras = {"UnitFileState": ("disabled", "static"), "Job": ("", "0")}
    raw = command([str(SYSTEMCTL), "--system", "show", "--all", "--property=" + ",".join([*want, *extras]),
                   "--", UNIT], 3).decode("ascii")
    lines = [l.split("=", 1) for l in raw.splitlines()]
    need(len(lines) == len(want) + len(extras) and all(len(l) == 2 for l in lines))
    observed = dict(lines)
    need(exact(observed, (*want, *extras)) and all(observed[k] == v for k, v in want.items()) and
         all(observed[k] in choices for k, choices in extras.items()))


def validate_host(policy, runtime, now):
    binding = policy["binding"]
    path = ROOT / "current"
    trusted_dir(ROOT)
    link = path.lstat()
    target = f"releases/release-{binding['sourceCommit']}-{binding['archiveSha256']}"
    need(link.st_uid == 0 and stat.S_ISLNK(link.st_mode) and link.st_nlink == 1 and os.readlink(path) == target)
    release = ROOT / target
    rec = parse(read(release / ".vm2-off-install-record.json", 4096))
    need(rec.get("schemaVersion") == 1 and rec.get("sourceCommit") == binding["sourceCommit"] and
         rec.get("archiveSha256") == binding["archiveSha256"] and integer(rec.get("archiveLength"), 1))
    inv = parse(read(release / "browser-only-worker-fixture-manifest.json", 4 * 1024 * 1024, 0o444))
    need(inv.get("schemaVersion") == 4 and inv.get("sourceCommit") == binding["sourceCommit"] and
         inv.get("vm2Runtime") == "off-only-no-authority")
    need(sha(read(release / ENTRY, 64 * 1024 * 1024, 0o444)) == inv["files"][ENTRY])
    need(sha(read(LAUNCHER, 64 * 1024)) == binding["launcherSha256"])
    unit = read(UNIT_FILE, 64 * 1024)
    need(sha(unit) == binding["unitSha256"])
    # Use only the exact root-owned pinned unit's public enrollment descriptor.
    matches = re.findall(rb"^LoadCredential=vm2-enrollment:(/etc/mcp-vm2/[A-Za-z0-9_./-]+)$", unit, re.M)
    need(len(matches) == 1)
    enroll_path = Path(matches[0].decode("ascii"))
    need(enroll_path.resolve(strict=True) == enroll_path)
    enrolled = read(enroll_path, 2048)
    need(sha(enrolled) == policy["enrollmentSha256"])
    e = parse(enrolled)
    need(e.get("purpose") == "browser-only" and e.get("keyVersion") == 1 and
         integer(e.get("grantExpiresAtMs"), 1) and e["grantExpiresAtMs"] > now and
         all(e.get(k) == binding[k] for k in ("ownerUserId", "registrationId", "runtimeId", "slotRevision", "keyFingerprint")))
    snap = read(CONF / "snap-browser.json", 4096)
    need(sha(snap) == policy["snapPolicySha256"])
    p = parse(snap)
    need(p.get("schemaVersion") == 1 and p.get("uid") == runtime.pw_uid and p.get("slotId") == "auxiliary" and
         p.get("ownerScope") == binding["ownerUserId"])
    systemd_off()
    # Existing proof never opens a browser or receives any runtime credentials here.
    with trusted_file(NODE):
        q = subprocess.run([str(NODE), str(release / ENTRY), "--check-installed-slot-off"], timeout=8,
                           env={**ENV, "MCP_VM2_OWNER_SCOPE": binding["ownerUserId"]}, cwd="/", close_fds=True,
                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           user=runtime.pw_uid, group=runtime.pw_gid, extra_groups=(), check=False)
    need(q.returncode == 0 and q.stdout == b"VM2_BROWSER_ONLY_VERIFIED_OFF\n")
    systemd_off()


def load_policy(uid):
    p = parse(read(CONF / "launch-broker-policy.v1.json", 8192, 0o600))
    need(exact(p, PIN) and type(p["schemaVersion"]) is int and p["schemaVersion"] == 1 and
         type(p["enabled"]) is bool and integer(p["policyRevision"], 1) and integer(p["submitterUid"], 1) and
         uid == p["submitterUid"] and hexstr(p["machineId"], 32) and
         all(hexstr(p[k], 64) for k in ("issuerSpkiSha256", "snapPolicySha256", "enrollmentSha256")))
    need(read(Path("/etc/machine-id"), 64).decode("ascii").strip() == p["machineId"])
    p["binding"] = bound(p["binding"])
    return p


def serve(conn):
    conn.settimeout(2)
    _, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    broker = pwd.getpwnam(AUTHORITY)
    runtime = pwd.getpwnam(ACCOUNT)
    need(uid == broker.pw_uid and uid > 0 and uid != runtime.pw_uid and all(
        a.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin") for a in (broker, runtime)))
    with conn.makefile("rb") as f:
        buf = f.readline(8193)
        need(0 < len(buf) <= 8192 and buf.endswith(b"\n") and not f.read(1))
    req = parse(buf)
    need(compact(req) + b"\n" == buf)
    now = lambda: time.time_ns() // 1_000_000
    transition_attempted = False
    def persist(value):
        nonlocal transition_attempted
        transition_attempted = True
        write_state(value)

    try:
        with locked(STATE / "operation.lock", fcntl.LOCK_EX, 0o600):
            policy = load_policy(uid)
            state = validate_state(parse(read(STATE / "slot.json", 2 * 1024 * 1024, 0o600)))
            with locked(ROOT / "maintenance.lock", fcntl.LOCK_SH, 0o440, runtime.pw_gid):
                prove = lambda: validate_host(policy, runtime, now())
                if exact(req, ("status",)):
                    out = status(req["status"], policy, state, persist, prove, now)
                else:
                    need(exact(req, ("intent", "signature")))
                    v = req["intent"]
                    body = intent_bytes(v)
                    need(compact(v) == body[len(DOMAIN):])
                    active_intent(v, policy, now())
                    key = read(CONF / "launch-issuer.spki.der", 44, 0o644)
                    need(sha(key) == policy["issuerSpkiSha256"])
                    verify_signature(key, body, req["signature"])

                    def dispatch():
                        need(load_policy(uid) == policy)
                        systemd_off()
                        active_intent(v, policy, now())
                        command([str(SYSTEMCTL), "--system", "--no-ask-password", "start", "--", UNIT], 5)

                    out = submit(v, body, policy, state, persist, prove, dispatch, now)
    except (OSError, KeyError, TypeError, ValueError, Refused, subprocess.SubprocessError) as e:
        if transition_attempted:
            raise Uncertain() from e
        raise
    return out


def main():
    need(sys.platform == "linux" and sys.flags.isolated and len(sys.argv) == 1 and os.geteuid() == 0 and
         Path(__file__) == BROKER and stat.S_IMODE(STATE.lstat().st_mode) == 0o700)
    with trusted_file(BROKER), socket.socket(fileno=0) as conn:
        need(conn.family == socket.AF_UNIX and conn.type == socket.SOCK_STREAM)
        try:
            result = serve(conn)
        except (OSError, KeyError, TypeError, ValueError, RecursionError, Refused, subprocess.SubprocessError) as e:
            failure = "reconciliation-required" if isinstance(e, Uncertain) else "blocked"
            with contextlib.suppress(OSError):
                conn.sendall(compact({"status": failure}) + b"\n")
            return 2
        # After a durable reservation never send "blocked" if delivery itself fails.
        conn.sendall(compact(result) + b"\n")
        return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, Refused):
        sys.exit(2)
