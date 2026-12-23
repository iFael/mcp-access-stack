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
NFT = Path("/usr/sbin/nft")
CGROUP = Path("/sys/fs/cgroup")
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
NATIVE_TABLE = "mcp_vm2_native_egress"
NATIVE_CHAIN = "output"
NATIVE_CONFIG = CONF / "native-browser-runtime.v1.json"
NATIVE_WITNESS = Path("/run/mcp-vm2-native-egress/witness.v1.json")
NATIVE_QUALIFIER = "mcp-vm2-native-egress-qualify.service"
NATIVE_QUALIFIER_UNIT = Path("/etc/systemd/system") / NATIVE_QUALIFIER
NATIVE_FRESH_MS = 120_000
NATIVE_PORTS = (3361, 3362)
# Official Ubuntu 24.04 nftables 1.0.9-1ubuntu0.1. Its JSON omits
# NFT_SOCKET_CGROUPV2 level; only the same binary's exact text can prove it.
NATIVE_NFT_LEGACY_SHA = "3f1c21553e62716ef1abfcf31f51ff94eb73ff4234a6653bac754a42f936d1c7"
NATIVE_WITNESS_KEYS = ("schemaVersion", "kind", "uid", "bootId", "cgroupPath", "cgroupDevice", "cgroupInode",
                       "sourceCommit", "archiveSha256", "runtimeConfigSha256", "bridgePort", "proxyPort",
                       "policyCommitment", "observedAtMs")
ENTRY = "services/mcp-gateway/dist/browser-only-vm2-cli.js"
DOMAIN = b"mcp-vm2-launch-intent/v1\n"
BOOT_DOMAIN = b"mcp-vm2-launch-intent/v2\n"
RECOVERY_DOMAIN = b"mcp-vm2-launch-intent/v3\n"
FAILED_HOST_DOMAIN = b"mcp-vm2-host-failed-quiescent/v1\n"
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
BOOT_BINDING = ("slotId", "slotRevision", "ownerUserId", "registrationId", "runtimeId", "keyFingerprint",
                "mcpClientId", "profileId", "sourceCommit", "archiveSha256", "launcherSha256", "unitSha256",
                "browserProfile")
INTENT = ("version", "operationId", "kind", "policyRevision", "binding", "priorGeneration",
          "priorChallengeExpiresAtMs", "issuedAtMs", "expiresAtMs")
RECOVERY_INTENT=("version","operationId","kind","policyRevision","binding","priorGeneration","predecessor","issuedAtMs","expiresAtMs")
RECOVERY_PREDECESSOR=("kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256")
FAILED_HOST=("version","kind","operationId","intentSha256","policyRevision","binding","connectionGeneration","intentExpiresAtMs","observedAtMs","reason")
RECOVERY_APPROVAL=("version","kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256","binding","issuerSpkiSha256","artifact","approvedMigrationSha256")
RECOVERY_INSTALL_RECORD=("version","kind","approval","candidateKey","grantSha256","claimSha256","settledSha256","installedRecordSha256","observedAtMs")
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


def bound(binding, version=1):
    need(type(version) is int and version in (1, 2))
    keys = BINDING if version == 1 else BOOT_BINDING
    need(exact(binding, keys) and binding["slotId"] == "auxiliary" and
         integer(binding["slotRevision"], 1) and
         all(match(binding[k], prefix + UUID.pattern) for k, prefix in
             (("ownerUserId", "usr_"), ("registrationId", "brg_"), ("mcpClientId", "mcp-"))) and
         match(binding["runtimeId"], RUNTIME) and
         match(binding["profileId"], PROFILE) and
         hexstr(binding["sourceCommit"], 40) and
         all(hexstr(binding[k], 64) for k in
             ("keyFingerprint", "archiveSha256", "launcherSha256", "unitSha256")))
    if version == 1:
        need(match(binding["siteId"], SITE) and integer(binding["sitePolicyRevision"], 1) and
             hexstr(binding["originSha256"], 64))
    else:
        need(binding["browserProfile"] == "personal-public-https-v1")
    return {k: binding[k] for k in keys}


def intent_bytes(v):
    if type(v) is dict and type(v.get("version")) is int and v["version"]==3:
        need(exact(v,RECOVERY_INTENT) and match(v["operationId"],UUID) and v["kind"]=="recovery-relaunch" and
             integer(v["policyRevision"],1) and integer(v["priorGeneration"],1) and v["priorGeneration"]<MAX_SAFE and
             integer(v["issuedAtMs"],1) and integer(v["expiresAtMs"],1) and 0<v["expiresAtMs"]-v["issuedAtMs"]<=MAX_INTENT_MS)
        pre=v["predecessor"]
        need(exact(pre,RECOVERY_PREDECESSOR) and pre["kind"]=="failed-before-peer" and
             match(pre["operationId"],UUID) and pre["operationId"]!=v["operationId"] and
             all(hexstr(pre[k],64) for k in ("intentSha256","hostQuiescentSha256","terminalSha256")))
        row={k:bound(v[k],2) if k=="binding" else {p:v[k][p] for p in RECOVERY_PREDECESSOR}
             if k=="predecessor" else v[k] for k in RECOVERY_INTENT}
        return RECOVERY_DOMAIN+compact(row)
    need(exact(v, INTENT) and type(v["version"]) is int and v["version"] in (1, 2) and
         match(v["operationId"], UUID) and v["kind"] in ("start", "relaunch") and
         integer(v["policyRevision"], 1) and integer(v["priorGeneration"]) and
         v["priorGeneration"] < MAX_SAFE and integer(v["priorChallengeExpiresAtMs"]) and
         integer(v["issuedAtMs"], 1) and integer(v["expiresAtMs"], 1) and
         0 < v["expiresAtMs"] - v["issuedAtMs"] <= MAX_INTENT_MS)
    prior = v["priorGeneration"]
    need((v["kind"] == "start" and prior == v["priorChallengeExpiresAtMs"] == 0) or
         (v["kind"] == "relaunch" and prior > 0 and 0 < v["priorChallengeExpiresAtMs"] <= v["issuedAtMs"]))
    row = {k: bound(v[k], v["version"]) if k == "binding" else v[k] for k in INTENT}
    return (DOMAIN if v["version"] == 1 else BOOT_DOMAIN) + compact(row)


def active_intent(v, policy, now):
    need(policy["enabled"] is True and (2 if v["version"]==3 else v["version"]) == policy["schemaVersion"] and
         v["policyRevision"] == policy["policyRevision"] and
         v["binding"] == policy["binding"] and v["issuedAtMs"] <= now < v["expiresAtMs"])


def receipt(kind, op, digest, at, generation=None):
    row = {"version": 1, "kind": kind, "operationId": op, "intentSha256": digest, "observedAtMs": at}
    if generation is not None:
        row["connectionGeneration"] = generation
    return row


def failed_host(row):
    need(exact(row,FAILED_HOST) and type(row["version"]) is int and row["version"]==1 and
         row["kind"]=="host-failed-quiescent" and match(row["operationId"],UUID) and hexstr(row["intentSha256"],64) and
         integer(row["policyRevision"],1) and integer(row["connectionGeneration"],1) and
         integer(row["intentExpiresAtMs"],1) and integer(row["observedAtMs"],1) and
         row["observedAtMs"]>=row["intentExpiresAtMs"] and row["reason"]=="startup-exit-before-peer")
    return {k:bound(row[k],2) if k=="binding" else row[k] for k in FAILED_HOST}


def failed_host_sha(row):
    return sha(FAILED_HOST_DOMAIN+compact(failed_host(row)))


def placement_approval(q):
    need(exact(q,RECOVERY_APPROVAL) and type(q["version"]) is int and q["version"]==1 and
         q["kind"]=="approved-recovery-placement" and match(q["operationId"],UUID) and
         all(hexstr(q[k],64) for k in ("intentSha256","hostQuiescentSha256","terminalSha256","issuerSpkiSha256","approvedMigrationSha256")))
    b=bound(q["binding"],2);a=q["artifact"]
    need(exact(a,OFF_INSTALL_ARTIFACT) and a["repositoryId"]=="1379020190" and a["sourceCommit"]==b["sourceCommit"] and
         a["archiveSha256"]==b["archiveSha256"] and integer(a["archiveLength"],1) and a["archiveLength"]<=128*1024*1024 and
         all(hexstr(a[k],64) for k in ("manifestSha256","bundleSha256")) and match(a["runId"],TRANSITION_ID) and
         match(a["artifactId"],TRANSITION_ID) and type(a["runAttempt"]) is int and a["runAttempt"]==1)
    return {k:b if k=="binding" else {x:a[x] for x in OFF_INSTALL_ARTIFACT} if k=="artifact" else q[k] for k in RECOVERY_APPROVAL}


def placement_witness(q,at):
    q=placement_approval(q);need(integer(at,1))
    return {"version":1,"kind":"recovery-placement-off","operationId":q["operationId"],"intentSha256":q["intentSha256"],
            "hostQuiescentSha256":q["hostQuiescentSha256"],"terminalSha256":q["terminalSha256"],"binding":q["binding"],
            "issuerSpkiSha256":q["issuerSpkiSha256"],"artifactAttestationSha256":q["artifact"]["bundleSha256"],
            "approvedMigrationSha256":q["approvedMigrationSha256"],"observedAtMs":at}


def recovery_binding_compatible(old,new):
    old,new=bound(old,2),bound(new,2)
    return all(old[k]==new[k] for k in BOOT_BINDING if k not in ("sourceCommit","archiveSha256","unitSha256")) and (
        old==new or (old["sourceCommit"]!=new["sourceCommit"] and old["archiveSha256"]!=new["archiveSha256"]))


def validate_state(s):
    need(exact(s, ("schemaVersion", "generation", "phase", "activeOperationId", "lastIssuedAtMs", "history")) and
         type(s["schemaVersion"]) is int and s["schemaVersion"] == 1 and integer(s["generation"]) and
         integer(s["lastIssuedAtMs"]) and s["phase"] in ("off", "dispatching", "claimed", "failed-before-peer") and
         type(s["history"]) is dict and len(s["history"]) <= MAX_HISTORY)
    a = s["activeOperationId"]
    need((s["phase"] in ("off","failed-before-peer") and a is None) or
         (s["phase"] in ("dispatching","claimed") and match(a,UUID) and a in s["history"]))
    if s["generation"] == 0:
        need(s["phase"] == "off" and a is None and not s["history"] and s["lastIssuedAtMs"] == 0)
        return s
    need(len(s["history"]) == s["generation"] and s["lastIssuedAtMs"] > 0)
    latest = None
    generations = set()
    for op, row in s["history"].items():
        allowed=("intentSha256","generation","hostClaimed","slotOff")
        if type(row) is dict and "failedQuiescent" in row: allowed+=("failedQuiescent",)
        if type(row) is dict and "recoveryPlacement" in row: allowed+=("recoveryPlacement",)
        need(match(op, UUID) and exact(row,allowed) and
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
        failed=row.get("failedQuiescent")
        if "failedQuiescent" in row:
            f=failed_host(failed)
            need(f["operationId"]==op and f["intentSha256"]==row["intentSha256"] and f["connectionGeneration"]==row["generation"] and
                 row["hostClaimed"] is not None and row["hostClaimed"]["observedAtMs"]<f["intentExpiresAtMs"] and row["slotOff"] is None)
        if "recoveryPlacement" in row:
            p=row["recoveryPlacement"];need(failed is not None and exact(p,("approval","witness")))
            q=placement_approval(p["approval"]);w=p["witness"]
            need(q["operationId"]==op and q["intentSha256"]==row["intentSha256"] and q["hostQuiescentSha256"]==failed_host_sha(failed) and
                 recovery_binding_compatible(failed["binding"],q["binding"]) and type(w) is dict and integer(w.get("observedAtMs"),1) and
                 w["observedAtMs"]>=failed["observedAtMs"] and w==placement_witness(q,w["observedAtMs"]))
        if row["generation"] < s["generation"]:
            need(row["hostClaimed"] is not None and (row["slotOff"] is not None or (failed is not None and "recoveryPlacement" in row)))
    row = s["history"][latest]
    if s["phase"] == "off":
        need(row["hostClaimed"] is not None and row["slotOff"] is not None and "failedQuiescent" not in row)
    elif s["phase"]=="failed-before-peer":
        need(row["hostClaimed"] is not None and row["slotOff"] is None and "failedQuiescent" in row)
    else:
        need(a==latest and row["slotOff"] is None and "failedQuiescent" not in row and
             (row["hostClaimed"] is None)==(s["phase"]=="dispatching"))
    return s


def failed_quiescent(q,policy,state,save,assert_failed,now):
    need(exact(q,("intent","intentSha256","connectionGeneration")) and hexstr(q["intentSha256"],64) and
         integer(q["connectionGeneration"],1) and q["connectionGeneration"]==state["generation"] and policy["schemaVersion"]==2)
    old=q["intent"];body=intent_bytes(old);op=old["operationId"];digest=sha(body)
    need(old["version"] in (2,3) and digest==q["intentSha256"] and old["priorGeneration"]+1==q["connectionGeneration"] and
         old["policyRevision"]==policy["policyRevision"] and old["binding"]==policy["binding"] and
         state["lastIssuedAtMs"]==old["issuedAtMs"] and now()>=old["expiresAtMs"])
    item=state["history"].get(op)
    need(item is not None and item["generation"]==state["generation"] and item["intentSha256"]==digest and
         item["hostClaimed"] is not None and item["slotOff"] is None and
         old["issuedAtMs"]<=item["hostClaimed"]["observedAtMs"]<old["expiresAtMs"])
    need(state["phase"] in ("claimed","failed-before-peer"))
    assert_failed()
    if state["phase"]=="failed-before-peer":
        f=failed_host(item["failedQuiescent"]);need(f["operationId"]==op and f["intentSha256"]==digest and f["binding"]==old["binding"])
        at=now();need(at>=f["observedAtMs"])
        return {"version":1,"kind":"host-failed-quiescent-readback","observedAtMs":at,"receipt":f}
    need(state["activeOperationId"]==op and "failedQuiescent" not in item)
    at=now();need(at>=old["expiresAtMs"])
    f={"version":1,"kind":"host-failed-quiescent","operationId":op,"intentSha256":digest,"policyRevision":old["policyRevision"],
       "binding":bound(old["binding"],2),"connectionGeneration":state["generation"],"intentExpiresAtMs":old["expiresAtMs"],
       "observedAtMs":at,"reason":"startup-exit-before-peer"}
    item["failedQuiescent"]=f;state["phase"],state["activeOperationId"]="failed-before-peer",None
    validate_state(state);save(state);return f


def recovered_prior(q,policy,state):
    q=placement_approval(q)
    need(policy["schemaVersion"]==2 and state["phase"]=="failed-before-peer" and state["activeOperationId"] is None and
         q["binding"]==policy["binding"] and q["issuerSpkiSha256"]==policy.get("issuerSpkiSha256"))
    item=state["history"].get(q["operationId"])
    need(item is not None and item["generation"]==state["generation"] and item["intentSha256"]==q["intentSha256"] and
         item["hostClaimed"] is not None and item["slotOff"] is None and "failedQuiescent" in item)
    f=failed_host(item["failedQuiescent"])
    need(q["hostQuiescentSha256"]==failed_host_sha(f) and f["policyRevision"]==policy["policyRevision"] and
         recovery_binding_compatible(f["binding"],q["binding"]))
    return q,item,f


def recovery_placement(q,policy,state,save,assert_off,verified_placement,now):
    q,item,f=recovered_prior(q,policy,state);need(verified_placement(q) is True);assert_off()
    if "recoveryPlacement" in item:
        p=item["recoveryPlacement"];need(p["approval"]==q)
        at=now();need(at>=p["witness"]["observedAtMs"])
        return {"version":1,"kind":"recovery-placement-readback","observedAtMs":at,"receipt":p["witness"]}
    at=now();need(at>=f["observedAtMs"]);w=placement_witness(q,at)
    item["recoveryPlacement"]={"approval":q,"witness":w};validate_state(state);save(state);return w


def submit(v, body, policy, state, save, assert_off, dispatch, now, verify_recovery=None):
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
    need(state["generation"]==v["priorGeneration"] and v["issuedAtMs"]>state["lastIssuedAtMs"] and len(state["history"])<MAX_HISTORY)
    if v["version"]==3:
        pre=v["predecessor"];old=state["history"].get(pre["operationId"])
        need(old is not None and "recoveryPlacement" in old and verify_recovery is not None)
        q,item,f=recovered_prior(old["recoveryPlacement"]["approval"],policy,state)
        need(item is old and q["operationId"]==pre["operationId"] and
             all(q[k]==pre[k] for k in ("intentSha256","hostQuiescentSha256","terminalSha256")) and
             v["issuedAtMs"]>=old["recoveryPlacement"]["witness"]["observedAtMs"] and verify_recovery(v,q) is True)
    else: need(state["phase"]=="off")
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


# Immutable one-shot records written only by the existing official OFF installer
# after artifact verification, durable claim, atomic switch and OFF qualification.
TRANSITION_BIND = ("machineId", "uid", "gid", "slotId", "ownerScope", "repositoryId", "sourceCommit")
TRANSITION_GRANT = (*TRANSITION_BIND, "schemaVersion", "candidate", "expectedCurrent", "archiveLength",
                    "archiveSha256", "manifestSha256", "bundleSha256", "runId", "runAttempt", "artifactId",
                    "issuedAt", "expiresAt")
TRANSITION_ID = re.compile(r"[1-9][0-9]{0,19}")
TRANSITION_CANDIDATE = re.compile(r"candidate-[a-z0-9][a-z0-9-]{0,62}")


def transition_prior(q, policy, state):
    need(exact(q, ("nonce", "priorIntent", "priorIntentSha256", "priorGeneration")) and
         match(q["nonce"], UUID) and hexstr(q["priorIntentSha256"], 64) and integer(q["priorGeneration"], 1) and
         policy["enabled"] is True and policy["schemaVersion"] == 2 and state["phase"] == "off" and
         q["priorGeneration"] == state["generation"])
    old = q["priorIntent"]
    need(old["version"] == 2 and sha(intent_bytes(old)) == q["priorIntentSha256"] and q["nonce"] != old["operationId"])
    item = state["history"].get(old["operationId"])
    need(item is not None and item["generation"] == q["priorGeneration"] and item["intentSha256"] == q["priorIntentSha256"] and
         item["hostClaimed"] is not None and item["slotOff"] is not None)
    prior, current = bound(old["binding"],2), bound(policy["binding"],2)
    # The owner's consent/key/slot/profile never changes as a side effect of
    # installing a newer official release. Only exact signed release pins vary.
    release_fields = ("sourceCommit", "archiveSha256", "launcherSha256", "unitSha256")
    need(all(prior[k] == current[k] for k in BOOT_BINDING if k not in release_fields) and
         current["sourceCommit"] != prior["sourceCommit"] and current["archiveSha256"] != prior["archiveSha256"])
    return prior, current


def build_release_transition_witness(q, policy, state, claim, settled, installed, uid, gid, repository_id, now):
    prior, current = transition_prior(q, policy, state)
    need(exact(claim, ("state", "grant")) and claim["state"] == "claimed")
    grant = claim["grant"]
    need(exact(grant, TRANSITION_GRANT) and type(grant["schemaVersion"]) is int and grant["schemaVersion"] == 1 and
         grant["machineId"] == policy["machineId"] and grant["slotId"] == current["slotId"] and
         grant["ownerScope"] == current["ownerUserId"] and type(uid) is int and type(gid) is int and
         type(grant["uid"]) is int and type(grant["gid"]) is int and grant["uid"] == uid > 0 and grant["gid"] == gid > 0 and
         match(repository_id, TRANSITION_ID) and grant["repositoryId"] == repository_id and
         grant["sourceCommit"] == current["sourceCommit"] and grant["archiveSha256"] == current["archiveSha256"] and
         grant["expectedCurrent"] == f"releases/release-{prior['sourceCommit']}-{prior['archiveSha256']}" and
         integer(grant["archiveLength"],1) and grant["archiveLength"] <= 128 * 1024 * 1024 and
         hexstr(grant["manifestSha256"],64) and hexstr(grant["bundleSha256"],64) and
         match(grant["runId"],TRANSITION_ID) and match(grant["artifactId"],TRANSITION_ID) and
         type(grant["runAttempt"]) is int and grant["runAttempt"] == 1 and
         match(grant["candidate"], TRANSITION_CANDIDATE) and integer(grant["issuedAt"],1) and
         integer(grant["expiresAt"],1) and 0 < grant["expiresAt"]-grant["issuedAt"] <= 600 and
         integer(now,1) and grant["issuedAt"]*1000 <= now)
    record = {"schemaVersion":1,"sourceCommit":grant["sourceCommit"],"archiveLength":grant["archiveLength"],
              "archiveSha256":grant["archiveSha256"]}
    need(settled == record and installed == record and type(settled["schemaVersion"]) is int and
         type(installed["schemaVersion"]) is int and type(settled["archiveLength"]) is int and type(installed["archiveLength"]) is int)
    # The official installer uses this exact canonical whole-grant digest.
    grant_digest = sha(json.dumps(grant,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii"))
    return {"version":1,"kind":"installed-release-off","nonce":q["nonce"],"priorIntentSha256":q["priorIntentSha256"],
            "priorGeneration":q["priorGeneration"],"binding":current,
            "artifact":{k:grant[k] for k in ("repositoryId","sourceCommit","archiveLength","archiveSha256",
                                             "manifestSha256","bundleSha256","runId","runAttempt","artifactId")},
            "grantSha256":grant_digest,"settledSha256":sha(compact(record)),"observedAtMs":now}


def read_transition_receipt(path, limit):
    with trusted_file(path, mode=0o400) as (f, st):
        need(st.st_gid == 0 and 0 < st.st_size <= limit)
        data = f.read(limit+1)
        need(len(data) == st.st_size)
        return parse(data)


def release_transition(q, policy, state, runtime, assert_off, now):
    # All reads execute under the established exclusive broker state lock and
    # shared maintenance lock. Never dispatch, write a journal, accept a
    # current-matches-claim-only record or fabricate one for a manual install.
    _, current = transition_prior(q, policy, state)
    assert_off()
    artifact = parse(read(CONF / "off-artifact-verifier/policy.v1.json", 4096))
    need(exact(artifact,("repositoryId","sourceCommit")) and artifact["sourceCommit"] == current["sourceCommit"] and
         match(artifact["repositoryId"],TRANSITION_ID))
    candidate_identity = [policy["machineId"],current["slotId"],artifact["repositoryId"],current["sourceCommit"],current["archiveSha256"]]
    journal_key = sha(compact(candidate_identity))
    journal = ROOT / "off-install-journal"
    entry = journal / journal_key
    for p in (journal,entry):
        trusted_dir(p)
        st = p.lstat()
        need(st.st_gid == 0 and stat.S_IMODE(st.st_mode) == 0o700 and st.st_dev == ROOT.lstat().st_dev)
    claim = read_transition_receipt(entry / "claim.json", 8192)
    settled = read_transition_receipt(entry / "settled.json", 4096)
    release = ROOT / ("releases/release-"+current["sourceCommit"]+"-"+current["archiveSha256"])
    installed = parse(read(release / ".vm2-off-install-record.json",4096))
    need(os.readlink(ROOT / "current") == str(release.relative_to(ROOT)))
    assert_off()
    return build_release_transition_witness(q,policy,state,claim,settled,installed,
                                            runtime.pw_uid,runtime.pw_gid,artifact["repositoryId"],now())


def build_release_grant_witness(q, policy, state, grant, actual, uid, gid, repository_id, now):
    # Before the installer runs, the launch policy still binds the OLD release.
    # Reuse the exact predecessor journal validator with the strictly validated
    # future artifact identity only; no future launcher/unit pin is inferred.
    need(exact(grant, TRANSITION_GRANT) and hexstr(grant["sourceCommit"],40) and hexstr(grant["archiveSha256"],64))
    prior_binding = bound(policy["binding"],2)
    next_artifact_binding = {**prior_binding,"sourceCommit":grant["sourceCommit"],"archiveSha256":grant["archiveSha256"]}
    prior, _ = transition_prior(q,{**policy,"binding":next_artifact_binding},state)
    need(prior == prior_binding and q["priorIntent"]["policyRevision"] == policy["policyRevision"] and
         type(grant["schemaVersion"]) is int and grant["schemaVersion"] == 1 and
         grant["machineId"] == policy["machineId"] and grant["slotId"] == prior["slotId"] and
         grant["ownerScope"] == prior["ownerUserId"] and type(uid) is int and type(gid) is int and
         type(grant["uid"]) is int and type(grant["gid"]) is int and grant["uid"] == uid > 0 and grant["gid"] == gid > 0 and
         grant["repositoryId"] == repository_id == "1379020190" and
         grant["expectedCurrent"] == f"releases/release-{prior['sourceCommit']}-{prior['archiveSha256']}" and
         integer(grant["archiveLength"],1) and grant["archiveLength"] <= 128 * 1024 * 1024 and
         hexstr(grant["manifestSha256"],64) and hexstr(grant["bundleSha256"],64) and
         match(grant["runId"],TRANSITION_ID) and match(grant["artifactId"],TRANSITION_ID) and
         type(grant["runAttempt"]) is int and grant["runAttempt"] == 1 and
         match(grant["candidate"],TRANSITION_CANDIDATE) and integer(grant["issuedAt"],1) and
         integer(grant["expiresAt"],1) and 0 < grant["expiresAt"]-grant["issuedAt"] <= 600 and
         integer(now,1) and grant["issuedAt"]*1000 <= now < grant["expiresAt"]*1000)
    keys=("sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256")
    need(exact(actual,keys) and all(type(actual[k]) is type(grant[k]) and actual[k] == grant[k] for k in keys))
    digest=sha(json.dumps(grant,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii"))
    return {"version":1,"kind":"approved-release-off-grant","nonce":q["nonce"],
            "priorIntentSha256":q["priorIntentSha256"],"priorGeneration":q["priorGeneration"],
            "priorBinding":prior,"artifact":{k:grant[k] for k in ("repositoryId",*keys,"runId","runAttempt","artifactId")},
            "grantSha256":digest,"grantExpiresAtMs":grant["expiresAt"]*1000,"observedAtMs":now}


def prove_masked_off_preinstall(prior):
    # The existing official installer requires MASKED, not the loaded/disabled
    # boot broker unit. Do not unmask or call StartUnit during this observation.
    trusted_dir(UNIT_FILE.parent)
    mask=UNIT_FILE.lstat()
    need(stat.S_ISLNK(mask.st_mode) and mask.st_uid==0 and mask.st_nlink==1 and os.readlink(UNIT_FILE)=="/dev/null")
    expected={"LoadState":"masked","ActiveState":"inactive","UnitFileState":"masked","MainPID":"0"}
    raw=command([str(SYSTEMCTL),"--system","show","--all","--property="+",".join(expected),"--",UNIT],3).decode("ascii")
    lines=[l.split("=",1) for l in raw.splitlines()]
    need(len(lines)==len(expected) and all(len(l)==2 for l in lines) and dict(lines)==expected)
    current=ROOT/"current"
    link=current.lstat()
    target=f"releases/release-{prior['sourceCommit']}-{prior['archiveSha256']}"
    need(link.st_uid==0 and stat.S_ISLNK(link.st_mode) and link.st_nlink==1 and os.readlink(current)==target)
    record=parse(read(ROOT/target/".vm2-off-install-record.json",4096))
    need(exact(record,("schemaVersion","sourceCommit","archiveLength","archiveSha256")) and
         type(record["schemaVersion"]) is int and record["schemaVersion"]==1 and
         record["sourceCommit"]==prior["sourceCommit"] and record["archiveSha256"]==prior["archiveSha256"] and
         integer(record["archiveLength"],1))


def release_grant(q, policy, state, runtime, now, pending=False):
    # Root-approved published one-shot grant only. Pending before publication
    # is not authority. The existing maintenance shared lock excludes installation.
    need(policy["schemaVersion"]==2 and policy["enabled"] is True)
    prior=bound(policy["binding"],2)
    prove_masked_off_preinstall(prior)
    grant_path=CONF/("off-install-once.pending.json" if pending else "off-install-once.v1.json")
    if pending: need(not os.path.lexists(CONF/"off-install-once.v1.json"))
    grant=read_transition_receipt(grant_path,8192)
    need(exact(grant,TRANSITION_GRANT) and match(grant["candidate"],TRANSITION_CANDIDATE))
    host=parse(read(CONF/"off-install-policy.v1.json",4096))
    need(exact(host,("schemaVersion","enabled","machineId","uid","gid","nodeSha256","verifierSha256")) and
         type(host["schemaVersion"]) is int and host["schemaVersion"]==1 and host["enabled"] is False and
         host["machineId"]==policy["machineId"] and host["uid"]==runtime.pw_uid and host["gid"]==runtime.pw_gid)
    slot=parse(read(CONF/"snap-browser.json",4096))
    need(slot.get("uid")==runtime.pw_uid and slot.get("slotId")=="auxiliary" and slot.get("ownerScope")==prior["ownerUserId"])
    artifact_path=CONF/"off-artifact-verifier/policy.v1.json"
    artifact=parse(read(artifact_path,4096))
    need(exact(artifact,("repositoryId","sourceCommit")) and artifact["repositoryId"]=="1379020190" and
         artifact["sourceCommit"]==grant["sourceCommit"])
    key=sha(compact([policy["machineId"],prior["slotId"],artifact["repositoryId"],grant["sourceCommit"],grant["archiveSha256"]]))
    journal=ROOT/"off-install-journal"
    trusted_dir(journal)
    need(not os.path.lexists(journal/key))
    candidate=ROOT/"quarantine"/grant["candidate"]
    trusted_dir(candidate)
    verifier=ROOT/"bootstrap/browser-only-vm2-off-artifact.mjs"
    need(sha(read(NODE,192*1024*1024))==host["nodeSha256"] and sha(read(verifier,512*1024))==host["verifierSha256"])
    manifest=candidate/"mcp-vm2-browser-only-off.manifest.json"
    bundle=candidate/"mcp-vm2-browser-only-off.manifest.bundle.json"
    hashes={"manifestSha256":sha(read(manifest,4096)),"bundleSha256":sha(read(bundle,256*1024))}
    # Validate everything except actual archive proof before invoking verifier.
    build_release_grant_witness(q,policy,state,grant,{"sourceCommit":grant["sourceCommit"],
        "archiveLength":grant["archiveLength"],"archiveSha256":grant["archiveSha256"],**hashes},
        runtime.pw_uid,runtime.pw_gid,artifact["repositoryId"],now())
    verified=parse(command([str(NODE),str(verifier),"verify",str(candidate)],30))
    need(verified.get("status")=="verified-off-artifact-only")
    actual={k:verified.get(k) for k in ("sourceCommit","archiveLength","archiveSha256")}
    actual.update(hashes)
    need(hashes=={"manifestSha256":sha(read(manifest,4096)),"bundleSha256":sha(read(bundle,256*1024))} and
         read_transition_receipt(grant_path,8192)==grant and parse(read(artifact_path,4096))==artifact and
         not os.path.lexists(journal/key))
    prove_masked_off_preinstall(prior)
    witness=build_release_grant_witness(q,policy,state,grant,actual,runtime.pw_uid,runtime.pw_gid,artifact["repositoryId"],now())
    if pending:
        need(not os.path.lexists(CONF/"off-install-once.v1.json"))
        witness["kind"]="prepared-release-off-grant"
        witness["candidateKey"]=key
    return witness


OFF_INSTALL_DOMAIN=b"mcp-vm2-off-install-intent/v1\n"
OFF_INSTALL_KEYS=("version","kind","operationId","policyRevision","priorIntent","priorIntentSha256","priorGeneration",
                  "candidateKey","grantSha256","artifact","issuedAtMs","expiresAtMs")
OFF_INSTALL_ARTIFACT=("repositoryId","sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256","runId","runAttempt","artifactId")


def off_install_bytes(v):
    need(exact(v,OFF_INSTALL_KEYS) and type(v["version"]) is int and v["version"]==1 and v["kind"]=="install-off" and
         match(v["operationId"],UUID) and integer(v["policyRevision"],1) and integer(v["priorGeneration"],1) and
         all(hexstr(v[k],64) for k in ("priorIntentSha256","candidateKey","grantSha256")) and integer(v["issuedAtMs"],1) and
         integer(v["expiresAtMs"],1) and 0<v["expiresAtMs"]-v["issuedAtMs"]<=MAX_INTENT_MS)
    old=v["priorIntent"]
    need(old["version"]==2 and sha(intent_bytes(old))==v["priorIntentSha256"] and
         old["operationId"]!=v["operationId"] and old["policyRevision"]==v["policyRevision"] and
         old["priorGeneration"]+1==v["priorGeneration"] and v["issuedAtMs"]>=old["expiresAtMs"])
    a=v["artifact"]
    need(exact(a,OFF_INSTALL_ARTIFACT) and a["repositoryId"]=="1379020190" and hexstr(a["sourceCommit"],40) and
         a["sourceCommit"]!=old["binding"]["sourceCommit"] and integer(a["archiveLength"],1) and
         a["archiveLength"]<=128*1024*1024 and all(hexstr(a[k],64) for k in ("archiveSha256","manifestSha256","bundleSha256")) and
         a["archiveSha256"]!=old["binding"]["archiveSha256"] and match(a["runId"],TRANSITION_ID) and
         match(a["artifactId"],TRANSITION_ID) and type(a["runAttempt"]) is int and a["runAttempt"]==1)
    # Nested previous intent already canonical by digest; reconstruct order. Its
    # exact current binding is compared again immediately before root publication.
    canonical={k:v[k] for k in OFF_INSTALL_KEYS}
    canonical["priorIntent"]=parse(intent_bytes(old)[len(BOOT_DOMAIN):])
    canonical["artifact"]={k:a[k] for k in OFF_INSTALL_ARTIFACT}
    return OFF_INSTALL_DOMAIN+compact(canonical)


OFF_PREPARE_DOMAIN=b"mcp-vm2-off-prepare-grant/v1\n"
OFF_PREPARE_KEYS=("version","kind","operationId","policyRevision","acquisitionOperationId","acquisitionPlanSha256","priorIntent","priorIntentSha256","priorGeneration","artifact","catalogContractRevision","issuedAtMs","expiresAtMs")
def off_prepare_bytes(v):
    need(exact(v,OFF_PREPARE_KEYS) and type(v["version"]) is int and v["version"]==1 and v["kind"]=="prepare-off-install-grant" and
         match(v["operationId"],UUID) and match(v["acquisitionOperationId"],UUID) and v["operationId"]!=v["acquisitionOperationId"] and integer(v["policyRevision"],1) and integer(v["priorGeneration"],1) and
         all(hexstr(v[k],64) for k in ("priorIntentSha256","acquisitionPlanSha256","catalogContractRevision")) and integer(v["issuedAtMs"],1) and
         integer(v["expiresAtMs"],1) and 0<v["expiresAtMs"]-v["issuedAtMs"]<=MAX_INTENT_MS)
    old=v["priorIntent"]
    need(old["version"]==2 and sha(intent_bytes(old))==v["priorIntentSha256"] and
         old["operationId"]!=v["operationId"] and old["policyRevision"]==v["policyRevision"] and
         old["priorGeneration"]+1==v["priorGeneration"] and v["issuedAtMs"]>=old["expiresAtMs"])
    a=v["artifact"]
    need(exact(a,OFF_INSTALL_ARTIFACT) and a["repositoryId"]=="1379020190" and hexstr(a["sourceCommit"],40) and
         a["sourceCommit"]!=old["binding"]["sourceCommit"] and integer(a["archiveLength"],1) and
         a["archiveLength"]<=128*1024*1024 and all(hexstr(a[k],64) for k in ("archiveSha256","manifestSha256","bundleSha256")) and
         a["archiveSha256"]!=old["binding"]["archiveSha256"] and match(a["runId"],TRANSITION_ID) and
         match(a["artifactId"],TRANSITION_ID) and type(a["runAttempt"]) is int and a["runAttempt"]==1)
    # Nested previous intent already canonical by digest; reconstruct order. Its
    # exact current binding is compared again immediately before root publication.
    canonical={k:v[k] for k in OFF_PREPARE_KEYS}
    canonical["priorIntent"]=parse(intent_bytes(old)[len(BOOT_DOMAIN):])
    canonical["artifact"]={k:a[k] for k in OFF_INSTALL_ARTIFACT}
    return OFF_PREPARE_DOMAIN+compact(canonical)


def execute_off_install_once(v,policy,prepared,reserve,fixed,now):
    body=off_install_bytes(v)
    def current():
        need(policy["schemaVersion"]==2 and policy["enabled"] is True and policy["policyRevision"]==v["policyRevision"] and
             policy["binding"]==v["priorIntent"]["binding"] and v["issuedAtMs"]<=now()<v["expiresAtMs"] and
             now()<prepared["grantExpiresAtMs"] and v["expiresAtMs"]<=prepared["grantExpiresAtMs"])
    current()
    need(prepared["kind"]=="prepared-release-off-grant" and prepared["priorIntentSha256"]==v["priorIntentSha256"] and
         prepared["priorGeneration"]==v["priorGeneration"] and prepared["priorBinding"]==v["priorIntent"]["binding"] and
         prepared["candidateKey"]==v["candidateKey"] and prepared["grantSha256"]==v["grantSha256"] and prepared["artifact"]==v["artifact"])
    reserve(v["operationId"],sha(body)) # fsync before any publish or install.
    try:
        current()
        need(parse(fixed("--publish-off-once-grant",v["candidateKey"],v["grantSha256"]))=={"state":"published_unclaimed"})
        current()
        need(parse(fixed("--inspect-off-once",v["candidateKey"],v["grantSha256"]))=={"state":"published_unclaimed"})
        current()
        a=v["artifact"]
        expected=f"VM2_RELEASE_INSTALLED_OFF:release-{a['sourceCommit']}-{a['archiveSha256']}\n".encode("ascii")
        need(fixed("--install-verified-off-once",v["candidateKey"],v["grantSha256"])==expected)
        # Once begun, official installer maintains its own grant/claim/settled
        # deadline. A successful response still requires exact root readback.
        need(parse(fixed("--inspect-off-once",v["candidateKey"],v["grantSha256"]))=={"state":"installed_off"})
        return {"version":1,"status":"installed-off","operationId":v["operationId"],"intentSha256":sha(body),
                "candidateKey":v["candidateKey"],"grantSha256":v["grantSha256"]}
    except (Refused,OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError) as e:
        # Never repeat or auto-revoke after a potentially committed root effect.
        raise Uncertain() from e


OFF_INSTALL_UNIT="mcp-vm2-off-install.service"
OFF_INSTALL_UNIT_PATH=Path("/etc/systemd/system")/OFF_INSTALL_UNIT
OFF_INSTALL_SCOPE=CONF/"off-install-broker-policy.v1.json"
OFF_INSTALLER=ROOT/"bootstrap/install-browser-only-vm2-off.py"
OFF_INSTALL_DIR=STATE/"off-install-operations"
OFF_INSTALL_COMPLETION_MS=240_000


def off_install_scope():
    scope=parse(read(OFF_INSTALL_SCOPE,4096,0o600))
    need(exact(scope,("schemaVersion","enabled","prepareEnabled","readmissionEnabled","installerSha256","helperSha256","unitSha256","unitTemplateSha256")) and
         type(scope["schemaVersion"]) is int and scope["schemaVersion"]==1 and scope["enabled"] is True and
         type(scope["prepareEnabled"]) is bool and type(scope["readmissionEnabled"]) is bool and
         all(hexstr(scope[k],64) for k in ("installerSha256","helperSha256","unitSha256","unitTemplateSha256")) and
         sha(read(OFF_INSTALLER,512*1024))==scope["installerSha256"] and
         sha(read(BROKER,512*1024))==scope["helperSha256"] and
         sha(read(OFF_INSTALL_UNIT_PATH,16*1024))==scope["unitSha256"])
    return scope


def verified_off_readmission_catalog(v,prepared,policy):
    # Historical prep permit is evidence, not a live install permit. The live
    # install claim and existing official fresh pending proof authorize effects.
    d=install_state_dir();grant=v["grantSha256"]
    need(hexstr(grant,64) and prepared["grantSha256"]==grant and prepared["candidateKey"]==v["candidateKey"])
    link=install_record(d/("prepare-by-grant-"+grant+".json"))
    need(exact(link,("version","status","operationId","intentSha256","candidateKey","grantSha256","catalogContractRevision")) and
         link["version"]==1 and link["status"]=="pending-prepared" and link["candidateKey"]==v["candidateKey"] and
         link["grantSha256"]==grant and match(link["operationId"],UUID) and hexstr(link["intentSha256"],64) and
         hexstr(link["catalogContractRevision"],64))
    op=link["operationId"];result=install_record(d/(op+".prepare.result.json"))
    need(result=={k:v for k,v in link.items() if k!="catalogContractRevision"})
    row=install_record(d/(op+".prepare.json"));p=row["intent"];body=off_prepare_bytes(p)
    need(sha(body)==row["intentSha256"]==link["intentSha256"] and p["operationId"]==op and
         all(p[k]==v[k] for k in ("policyRevision","priorIntent","priorIntentSha256","priorGeneration","artifact")) and
         p["priorIntent"]["binding"]==policy["binding"] and p["catalogContractRevision"]==link["catalogContractRevision"])
    key=read(CONF/"launch-issuer.spki.der",44,0o644);need(sha(key)==policy["issuerSpkiSha256"]);verify_signature(key,body,row["signature"])
    acquisition=parse(read(STATE/"off-acquisition-operations"/(p["acquisitionOperationId"]+".result.json"),4096,0o600))
    a=p["artifact"]
    need(acquisition=={"version":1,"status":"candidate-verified-off","operationId":p["acquisitionOperationId"],
        "planSha256":p["acquisitionPlanSha256"],"artifact":a,"catalogContractRevision":p["catalogContractRevision"],
        "candidate":"candidate-"+a["sourceCommit"]+"-"+a["archiveSha256"][:16]})
    return p["catalogContractRevision"]


# The ordinary signed release only rotates release metadata. It cannot
# replace any privileged bootstrap, service definition, extension identity,
# owner policy, issuer, enrollment or kernel qualifier.
NATIVE_UNIT_TEMPLATE=ROOT/"bootstrap/mcp-vm2-browser-only.service.in"
BOOT_POLICY=CONF/"launch-broker-policy.v1.json"
READMISSION_CREDENTIALS=(
    (b"vm2-enrollment",b"@VM2_ENROLLMENT_CREDENTIAL_FILE@"),
    (b"vm2-ed25519-pkcs8",b"@VM2_ED25519_CREDENTIAL_FILE@"),
    (b"vm2-ingress-token",b"@VM2_INGRESS_CREDENTIAL_FILE@"),
)

def render_readmission_unit(template,prior_unit):
    need(isinstance(template,bytes) and isinstance(prior_unit,bytes) and
         0<len(template)<=65536 and 0<len(prior_unit)<=65536 and template.endswith(b"\n"))
    for name,placeholder in READMISSION_CREDENTIALS:
        prefix=b"LoadCredential="+name+b":"
        matches=[line[len(prefix):] for line in prior_unit.splitlines() if line.startswith(prefix)]
        need(len(matches)==1 and re.fullmatch(rb"/etc/mcp-vm2/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*",matches[0]) is not None and
             all(part not in (b".",b"..") for part in matches[0].split(b"/")) and
             template.splitlines().count(prefix+placeholder)==1 and template.count(placeholder)==1)
        if name==b"vm2-ingress-token":
            template=template.replace(prefix+placeholder+b"\n",
                prefix+placeholder+b"\nLoadCredential=vm2-native-runtime:"+os.fsencode(NATIVE_CONFIG)+b"\n")
        template=template.replace(placeholder,matches[0])
    need(template.splitlines().count(b"LoadCredential=vm2-native-runtime:"+os.fsencode(NATIVE_CONFIG))==1 and
         not re.search(rb"@VM2_[A-Z0-9_]+@",template))
    return template

def readmission_metadata(old_config,policy,v,revision):
    binding=policy["binding"];artifact=v["artifact"]
    need(policy["schemaVersion"]==2 and binding==v["priorIntent"]["binding"] and
         hexstr(revision,64) and old_config["sourceCommit"]==binding["sourceCommit"] and
         old_config["archiveSha256"]==binding["archiveSha256"])
    future={**binding,"sourceCommit":artifact["sourceCommit"],"archiveSha256":artifact["archiveSha256"]}
    future=bound(future,2)
    return ({**policy,"binding":future},
            {**old_config,"sourceCommit":future["sourceCommit"],"archiveSha256":future["archiveSha256"],
             "catalogContractRevision":revision})

def readmission_inputs(v,policy,scope,revision):
    # Must already be masked by genuine acquisition, which kept the trusted
    # root-pinned prior unit. Never accept paths or template bytes from a request.
    acq=STATE/"off-acquisition-operations"
    marker=read(acq/"maintenance.active.json",4096,0o600)
    m=parse(marker)
    old_config_bytes,old_config=native_deployment_config(policy)
    future,config=readmission_metadata(old_config,policy,v,revision)
    need(scope["prepareEnabled"] is True and scope["readmissionEnabled"] is True and
         acquisition_maintenance_allows_boot(future["binding"],m))
    evidence=parse(read(acq/(m["operationId"]+".result.json"),4096,0o600))
    need(evidence.get("catalogContractRevision")==revision and evidence.get("artifact")==v["artifact"])
    prior_unit=read(acq/(m["operationId"]+".unit.before"),65536,0o400)
    template=read(NATIVE_UNIT_TEMPLATE,65536,0o444)
    qualifier=read(NATIVE_QUALIFIER_UNIT,65536)
    old_policy=read(BOOT_POLICY,8192,0o600)
    need(parse(old_policy)==policy and sha(template)==scope["unitTemplateSha256"] and
         sha(prior_unit)==policy["binding"]["unitSha256"] and
         sha(read(LAUNCHER,65536))==policy["binding"]["launcherSha256"] and
         sha(qualifier)==old_config["qualifierUnitSha256"])
    unit=render_readmission_unit(template,prior_unit)
    # Normal releases do not silently change privileged unit contents. Render
    # and verify even when the bytes are unchanged; never copy the backup.
    need(sha(unit)==future["binding"]["unitSha256"])
    return (marker,old_policy,old_config_bytes,future,config,unit)

def masked_identity():
    trusted_dir(UNIT_FILE.parent)
    st=UNIT_FILE.lstat()
    need(stat.S_ISLNK(st.st_mode) and st.st_uid==st.st_gid==0 and st.st_nlink==1 and
         os.readlink(UNIT_FILE)=="/dev/null")
    return (st.st_dev,st.st_ino,st.st_ctime_ns)

def readmission_mask_idle(binding):
    before=masked_identity()
    prove_masked_off_preinstall(binding)
    want={"ActiveState":"inactive","SubState":"dead","LoadState":"masked","MainPID":"0",
          "UnitFileState":"masked","TriggeredBy":"","DropInPaths":"","NeedDaemonReload":"no"}
    raw=command([str(SYSTEMCTL),"--system","show","--all","--property="+",".join([*want,"Job"]),"--",UNIT],3)
    rows=[line.split("=",1) for line in raw.decode("ascii").splitlines()]
    data=dict(rows)
    need(len(rows)==len(want)+1 and exact(data,(*want,"Job")) and all(data[k]==x for k,x in want.items()) and
         data["Job"] in ("","0") and masked_identity()==before)
    return before

def readmission_replace(path,buf,mode,recheck):
    trusted_dir(path.parent)
    fd,tmp=tempfile.mkstemp(dir=path.parent,prefix=".vm2-readmission-")
    try:
        with os.fdopen(fd,"wb") as out:
            os.fchmod(out.fileno(),mode);out.write(buf);out.flush();os.fsync(out.fileno())
        recheck()
        os.replace(tmp,path)
        parent=os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        try: os.fsync(parent)
        finally: os.close(parent)
        need(read(path,max(1,len(buf)),mode)==buf)
    finally: Path(tmp).unlink(missing_ok=True)

def finish_off_readmission(v,row,scope,policy,state,runtime,uid,prepared,revision,now):
    # Existing operation.lock EX spans the entire fixed root install service.
    # Take maintenance EX only after the official installer relinquishes it.
    op=v["operationId"];d=install_state_dir()
    with locked(ROOT/"maintenance.lock",fcntl.LOCK_EX,0o440,runtime.pw_gid):
        need(now()<row["completionExpiresAtMs"] and load_policy(uid)==policy and off_install_scope()==scope and
             readmission_inputs(v,policy,scope,revision)==prepared and
             install_record(d/"active.json")=={"version":1,"operationId":op,"intentSha256":row["intentSha256"]})
        marker,old_policy,old_config,future,config,unit=prepared
        binding=future["binding"]
        original_mask=readmission_mask_idle(binding)
        def masked():
            need(now()<row["completionExpiresAtMs"] and masked_identity()==original_mask and
                 read(STATE/"off-acquisition-operations/maintenance.active.json",4096,0o600)==marker)
        prior={"nonce":op,"priorIntent":v["priorIntent"],"priorIntentSha256":v["priorIntentSha256"],"priorGeneration":v["priorGeneration"]}
        settled=release_transition(prior,future,state,runtime,masked,now)
        need(settled["artifact"]==v["artifact"] and settled["grantSha256"]==v["grantSha256"] and
             sha(compact([future["machineId"],binding["slotId"],v["artifact"]["repositoryId"],
                          binding["sourceCommit"],binding["archiveSha256"]]))==v["candidateKey"])
        config_bytes=compact(config)+b"\n";policy_bytes=compact(future)+b"\n"
        receipt={"version":1,"state":"prepared-off-readmission","operationId":op,"intentSha256":row["intentSha256"],
                 "sourceCommit":binding["sourceCommit"],"archiveSha256":binding["archiveSha256"],
                 "catalogContractRevision":revision,"launcherSha256":binding["launcherSha256"],
                 "unitSha256":binding["unitSha256"],"qualifierUnitSha256":config["qualifierUnitSha256"],
                 "runtimeConfigSha256":sha(config_bytes),"policySha256":sha(policy_bytes)}
        immutable_install_record(d/(op+".readmission.started.json"),receipt)
        def config_cas():
            masked()
            need(read(NATIVE_CONFIG,4096,0o400)==old_config and read(BOOT_POLICY,8192,0o600)==old_policy)
        readmission_replace(NATIVE_CONFIG,config_bytes,0o400,config_cas)
        def policy_cas():
            masked()
            need(read(NATIVE_CONFIG,4096,0o400)==config_bytes and read(BOOT_POLICY,8192,0o600)==old_policy)
        readmission_replace(BOOT_POLICY,policy_bytes,0o600,policy_cas)
        def unit_cas():
            masked()
            need(read(NATIVE_CONFIG,4096,0o400)==config_bytes and read(BOOT_POLICY,8192,0o600)==policy_bytes)
        readmission_replace(UNIT_FILE,unit,0o644,unit_cas)
        command([str(SYSTEMCTL),"--system","daemon-reload"],5)
        # This named unit stays inactive/disabled with no drop-ins, no triggers,
        # no queued job and no startup. The real verifier runs only OFF mode.
        need(now()<row["completionExpiresAtMs"] and load_policy(uid)==future and off_install_scope()==scope)
        native_qualifier_pinned(future)
        validate_host(future,runtime,now())
        need(now()<row["completionExpiresAtMs"] and
             read(NATIVE_CONFIG,4096,0o400)==config_bytes and read(BOOT_POLICY,8192,0o600)==policy_bytes and
             read(UNIT_FILE,65536,0o644)==unit)
        systemd_off()
        immutable_install_record(d/(op+".readmission.json"),{**receipt,"state":"readmitted-off"})


def off_install_unit_idle():
    expected={"LoadState":"loaded","ActiveState":"inactive","SubState":"dead","MainPID":"0",
              "FragmentPath":str(OFF_INSTALL_UNIT_PATH),"DropInPaths":"","NeedDaemonReload":"no"}
    raw=command([str(SYSTEMCTL),"--system","show","--all","--property="+",".join(expected),"--",OFF_INSTALL_UNIT],3).decode("ascii")
    rows=[line.split("=",1) for line in raw.splitlines()]
    need(len(rows)==len(expected) and all(len(r)==2 for r in rows) and dict(rows)==expected)


def install_state_dir():
    trusted_dir(OFF_INSTALL_DIR)
    st=OFF_INSTALL_DIR.lstat()
    need(st.st_gid==0 and stat.S_IMODE(st.st_mode)==0o700 and st.st_dev==STATE.lstat().st_dev)
    return OFF_INSTALL_DIR


def flush_install_dir():
    d=os.open(install_state_dir(),os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try: os.fsync(d)
    finally: os.close(d)


def immutable_install_record(path,row):
    need(path.parent==install_state_dir())
    data=compact(row)+b"\n"
    need(0<len(data)<=16384)
    try:
        fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    except FileExistsError as e:
        raise Uncertain() from e
    try:
        with os.fdopen(fd,"wb") as f:
            need(f.write(data)==len(data));f.flush();os.fsync(f.fileno())
        flush_install_dir()
    except (OSError,Refused) as e:
        raise Uncertain() from e


def install_record(path):
    with trusted_file(path,mode=0o600) as (f,st):
        need(st.st_gid==0 and 0<st.st_size<=16384)
        data=f.read(16385)
        need(len(data)==st.st_size)
        return parse(data)


def off_install_result(v,digest,status):
    return {"version":1,"status":status,"operationId":v["operationId"],"intentSha256":digest,
            "candidateKey":v["candidateKey"],"grantSha256":v["grantSha256"]}


def dispatch_off_install_claim(v,signature,scope,prepared,now,start):
    # First immutable signed reservation, then a single active pointer; no
    # overwriting or deleting an older operation record, even on ambiguity.
    current=now();body=off_install_bytes(v);digest=sha(body)
    need(v["issuedAtMs"]<=current<v["expiresAtMs"] and current<prepared["grantExpiresAtMs"] and
         v["candidateKey"]==prepared["candidateKey"] and v["grantSha256"]==prepared["grantSha256"] and
         v["artifact"]==prepared["artifact"])
    d=install_state_dir();op=v["operationId"];active=d/"active.json"
    need(not os.path.lexists(active))
    row={"version":1,"state":"reserved-no-repeat","intent":v,"signature":signature,"intentSha256":digest,
         "scope":scope,"prepared":prepared,"claimAtMs":current,"completionExpiresAtMs":current+OFF_INSTALL_COMPLETION_MS}
    immutable_install_record(d/(op+".json"),row)
    try:
        immutable_install_record(active,{"version":1,"operationId":op,"intentSha256":digest})
        need(now()<v["expiresAtMs"])
        start()
        return off_install_result(v,digest,"install-dispatched")
    except (Refused,OSError,ValueError,subprocess.SubprocessError) as e:
        raise Uncertain() from e


def read_off_install_claim(q):
    need(exact(q,("operationId","intentSha256","candidateKey","grantSha256")) and match(q["operationId"],UUID) and
         all(hexstr(q[k],64) for k in ("intentSha256","candidateKey","grantSha256")))
    d=install_state_dir();row=install_record(d/(q["operationId"]+".json"))
    need(exact(row,("version","state","intent","signature","intentSha256","scope","prepared","claimAtMs","completionExpiresAtMs")) and
         row["version"]==1 and row["state"]=="reserved-no-repeat" and row["intentSha256"]==q["intentSha256"] and
         integer(row["claimAtMs"],1) and row["completionExpiresAtMs"]==row["claimAtMs"]+OFF_INSTALL_COMPLETION_MS)
    v=row["intent"]
    need(sha(off_install_bytes(v))==q["intentSha256"] and all(v[k]==q[k] for k in ("operationId","candidateKey","grantSha256")))
    return row


def off_install_status(q,now):
    row=read_off_install_claim(q);v=row["intent"];d=install_state_dir();digest=row["intentSha256"]
    result=d/(v["operationId"]+".result.json")
    if os.path.lexists(result):
        value=install_record(result)
        ready=install_record(d/(v["operationId"]+".readmission.json"))
        need(value==off_install_result(v,digest,"installed-off") and ready.get("state")=="readmitted-off" and
             ready.get("operationId")==v["operationId"] and ready.get("intentSha256")==digest and
             ready.get("sourceCommit")==v["artifact"]["sourceCommit"] and
             ready.get("archiveSha256")==v["artifact"]["archiveSha256"])
        active=d/"active.json"
        expected={"version":1,"operationId":v["operationId"],"intentSha256":digest}
        try:
            # Nonblocking: only publish terminal success after the same writer
            # has durably removed active and released its exclusive lock.
            with locked(STATE/"operation.lock",fcntl.LOCK_SH,0o600):
                if not os.path.lexists(active):
                    return value
                same=install_record(active)==expected
        except BlockingIOError:
            same=True
        if same and now()<row["completionExpiresAtMs"]:
            return off_install_result(v,digest,"install-dispatched")
        return off_install_result(v,digest,"reconciliation-required")
    if now()>=row["completionExpiresAtMs"] or not os.path.lexists(d/"active.json") or install_record(d/"active.json")!={
            "version":1,"operationId":v["operationId"],"intentSha256":digest}:
        return off_install_result(v,digest,"reconciliation-required")
    return off_install_result(v,digest,"install-dispatched")


def run_off_install_operation(req,policy,state,runtime,uid,now):
    need(exact(req,("intent","signature")))
    v=req["intent"];body=off_install_bytes(v)
    need(compact(v)==body[len(OFF_INSTALL_DOMAIN):])
    scope=off_install_scope()
    key=read(CONF/"launch-issuer.spki.der",44,0o644)
    need(sha(key)==policy["issuerSpkiSha256"])
    verify_signature(key,body,req["signature"])
    need(policy["schemaVersion"]==2 and policy["enabled"] is True and policy["policyRevision"]==v["policyRevision"] and
         policy["binding"]==v["priorIntent"]["binding"] and v["issuedAtMs"]<=now()<v["expiresAtMs"])
    q={"nonce":v["operationId"],"priorIntent":v["priorIntent"],"priorIntentSha256":v["priorIntentSha256"],"priorGeneration":v["priorGeneration"]}
    with locked(ROOT/"maintenance.lock",fcntl.LOCK_SH,0o440,runtime.pw_gid):
        prepared=release_grant(q,policy,state,runtime,now,pending=True)
        revision=verified_off_readmission_catalog(v,prepared,policy)
        readmission_inputs(v,policy,scope,revision)
    off_install_unit_idle()
    def start():
        need(load_policy(uid)==policy and off_install_scope()==scope)
        command([str(SYSTEMCTL),"--system","--no-ask-password","--no-block","start","--",OFF_INSTALL_UNIT],5)
    return dispatch_off_install_claim(v,req["signature"],scope,prepared,now,start)


def execute_install_claim(now):
    # Only fixed service execution. Root policy, signed claim, exact unit and
    # immutable predecessor are rechecked before any official install action.
    d=install_state_dir();active=d/"active.json";pointer=install_record(active)
    need(exact(pointer,("version","operationId","intentSha256")) and pointer["version"]==1 and
         match(pointer["operationId"],UUID) and hexstr(pointer["intentSha256"],64))
    claimed=install_record(d/(pointer["operationId"]+".json"))
    v=claimed["intent"]
    q={"operationId":pointer["operationId"],"intentSha256":pointer["intentSha256"],
       "candidateKey":v["candidateKey"],"grantSha256":v["grantSha256"]}
    row=read_off_install_claim(q)
    need(row==claimed and v["issuedAtMs"]<=row["claimAtMs"]<=now()<v["expiresAtMs"])
    scope=off_install_scope()
    need(scope==row["scope"])
    uid=pwd.getpwnam(AUTHORITY).pw_uid;runtime=pwd.getpwnam(ACCOUNT)
    policy=load_policy(uid);state=validate_state(parse(read(STATE/"slot.json",2*1024*1024,0o600)))
    key=read(CONF/"launch-issuer.spki.der",44,0o644)
    need(sha(key)==policy["issuerSpkiSha256"])
    body=off_install_bytes(v);verify_signature(key,body,row["signature"])
    prior={"nonce":v["operationId"],"priorIntent":v["priorIntent"],"priorIntentSha256":v["priorIntentSha256"],"priorGeneration":v["priorGeneration"]}
    with locked(ROOT/"maintenance.lock",fcntl.LOCK_SH,0o440,runtime.pw_gid):
        proof=release_grant(prior,policy,state,runtime,now,pending=True)
    # Fresh proof may differ only in observation timestamp. No publication
    # based on changed candidate or prior root binding.
    need({**proof,"observedAtMs":row["prepared"]["observedAtMs"]}==row["prepared"])
    revision=verified_off_readmission_catalog(v,proof,policy)
    ready=readmission_inputs(v,policy,scope,revision)
    python=Path("/usr/bin/python3").resolve(strict=True)
    def reserve(op,digest):
        need(op==v["operationId"] and digest==row["intentSha256"] and install_record(active)==pointer)
        immutable_install_record(d/(op+".started.json"),{"version":1,"operationId":op,"intentSha256":digest})
    def fixed(flag,candidate,digest):
        need(flag in ("--publish-off-once-grant","--inspect-off-once","--install-verified-off-once") and
             candidate==v["candidateKey"] and digest==v["grantSha256"] and
             load_policy(uid)==policy and off_install_scope()==scope and now()<row["completionExpiresAtMs"])
        with trusted_file(python):
            return command([str(python),"-I","-S","-B",str(OFF_INSTALLER),flag,candidate,digest],
                           max(1,min(180 if flag=="--install-verified-off-once" else 10,
                               (row["completionExpiresAtMs"]-now())//1000)))
    result=execute_off_install_once(v,policy,proof,reserve,fixed,now)
    finish_off_readmission(v,row,scope,policy,state,runtime,uid,ready,revision,now)
    immutable_install_record(d/(v["operationId"]+".result.json"),result)
    # Only confirmed official result permits removing active POINTER. All
    # claim/started/result records remain immutable; no automatic rollback.
    need(install_record(active)==pointer)
    active.unlink();flush_install_dir()



def prepare_root_evidence(v,policy,state,runtime,now):
    old=v["priorIntent"]["binding"];a=v["artifact"]
    need(policy["schemaVersion"]==2 and policy["enabled"] is True and policy["binding"]==old and
         v["policyRevision"]==policy["policyRevision"] and v["issuedAtMs"]<=now()<v["expiresAtMs"])
    q={"nonce":v["operationId"],"priorIntent":v["priorIntent"],"priorIntentSha256":v["priorIntentSha256"],"priorGeneration":v["priorGeneration"]}
    transition_prior(q,{**policy,"binding":{**old,"sourceCommit":a["sourceCommit"],"archiveSha256":a["archiveSha256"]}},state)
    prove_masked_off_preinstall(old)
    acq=STATE/"off-acquisition-operations";op=v["acquisitionOperationId"]
    marker=parse(read(acq/"maintenance.active.json",4096,0o600))
    need(marker=={"version":1,"operationId":op,"planSha256":v["acquisitionPlanSha256"],"sourceCommit":a["sourceCommit"],"archiveSha256":a["archiveSha256"]})
    candidate="candidate-"+a["sourceCommit"]+"-"+a["archiveSha256"][:16]
    result=parse(read(acq/(op+".result.json"),4096,0o600))
    need(result=={"version":1,"status":"candidate-verified-off","operationId":op,"planSha256":v["acquisitionPlanSha256"],
                  "artifact":a,"catalogContractRevision":v["catalogContractRevision"],"candidate":candidate})
    pin=parse(read(CONF/"off-artifact-verifier/policy.v1.json",4096))
    need(pin=={"repositoryId":a["repositoryId"],"sourceCommit":a["sourceCommit"]})
    host=parse(read(CONF/"off-install-policy.v1.json",4096));slot=parse(read(CONF/"snap-browser.json",4096))
    verifier=ROOT/"bootstrap/browser-only-vm2-off-artifact.mjs"
    need(host.get("enabled") is False and host.get("machineId")==policy["machineId"] and host.get("uid")==runtime.pw_uid and
         host.get("gid")==runtime.pw_gid and slot.get("slotId")=="auxiliary" and slot.get("ownerScope")==old["ownerUserId"] and
         slot.get("uid")==runtime.pw_uid and sha(read(NODE,192*1024*1024))==host.get("nodeSha256") and
         sha(read(verifier,512*1024))==host.get("verifierSha256"))
    directory=ROOT/"quarantine"/candidate;trusted_dir(directory)
    need(sha(read(directory/"mcp-vm2-browser-only-off.manifest.json",4096))==a["manifestSha256"] and
         sha(read(directory/"mcp-vm2-browser-only-off.manifest.bundle.json",256*1024))==a["bundleSha256"])
    return candidate,verifier


def prep_status(q,now):
    need(exact(q,("operationId","intentSha256")) and match(q["operationId"],UUID) and hexstr(q["intentSha256"],64))
    d=install_state_dir();op=q["operationId"];row=install_record(d/(op+".prepare.json"))
    need(row["intentSha256"]==q["intentSha256"] and sha(off_prepare_bytes(row["intent"]))==q["intentSha256"])
    result=d/(op+".prepare.result.json")
    if os.path.lexists(result):
        value=install_record(result)
        need(value["operationId"]==op and value["intentSha256"]==q["intentSha256"] and value["status"]=="pending-prepared")
        return value
    status="prepare-dispatched" if now()<row["intent"]["expiresAtMs"]+120_000 and os.path.lexists(d/"active.json") and install_record(d/"active.json")=={"version":1,"kind":"prepare","operationId":op,"intentSha256":q["intentSha256"]} else "reconciliation-required"
    return {"version":1,"status":status,**q}


def run_prepare_operation(req,policy,state,runtime,uid,now):
    need(exact(req,("intent","signature")))
    v=req["intent"];body=off_prepare_bytes(v);digest=sha(body);scope=off_install_scope()
    need(scope["prepareEnabled"] is True and compact(v)==body[len(OFF_PREPARE_DOMAIN):])
    key=read(CONF/"launch-issuer.spki.der",44,0o644);need(sha(key)==policy["issuerSpkiSha256"]);verify_signature(key,body,req["signature"])
    with locked(ROOT/"maintenance.lock",fcntl.LOCK_SH,0o440,runtime.pw_gid):
        prepare_root_evidence(v,policy,state,runtime,now)
    off_install_unit_idle()
    d=install_state_dir();op=v["operationId"];active=d/"active.json"
    need(not os.path.lexists(active) and now()<v["expiresAtMs"])
    row={"version":1,"intent":v,"signature":req["signature"],"intentSha256":digest,"scope":scope}
    immutable_install_record(d/(op+".prepare.json"),row)
    try:
        immutable_install_record(active,{"version":1,"kind":"prepare","operationId":op,"intentSha256":digest})
        need(now()<v["expiresAtMs"] and load_policy(uid)==policy and off_install_scope()==scope)
        command([str(SYSTEMCTL),"--system","--no-ask-password","--no-block","start","--",OFF_INSTALL_UNIT],5)
        return {"version":1,"status":"prepare-dispatched","operationId":op,"intentSha256":digest}
    except (Refused,OSError,ValueError,subprocess.SubprocessError) as e:raise Uncertain() from e


def execute_prepare_claim(pointer,now):
    d=install_state_dir();active=d/"active.json";op=pointer["operationId"]
    need(exact(pointer,("version","kind","operationId","intentSha256")) and pointer["version"]==1 and pointer["kind"]=="prepare" and match(op,UUID))
    row=install_record(d/(op+".prepare.json"));v=row["intent"]
    body=off_prepare_bytes(v);digest=sha(body)
    need(pointer["intentSha256"]==row["intentSha256"]==digest and v["operationId"]==op)
    scope=off_install_scope();need(scope==row["scope"] and scope["prepareEnabled"] is True)
    uid=pwd.getpwnam(AUTHORITY).pw_uid;runtime=pwd.getpwnam(ACCOUNT)
    policy=load_policy(uid);state=validate_state(parse(read(STATE/"slot.json",2*1024*1024,0o600)))
    key=read(CONF/"launch-issuer.spki.der",44,0o644);need(sha(key)==policy["issuerSpkiSha256"]);verify_signature(key,body,row["signature"])
    with locked(ROOT/"maintenance.lock",fcntl.LOCK_EX,0o440,runtime.pw_gid):
        candidate,verifier=prepare_root_evidence(v,policy,state,runtime,now);a=v["artifact"];old=v["priorIntent"]["binding"]
        verified=parse(command([str(NODE),str(verifier),"verify",str(ROOT/"quarantine"/candidate)],max(1,min(30,(v["expiresAtMs"]-now())//1000))))
        need(verified.get("status")=="verified-off-artifact-only" and all(verified.get(k)==a[k] for k in ("sourceCommit","archiveLength","archiveSha256")))
        need(prepare_root_evidence(v,policy,state,runtime,now)==(candidate,verifier) and install_record(active)==pointer)
        pending=CONF/"off-install-once.pending.json";published=CONF/"off-install-once.v1.json"
        need(not os.path.lexists(pending) and not os.path.lexists(published) and now()<v["expiresAtMs"])
        issued=now()//1000
        grant={"schemaVersion":1,"machineId":policy["machineId"],"uid":runtime.pw_uid,"gid":runtime.pw_gid,
          "slotId":"auxiliary","ownerScope":old["ownerUserId"],**a,"candidate":candidate,
          "expectedCurrent":"releases/release-"+old["sourceCommit"]+"-"+old["archiveSha256"],"issuedAt":issued,"expiresAt":issued+600}
        candidate_key=sha(compact([grant[k] for k in ("machineId","slotId","repositoryId","sourceCommit","archiveSha256")]))
        grant_sha=sha(json.dumps(grant,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii"))
        trusted_dir(ROOT/"off-install-journal");need(not os.path.lexists(ROOT/"off-install-journal"/candidate_key))
        immutable_install_record(d/(op+".prepare.started.json"),{"version":1,"operationId":op,"intentSha256":digest})
        # Exact O_EXCL root0400 pending; never arm, publish, overwrite or invoke installer.
        fd=os.open(pending,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o400)
        with os.fdopen(fd,"wb") as out:
            out.write(compact(grant)+b"\n");out.flush();os.fsync(out.fileno())
        fd=os.open(CONF,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:os.fsync(fd)
        finally:os.close(fd)
        need(parse(read(pending,8192,0o400))==grant and not os.path.lexists(published))
        result={"version":1,"status":"pending-prepared","operationId":op,"intentSha256":digest,"candidateKey":candidate_key,"grantSha256":grant_sha}
        immutable_install_record(d/("prepare-by-grant-"+grant_sha+".json"),{**result,"catalogContractRevision":v["catalogContractRevision"]})
        immutable_install_record(d/(op+".prepare.result.json"),result)
        need(install_record(active)==pointer);active.unlink();flush_install_dir()

def install_service_main():
    need(sys.platform=="linux" and sys.flags.isolated and sys.argv[1:]==["--run-off-install-claim"] and
         os.geteuid()==os.getegid()==0 and Path(__file__)==BROKER)
    now=lambda:time.time_ns()//1_000_000
    # StartUnit --no-block may wake before broker releases operation.lock.
    # Bounded wait only for this exact lock; no repeated installer execution.
    deadline=now()+3000
    while now()<deadline:
        stack=contextlib.ExitStack()
        try:
            stack.enter_context(locked(STATE/"operation.lock",fcntl.LOCK_EX,0o600))
        except BlockingIOError:
            stack.close();time.sleep(.05);continue
        with stack:
            # Do not catch/retry any error from the actual installer here.
            pointer=install_record(install_state_dir()/"active.json")
            if pointer.get("kind")=="prepare":execute_prepare_claim(pointer,now)
            else:execute_install_claim(now)
            return 0
    raise Uncertain()


def acquisition_maintenance_allows_boot(binding,marker):
    # Immutable real acquisition result must match the next release. Physical
    # current release/unit and independent broker policy still checked by normal
    # validate_host. Uncertainty never unlocks old boot.
    need(exact(marker,("version","operationId","planSha256","sourceCommit","archiveSha256")) and
         type(marker["version"]) is int and marker["version"]==1 and match(marker["operationId"],UUID) and
         hexstr(marker["planSha256"],64) and marker["sourceCommit"]==binding["sourceCommit"] and
         marker["archiveSha256"]==binding["archiveSha256"])
    result=parse(read(STATE/"off-acquisition-operations"/(marker["operationId"]+".result.json"),4096,0o600))
    need(result.get("status")=="candidate-verified-off" and result.get("operationId")==marker["operationId"] and
         result.get("planSha256")==marker["planSha256"] and result.get("artifact",{}).get("sourceCommit")==binding["sourceCommit"] and
         result["artifact"].get("archiveSha256")==binding["archiveSha256"])
    return True


def status(q, policy, state, save, assert_off, now):
    need(exact(q, ("operationId", "intentSha256", "connectionGeneration")) and integer(q["connectionGeneration"]))
    op, digest, gen = q["operationId"], q["intentSha256"], q["connectionGeneration"]
    if state["phase"] == "dispatching":
        raise Uncertain()
    if gen == 0:
        need(op is None and digest is None and state["generation"] == 0 and policy["enabled"] is True)
        assert_off()
        return {"version": policy["schemaVersion"], "kind": "host-off", "policyRevision": policy["policyRevision"],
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


def systemd_failed_before_peer():
    # A precise startup-exit witness, not a generic failure/off conversion.
    # The ordinary dedicated-browser Snap slot probe independently confirms quiescence.
    want={"LoadState":"loaded","ActiveState":"failed","SubState":"failed","MainPID":"0","ControlPID":"0",
          "Result":"exit-code","ExecMainCode":"1","ExecMainStatus":"2","FragmentPath":str(UNIT_FILE),
          "DropInPaths":"","TriggeredBy":"","NeedDaemonReload":"no","User":ACCOUNT,"Restart":"no"}
    extras={"UnitFileState":("disabled","static"),"Job":("","0")}
    raw=command([str(SYSTEMCTL),"--system","show","--all","--property="+",".join([*want,*extras]),"--",UNIT],3).decode("ascii")
    rows=[line.split("=",1) for line in raw.splitlines()]
    need(len(rows)==len(want)+len(extras) and all(len(x)==2 for x in rows))
    observed=dict(rows)
    need(exact(observed,(*want,*extras)) and all(observed[k]==v for k,v in want.items()) and
         all(observed[k] in choices for k,choices in extras.items()))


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


def native_cgroup_identity(uid):
    need(integer(uid, 1))
    # The user-manager service may be delegated to this user. Pin the root
    # owned per-UID slice instead, which is still an ancestor of every pinned
    # browser user-manager scope and excludes the Gateway system unit.
    relative = f"user.slice/user-{uid}.slice"
    path = CGROUP / relative
    trusted_dir(path)
    with contextlib.ExitStack() as handles:
        fd = os.open(path, OPEN | os.O_DIRECTORY)
        handles.callback(os.close, fd)
        info = os.fstat(fd)
        named = path.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and
             (info.st_dev, info.st_ino) == (named.st_dev, named.st_ino) and
             (path / "cgroup.procs").is_file() and (CGROUP / "cgroup.controllers").is_file())
        return relative, str(info.st_dev), str(info.st_ino)


def match_nft_native_acl(rows, relative, cgroup_inode, *, legacy_text=None):
    """Decode only the installed kernel table, not an intent JSON or text file.
    Unrecognized packet expressions, priorities, or table objects fail closed."""
    need(exact(rows, ("nftables",)) and isinstance(rows["nftables"], list))
    entries = rows["nftables"]
    if entries and exact(entries[0], ("metainfo",)):
        need(type(entries[0]["metainfo"]) is dict and entries[0]["metainfo"].get("json_schema_version") == 1)
        entries = entries[1:]
    need(len(entries) == 4 and all(exact(x, (kind,)) for x, kind in zip(entries, ("table", "chain", "rule", "rule"))))
    table, chain, allow, deny = [row[next(iter(row))] for row in entries]

    def pinned(row, want, extra=()):
        need(type(row) is dict and set(want) <= set(row) <= set(want) | {"handle"} | set(extra) and
             all(type(row[k]) is type(v) and row[k] == v for k, v in want.items()))
        if "handle" in row:
            need(integer(row["handle"], 1))

    pinned(table, {"family": "inet", "name": NATIVE_TABLE})
    common = {"family": "inet", "table": NATIVE_TABLE}
    pinned(chain, {**common, "name": NATIVE_CHAIN, "type": "filter", "hook": "output", "prio": 90, "policy": "accept"})
    for rule in (allow, deny):
        pinned(rule, {**common, "chain": NATIVE_CHAIN}, ("expr",))
        need(type(rule.get("expr")) is list)
    a, d = allow["expr"], deny["expr"]
    need(len(a) == 5 and len(d) == 2 and a[0] == d[0] and d[1] == {"drop": None} and a[-1] == {"accept": None})
    need(exact(a[0], ("match",)))
    ancestry = a[0]["match"]
    need(exact(ancestry, ("op", "left", "right")) and ancestry["op"] == "==")
    legacy = legacy_text is not None
    expected_socket = {"key": "cgroupv2"} if legacy else {"key": "cgroupv2", "level": 2}
    need(ancestry["left"] == {"socket": expected_socket})
    entered = ancestry["right"]
    need((type(entered) is str and entered == relative) or
         (not legacy and type(entered) is int and str(entered) == cgroup_inode))
    need(a[1] == {"match": {"op": "==", "left": {"meta": {"key": "oifname"}}, "right": "lo"}} and
         a[2] == {"match": {"op": "==", "left": {"payload": {"protocol": "ip", "field": "daddr"}},
                           "right": "127.0.0.1"}})
    need(a[3] == {"match": {"op": "==", "left": {"payload": {"protocol": "tcp", "field": "dport"}},
                           "right": {"set": list(NATIVE_PORTS)}}})
    if legacy:
        # Refuse even syntactically valid text for a different dump, level or
        # ruleset. Handles correlate both actual kernel observations.
        need(match(relative, r"user\.slice/user-[1-9][0-9]*\.slice"))
        handles = tuple(row.get("handle") for row in (table, chain, allow, deny))
        need(all(integer(x, 1) for x in handles) and handles[2] != handles[3])
        th, ch, ah, dh = handles
        scope = f'socket cgroupv2 level 2 "{relative}"'
        ports = ", ".join(str(port) for port in NATIVE_PORTS)
        wanted_text = (
            f"table inet {NATIVE_TABLE} {{ # handle {th}\n"
            f"\tchain {NATIVE_CHAIN} {{ # handle {ch}\n"
            f"\t\ttype filter hook output priority 90; policy accept;\n"
            f'\t\t{scope} oifname "lo" ip daddr 127.0.0.1 tcp dport {{ {ports} }} accept # handle {ah}\n'
            f"\t\t{scope} drop # handle {dh}\n"
            "\t}\n}\n"
        ).encode("ascii")
        need(type(legacy_text) is bytes and legacy_text == wanted_text)
    return sha(compact(["mcp-vm2-native-verified-nft-v1", relative, cgroup_inode, *NATIVE_PORTS]))


def observe_nft_native_acl(dump, cgroup, nft_sha):
    # The caller pins the opened executable and independently revalidates
    # cgroup device/inode after this observation, under the existing locks.
    tail = ("list", "table", "inet", NATIVE_TABLE)
    json_args = ("-n", "-j", *tail)
    initial = dump(json_args)
    rows = parse(initial)
    try:
        return match_nft_native_acl(rows, cgroup[0], cgroup[2])
    except Refused:
        need(nft_sha == NATIVE_NFT_LEGACY_SHA and
             exact(rows, ("nftables",)) and type(rows["nftables"]) is list and len(rows["nftables"]) == 5 and
             rows["nftables"][0] == {"metainfo": {"version": "1.0.9", "release_name": "Old Doc Yak #3", "json_schema_version": 1}})
    text = dump(("-n", "-a", *tail))
    commitment = match_nft_native_acl(rows, cgroup[0], cgroup[2], legacy_text=text)
    need(initial == dump(json_args))
    return commitment


def native_deployment_config(policy):
    raw = read(NATIVE_CONFIG, 4096, 0o400)
    value = parse(raw)
    binding = policy["binding"]
    keys = ("schemaVersion", "sourceCommit", "archiveSha256", "catalogContractRevision", "extensionPublicKey",
            "protectedOrigins", "qualifierUnitSha256", "nftBinarySha256", "viewerPolicyRevision")
    need(exact(value, keys) and compact(value) + b"\n" == raw and type(value["schemaVersion"]) is int and value["schemaVersion"] == 1 and
         value["sourceCommit"] == binding["sourceCommit"] and value["archiveSha256"] == binding["archiveSha256"] and
         all(hexstr(value[k], 64) for k in ("catalogContractRevision", "qualifierUnitSha256", "nftBinarySha256")) and
         match(value["extensionPublicKey"], r"[A-Za-z0-9+/=]{44,1024}") and
         type(value["viewerPolicyRevision"]) is int and 1 <= value["viewerPolicyRevision"] <= 2**53 - 1 and
         type(value["protectedOrigins"]) is list and len(value["protectedOrigins"]) <= 30 and
         all(match(x, r"https://[A-Za-z0-9.\[\]:-]{1,260}") for x in value["protectedOrigins"]) and
         len(set(value["protectedOrigins"])) == len(value["protectedOrigins"]))
    return raw, value


def native_qualifier_pinned(policy):
    raw, config = native_deployment_config(policy)
    need(sha(read(NATIVE_QUALIFIER_UNIT, 64 * 1024)) == config["qualifierUnitSha256"])
    want = {"LoadState": "loaded", "FragmentPath": str(NATIVE_QUALIFIER_UNIT), "DropInPaths": "",
            "NeedDaemonReload": "no", "User": "root", "Type": "oneshot", "Restart": "no", "TriggeredBy": ""}
    answer = command([str(SYSTEMCTL), "--system", "show", "--all", "--property=" + ",".join(want),
                      "--", NATIVE_QUALIFIER], 2).decode("ascii").splitlines()
    rows = [line.split("=", 1) for line in answer]
    need(len(rows) == len(want) and all(len(r) == 2 for r in rows) and dict(rows) == want)
    return sha(raw), config


def native_witness_record(policy, runtime, config_sha, cgroup, commitment, now):
    relative, device, inode_value = cgroup
    binding = policy["binding"]
    with trusted_file(BOOT_ID) as (boot_file, _):
        boot_bytes = boot_file.read(65)
        need(len(boot_bytes) == 37 and boot_bytes.endswith(b"\n"))
        boot_id = boot_bytes[:-1].decode("ascii")
    need(match(boot_id, r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"))
    return dict(zip(NATIVE_WITNESS_KEYS, (1, "kernel-nft-output-v1", runtime.pw_uid, boot_id,
        relative, device, inode_value, binding["sourceCommit"], binding["archiveSha256"], config_sha,
        *NATIVE_PORTS, commitment, now)))


def validate_native_witness(policy, runtime, now, *, observed_since=0):
    need(policy["schemaVersion"] == 2)
    current = native_cgroup_identity(runtime.pw_uid)
    raw = read(NATIVE_WITNESS, 4096, 0o444)
    observed = parse(raw)
    need(exact(observed, NATIVE_WITNESS_KEYS) and compact(observed) + b"\n" == raw and
         integer(observed["observedAtMs"], 1) and observed_since <= observed["observedAtMs"] and
         0 <= now - observed["observedAtMs"] < NATIVE_FRESH_MS)
    commitment = sha(compact(["mcp-vm2-native-verified-nft-v1", current[0], current[2], *NATIVE_PORTS]))
    config_raw, _ = native_deployment_config(policy)
    want = native_witness_record(policy, runtime, sha(config_raw), current, commitment, observed["observedAtMs"])
    need(compact(observed) == compact(want))
    return observed


def native_witness_release_is_current(policy):
    binding = policy["binding"]
    trusted_dir(ROOT / "releases")
    current = ROOT / "current"
    pinned = current.lstat()
    target = f"releases/release-{binding['sourceCommit']}-{binding['archiveSha256']}"
    need(stat.S_ISLNK(pinned.st_mode) and pinned.st_uid == 0 and pinned.st_nlink == 1 and os.readlink(current) == target)
    trusted_dir(ROOT / target)
    named = current.lstat()
    need((pinned.st_dev, pinned.st_ino, pinned.st_ctime_ns) == (named.st_dev, named.st_ino, named.st_ctime_ns))


def prepare_native_witness_off():
    """Fixed readback-only root oneshot. The broker remains netlink-denied.
    This never edits an ACL or starts a service. A distinct witness lock
    avoids reentering the broker's exclusive operation lock."""

    uid = pwd.getpwnam(AUTHORITY).pw_uid
    runtime = pwd.getpwnam(ACCOUNT)
    with locked(NATIVE_WITNESS.parent / "qualification.lock", fcntl.LOCK_EX, 0o600):
        policy = load_policy(uid)
        need(policy["schemaVersion"] == 2 and policy["enabled"])
        with locked(ROOT / "maintenance.lock", fcntl.LOCK_SH, 0o440, runtime.pw_gid):
            systemd_off()
            native_witness_release_is_current(policy)
            cgroup = native_cgroup_identity(runtime.pw_uid)
            config, pins = native_qualifier_pinned(policy)
            with trusted_file(NFT, mode=0o755) as (program, info):
                need(info.st_gid == 0 and 0 < info.st_size <= 16 * 1024 * 1024)
                image = program.read(info.st_size + 1)
                nft_sha = sha(image)
                need(len(image) == info.st_size and nft_sha == pins["nftBinarySha256"])
                fd = program.fileno()

                def dump(args):
                    process = subprocess.run([str(NFT), *args], executable=f"/proc/self/fd/{fd}", cwd="/",
                                             env=ENV, pass_fds=(fd,), timeout=3, check=False,
                                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                    need(process.returncode == 0 and len(process.stdout) <= 4096)
                    return process.stdout

                commitment = observe_nft_native_acl(dump, cgroup, nft_sha)
            need(cgroup == native_cgroup_identity(runtime.pw_uid))
            systemd_off()
            need(load_policy(uid) == policy and cgroup == native_cgroup_identity(runtime.pw_uid) and
                 sha(native_deployment_config(policy)[0]) == config)
            native_witness_release_is_current(policy)
            row = native_witness_record(policy, runtime, config, cgroup, commitment, time.time_ns() // 1_000_000)
            root_dir = NATIVE_WITNESS.parent
            trusted_dir(root_dir)
            fd, temporary = tempfile.mkstemp(dir=root_dir, prefix=".witness.")
            try:
                with os.fdopen(fd, "wb") as out:
                    out.write(compact(row) + b"\n")
                    out.flush()
                    os.fchmod(out.fileno(), 0o444)
                    os.fsync(out.fileno())
                os.replace(temporary, NATIVE_WITNESS)
                dir_fd = os.open(root_dir, OPEN | os.O_DIRECTORY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
                validate_native_witness(policy, runtime, time.time_ns() // 1_000_000)
            finally:
                Path(temporary).unlink(missing_ok=True)


def validate_host(policy, runtime, now, off_check=systemd_off):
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
         integer(e.get("grantExpiresAtMs"), 1) and
         all(e.get(k) == binding[k] for k in ("ownerUserId", "registrationId", "runtimeId", "slotRevision", "keyFingerprint")))
    # V1's enrollment grant expires the boot authority. V2 requires a new,
    # root-pinned descriptor explicitly marked as durable admission; Edge must
    # have observed possession before signing any post-bootstrap reservation.
    # A v1 descriptor is never reinterpreted as v2 or vice versa.
    if policy["schemaVersion"] == 1:
        need(e.get("schemaVersion", 1) == 1 and e["grantExpiresAtMs"] > now)
    else:
        need(type(e.get("schemaVersion")) is int and e["schemaVersion"] == 2 and
             unit.splitlines().count(b"LoadCredential=vm2-native-runtime:" + os.fsencode(NATIVE_CONFIG)) == 1)
        native_deployment_config(policy)
    snap = read(CONF / "snap-browser.json", 4096)
    need(sha(snap) == policy["snapPolicySha256"])
    p = parse(snap)
    need(p.get("schemaVersion") == 1 and p.get("uid") == runtime.pw_uid and p.get("slotId") == "auxiliary" and
         p.get("ownerScope") == binding["ownerUserId"])
    off_check()
    # Existing proof never opens a browser or receives any runtime credentials here.
    with trusted_file(NODE):
        q = subprocess.run([str(NODE), str(release / ENTRY), "--check-installed-slot-off"], timeout=8,
                           env={**ENV, "MCP_VM2_OWNER_SCOPE": binding["ownerUserId"]}, cwd="/", close_fds=True,
                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           user=runtime.pw_uid, group=runtime.pw_gid, extra_groups=(), check=False)
    need(q.returncode == 0 and q.stdout == b"VM2_BROWSER_ONLY_VERIFIED_OFF\n")
    off_check()


def load_policy(uid):
    p = parse(read(CONF / "launch-broker-policy.v1.json", 8192, 0o600))
    need(exact(p, PIN) and type(p["schemaVersion"]) is int and p["schemaVersion"] in (1, 2) and
         type(p["enabled"]) is bool and integer(p["policyRevision"], 1) and integer(p["submitterUid"], 1) and
         uid == p["submitterUid"] and hexstr(p["machineId"], 32) and
         all(hexstr(p[k], 64) for k in ("issuerSpkiSha256", "snapPolicySha256", "enrollmentSha256")))
    need(read(Path("/etc/machine-id"), 64).decode("ascii").strip() == p["machineId"])
    p["binding"] = bound(p["binding"], p["schemaVersion"])
    return p


RECOVERY_PLAN_KEYS=("version","kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256",
                    "oldGeneration","oldCurrent","binding","issuerSpkiSha256","artifact","machineId","validFromMs","validUntilMs")
RECOVERY_MIGRATION_DOMAIN=b"mcp-vm2-owner-recovery-placement/v1\n"


def read_recovery_root_record(path,limit):
    with trusted_file(path,mode=0o400) as (f,st):
        need(st.st_gid==0 and 0<st.st_size<=limit)
        raw=f.read(limit+1);need(len(raw)==st.st_size)
        return raw,parse(raw)


def verify_recovery_placement_records(q,policy,state,runtime,plan_raw,record_raw,claim_raw,settled_raw,installed_raw,artifact_policy,now):
    q,item,f=recovered_prior(q,policy,state)
    plan=parse(plan_raw);record=parse(record_raw);claim=parse(claim_raw);settled=parse(settled_raw);installed=parse(installed_raw)
    need(exact(plan,RECOVERY_PLAN_KEYS) and type(plan["version"]) is int and plan["version"]==1 and
         plan["kind"]=="vm2-owner-recovery-placement" and type(plan["oldGeneration"]) is int and
         plan["oldGeneration"]==item["generation"] and plan["machineId"]==policy["machineId"] and
         integer(plan["validFromMs"],1) and integer(plan["validUntilMs"],1) and
         plan["validFromMs"]%1000==plan["validUntilMs"]%1000==0 and
         f["observedAtMs"]<=plan["validFromMs"]<plan["validUntilMs"] and plan["validUntilMs"]-plan["validFromMs"]<=600_000 and
         plan["oldCurrent"]==f"releases/release-{f['binding']['sourceCommit']}-{f['binding']['archiveSha256']}" and
         all(plan[k]==q[k] for k in ("operationId","intentSha256","hostQuiescentSha256","terminalSha256","binding","issuerSpkiSha256","artifact")))
    canonical={k:bound(plan[k],2) if k=="binding" else {a:plan[k][a] for a in OFF_INSTALL_ARTIFACT}
               if k=="artifact" else plan[k] for k in RECOVERY_PLAN_KEYS}
    need(plan_raw==compact(canonical)+b"\n" and sha(RECOVERY_MIGRATION_DOMAIN+compact(canonical))==q["approvedMigrationSha256"])
    need(exact(record,RECOVERY_INSTALL_RECORD) and type(record["version"]) is int and record["version"]==1 and
         record["kind"]=="recovery-placement-install-record" and placement_approval(record["approval"])==q and
         all(hexstr(record[k],64) for k in ("candidateKey","grantSha256","claimSha256","settledSha256","installedRecordSha256")) and
         integer(record["observedAtMs"],1) and plan["validFromMs"]<=record["observedAtMs"]<plan["validUntilMs"] and
         record["observedAtMs"]<=now and compact({k:record[k] for k in RECOVERY_INSTALL_RECORD})+b"\n"==record_raw)
    need(exact(claim,("state","grant")) and claim["state"]=="claimed")
    g=claim["grant"];a=q["artifact"];b=q["binding"]
    need(exact(g,TRANSITION_GRANT) and type(g["schemaVersion"]) is int and g["schemaVersion"]==1 and
         g["machineId"]==policy["machineId"] and type(g["uid"]) is int and g["uid"]==runtime.pw_uid>0 and
         type(g["gid"]) is int and g["gid"]==runtime.pw_gid>0 and g["slotId"]==b["slotId"] and g["ownerScope"]==b["ownerUserId"] and
         g["expectedCurrent"]==plan["oldCurrent"] and all(type(g[k]) is type(v) and g[k]==v for k,v in a.items()) and
         match(g["candidate"],TRANSITION_CANDIDATE) and g["candidate"]=="candidate-"+a["sourceCommit"]+"-"+a["archiveSha256"][:16] and
         integer(g["issuedAt"],1) and integer(g["expiresAt"],1) and 0<g["expiresAt"]-g["issuedAt"]<=600 and
         plan["validFromMs"]<=g["issuedAt"]*1000<=record["observedAtMs"]<g["expiresAt"]*1000<=plan["validUntilMs"])
    key=sha(compact([g[k] for k in ("machineId","slotId","repositoryId","sourceCommit","archiveSha256")]))
    gd=sha(json.dumps(g,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii"))
    identity={"schemaVersion":1,"sourceCommit":a["sourceCommit"],"archiveLength":a["archiveLength"],"archiveSha256":a["archiveSha256"]}
    need(record["candidateKey"]==key and record["grantSha256"]==gd and record["claimSha256"]==sha(claim_raw) and
         record["settledSha256"]==sha(settled_raw) and record["installedRecordSha256"]==sha(installed_raw) and
         settled==installed==identity and type(settled["schemaVersion"]) is int and type(installed["schemaVersion"]) is int and
         type(settled["archiveLength"]) is int and type(installed["archiveLength"]) is int and
         artifact_policy=={"repositoryId":a["repositoryId"],"sourceCommit":a["sourceCommit"]})
    return True


def verified_recovery_placement_on_host(q,policy,state,runtime,now):
    q,_,_=recovered_prior(q,policy,state)
    directory=STATE/"recovery-placement";trusted_dir(directory);st=directory.lstat()
    need(st.st_gid==0 and stat.S_IMODE(st.st_mode)==0o700 and st.st_dev==STATE.lstat().st_dev)
    plan_raw,_=read_recovery_root_record(directory/(q["operationId"]+".plan.json"),8192)
    record_raw,record=read_recovery_root_record(directory/(q["operationId"]+".json"),8192)
    need(exact(record,RECOVERY_INSTALL_RECORD) and hexstr(record["candidateKey"],64))
    journal=ROOT/"off-install-journal";entry=journal/record["candidateKey"]
    for d in (journal,entry):
        trusted_dir(d);st=d.lstat()
        need(st.st_gid==0 and stat.S_IMODE(st.st_mode)==0o700 and st.st_dev==ROOT.lstat().st_dev)
    claim_raw,_=read_recovery_root_record(entry/"claim.json",8192)
    settled_raw,_=read_recovery_root_record(entry/"settled.json",4096)
    b=policy["binding"];target=f"releases/release-{b['sourceCommit']}-{b['archiveSha256']}"
    native_witness_release_is_current(policy)
    installed_raw=read(ROOT/target/".vm2-off-install-record.json",4096)
    artifact_policy=parse(read(CONF/"off-artifact-verifier/policy.v1.json",4096))
    need(os.readlink(ROOT/"current")==target)
    need(verify_recovery_placement_records(q,policy,state,runtime,plan_raw,record_raw,claim_raw,settled_raw,installed_raw,artifact_policy,now))
    return True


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
    # Keep a margin inside the fixed 30-second authenticated relay window.
    # Do not dispatch the actual browser when qualification spent that budget.
    native_start_before = time.monotonic() + 20
    now = lambda: time.time_ns() // 1_000_000
    transition_attempted = False
    def persist(value):
        nonlocal transition_attempted
        transition_attempted = True
        write_state(value)

    try:
        # Status reads immutable operation records without waiting on the
        # long-lived exclusive installer lock. It never mutates or dispatches.
        if exact(req,("offInstallStatus",)):
            load_policy(uid)
            return off_install_status(req["offInstallStatus"],now)
        if exact(req,("offPrepareStatus",)):
            load_policy(uid);return prep_status(req["offPrepareStatus"],now)
        with locked(STATE / "operation.lock", fcntl.LOCK_EX, 0o600):
            policy = load_policy(uid)
            state = validate_state(parse(read(STATE / "slot.json", 2 * 1024 * 1024, 0o600)))
            if exact(req,("offPrepare",)):
                return run_prepare_operation(req["offPrepare"],policy,state,runtime,uid,now)
            if exact(req,("offInstall",)):
                return run_off_install_operation(req["offInstall"],policy,state,runtime,uid,now)
            # While an installer claim is active never admit a boot/another mutation.
            if os.path.lexists(OFF_INSTALL_DIR/"active.json") and exact(req,("intent","signature")):
                raise Uncertain()
            with locked(ROOT / "maintenance.lock", fcntl.LOCK_SH, 0o440, runtime.pw_gid):
                prove = lambda: validate_host(policy, runtime, now())
                if exact(req,("failedQuiescent",)):
                    need(not os.path.lexists(OFF_INSTALL_DIR/"active.json"))
                    out=failed_quiescent(req["failedQuiescent"],policy,state,persist,
                                         lambda:validate_host(policy,runtime,now(),systemd_failed_before_peer),now)
                elif exact(req,("recoveryPlacement",)):
                    need(not os.path.lexists(OFF_INSTALL_DIR/"active.json"))
                    out=recovery_placement(req["recoveryPlacement"],policy,state,persist,prove,
                                           lambda q:verified_recovery_placement_on_host(q,policy,state,runtime,now()),now)
                elif exact(req, ("status",)):
                    out = status(req["status"], policy, state, persist, prove, now)
                elif exact(req, ("releasePendingGrant",)):
                    out = release_grant(req["releasePendingGrant"], policy, state, runtime, now, pending=True)
                elif exact(req, ("releaseGrant",)):
                    out = release_grant(req["releaseGrant"], policy, state, runtime, now)
                elif exact(req, ("releaseTransition",)):
                    out = release_transition(req["releaseTransition"], policy, state, runtime, prove, now)
                else:
                    need(exact(req, ("intent", "signature")))
                    v = req["intent"]
                    maintenance=STATE/"off-acquisition-operations/maintenance.active.json"
                    if os.path.lexists(maintenance):
                        need(acquisition_maintenance_allows_boot(policy["binding"],parse(read(maintenance,4096,0o600))))
                    body = intent_bytes(v)
                    need(compact(v) == body[len(DOMAIN if v["version"]==1 else BOOT_DOMAIN if v["version"]==2 else RECOVERY_DOMAIN):])
                    active_intent(v, policy, now())
                    key = read(CONF / "launch-issuer.spki.der", 44, 0o644)
                    need(sha(key) == policy["issuerSpkiSha256"])
                    verify_signature(key, body, req["signature"])

                    def dispatch():
                        need(load_policy(uid) == policy)
                        active_intent(v, policy, now())
                        if v["version"] in (2,3):
                            native_qualifier_pinned(policy)
                            active_intent(v, policy, now())
                            observed_since = now()
                            remaining = native_start_before - time.monotonic()
                            need(remaining > 0)
                            command([str(SYSTEMCTL), "--system", "--no-ask-password", "start", "--", NATIVE_QUALIFIER],
                                    min(12, remaining))
                            need(load_policy(uid) == policy)
                            systemd_off()
                            validate_native_witness(policy, runtime, now(), observed_since=observed_since)
                            need(time.monotonic() < native_start_before)
                            active_intent(v, policy, now())
                        else:
                            systemd_off()
                            active_intent(v, policy, now())
                        command([str(SYSTEMCTL), "--system", "--no-ask-password", "start", "--", UNIT], 5)

                    out = submit(v, body, policy, state, persist, prove, dispatch, now,
                                 verify_recovery=lambda _v,q:verified_recovery_placement_on_host(q,policy,state,runtime,now()))
    except (OSError, KeyError, TypeError, ValueError, Refused, subprocess.SubprocessError) as e:
        if transition_attempted:
            raise Uncertain() from e
        raise
    return out


def main():
    need(sys.platform == "linux" and sys.flags.isolated and os.geteuid() == 0 and
         Path(__file__) == BROKER and stat.S_IMODE(STATE.lstat().st_mode) == 0o700)
    if sys.argv[1:] == ["--prepare-native-egress-witness-off"]:
        with trusted_file(BROKER):
            prepare_native_witness_off()
        print("VM2_NATIVE_EGRESS_WITNESS_OFF")
        return 0
    need(len(sys.argv) == 1)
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
        sys.exit(install_service_main() if sys.argv[1:]==["--run-off-install-claim"] else main())
    except (OSError, Refused):
        sys.exit(2)
