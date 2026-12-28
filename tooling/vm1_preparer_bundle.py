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

SHARED = ("vm1_package", "vm1_authority", "maintenance_with_sealed_slot", "sealed_pid1", "sealed_slot")
SUPERVISOR = (*SHARED, "vm1_parent", "vm1_membership", "vm1_provision", "vm1_stage",
              "vm1_supervisor", "vm1_host", "vm1_coordinator", "vm1_coordinator_admission",
              "vm1_exclusion", "vm1_legacy_guard", "vm1_handover", "vm1_ledger", "vm1_process", "vm1_readback",
              "vm1_reader_probe", "vm1_reader_units", "sealed_admin_journal", "sealed_admin_observer",
              "sealed_admin_policy", "sealed_admin_transport")
LAYOUT = (*SHARED, "vm1_provision", "vm1_exclusion", "vm1_layout")
ROLES = (*LAYOUT, "vm1_identities", "vm1_role_checks")
GUARDIAN = (*SUPERVISOR, "vm1_writer_recovery", "vm1_writer_kernel", "vm1_writer_custody",
            "vm1_writer_service", "vm1_writer_terminal", "vm1_writer_guard", "vm1_writer_peer", "vm1_writer_window",
            "vm1_connector_peer", "vm1_first_channel", "vm1_owner_intent")
GUARDIAN_UNITS = ("mcp-v3-vm1-writer-guardian.service",
                  "mcp-v3-vm1-writer-gate-api.service", "mcp-v3-vm1-writer-gate-channel.service")
MODES = {"": "vm1_provision", "--stage": "vm1_stage", "--supervisor": None,
         "--layout": "vm1_layout", "--roles": "vm1_identities", "--writer-guardian": "guardian-units"}


def build(repo, source):
    return _build(repo, source, "vm1_provision")


def build_stage(repo, source):
    return _build(repo, source, "vm1_stage")


def build_supervisor(repo, source):
    return _build(repo, source, None)


def build_guardian(repo, source):
    return _build(repo, source, "guardian-units")


def _build(repo, source, entry, *, verify_git=False):
    require((entry in MODES.values() or entry == "vm1_writer_recovery") and SHA.fullmatch(source) is not None)
    files = {"sourceCommit": source.encode("ascii")}

    def read(path):
        require(path.is_file() and path.resolve(strict=True) == path)
        data = path.read_bytes()
        if verify_git:
            # Clean status alone cannot attest the bytes read from disk.
            spec = source + ":" + path.relative_to(repo).as_posix()
            blob = subprocess.check_output(["git", "--no-replace-objects", "cat-file", "blob", spec],
                                           cwd=repo, timeout=15)
            require(data == blob)
        return data

    # The supervisor is import-only. It never contains an executable
    # package entry, test doubles, worker payloads or site-specific data.
    modules = SUPERVISOR if entry is None else (entry, *SHARED)
    if entry == "vm1_layout":
        # Import only. The administrator verifies the outer digest and
        # independently compares the embedded unprivileged stage.
        modules = LAYOUT
        files["stage.pyz"] = _build(repo, source, "vm1_stage", verify_git=verify_git)
    if entry == "vm1_identities":
        # Separate, import-only. Check the installed stage without repackaging it.
        modules = ROLES
    if entry == "guardian-units":
        modules = ()
        files["guardian.pyz"] = _build(repo, source, "vm1_writer_recovery", verify_git=verify_git)
        files["install-guardian.py"] = read(repo / "tooling" / "vm1_writer_install.py")
        for name in GUARDIAN_UNITS:
            files[name] = read(repo / "deploy/linux" / name)
    elif entry == "vm1_writer_recovery":
        modules = GUARDIAN
    for name in modules:
        path = repo / "tooling" / (name + ".py")
        executable = name == entry and name in ("vm1_stage", "vm1_provision", "vm1_writer_recovery")
        files["__main__.py" if executable else path.name] = read(path)
    for name in PAYLOAD if entry in ("vm1_provision", "vm1_layout", "vm1_identities") else ():
        path = repo / ("deploy/linux" if name == UNIT else "tooling") / name
        data = read(path)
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
    require(os.geteuid() != 0 and (len(args) == 2 or (len(args) == 3 and args[2] in MODES and args[2] != "")))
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
    data = _build(repo, args[0], MODES[args[2] if len(args) == 3 else ""], verify_git=True)
    exact()
    with os.fdopen(os.open(output, os.O_WRONLY | os.O_EXCL | os.O_NOFOLLOW | os.O_CREAT, 0o600), "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    require(output.read_bytes() == data)
    print(digest(data))


if __name__ == "__main__":
    main(sys.argv[1:])
