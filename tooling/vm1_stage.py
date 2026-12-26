"""Disposable qualification under a separate, already isolated unprivileged UID.

Only bytes enter the child process. It never imports candidate modules, invokes
an installer or chooses a path from a request. Nothing here authorizes cutover.
"""
import os
from pathlib import Path
import resource
import stat
import subprocess
import sys
import tempfile

from maintenance_with_sealed_slot import DIGEST, matches, pointer_intent
from sealed_slot import MAX, identity
from vm1_authority import compact, digest, document, protected_directory, require
from vm1_package import inspect_archive, prepare_files, read_file, verify_tree

if __name__ != "__main__":
    from vm1_provision import pinned

BASE = Path("/opt/mcp-access-stack/remote-host-admin/sealed-preparer")
SCRATCH = Path("/run/mcp-vm1-private-stage")
PURPOSE = "vm1-private-stage-v1"


def principal(uid):
    return type(uid) is int and 0 < uid < 2**32 - 1 and uid != 65534


def empty_private(folder, uid, gid):
    info = folder.lstat()
    require(folder.is_absolute() and folder.resolve(strict=True) == folder
            and stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
            and info.st_uid == uid and info.st_gid == gid and not any(folder.iterdir()))
    return identity(info)


def request(intent, manifest, nonce, uid, gid):
    require(type(intent) is dict and intent == pointer_intent(intent, intent.get("planSha256"))
            and matches(DIGEST, manifest) and matches(DIGEST, nonce)
            and principal(uid) and principal(gid))
    return dict(purpose=PURPOSE, intent=pointer_intent(intent, intent["planSha256"]),
                manifestSha256=manifest, challenge=nonce, uid=uid, gid=gid)


def fingerprint(header, work_id, groups):
    return digest(compact([PURPOSE, digest(header), list(work_id), sorted(groups)])).encode("ascii")


class StageProof:
    program = BASE / "stage.pyz"
    scratch = SCRATCH

    def __init__(self, artifacts, uid, gid, program_hash, guard):
        require(principal(uid) and principal(gid) and matches(DIGEST, program_hash)
                and callable(guard) and artifacts.is_absolute())
        self.artifacts = artifacts
        self.uid, self.gid = uid, gid
        self.program_hash, self.guard = program_hash, guard

    def protect(self):
        require(os.getuid() == os.geteuid() == os.getgid() == os.getegid() == 0
                and self.program == BASE / "stage.pyz" and self.scratch == SCRATCH)
        for path in (self.program.parent, self.scratch.parent, self.artifacts):
            protected_directory(path)
        pinned(self.program, self.program_hash, 0o444)

    def launch(self, data):
        self.protect()
        return subprocess.run(("/usr/bin/python3", "-I", "-B", "-S", str(self.program)),
                              user=self.uid, group=self.gid, extra_groups=(), close_fds=True,
                              cwd=self.scratch, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
                              input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              start_new_session=True, umask=0o077, check=True, timeout=55)

    def expected_groups(self):
        return []

    def qualify_stage(self, intent, manifest):
        self.protect()
        scope = request(intent, manifest, os.urandom(32).hex(), self.uid, self.gid)
        intent = scope["intent"]
        archive = self.artifacts / (intent["sourceCommitSha"] + ".tar.gz")
        info = empty_private(self.scratch, self.uid, self.gid)
        require(self.guard(dict(intent), manifest) is True)
        data = read_file(archive, MAX)
        require(digest(data) == intent["artifactSha256"])
        header = compact(scope)
        require(len(header) < 4096)
        result = self.launch(header + b"\n" + data)
        proof = fingerprint(header, info, self.expected_groups())
        require(result.returncode == 0 and result.stderr == b"" and result.stdout == proof)
        self.protect()
        require(digest(read_file(archive, MAX)) == intent["artifactSha256"]
                and empty_private(self.scratch, self.uid, self.gid) == info
                and self.guard(dict(intent), manifest) is True)
        return dict(intent, status="passed", cleanupConfirmed=True, stageFingerprint=proof.decode("ascii"))


def worker():
    require(len(sys.argv) == 1 and sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode
            and sys.platform == "linux" and os.geteuid() == os.getuid() and os.getgid() == os.getegid()
            and principal(os.geteuid()) and principal(os.getegid()))
    os.umask(0o077)
    for key, maximum in ((resource.RLIMIT_CORE, 0), (resource.RLIMIT_CPU, 45),
                         (resource.RLIMIT_FSIZE, MAX), (resource.RLIMIT_AS, 768 * 1024 * 1024)):
        _, hard = resource.getrlimit(key)
        bound = maximum if hard == resource.RLIM_INFINITY else min(hard, maximum)
        resource.setrlimit(key, (bound, bound))
    root = Path.cwd()
    uid, gid = os.geteuid(), os.getegid()
    info = empty_private(root, uid, gid)
    line = sys.stdin.buffer.readline(4097)
    require(line.endswith(b"\n") and len(line) <= 4096)
    scope = document(line)
    expected = request(scope["intent"], scope["manifestSha256"], scope["challenge"], uid, gid)
    header = compact(expected)
    require(line == header + b"\n")
    data = sys.stdin.buffer.read(MAX + 1)
    require(0 < len(data) <= MAX)
    binding = dict(expected["intent"], manifestSha256=expected["manifestSha256"])
    with tempfile.TemporaryDirectory(dir=root) as folder:
        source = Path(folder) / "archive.tar.gz"
        with source.open("xb") as out:
            out.write(data)
        entries = inspect_archive(source, binding)
        release = Path(folder) / "candidate"
        prepare_files(release, entries, lambda: None)
        verify_tree(release, binding["sourceCommitSha"], binding["manifestSha256"])
    require(empty_private(root, uid, gid) == info)
    sys.stdout.buffer.write(fingerprint(header, info, os.getgroups()))


if __name__ == "__main__":
    try:
        worker()
    except Exception:
        sys.exit(1)
