#!/usr/bin/python3
import copy
import hashlib
import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("relay", Path(__file__).with_name("mcp-vm2-launch-relay.py"))
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)
NOW = 1_800_000_000_000
OP = "00000000-0000-4000-8000-000000000001"
NEXT = "00000000-0000-4000-8000-000000000002"
REQUEST = "00000000-0000-4000-8000-000000000003"
BINDING = dict(slotId="auxiliary", slotRevision=1, ownerUserId="usr_"+OP, registrationId="brg_"+OP,
    runtimeId="rt_"+OP, keyFingerprint="1"*64, mcpClientId="mcp-"+OP, profileId="profile",
    sourceCommit="2"*40, archiveSha256="3"*64, launcherSha256="4"*64,
    unitSha256="5"*64, browserProfile="personal-public-https-v1")
OLD = dict(version=2, operationId=OP, kind="start", policyRevision=1, binding=BINDING,
    priorGeneration=0, priorChallengeExpiresAtMs=0, issuedAtMs=NOW-31_000, expiresAtMs=NOW-1_000)
def hash_fixture(i):
    return hashlib.sha256(("mcp-vm2-launch-intent/v"+str(i["version"])+"\n").encode()+json.dumps(i,separators=(",",":")).encode()).hexdigest()
DIGEST = hash_fixture(OLD)
V3 = dict(version=3, operationId=NEXT, kind="recovery-relaunch", policyRevision=1,
    binding=BINDING, priorGeneration=1, predecessor=dict(kind="failed-before-peer", operationId=OP,
    intentSha256=DIGEST, hostQuiescentSha256="6"*64, terminalSha256="7"*64),
    issuedAtMs=NOW-1000, expiresAtMs=NOW+30_000)
PLACEMENT = dict(version=1, kind="approved-recovery-placement", operationId=OP,
    intentSha256=DIGEST, hostQuiescentSha256="6"*64, terminalSha256="7"*64, binding=BINDING,
    issuerSpkiSha256="8"*64, artifact=dict(repositoryId="1379020190",sourceCommit=BINDING["sourceCommit"],
    archiveLength=10, archiveSha256=BINDING["archiveSha256"], manifestSha256="9"*64,
    bundleSha256="a"*64, runId="100", runAttempt=1, artifactId="101"), approvedMigrationSha256="b"*64)
def job(kind,payload,expiry=NOW+30_000):
    return dict(version=1,requestId=REQUEST,issuedAtMs=NOW,expiresAtMs=expiry,kind=kind,payload=payload)
def failed_job():
    return job("observe-failed-quiescent",dict(failedQuiescent=dict(intent=OLD,intentSha256=DIGEST,connectionGeneration=1)))
def failed_reply():
    return dict(version=1,kind="host-failed-quiescent",operationId=OP,intentSha256=DIGEST,
        policyRevision=1,binding=BINDING,connectionGeneration=1,intentExpiresAtMs=OLD["expiresAtMs"],
        observedAtMs=NOW,reason="startup-exit-before-peer")
def placement_reply():
    return dict(version=1,kind="recovery-placement-off",operationId=OP,intentSha256=DIGEST,
        hostQuiescentSha256="6"*64,terminalSha256="7"*64,binding=BINDING,issuerSpkiSha256="8"*64,
        artifactAttestationSha256="a"*64,approvedMigrationSha256="b"*64,observedAtMs=NOW)
class RecoveryTransport(unittest.TestCase):
    def setUp(self):
        self.clock=patch.object(relay,"epoch_ms",return_value=NOW)
        self.clock.start()
        self.addCleanup(self.clock.stop)
    def test_failed_observation(self):
        f=failed_job()
        self.assertTrue(relay.accepted_job(f))
        self.assertEqual(relay.native_intent_digest(OLD),DIGEST)
        self.assertTrue(relay.accepted_recovery_reply(f,failed_reply()))
        for k,v in (("intentSha256","f"*64),("connectionGeneration",2),("connectionGeneration",True)):
            altered=copy.deepcopy(f);altered["payload"]["failedQuiescent"][k]=v
            self.assertFalse(relay.accepted_job(altered))
        altered=copy.deepcopy(f);altered["payload"]["failedQuiescent"]["intent"]["expiresAtMs"]=NOW+1000
        altered["payload"]["failedQuiescent"]["intentSha256"]=hash_fixture(altered["payload"]["failedQuiescent"]["intent"])
        self.assertFalse(relay.accepted_job(altered))
        for k,v in (("operationId",NEXT),("policyRevision",True),("observedAtMs",NOW+3000),("intentExpiresAtMs",NOW-2000)):
            r=failed_reply();r[k]=v;self.assertFalse(relay.accepted_recovery_reply(f,r))
    def test_placement_observation(self):
        j=job("observe-recovery-placement",dict(recoveryPlacement=PLACEMENT))
        self.assertTrue(relay.accepted_job(j));self.assertTrue(relay.accepted_recovery_reply(j,placement_reply()))
        for k,v in (("archiveLength",True),("archiveSha256","f"*64),("repositoryId","99"),("runAttempt",2)):
            x=copy.deepcopy(j);x["payload"]["recoveryPlacement"]["artifact"][k]=v
            self.assertFalse(relay.accepted_job(x))
        for k,v in (("terminalSha256","f"*64),("artifactAttestationSha256","f"*64),("approvedMigrationSha256","f"*64)):
            r=placement_reply();r[k]=v;self.assertFalse(relay.accepted_recovery_reply(j,r))
    def test_v3_launch(self):
        j=job("launch",dict(intent=V3,signature="c"*128),V3["expiresAtMs"])
        self.assertTrue(relay.accepted_job(j));self.assertEqual(relay.native_intent_digest(V3),hash_fixture(V3))
        claim=dict(version=1,kind="host-claimed",operationId=NEXT,intentSha256=hash_fixture(V3),observedAtMs=NOW)
        self.assertTrue(relay.accepted_recovery_reply(j,claim))
        self.assertFalse(relay.accepted_recovery_reply(j,{**claim,"intentSha256":"f"*64}))
        self.assertTrue(relay.accepted_recovery_reply(j,{"status":"reconciliation-required"}))
        for k,v in (("priorGeneration",0),("kind","relaunch"),("operationId",OP),("priorChallengeExpiresAtMs",0)):
            x=copy.deepcopy(j);x["payload"]["intent"][k]=v;self.assertFalse(relay.accepted_job(x))
        x=copy.deepcopy(j);x["payload"]["intent"]["predecessor"]["terminalSha256"]="bad"
        self.assertFalse(relay.accepted_job(x))
        x=copy.deepcopy(j);x["payload"]["intent"]["binding"]["slotRevision"]=True
        self.assertFalse(relay.accepted_job(x))
    def test_recovery_readback_preserves_original_digest_and_requires_fresh_outer(self):
        f=copy.deepcopy(failed_job());q=f["payload"]["failedQuiescent"]
        q["intent"]["expiresAtMs"]=NOW-10000;q["intentSha256"]=hash_fixture(q["intent"])
        inner=failed_reply();inner["intentSha256"]=q["intentSha256"]
        inner["intentExpiresAtMs"]=q["intent"]["expiresAtMs"];inner["observedAtMs"]=NOW-9000
        self.assertFalse(relay.accepted_recovery_reply(f,inner))
        wrapped=dict(version=1,kind="host-failed-quiescent-readback",observedAtMs=NOW,receipt=inner)
        self.assertTrue(relay.accepted_recovery_reply(f,wrapped))
        self.assertFalse(relay.accepted_recovery_reply(f,{**wrapped,"observedAtMs":NOW-3000}))
        self.assertFalse(relay.accepted_recovery_reply(f,{**wrapped,"kind":"recovery-placement-readback"}))
        self.assertFalse(relay.accepted_recovery_reply(f,{**wrapped,"receipt":{**inner,"intentSha256":"f"*64}}))
        self.assertFalse(relay.accepted_recovery_reply(f,{**wrapped,"receipt":{**inner,"observedAtMs":NOW+1}}))
        p=job("observe-recovery-placement",dict(recoveryPlacement=PLACEMENT))
        stored={**placement_reply(),"observedAtMs":NOW-5000}
        w=dict(version=1,kind="recovery-placement-readback",observedAtMs=NOW,receipt=stored)
        self.assertFalse(relay.accepted_recovery_reply(p,stored))
        self.assertTrue(relay.accepted_recovery_reply(p,w))
        self.assertFalse(relay.accepted_recovery_reply(p,{**w,"receipt":{**stored,"artifactAttestationSha256":"f"*64}}))
        self.assertFalse(relay.accepted_recovery_reply(p,{**w,"receipt":{**stored,"observedAtMs":NOW+1}}))
        v=job("launch",dict(intent=V3,signature="c"*128),V3["expiresAtMs"])
        self.assertFalse(relay.accepted_recovery_reply(v,w))
    def test_legacy_shape_unchanged(self):
        old=copy.deepcopy(OLD);old["expiresAtMs"]=NOW+30_000
        self.assertTrue(relay.accepted_job(job("launch",dict(intent=old,signature="c"*128),old["expiresAtMs"])))
        self.assertTrue(relay.accepted_job(job("observe-off",dict(status=dict(operationId=None,intentSha256=None,connectionGeneration=0)))))
if __name__=="__main__": unittest.main()
