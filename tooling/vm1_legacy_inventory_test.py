import fcntl
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import vm1_legacy_drain as drain

ID = "00000001-0000-4000-8000-000000000000"
PLAN = {"operationId": ID, "planSha256": "a"*64, "artifactSha256": "b"*64,
        "sourceCommitSha": "c"*40, "expectedCurrentSha": "d"*40, "expiresAtUnixSeconds": 200}
def seen():
    return {"inventory_complete": True, "scheduling_closed": False, "active_count": 0,
            "queued_count": 0, "anchor": ("a"*32, "b"*64)}

class ReportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.state.chmod(0o750)
        self.file("maintenance.lock", "", 0o600)
        self.gid = self.state.stat().st_gid

    def file(self, path, data, mode):
        p = self.state / path
        p.write_text(data)
        p.chmod(mode)

    def report(self, observe=seen, gid=None):
        return drain.inspect_legacy_inventory(self.state, self.gid if gid is None else gid,
                                              observe, clock=lambda: 100)

    def test_empty_never_authorizes(self):
        r = self.report()
        self.assertEqual(r["status"], "report_only")
        self.assertEqual(r["counts"]["prepared_receipts"], 0)
        self.assertIs(r["activation_enabled"], False)

    def test_wrong_gid_or_mode(self):
        self.assertEqual(self.report(gid=self.gid+1)["status"], "blocked")
        self.state.chmod(0o770)
        self.assertEqual(self.report()["status"], "blocked")

    def test_prepared_and_live_reservation(self):
        (self.state/"enrollments").mkdir(mode=0o700)
        p = {k:v for k,v in PLAN.items() if k!="planSha256"}
        self.file("enrollments/"+ID+".json", json.dumps(p), 0o600)
        self.file(ID+".json", json.dumps(dict(PLAN, status="succeeded", phase="prepared",
                                            snapshotSha256="e"*64)), 0o640)
        r=self.report()
        self.assertEqual(r["counts"]["prepared_receipts"], 1)
        self.assertEqual(r["counts"]["live_reservations"], 1)
        self.assertNotIn(ID, json.dumps(r))

    def test_nested_temporary(self):
        (self.state/"snapshots").mkdir(mode=0o700)
        self.file("snapshots/.snapshot-left", "", 0o600)
        self.assertEqual(self.report()["counts"]["temporary_entries"], 1)

    def test_busy_or_missing_never_zero(self):
        with (self.state/"maintenance.lock").open("rb") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            self.assertEqual(self.report()["reason"], "maintenance_busy")
        (self.state/"maintenance.lock").unlink()
        self.assertNotIn("counts", self.report())
        self.assertFalse((self.state/"maintenance.lock").exists())

    def test_malformed_receipt(self):
        self.file(ID+".json", json.dumps(dict(PLAN, status="succeeded", phase="prepared")), 0o640)
        self.assertEqual(self.report()["status"], "blocked")

    def test_change_between_samples(self):
        n=0
        def observe():
            nonlocal n
            n+=1
            if n==2: self.file(".receipt-left", "", 0o600)
            return seen()
        self.assertEqual(self.report(observe)["reason"], "snapshot_changed")

    def test_oversized_receipt_blocks_without_counts(self):
        self.file(ID+".json", " "*4097, 0o640)
        self.assertNotIn("counts", self.report())

    def test_reservation_expiring_between_reads_blocks(self):
        (self.state/"enrollments").mkdir(mode=0o700)
        p = {k:v for k,v in PLAN.items() if k!="planSha256"}
        self.file("enrollments/"+ID+".json", json.dumps(p), 0o600)
        times=iter((199,200))
        r=drain.inspect_legacy_inventory(self.state,self.gid,seen,clock=lambda:next(times))
        self.assertEqual(r["reason"], "snapshot_changed")

    def test_invalid_clock_cannot_hide_live_reservation(self):
        (self.state/"enrollments").mkdir(mode=0o700)
        self.file("enrollments/"+ID+".json",
                  json.dumps({k:v for k,v in PLAN.items() if k!="planSha256"}), 0o600)
        for pair in ((float("nan"),float("nan")), (float("inf"),float("inf")),
                     (99,98), (True,True), (0,0)):
            with self.subTest(pair=pair):
                times=iter(pair)
                r=drain.inspect_legacy_inventory(self.state,self.gid,seen,clock=lambda:next(times))
                self.assertNotIn("counts", r)

    def test_observer_missing_data_blocks_without_counts(self):
        self.assertNotIn("counts", self.report(lambda: {"active_count": 0}))

    def test_prepared_transitions_are_opt_in_and_group_identical_pairs(self):
        ids=(ID,"00000002-0000-4000-8000-000000000000")
        for op in ids:
            self.file(op+".json",json.dumps(dict(PLAN,operationId=op,status="succeeded",
                                                  phase="prepared",snapshotSha256="e"*64)),0o640)
        self.assertNotIn("prepared_transitions",self.report())
        report=drain.inspect_legacy_inventory(self.state,self.gid,seen,clock=lambda:100,
                                              include_prepared_transitions=True)
        self.assertEqual(report["prepared_transitions"],[
            {"from_source_commit":"d"*40,"to_source_commit":"c"*40,"count":2}])
        self.assertIs(report["activation_enabled"],False)
        for forbidden in (*ids,PLAN["planSha256"],PLAN["artifactSha256"],"e"*64):
            self.assertNotIn(forbidden,json.dumps(report))

    def test_unstable_inventory_never_emits_transitions(self):
        before=dict(PLAN,status="succeeded",phase="prepared",snapshotSha256="e"*64)
        self.file(ID+".json",json.dumps(before),0o640)
        hits=0
        def observe():
            nonlocal hits
            hits+=1
            if hits==2:
                self.file(ID+".json",json.dumps(dict(before,sourceCommitSha="5"*40)),0o640)
            return seen()
        report=drain.inspect_legacy_inventory(self.state,self.gid,observe,clock=lambda:100,
                                              include_prepared_transitions=True)
        self.assertEqual(report["reason"],"snapshot_changed")
        self.assertNotIn("prepared_transitions",report)

    def test_archive_symlink_blocks(self):
        (self.state/"enrollments").symlink_to(self.state, target_is_directory=True)
        self.assertEqual(self.report()["status"], "blocked")

if __name__ == "__main__":
    unittest.main()
