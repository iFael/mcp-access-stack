#!/usr/bin/python3
"""VM1 VM2-OFF approval authority. No inbound endpoint; GitHub is the event source."""
import base64
import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import socket
import stat
import sys
import urllib.error
import urllib.request
import zipfile
from contextlib import contextmanager

APP = 6316999
INSTALLATION = 195378620
REPO = 1379020190
REPOSITORY = "iFael/mcp-access-stack"
BOT = 371587207
SLUG = "mcp-vm2-release-authority"
BOT_LOGIN = SLUG + "[bot]"
ENVIRONMENT = "vm2-off-attestation"
ENV = 31528178706
BRANCH_POLICY = 71884104
CI_ID = 363022257
CI_PATH = ".github/workflows/ci.yml"
WORKFLOW = ".github/workflows/vm2-browser-only-off.yml"
HOOK = "https://mcp-vm2-release-receipt.rafaeldamasio77.workers.dev/github/vm2-approval"
API = "https://api.github.com"
STATE = "mcp-vm2-off-approval"
STATE_ALIAS = Path("/var/lib") / STATE
STATE_PATH = Path("/var/lib/private") / STATE
CONFIG = Path("/etc/mcp-vm2-report-authority/approval.json")
LIB = Path("/usr/local/libexec/mcp-vm2-report-authority")
MINT_PIN = "0ad3b57fbac7a02cf6766ea8088750eb6ad7489cdf11afd475500efd16a484bf"
REPORT_PIN = "dd4a5fb915d298453b5a8ddd7192dd6ad877c6fd6d1778be8cc5598ece2606ba"
READ = {"actions": "read", "deployments": "read", "metadata": "read"}
WRITE = {"deployments": "write", "metadata": "read"}
APP_SCOPE = {**READ, "deployments": "write"}
MAX_ARTIFACT = 16_000_000
FRESH_SECONDS = 900
STALE_OBSERVE_SECONDS = 3600
DISPATCH_JOB = "attest"
MARKER = "mcp-vm2-off-approval:v1"
HEX40 = re.compile(r"[a-f0-9]{40}")
HEX64 = re.compile(r"[a-f0-9]{64}")
GUID = re.compile(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")


class Blocked(ValueError):
    """Sanitized failure: never include response bodies or credentials."""


def require(ok, reason):
    if not ok:
        raise Blocked(reason)


def numbered(n):
    return type(n) is int and 0 < n < 10**20


def iso(value):
    require(isinstance(value, str) and value.endswith("Z"), "invalid_timestamp")
    return dt.datetime.fromisoformat(value[:-1] + "+00:00")


def utcnow():
    return dt.datetime.now(dt.timezone.utc)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def strict_json(raw):
    def unique(items):
        result = {}
        for k, v in items:
            require(k not in result, "duplicate_json_key")
            result[k] = v
        return result
    return json.loads(raw, object_pairs_hook=unique)


def config(raw):
    p = strict_json(raw)
    require(type(p) is dict and set(p) == {"enabled", "rule_id", "workflow_blob", "ci_blob"},
            "policy_schema")
    require(type(p["enabled"]) is bool, "policy_enabled_type")
    if p["enabled"]:
        require(numbered(p["rule_id"]), "policy_rule_id")
        require(all(isinstance(p[k], str) and HEX40.fullmatch(p[k])
                    for k in ("workflow_blob", "ci_blob")), "policy_blob_pins")
    return p


def root_file(path, limit):
    # Parent hierarchy is fixed and administrator-managed.
    require(path.resolve(strict=True) == path, "root_file_path")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_uid == st.st_gid == 0
                and st.st_nlink == 1 and not st.st_mode & 0o022,
                "root_file_ownership")
        raw = f.read(limit + 1)
    require(0 < len(raw) <= limit, "root_file_size")
    return raw


def fixed_module(filename, pin):
    path = LIB / filename
    raw = root_file(path, 65536)
    require(digest(raw) == pin, "trusted_helper_digest")
    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location(filename[:-3], path))
    # Compile the bytes that were checked, not a second open of the pathname.
    exec(compile(raw, str(path), "exec"), mod.__dict__)
    return mod


def callback_path(run):
    require(numbered(run), "invalid_run_id")
    return f"/repos/{REPOSITORY}/actions/runs/{run}/deployment_protection_rule"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Network:
    def __init__(self, mint, report):
        self.mint_source = mint
        self.report = report
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        # Retain the audited CDN allowlist and separate, unauthenticated CDN request.
        report.opener = self.opener

    def request(self, path, token=None, method="GET", data=None, status=200):
        require(path.startswith("/") and not path.startswith("//")
                and not re.search(r"[\s\\#]", path), "unsafe_api_path")
        headers = {"Accept": "application/vnd.github+json", "User-Agent": STATE,
                   "X-GitHub-Api-Version": "2026-03-10"}
        if token is not None:
            headers["Authorization"] = "Bearer " + token
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data, separators=(",", ":")).encode()
        request = urllib.request.Request(API + path, headers=headers, data=body, method=method)
        with self.opener.open(request, timeout=12) as response:
            require(response.status == status, "unexpected_api_status")
            raw = response.read(2_000_001 if status != 204 else 1)
        if status == 204:
            require(not raw, "unexpected_callback_body")
            return None
        require(len(raw) <= 2_000_000, "api_response_too_large")
        return strict_json(raw)

    def app(self, path):
        return self.request(path, self.mint_source.jwt())

    def mint(self, scope):
        require(scope in (READ, WRITE), "unsupported_token_scope")
        grant = self.request(f"/app/installations/{INSTALLATION}/access_tokens",
                             self.mint_source.jwt(), "POST",
                             {"repository_ids": [REPO], "permissions": scope}, 201)
        require(grant["permissions"] == scope, "token_scope")
        token = grant["token"]
        require(isinstance(token, str) and 20 <= len(token) <= 4096 and token.isascii()
                and token.isprintable() and not any(c.isspace() for c in token), "token_format")
        remaining = (iso(grant["expires_at"]) - utcnow()).total_seconds()
        require(30 < remaining <= 3700, "token_expiry")
        inv = self.request("/installation/repositories?per_page=2", token)
        require(inv["total_count"] == len(inv["repositories"]) == 1
                and inv["repositories"][0]["id"] == REPO, "token_repository")
        return token

    def repo(self, path, token=None):
        return self.request("/repos/" + REPOSITORY + path, token)

    def artifact(self, artifact_id, token):
        return self.report.archive(artifact_id, token)

    def approve(self, run, comment, token):
        self.request(callback_path(run), token, "POST",
                     {"environment_name": ENVIRONMENT, "state": "approved", "comment": comment}, 204)


def webhook_contract(net):
    app = net.app("/app")
    require(app["id"] == APP and app["slug"] == SLUG and app["owner"]["login"] == "iFael"
            and app["permissions"] == APP_SCOPE and app["events"] == ["deployment_protection_rule"],
            "app_contract")
    hook = net.app("/app/hook/config")
    require(hook["url"] == HOOK and hook["content_type"] == "json"
            and str(hook["insecure_ssl"]) == "0", "app_webhook_contract")


def deliveries(net):
    rows = net.app("/app/hook/deliveries?per_page=30")
    # A full bounded page is safe only if an older-than-window row is already present.
    require(isinstance(rows, list) and len(rows) <= 30, "delivery_page")
    now = utcnow()
    times = [iso(row["delivered_at"]) for row in rows]
    require(times == sorted(times, reverse=True), "delivery_order")
    require(len(times) < 30 or (now - times[-1]).total_seconds() > FRESH_SECONDS,
            "delivery_window_truncated")
    out = []
    for row, when in zip(rows, times):
        if not 0 <= (now - when).total_seconds() <= STALE_OBSERVE_SECONDS:
            continue
        want = {"repository_id": REPO, "installation_id": INSTALLATION,
                "event": "deployment_protection_rule", "action": "requested",
                "status_code": 204, "redelivery": False}
        if any(row.get(k) != v for k, v in want.items()):
            continue
        did = row["id"]
        require(numbered(did) and GUID.fullmatch(row["guid"]), "delivery_id")
        d = net.app(f"/app/hook/deliveries/{did}")
        require(all(d.get(k) == row.get(k) for k in (*want, "id", "guid", "delivered_at")),
                "delivery_readback")
        if d.get("url") != HOOK:
            continue
        r = d["request"]
        p = strict_json(r["payload"]) if isinstance(r["payload"], str) else r["payload"]
        if p.get("environment") != ENVIRONMENT:
            continue
        match = re.fullmatch(re.escape(API) + rf"/repos/{re.escape(REPOSITORY)}/actions/runs/([1-9][0-9]{{0,19}})/deployment_protection_rule",
                             p.get("deployment_callback_url", ""))
        require(match and p["action"] == "requested" and p["event"] == "push"
                and p["ref"] in ("refs/heads/main", "main") and HEX40.fullmatch(p["sha"])
                and p["repository"]["id"] == REPO and p["repository"]["full_name"] == REPOSITORY
                and p["installation"]["id"] == INSTALLATION and numbered(p["deployment"]["id"]),
                "delivery_target")
        run = int(match.group(1))
        require(p["deployment_callback_url"] == API + callback_path(run), "callback_origin")
        out.append({"run": run, "attempt": 1, "sha": p["sha"], "deployment": p["deployment"]["id"],
                    "delivery_id": str(did), "delivery_guid": d["guid"], "delivered_at": row["delivered_at"]})
    return out


def verified_git_blob(file, pin):
    require(type(pin) is str and HEX40.fullmatch(pin) and file["encoding"] == "base64"
            and file["sha"] == pin, "workflow_pin")
    raw = base64.b64decode("".join(file["content"].split()), validate=True)
    require(len(raw) == file["size"] and 0 < len(raw) <= 262_144, "workflow_blob_size")
    identity = hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()
    require(identity == pin, "workflow_blob_bytes")
    return raw


def git_blob(net, path, sha, pin):
    file = net.repo(f"/contents/{path}?ref={sha}")
    require(file["type"] == "file", "workflow_pin")
    return verified_git_blob(file, pin)


# A strict byte insertion, not a YAML rewrite or trust in current main's CI.
# The separately root-pinned baseline remains immutable; only additional
# literal broker tests in the existing Linux authority validation step qualify.
CI_STEP = b"      - name: Exercise the compiled Linux Gateway and Worker entrypoints\n"
CI_NEXT_STEP = b"      - name: Require the composed Linux B Worker IPC case\n"
CI_LAUNCHER_TEST = b"          python3 -I -B deploy/linux/mcp-vm2-browser-only-launcher.test.py\n"
CI_SUPERVISOR_TEST = b"          python3 -I -B deploy/linux/mcp-vm2-snap-runtime-supervisor.test.py\n"
CI_ADDITIVE_TEST = re.compile(
    rb"          python3 -I -B deploy/linux/mcp-vm2-launch-broker[.]test[.]py"
    rb"(?: -k [A-Za-z_][A-Za-z0-9_]{0,63}){1,4}\n"
)


def compatible_ci_additions(baseline, current):
    if baseline == current:
        return True
    if not all(baseline.count(marker) == 1 for marker in
               (CI_STEP, CI_NEXT_STEP, CI_LAUNCHER_TEST, CI_SUPERVISOR_TEST)):
        return False
    begin = baseline.index(CI_STEP)
    end = baseline.index(CI_NEXT_STEP)
    launcher = baseline.index(CI_LAUNCHER_TEST) + len(CI_LAUNCHER_TEST)
    slot = baseline.index(CI_SUPERVISOR_TEST)
    if not begin < launcher <= slot < end:
        return False
    # An explicitly re-pinned baseline may already contain broker tests.
    # Accept only the known literal grammar in that exact insertion slot.
    existing = baseline[launcher:slot].splitlines(keepends=True)
    if (len(existing) > 8 or len(set(existing)) != len(existing)
            or not all(CI_ADDITIVE_TEST.fullmatch(line) for line in existing)):
        return False
    prefix, suffix = baseline[:slot], baseline[slot:]
    if (len(current) <= len(baseline)
            or not current.startswith(prefix) or not current.endswith(suffix)):
        return False
    added = current[slot:len(current) - len(suffix)].splitlines(keepends=True)
    return (0 < len(added) <= 8 - len(existing)
            and len(set(existing + added)) == len(existing + added)
            and all(CI_ADDITIVE_TEST.fullmatch(line) for line in added))


def effective_ci_blob(net, sha, baseline_pin, baseline_raw=None):
    file = net.repo(f"/contents/{CI_PATH}?ref={sha}")
    require(file["type"] == "file", "workflow_pin")
    current = verified_git_blob(file, file["sha"])
    if file["sha"] == baseline_pin:
        require(baseline_raw is None or current == baseline_raw, "ci_anchor_bytes")
    else:
        if baseline_raw is None:
            baseline_raw = verified_git_blob(net.repo(f"/git/blobs/{baseline_pin}"), baseline_pin)
        require(compatible_ci_additions(baseline_raw, current), "workflow_pin")
    return {"ci_blob": file["sha"], "ci_bytes_sha": digest(current)}


def read_ci_ratchet(record):
    if "ci_compat" not in record:
        return None  # legacy records never advance the independent CI floor
    c = record["ci_compat"]
    require(type(c) is dict and set(c) == {"floor", "prior", "current", "sha256"}
            and all(type(c[k]) is str and HEX40.fullmatch(c[k]) for k in ("floor", "prior", "current"))
            and type(c["sha256"]) is str and re.fullmatch(r"[a-f0-9]{64}", c["sha256"])
            and c["prior"] != c["current"]
            and type(record["sha"]) is str and HEX40.fullmatch(record["sha"])
            and record["comment"].startswith(
                MARKER + f':run-{record["run"]}:attempt-1:sha-{record["sha"]}:env-{ENV}:rule-'),
            "journal_ci_ratchet")
    return c


def confirmed_ci_anchor(net, records, floor):
    # Existing private, locked journal is the sole durable ratchet authority.
    # A staged dispatch or an unapproved tombstone never advances the anchor.
    links = {}
    for r in records:
        c = read_ci_ratchet(r)
        if c is None or c["floor"] != floor or r["state"] != "confirmed":
            continue
        require(c["prior"] not in links, "journal_ci_ratchet_fork")
        links[c["prior"]] = (r, c)
    require(len(links) <= 8, "journal_ci_ratchet_limit")
    if not links:
        return floor, None
    raw = verified_git_blob(net.repo(f"/git/blobs/{floor}"), floor)
    current = floor
    while current in links:
        r, c = links.pop(current)
        file = net.repo(f'/contents/{CI_PATH}?ref={r["sha"]}')
        require(file["type"] == "file", "journal_ci_ratchet_source")
        candidate = verified_git_blob(file, c["current"])
        require(digest(candidate) == c["sha256"]
                and compatible_ci_additions(raw, candidate), "journal_ci_ratchet_bytes")
        current, raw = c["current"], candidate
    require(not links, "journal_ci_ratchet_disconnected")
    return current, raw


def environment(net, token, rule):
    path = "/environments/" + ENVIRONMENT
    e = net.repo(path, token)
    require(e["id"] == ENV and e["name"] == ENVIRONMENT and e["can_admins_bypass"] is False
            and e["deployment_branch_policy"] == {"custom_branch_policies": True, "protected_branches": False}
            and [r["type"] for r in e["protection_rules"]] == ["branch_policy"], "environment_contract")
    b = net.repo(path + "/deployment-branch-policies", token)
    require(b["total_count"] == len(b["branch_policies"]) == 1, "branch_policy_count")
    p = b["branch_policies"][0]
    require(p["id"] == BRANCH_POLICY and p["name"] == "main" and p["type"] == "branch", "branch_policy")
    c = net.repo(path + "/deployment_protection_rules", token)
    require(c["total_count"] == len(c["custom_deployment_protection_rules"]) == 1, "rule_count")
    r = c["custom_deployment_protection_rules"][0]
    require(r["id"] == rule and r["enabled"] is True and r["app"]["id"] == APP
            and r["app"]["slug"] == SLUG, "app_rule")


def workflow_run(obj, sha, path, wid):
    require(obj["head_sha"] == sha and obj["head_branch"] == "main" and obj["event"] == "push"
            and obj["path"] in (path, path + "@main", path + "@refs/heads/main") and obj["workflow_id"] == wid
            and obj["repository"]["id"] == obj["head_repository"]["id"] == REPO
            and numbered(obj["id"]) and numbered(obj["run_attempt"]), "workflow_run_identity")


def approval_rows(net, token, run):
    records = net.repo(f"/actions/runs/{run}/approvals", token)
    require(isinstance(records, list), "approval_response")
    return [r for r in records if any(en.get("id") == ENV or en.get("name") == ENVIRONMENT
                                     for en in r["environments"])]


def has_receipt(rows, comment):
    if len(rows) != 1:
        return False
    r = rows[0]
    return (r["state"] == "approved" and r["comment"] == comment
            and len(r["environments"]) == 1
            and r["environments"][0]["id"] == ENV and r["environments"][0]["name"] == ENVIRONMENT
            and r["user"]["id"] == BOT and r["user"]["type"] == "Bot"
            and r["user"]["login"] == BOT_LOGIN)


def snapshot(net, t, p, d, ci_anchor=None):
    sha, run, deployment = d["sha"], d["run"], d["deployment"]
    now = utcnow()
    require(0 <= (now - iso(d["delivered_at"])).total_seconds() <= FRESH_SECONDS, "delivery_expired")
    b = net.repo("/branches/main")
    require(b["protected"] is True and b["commit"]["sha"] == sha, "main_branch")
    git_blob(net, WORKFLOW, sha, p["workflow_blob"])
    anchor, anchor_raw = ci_anchor if ci_anchor is not None else (p["ci_blob"], None)
    ci_identity = effective_ci_blob(net, sha, anchor, anchor_raw)
    environment(net, t, p["rule_id"])
    workflow = net.repo("/actions/workflows/vm2-browser-only-off.yml", t)
    require(workflow["state"] == "active" and workflow["path"] == WORKFLOW and numbered(workflow["id"]),
            "producer_workflow")
    producer = net.repo(f"/actions/runs/{run}", t)
    workflow_run(producer, sha, WORKFLOW, workflow["id"])
    require(producer["id"] == run and producer["run_attempt"] == 1 and producer["status"] == "waiting"
            and producer["conclusion"] is None, "producer_not_waiting")
    j = net.repo(f"/actions/runs/{run}/attempts/1/jobs?per_page=10", t)
    require(j["total_count"] == len(j["jobs"]) == 4, "producer_jobs_count")
    jobs = {v["name"]: v for v in j["jobs"]}
    require(set(jobs) == {"preflight", "bundle", "authorize_attestation", DISPATCH_JOB},
            "producer_jobs_names")
    for name, v in jobs.items():
        require(v["run_id"] == run and v["run_attempt"] == 1 and v["head_sha"] == sha and numbered(v["id"]),
                "producer_job_identity")
        want = ("waiting", None) if name == DISPATCH_JOB else ("completed", "success")
        require((v["status"], v["conclusion"]) == want, "producer_job_state")
    pending = net.repo(f"/actions/runs/{run}/pending_deployments", t)
    require(len(pending) == 1 and pending[0]["environment"]["id"] == ENV
            and pending[0]["environment"]["name"] == ENVIRONMENT
            and pending[0]["reviewers"] == [] and pending[0]["wait_timer"] == 0,
            "pending_environment")
    require(approval_rows(net, t, run) == [], "already_reviewed")
    ds = net.repo(f"/deployments?sha={sha}&environment={ENVIRONMENT}&per_page=2", t)
    require(len(ds) == 1 and ds[0]["id"] == deployment and ds[0]["sha"] == sha
            and ds[0]["ref"] in ("main", "refs/heads/main") and ds[0]["environment"] == ENVIRONMENT
            and ds[0]["task"] == "deploy", "deployment_unique")
    cis = net.repo(f"/actions/workflows/{CI_ID}/runs?branch=main&event=push&head_sha={sha}&per_page=2", t)
    require(cis["total_count"] == len(cis["workflow_runs"]) == 1, "ci_run_unique")
    ci = cis["workflow_runs"][0]
    workflow_run(ci, sha, CI_PATH, CI_ID)
    require(ci["id"] != run, "ci_distinct")
    actual_ci = net.repo(f'/actions/runs/{ci["id"]}/attempts/{ci["run_attempt"]}', t)
    workflow_run(actual_ci, sha, CI_PATH, CI_ID)
    require(all(c["status"] == "completed" and c["conclusion"] == "success"
                and c["id"] == ci["id"] and c["run_attempt"] == ci["run_attempt"]
                for c in (ci, actual_ci)), "ci_attempt_success")
    inv = net.repo(f"/actions/runs/{run}/artifacts?per_page=2", t)
    require(inv["total_count"] == len(inv["artifacts"]) == 1, "unsigned_artifact_unique")
    ar = inv["artifacts"][0]
    require(numbered(ar["id"]), "artifact_id")
    ar2 = net.repo(f'/actions/artifacts/{ar["id"]}', t)
    fields = ("id", "name", "digest", "size_in_bytes", "expired", "expires_at")
    require(all(ar[k] == ar2[k] for k in fields), "artifact_metadata_drift")
    wr = ar2["workflow_run"]
    require(wr["repository_id"] == wr["head_repository_id"] == REPO and wr["id"] == run
            and wr["head_sha"] == sha and wr["head_branch"] == "main", "artifact_provenance")
    require(ar["name"] == "mcp-vm2-browser-only-off-unsigned-" + sha
            and ar["expired"] is False and (iso(ar["expires_at"]) - utcnow()).total_seconds() > 180
            and numbered(ar["size_in_bytes"]) and ar["size_in_bytes"] <= MAX_ARTIFACT
            and re.fullmatch(r"sha256:[a-f0-9]{64}", ar["digest"]), "artifact_contract")
    return {**ci_identity, "ci": ci["id"], "ci_attempt": ci["run_attempt"], "artifact": ar["id"],
            "zip_sha": ar["digest"][7:], "zip_bytes": ar["size_in_bytes"],
            "expires": ar["expires_at"], "job": jobs[DISPATCH_JOB]["id"]}


def unsigned_bytes(blob, sha, snap):
    require(len(blob) == snap["zip_bytes"] and digest(blob) == snap["zip_sha"], "artifact_zip_bytes")
    manifest = "mcp-vm2-browser-only-off.manifest.json"
    tar = f"mcp-vm2-browser-only-off-{sha}.tar.gz"
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        require(sorted(z.namelist()) == sorted((manifest, tar)), "artifact_zip_inventory")
        for name, maximum in ((manifest, 8192), (tar, MAX_ARTIFACT)):
            entry = z.getinfo(name)
            mode = stat.S_IFMT(entry.external_attr >> 16)
            require(not entry.is_dir() and mode in (0, stat.S_IFREG)
                    and 0 < entry.file_size <= maximum, "artifact_entry")
        body, tarbody = z.read(manifest), z.read(tar)
    tsha = digest(tarbody)
    clean = {"schemaVersion": 1, "kind": "mcp-vm2-browser-only-off", "target": "auxiliary",
             "runtime": "browser-only-node-linux-x64", "activation": "off", "sourceCommit": sha,
             "archiveName": tar, "archiveLength": len(tarbody), "archiveSha256": tsha}
    require(body == (json.dumps(clean, separators=(",", ":")) + "\n").encode(),
            "artifact_canonical_manifest")
    return {"manifest_sha": digest(body), "tar_sha": tsha, "tar_bytes": len(tarbody)}


def receipt(d, s, rule):
    return (f'{MARKER}:run-{d["run"]}:attempt-{d["attempt"]}:sha-{d["sha"]}:env-{ENV}:rule-{rule}'
            f':ci-{s["ci"]}:ciattempt-{s["ci_attempt"]}:artifact-{s["artifact"]}'
            f':zip-{s["zip_sha"]}:manifest-{s["manifest_sha"]}:tar-{s["tar_sha"]}:tarbytes-{s["tar_bytes"]}')


class Journal:
    def __init__(self, fd):
        self.fd = fd

    def read(self, name):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self.fd)
        with os.fdopen(fd, "rb") as f:
            s = os.fstat(f.fileno())
            require(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode) == 0o600
                    and s.st_uid == os.geteuid() and s.st_nlink == 1, "journal_file_mode")
            raw = f.read(4097)
        require(len(raw) <= 4096, "journal_file_size")
        r = strict_json(raw)
        require(r["state"] in ("dispatching", "confirmed", "not_approved", "not_sent") and numbered(r["run"])
                and numbered(r["deployment"]) and r["attempt"] == 1
                and self.key(r) == name and r["comment"].startswith(MARKER + f':run-{r["run"]}:attempt-1:'),
                "journal_identity")
        read_ci_ratchet(r)
        return r

    @staticmethod
    def key(d):
        # Deliberately use run+attempt as the key, so a changed deployment can't redeliver.
        return f'run-{d["run"]}-attempt-{d["attempt"]}.json'


    def discard_stage(self, name):
        try:
            st = os.stat(name, dir_fd=self.fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        require(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600
                and st.st_uid == os.geteuid() and st.st_nlink == 1, "journal_stage_file_mode")
        os.unlink(name, dir_fd=self.fd)
        os.fsync(self.fd)

    def records(self):
        names = os.listdir(self.fd)
        out = {}
        for name in names:
            if re.fullmatch(r"run-[1-9][0-9]{0,19}-attempt-1\.json", name):
                out[name] = self.read(name)
        for name in set(names) - out.keys():
            if re.fullmatch(r"run-[1-9][0-9]{0,19}-attempt-1\.json\.init", name):
                # The initial atomic rename never leaves both files. Without
                # the durable final there was no POST; a staged fragment is safe to discard.
                require(name[:-5] not in out, "journal_init_conflict")
                self.discard_stage(name)
            else:
                # An interrupted confirmation update can leave a staged file.
                # The durable dispatch remains authoritative; the temp is never read.
                require(name.endswith(".tmp") and name[:-4] in out
                        and out[name[:-4]]["state"] == "dispatching", "journal_unknown_file")
        return list(out.values())

    def write(self, value, update=False):
        name = self.key(value)
        raw = (json.dumps(value, separators=(",", ":"), sort_keys=True) + "\n").encode()
        require(len(raw) <= 4096, "journal_record_size")
        tmp = name + (".tmp" if update else ".init")
        if update:
            # The caller has either reconciled the exact dispatch, or the
            # sole POST definitely was not attempted. Never erase the dispatch.
            self.discard_stage(tmp)
        else:
            # Caller holds the directory lock; no other process can write
            # this DynamicUser-owned 0700 state directory except root.
            try:
                os.stat(name, dir_fd=self.fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise FileExistsError
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, name, src_dir_fd=self.fd, dst_dir_fd=self.fd)
        os.fsync(self.fd)

@contextmanager
def journal():
    import fcntl
    given = Path(os.environ["STATE_DIRECTORY"])
    require(given in (STATE_ALIAS, STATE_PATH), "state_path")
    resolved = given.resolve(strict=True)
    require(resolved == STATE_PATH, "state_resolved_path")
    fd = os.open(resolved, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        require(st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) == 0o700, "state_directory_mode")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield Journal(fd)
    finally:
        os.close(fd)


def reconcile(net, t, j, saved):
    rows = approval_rows(net, t, saved["run"])
    r = net.repo(f'/actions/runs/{saved["run"]}', t)
    require(r["id"] == saved["run"] and r["run_attempt"] == 1 and r["head_sha"] == saved["sha"]
            and r["repository"]["id"] == REPO, "dispatch_attempt_changed")
    if has_receipt(rows, saved["comment"]):
        state = "confirmed"
    elif rows == [] and r["status"] == "completed" and r["conclusion"] in (
        "cancelled", "failure", "timed_out", "startup_failure", "skipped", "action_required", "stale"
    ):
        # No replay, even after confirmed cancellation. The tombstone keeps
        # this exact run/attempt permanently consumed.
        state = "not_approved"
    else:
        raise Blocked("dispatch_unconfirmed_no_retry")
    j.write({**saved, "state": state}, update=True)
    return state

def process(net, j, policy, current_policy):
    records = j.records()
    read = None
    outstanding = [r for r in records if r["state"] == "dispatching"]
    require(len(outstanding) <= 1, "journal_multiple_outstanding")
    if outstanding:
        read = net.mint(READ)
        reconcile(net, read, j, outstanding[0])
        records = j.records()
    webhook_contract(net)
    seen = {j.key(r): r for r in records}
    fresh = []
    for d in deliveries(net):
        old = seen.get(j.key(d))
        if old is None:
            if (utcnow() - iso(d["delivered_at"])).total_seconds() > FRESH_SECONDS:
                read = read or net.mint(READ)
                r = net.repo(f'/actions/runs/{d["run"]}', read)
                require(r["id"] == d["run"] and r["head_sha"] == d["sha"]
                        and r["repository"]["id"] == REPO, "expired_delivery_run_drift")
                require(r["status"] != "waiting", "expired_delivery_job_waiting_no_callback")
            else:
                fresh.append(d)
        else:
            require(old["sha"] == d["sha"] and old["deployment"] == d["deployment"],
                    "journal_deployment_drift")
    require(len(fresh) <= 1, "multiple_pending_deliveries")
    if not fresh:
        return {"status": "idle", "reconciled": bool(outstanding)}
    d = fresh[0]
    read = read or net.mint(READ)
    ci_anchor = confirmed_ci_anchor(net, records, policy["ci_blob"])
    s = snapshot(net, read, policy, d, ci_anchor)
    m = unsigned_bytes(net.artifact(s["artifact"], read), d["sha"], s)
    require(snapshot(net, read, policy, d, ci_anchor) == s and current_policy() == policy,
            "pre_callback_state_drift")
    comm = receipt(d, {**s, **m}, policy["rule_id"])
    require(len(comm) <= 1024 and comm.isascii(), "receipt_size")
    write = net.mint(WRITE)
    require(current_policy() == policy, "policy_changed")
    rec = {**d, "state": "dispatching", "comment": comm}
    if s["ci_blob"] != ci_anchor[0]:
        rec["ci_compat"] = {"floor": policy["ci_blob"], "prior": ci_anchor[0],
                            "current": s["ci_blob"], "sha256": s["ci_bytes_sha"]}
    j.write(rec)
    try:
        require(current_policy() == policy and snapshot(net, read, policy, d, ci_anchor) == s
                and current_policy() == policy, "dispatch_state_drift_no_callback")
    except Exception:
        # This scope does not contain the POST. Keep an explicit tombstone and
        # require a distinct run; never retry this run after the final checks failed.
        j.write({**rec, "state": "not_sent"}, update=True)
        raise
    # This is the sole POST decision. A crash before/during/after it leaves a
    # dispatching record that future invocations can reconcile, not resend.
    net.approve(d["run"], comm, write)
    final = reconcile(net, read, j, rec)
    return {"status": "approved" if final == "confirmed" else final, "run": d["run"],
            "artifact": s["artifact"], "signing_only": final == "confirmed"}


def main():
    require(socket.gethostname() == "mcp-access-stack" and os.geteuid() != 0, "unexpected_host_or_identity")

    def read_policy():
        return config(root_file(CONFIG, 4096))

    p = read_policy()
    if not p["enabled"]:
        print('{"status":"disabled","approval_sent":false}')
        return
    mint = fixed_module("mint.py", MINT_PIN)
    report = fixed_module("report.py", REPORT_PIN)
    with journal() as j:
        value = process(Network(mint, report), j, p, read_policy)
    print(json.dumps(value, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # Exclude urllib URLs, raw payloads, headers, response text, and secrets.
        print(json.dumps({"status": "blocked", "reason": str(e) if isinstance(e, Blocked)
                          else type(e).__name__, "http": e.code if isinstance(e, urllib.error.HTTPError)
                          else None}, separators=(",", ":")))
        sys.exit(1)
