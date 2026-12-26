"""Deterministic offline administrator bundle, built only on the exact clean main."""
import io
import os
from pathlib import Path
import subprocess
import sys
import zipfile

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from maintenance_with_sealed_slot import SHA
from vm1_authority import digest, require
from vm1_package import STATIC_PINS
from vm1_provision import PAYLOAD, UNIT


def build(repo, source):
    return _build(repo, source, "vm1_provision")


def build_stage(repo, source):
    return _build(repo, source, "vm1_stage")


def _build(repo, source, entry):
    require(SHA.fullmatch(source) is not None)
    files = {"sourceCommit": source.encode("ascii")}
    for name in (entry, "vm1_package", "vm1_authority",
                 "maintenance_with_sealed_slot", "sealed_pid1", "sealed_slot"):
        path = repo / "tooling" / (name + ".py")
        require(path.is_file() and not path.is_symlink())
        files["__main__.py" if name == entry else path.name] = path.read_bytes()
    for name in PAYLOAD if entry == "vm1_provision" else ():
        path = repo / ("deploy/linux" if name == UNIT else "tooling") / name
        require(path.is_file() and not path.is_symlink())
        data = path.read_bytes()
        require(digest(data) == STATIC_PINS[name])
        files["payload/" + name] = data
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", allowZip64=False) as archive:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100400 << 16
            archive.writestr(info, data)
    return output.getvalue()


def main(args):
    require(os.geteuid() != 0 and (len(args) == 2 or (len(args) == 3 and args[2] == "--stage")))
    repo = Path(__file__).resolve().parents[1]
    output = Path(args[1])
    require(output.is_absolute() and output.parent.resolve(strict=True) == output.parent
            and not output.is_relative_to(repo) and not output.is_symlink())

    def git(*argv):
        return subprocess.check_output(["git", *argv], cwd=repo, text=True, timeout=15).strip()

    def exact():
        require(git("branch", "--show-current") == "main" and git("rev-parse", "HEAD") == args[0]
                and git("rev-parse", "refs/remotes/origin/main") == args[0]
                and not git("status", "--porcelain=v1", "--untracked-files=all"))

    exact()
    data = build_stage(repo, args[0]) if len(args) == 3 else build(repo, args[0])
    exact()
    with os.fdopen(os.open(output, os.O_WRONLY | os.O_EXCL | os.O_NOFOLLOW | os.O_CREAT, 0o600), "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    require(output.read_bytes() == data)
    print(digest(data))


if __name__ == "__main__":
    main(sys.argv[1:])
