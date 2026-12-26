import fcntl, json, os, pathlib, tempfile, unittest
from unittest.mock import Mock
from vm1_legacy_drain import inspect_drain

ANCHOR=("a"*32, "b"*64)
OP="00000000-0000-4000-8000-000000000001"
def good():
    return {"inventory_complete":True,"scheduling_closed":True,"active_count":0,"queued_count":0,"anchor":ANCHOR}

class DrainTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state=pathlib.Path(self.temp.name)
        self.lock=self.state/"maintenance.lock"
        self.lock.touch(mode=0o600)
        self.receipt=self.state/(OP+".json")
    def write(self,status,phase):
        self.receipt.write_text(json.dumps({"operationId":OP,"planSha256":"3"*64,"status":status,"phase":phase}))
        self.receipt.chmod(0o640)
    def test_quiet_report_does_not_enable(self):
        self.write("failed","reader_restored")
        old=self.receipt.read_bytes()
        self.assertEqual(inspect_drain(self.state,good),{"status":"review_required","reason":"quiescence_observed","activation_enabled":False})
        self.assertEqual(old,self.receipt.read_bytes())
    def test_pending_or_unknown_blocks(self):
        for status,phase in [("running","paused"),("outcome_unknown","installing"),("succeeded","prepared")]:
            self.write(status,phase)
            self.assertEqual(inspect_drain(self.state,good)["reason"],"unsettled_receipts")
    def test_open_ingress_blocks(self):
        self.assertEqual(inspect_drain(self.state,lambda:{**good(),"scheduling_closed":False})["reason"],"legacy_scheduling_not_closed")
    def test_queued_or_active_blocks(self):
        for field in ("active_count","queued_count"):
            self.assertEqual(inspect_drain(self.state,lambda:{**good(),field:1})["reason"],"legacy_jobs_present")
    def test_incomplete_or_malformed_observation_blocks(self):
        for override in ({"inventory_complete":None},{"queued_count":False},{"anchor":("0"*32,"b"*64)}):
            self.assertEqual(inspect_drain(self.state,lambda:{**good(),**override})["reason"],"observation_untrusted")
    def test_changed_anchor_blocks(self):
        observer=Mock(side_effect=[good(),{**good(),"anchor":("c"*32,"b"*64)}])
        self.assertEqual(inspect_drain(self.state,observer)["reason"],"observation_changed")
    def test_missing_lock_does_not_create_state(self):
        self.lock.unlink()
        self.assertEqual(inspect_drain(self.state,good)["reason"],"state_untrusted")
        self.assertFalse(self.lock.exists())
    def test_held_legacy_lock_blocks_without_observing(self):
        observer=Mock()
        with self.lock.open("rb") as fd:
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.assertEqual(inspect_drain(self.state,observer)["reason"],"maintenance_busy")
        observer.assert_not_called()
    def test_durable_receipt_symlink_blocks(self):
        dst=self.state/"other"
        dst.touch()
        self.receipt.symlink_to(dst)
        self.assertEqual(inspect_drain(self.state,good)["reason"],"state_untrusted")
    def test_state_change_during_observation_blocks(self):
        def changed():
            self.write("blocked","reserved")
            return good()
        # New entry after the first observed snapshot must block.
        steps=iter((good,changed))
        self.assertEqual(inspect_drain(self.state,lambda: next(steps)())["reason"],"state_changed")
    def test_orphaned_atomic_write_blocks(self):
        for name in (".receipt-unfinished",".enrollment-unfinished"):
            orphan=self.state/name
            orphan.touch()
            self.assertEqual(inspect_drain(self.state,good)["reason"],"state_untrusted")
            orphan.unlink()
    def test_symlink_cycle_blocks(self):
        link=self.state/"loop"
        link.symlink_to(link)
        self.assertEqual(inspect_drain(link,good)["reason"],"state_untrusted")
if __name__=="__main__":unittest.main()
