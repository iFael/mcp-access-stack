#!/usr/bin/env bash
# Fixed-name disposable GitHub runner. Never runs on a product host.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${RUNNER_OS:-}" == Linux && "$(id -u)" != 0 ]]
[[ "${EXPECTED_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$EXPECTED_HEAD_SHA" ]]
[[ "$(hostname)" != mcp-access-stack && "$(hostname)" != mcp-access-stack-free-2 ]]

sudo -n env -i PATH=/usr/bin:/bin LANG=C LC_ALL=C /usr/bin/unshare --mount --propagation private \
    /usr/bin/python3 -I -B - "$PWD" "$EXPECTED_HEAD_SHA" <<'PY'
import grp
import os
from pathlib import Path
import pwd
import socket
import subprocess
import sys

assert __debug__ and socket.gethostname() not in ("mcp-access-stack", "mcp-access-stack-free-2")
assert os.getuid() == os.getgid() == 0
os.umask(0o077)
repo, head = Path(sys.argv[1]), sys.argv[2]
sys.path.insert(0, str(repo / "tooling"))
from vm1_authority import digest, protected_directory
from vm1_fixture import OLD, pack, package
from vm1_preparer_bundle import build_stage
from vm1_provision import exists, write_new
from vm1_stage import BASE, SCRATCH, StageProof

uid, gid = 61111, 61112
for lookup, identifier in ((pwd.getpwuid, uid), (grp.getgrgid, gid)):
    try:
        lookup(identifier)
    except KeyError:
        continue
    raise AssertionError("fixture ID occupied")
# A hosted image can have runner-writable ancestors. Record the failed
# premise, then use disposable mount points. Never fix permissions in place.
assert os.readlink("/proc/self/ns/mnt") != os.readlink("/proc/1/ns/mnt")
for base in ("/opt", "/run"):
    assert Path(base).resolve(strict=True) == Path(base)
    try:
        protected_directory(Path(base))
    except ValueError:
        print("CI_UNTRUSTED_ANCESTOR", base, flush=True)
    subprocess.run(["/usr/bin/mount", "-n", "-t", "tmpfs", "-o",
                    "nodev,nosuid,noexec,mode=0755,size=8m", "tmpfs", base], check=True)
    protected_directory(Path(base))
artifacts = Path("/run/mcp-vm1-stage-proof")
for folder in (BASE.parent.parent, SCRATCH, artifacts):
    assert not exists(folder)
for folder in (BASE.parent.parent, BASE.parent, BASE):
    folder.mkdir()
    folder.chmod(0o755)
artifacts.mkdir(mode=0o700)
SCRATCH.mkdir(mode=0o700)
os.chown(SCRATCH, uid, gid)
program = build_stage(repo, head)
write_new(BASE / "stage.pyz", program, 0o444)
entries = package(head)
data = pack(entries)
archive = artifacts / (head + ".tar.gz")
write_new(archive, data, 0o600)
intent = dict(operationId="da17954d-42d7-4533-9874-b2ec5b77d695", expectedCurrentSha=OLD,
              sourceCommitSha=head, planSha256="a"*64, artifactSha256=digest(data))
manifest = digest(entries["manifest.json"])
def lease(scope, pin):
    return scope == intent and manifest == pin
stage = StageProof(artifacts, uid, gid, digest(program), lease)
proof = stage.qualify_stage(intent, manifest)
assert proof["status"] == "passed" and proof["cleanupConfirmed"] is True
assert not any(SCRATCH.iterdir()) and archive.read_bytes() == data
assert stage.qualify_stage(intent, manifest)["stageFingerprint"] != proof["stageFingerprint"]
print("VM1_PRIVATE_STAGE separate_uid=true supplementary_groups=0 fresh=true cleanup=true")
archive.unlink()
artifacts.rmdir()
SCRATCH.rmdir()
(BASE / "stage.pyz").unlink()
for folder in (BASE, BASE.parent, BASE.parent.parent):
    folder.rmdir()
PY
