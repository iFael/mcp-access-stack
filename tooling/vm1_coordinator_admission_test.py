import unittest
from copy import deepcopy
from vm1_coordinator_admission import report

FIXTURE={
 "target":"mcp-access-stack","observer":"read_only","legacy":{"scheduling_closed":True,"active_count":0,"unsettled_count":0,"root_bypass_denied":True},
 "roles":{"producer_uid":997,"controller_uid":990,"authority_uid":991,"controller_gid":986,"producer_gids":[988]},
 "denials":{"producer_elevation_denied":True,"producer_socket_denied":True,"wrong_peer_uid_denied":True,
            "producer_policy_read_denied":True,"producer_policy_write_denied":True,
            "controller_policy_read_denied":True,"controller_policy_write_denied":True,"producer_state_read_denied":True,
            "producer_state_write_denied":True,"controller_state_read_denied":True,"controller_state_write_denied":True,
            "release_service_authority_access_denied":True,"preparer_manager_access_denied":True},
 "channel":{"private_socket_proven":True,"durable_receipt_proven":True,"recovery_proven":True},
}
class TestAdmission(unittest.TestCase):
 def test_clean_report_is_review_only_not_activation(self):
    self.assertEqual(report(FIXTURE),{"decision":"review_required","blockers":[],"activation_enabled":False})
 def test_unknown_fails_closed(self):
    self.assertIn("evidence_incomplete",report({})["blockers"])
    self.assertFalse(report({})["activation_enabled"])
 def test_legacy_root_route_blocks(self):
    f=deepcopy(FIXTURE);f["legacy"]["root_bypass_denied"]=False
    self.assertIn("legacy_root_path_uncontained",report(f)["blockers"])
 def test_legacy_in_use_blocks_even_if_root_contained(self):
    f=deepcopy(FIXTURE);f["legacy"]["active_count"]=1
    self.assertIn("legacy_actions_not_quiescent",report(f)["blockers"])
 def test_shared_group_blocks(self):
    f=deepcopy(FIXTURE);f["roles"]["producer_gids"].append(986)
    self.assertIn("producer_in_controller_group",report(f)["blockers"])
 def test_root_or_reused_identity_blocks(self):
    f=deepcopy(FIXTURE);f["roles"]["authority_uid"]=0
    self.assertIn("roles_not_separate",report(f)["blockers"])
    f["roles"]["authority_uid"]=990
    self.assertIn("roles_not_separate",report(f)["blockers"])
 def test_numeric_yes_or_missing_proof_does_not_pass(self):
    f=deepcopy(FIXTURE);f["denials"]["producer_elevation_denied"]=1;f["channel"]["recovery_proven"]=None
    g=report(f)
    self.assertEqual(g["decision"],"blocked")
    self.assertIn("producer_elevation_denied_unproven",g["blockers"])
    self.assertIn("recovery_proven_unproven",g["blockers"])
 def test_no_undocumented_input_silently_accepted(self):
    f=deepcopy(FIXTURE);f["channel"]["provision"]=True
    self.assertEqual(report(f)["decision"],"blocked")
if __name__=="__main__":unittest.main()
