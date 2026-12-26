import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import vm1_admin_inventory_report as r

U="mcp-v3-oracle-runtime-maintenance@"+"a"*64+".service"
I="mcp-v3-oracle-admin-issuer@"+"d"*64+".service"
BOOT="ad241111-a000-4000-8000-000000000000"
PLAN={"operationId":"00000001-0000-4000-8000-000000000000",
      "sourceCommitSha":"b"*40,"expectedCurrentSha":"c"*40,
      "artifactSha256":"d"*64,"expiresAtUnixSeconds":200}
def row(unit, state):
    return f"{unit} loaded {state} running test\n"

class EntryPointTests(unittest.TestCase):
    def test_rows_and_exact_target(self):
        self.assertEqual(r.count_systemd(f"10 {U} start waiting\n11 {I} start running\n",
                                         row(U,"active")+row(I,"deactivating")), (2,2))
        self.assertEqual(r.count_systemd("",""), (0,0))
        self.assertEqual(r.count_systemd("",row(U,"failed")), (0,0))

    def test_bad_rows_do_not_become_zero(self):
        for jobs,units in (("truncated",""),(f"10 {U} start unknown\n",""),("",row(U,"unknown")),
                           (f"10 {U} start waiting",""), ("",row("unrelated.service","active"))):
            with self.subTest(jobs=jobs,units=units), self.assertRaises(ValueError):
                r.count_systemd(jobs,units)

    def test_approval_does_not_authorize(self):
        raw=json.dumps(PLAN).encode()
        self.assertEqual(r.approval_category(None,100),"absent")
        self.assertEqual(r.approval_category(raw,100),"unexpired")
        self.assertEqual(r.approval_category(raw,200),"expired")
        with self.assertRaises(ValueError):
            r.approval_category(raw.replace(b'"expiresAtUnixSeconds": 200',b'"expiresAtUnixSeconds": true'),100)

    def test_command_timeout_and_byte_budget(self):
        import sys
        for src in ('import time; time.sleep(1)', 'print("x"*4000)', 'raise SystemExit(4)'):
            with self.subTest(src=src), self.assertRaises((ValueError,TimeoutError)):
                r.bounded_command((sys.executable,"-c",src), limit=128, timeout=.1)

    def test_wiring_reports_and_detects_changed_approval(self):
        with TemporaryDirectory() as d:
            state=Path(d); state.chmod(0o750)
            lock=state/"maintenance.lock"; lock.touch(mode=0o600)
            cmd=lambda args: ""
            def call(plans):
                it=iter(plans)
                return r.collect(state,state.stat().st_gid,cmd,lambda:BOOT,lambda:next(it),lambda:100)
            raw=json.dumps(PLAN).encode()
            report=call([raw,raw])
            self.assertEqual(report["status"],"report_only")
            self.assertEqual(report["approval_file"],"unexpired")
            self.assertFalse(report["activation_enabled"])
            self.assertIs(report["dispatch_closed"],False)
            self.assertNotIn(PLAN["operationId"],json.dumps(report))
            self.assertEqual(call([raw,None])["status"],"blocked")

    def test_same_counts_different_jobs_is_not_stable(self):
        with TemporaryDirectory() as d:
            state=Path(d); state.chmod(0o750)
            (state/"maintenance.lock").touch(mode=0o600)
            alternating=iter((f"1 {U} start waiting\n","",f"2 {U} start waiting\n",""))
            v=r.collect(state,state.stat().st_gid,lambda _:next(alternating),
                        lambda:BOOT,lambda:None,lambda:100)
            self.assertNotIn("counts",v)
            self.assertEqual(v["reason"],"snapshot_changed")

    def test_systemctl_full_names_and_no_mutating_verbs(self):
        with patch.object(r,"bounded_command",return_value="") as run:
            r.systemd_query(("list-jobs",*r.PATTERNS))
            self.assertIn("--full",run.call_args.args[0])
            with self.assertRaises(ValueError):
                r.systemd_query(("restart",U))
            self.assertEqual(run.call_count,1)

    def test_entrypoint_wiring_emits_only_commit_pair(self):
        with TemporaryDirectory() as d:
            state=Path(d)
            state.chmod(0o750)
            (state/"maintenance.lock").touch(mode=0o600)
            receipt=state/(PLAN["operationId"]+".json")
            receipt.write_text(json.dumps(dict(PLAN,planSha256="a"*64,snapshotSha256="e"*64,
                                               status="succeeded",phase="prepared")))
            receipt.chmod(0o640)
            v=r.collect(state,state.stat().st_gid,lambda _:"",lambda:BOOT,
                        lambda:None,lambda:100,include_prepared_transitions=True)
            self.assertEqual(v["prepared_transitions"],[
                {"from_source_commit":"c"*40,"to_source_commit":"b"*40,"count":1}])
            self.assertNotIn(PLAN["operationId"],json.dumps(v))
            self.assertIs(v["activation_enabled"],False)

    def test_command_line_flag_calls_only_the_report(self):
        with patch.object(r,"runtime_report",return_value={"status":"report_only"}) as report, \
             patch.object(r.socket,"gethostname",return_value=r.HOST), \
             patch.object(r.os,"geteuid",return_value=0):
            self.assertEqual(r.main(["--prepared-transitions"])["status"],"report_only")
            report.assert_called_once_with(include_prepared_transitions=True)
            self.assertEqual(r.main(["--prepared-transitions","extra"])["status"],"blocked")
            self.assertEqual(report.call_count,1)

    def test_main_rejects_wrong_host_and_arguments(self):
        with patch.object(r.socket,"gethostname",return_value="wrong"), patch.object(r.os,"geteuid",return_value=0), patch.object(r,"collect") as collect:
            self.assertEqual(r.main([])["status"],"blocked")
            self.assertEqual(r.main(["unexpected"])["status"],"blocked")
            collect.assert_not_called()

if __name__ == "__main__":
    unittest.main()
