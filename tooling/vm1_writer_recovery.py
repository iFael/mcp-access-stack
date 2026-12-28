"""Recovery entry for a previously fenced VM1. This entry can only deny opens."""
import ctypes
import os
from pathlib import Path
import select
import socket
import stat
import sys
import zipfile

if __name__ == "__main__":
    archive = Path(sys.argv[0])
    if archive.suffix == ".pyz":
        sys.path.insert(0, str(archive.resolve(strict=True)))

from maintenance_with_sealed_slot import PRIVATE_LEDGER, SHA, matches
from vm1_authority import document, protected_bytes, require
from vm1_reader_units import BOOT, ReaderUnits
from vm1_writer_kernel import LedgerBarrier

RECOVERY = Path("/etc/mcp-access-stack/update-control/writer-recovery.json")
_UNIT = "mcp-v3-vm1-writer-guardian.service"
_EXE = "/usr/lib/systemd/systemd"


class RecoveryBarrier(LedgerBarrier):
    """A new boot may contain access. It cannot restore an expired write lease."""

    def bind(self, task):
        raise ValueError("writer recovery denies all grants")

    def allow_next_api(self, deadline_ns):
        raise ValueError("writer recovery denies reader starts")

    def _permit(self, pid, target):
        return False


def recovery_record(raw, boot, source):
    row = document(raw)
    require(set(row) == {"kind", "originBoot", "sourceCommit"}
            and row["kind"] == "vm1-writer-recovery-v1"
            and matches(BOOT, row["originBoot"])
            and row["originBoot"] not in (boot, "0" * 32)
            and matches(SHA, source) and source != "0" * 40 and row["sourceCommit"] == source)
    return row


def _notifier():
    address = os.environ.get("NOTIFY_SOCKET", "")
    require(address.startswith(("@", "/")) and 2 <= len(address) <= 106)
    if address[0] == "@":
        address = "\0" + address[1:]
    notify = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    try:
        notify.connect(address)
        return notify
    except BaseException:
        notify.close()
        raise


def _drop_mark_capabilities():
    # After FAN_MARK_ADD, this process only responds to permission events.
    lib = ctypes.CDLL(None, use_errno=True)
    for capability in (21, 8):  # CAP_SYS_ADMIN, CAP_SETPCAP
        require(lib.prctl(24, capability, 0, 0, 0) == 0)  # PR_CAPBSET_DROP
    header = (ctypes.c_uint * 2)(0x20080522, 0)
    states = (ctypes.c_uint * 6)()
    require(lib.capget(header, states) == 0)
    for index in range(3):
        states[index] &= ~((1 << 21) | (1 << 8))
    require(lib.capset(header, states) == 0)


def _stored():
    # KCMP_FILE is checked separately by RecoveryBarrier.armed().
    from subprocess import run
    result = run(("/usr/bin/systemctl", "show", "--no-pager",
                  "--property=NFileDescriptorStore,FileDescriptorStorePreserve,MainPID", "--", _UNIT),
                 cwd="/", env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"},
                 stdin=-3, capture_output=True, timeout=4, check=False)
    require(result.returncode == 0 and not result.stderr and set(result.stdout.splitlines()) ==
            {b"NFileDescriptorStore=1", b"FileDescriptorStorePreserve=yes", b"MainPID=" + str(os.getpid()).encode()})


def run_recovery():
    require(os.getresuid() == os.getresgid() == (0, 0, 0)
            and socket.gethostname() == "mcp-access-stack"
            and Path("/proc/1/exe").samefile(_EXE))
    boot = ReaderUnits.boot_id()
    with zipfile.ZipFile(Path(sys.argv[0]).resolve(strict=True)) as bundle:
        source = bundle.read("sourceCommit").decode("ascii")
    recovery_record(protected_bytes(RECOVERY), boot, source)
    folder = PRIVATE_LEDGER.parent.lstat()
    require(stat.S_ISDIR(folder.st_mode) and folder.st_uid == folder.st_gid)
    require(stat.S_ISREG(PRIVATE_LEDGER.lstat().st_mode))
    uid = folder.st_uid
    # Recovery never uses this UID to grant access. root and nobody are valid
    # directory owners on a boot that lost the dynamic systemd allocation.
    barrier = RecoveryBarrier(reader_uid=61184 if uid in (0, 65534) else uid)
    require(barrier.main is not None)
    with _notifier() as notify:
        _drop_mark_capabilities()
        barrier.store(notify)
        _stored()
        barrier.armed()
        ready = b"READY=1\nSTATUS=VM1 writer recovery, denying all opens"
        require(notify.send(ready) == len(ready))
    pending = select.poll()
    pending.register(barrier.fd, select.POLLIN)
    while True:
        require(pending.poll() == [(barrier.fd, select.POLLIN)])
        barrier.mediate()


def main(argv):
    if argv in [["gate-api"], ["gate-channel"]]:
        # A recovery epoch has no live writer approval. This gate stays
        # closed until a separate authorized controller is integrated.
        return 47
    if argv != ["recover"]:
        return 64
    try:
        run_recovery()
    except Exception:
        # No raw filesystem, credentials, state paths or provider payload.
        print("VM1_WRITER_RECOVERY_BLOCKED", file=sys.stderr)
    return 47


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
