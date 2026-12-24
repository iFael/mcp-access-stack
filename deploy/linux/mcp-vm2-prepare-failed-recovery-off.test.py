"""Focused offline checks using the real broker codec and simulated host effects."""
import copy
import contextlib
import importlib.util
from pathlib import Path
import os
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

HERE=Path(__file__).resolve().parent
BROKER_DIR=Path(os.environ.get("VM2_REVIEWED_SOURCE",HERE))

def load(path,name):
    spec=importlib.util.spec_from_file_location(name,path)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module

p=load(HERE/"mcp-vm2-prepare-failed-recovery-off.py","prepare")
fixture=load(BROKER_DIR/"mcp-vm2-recovery-placement.test.py","broker_fixture")
b=fixture.b
T=fixture.NOW+10_000
FAILED="00000000-0000-4000-8000-000000000002"
PREPARE="00000000-0000-4000-8000-000000000003"
TERMINAL_STAGE="00000000-0000-4000-8000-000000000004"
PLACEMENT_STAGE="00000000-0000-4000-8000-000000000005"
DEPLOY="00000000-0000-4000-8000-000000000006"
VERSION="00000000-0000-4000-8000-000000000007"
SOURCE="9"*40


def inputs():
    gen1,base_policy,state,runtime,*_=fixture.fixture()
    row1=state["history"][fixture.OP]
    row1["recoveryPlacement"]={"approval":gen1,"witness":b.placement_witness(gen1,T-8000)}
    old=gen1["binding"]
    policy={**base_policy,"binding":old,"enabled":True,"submitterUid":990,
            "snapPolicySha256":"5"*64,"enrollmentSha256":"6"*64}
    pred={"kind":"failed-before-peer",**{k:gen1[k] for k in ("operationId","intentSha256","hostQuiescentSha256","terminalSha256")}}
    intent=dict(zip(b.RECOVERY_INTENT,(3,FAILED,"recovery-relaunch",policy["policyRevision"],old,1,pred,T-3000,T-2000)))
    intent_sha=b.sha(b.intent_bytes(intent))
    state.update(generation=2,phase="claimed",activeOperationId=FAILED,lastIssuedAtMs=T-3000)
    state["history"][FAILED]={"generation":2,"intentSha256":intent_sha,"hostClaimed":b.receipt("host-claimed",FAILED,intent_sha,T-2500),"slotOff":None}
    f=b.failed_quiescent({"intent":intent,"intentSha256":intent_sha,"connectionGeneration":2},policy,state,lambda _:None,lambda:None,lambda:T-1500)
    host_sha=b.failed_host_sha(f)
    new={**old,"sourceCommit":SOURCE,"archiveSha256":"e"*64}
    art=dict(zip(b.OFF_INSTALL_ARTIFACT,("1379020190",SOURCE,10,new["archiveSha256"],"3"*64,"4"*64,"123",1,"456")))
    plan=dict(zip(b.RECOVERY_PLAN_KEYS,(1,"vm2-owner-recovery-placement",FAILED,intent_sha,host_sha,"d"*64,2,
             "releases/release-"+old["sourceCommit"]+"-"+old["archiveSha256"],new,policy["issuerSpkiSha256"],art,policy["machineId"],T,T+600000)))
    migration=b.sha(b.RECOVERY_MIGRATION_DOMAIN+b.compact(plan))
    approve=dict(zip(b.RECOVERY_APPROVAL,(1,"approved-recovery-placement",FAILED,intent_sha,host_sha,"d"*64,new,
                                         policy["issuerSpkiSha256"],art,migration)))
    terminal=dict(zip(p.PROJECTION_KEYS,(2,FAILED,intent_sha,host_sha,"d"*64,"321",TERMINAL_STAGE,DEPLOY,VERSION,"b"*64,SOURCE,T-500)))
    edge=dict(zip(p.EDGE_PLAN_KEYS,(1,PLACEMENT_STAGE,DEPLOY,VERSION,SOURCE,"b"*64,"d"*64,migration,policy["issuerSpkiSha256"],new)))
    body={"version":1,"operationId":PREPARE,"plan":plan,"approval":approve,"terminalProjection":terminal,"protectedPlan":edge}
    raw=b.compact(body)+b"\n"
    scope={"version":1,"kind":"owner-authorized-vm2-failed-recovery-off-prepare","operationId":PREPARE,
           "ownerApprovalMessageId":"Sentinel_"+"1"*32,"ownerUserId":old["ownerUserId"],"approvedAtMs":T+50,
           "ownerEvidenceSha256":"e"*64,
           "requestSha256":p.sha(raw),"protectedPlanSha256":p.sha(b.compact({"plan":edge,"approval":approve})),
           "helperSha256":"a"*64,"brokerSha256":p.REVIEWED_BROKER,"installerSha256":p.REVIEWED_INSTALLER,"verifierSha256":p.REVIEWED_VERIFIER,
           "expected":dict(zip(p.EXPECTED_KEYS,(*(["c"*64]*6),None))),"normalizeMaskedFailure":True}
    return scope,body,state,policy,runtime


def packaged(scope,body):
    raw=b.compact(body)+b"\n"
    scope["requestSha256"]=p.sha(raw)
    return raw


class PrepareRecovery(unittest.TestCase):
    def test_exact_gen2_plan_preserves_history(self):
        scope,body,state,policy,_=inputs()
        before=copy.deepcopy(state)
        got=p.validate_request(b,scope,packaged(scope,body),state,policy,T+200)
        self.assertEqual(got[0],body["plan"])
        self.assertEqual(got[1],body["approval"])
        self.assertEqual(got[2],state["history"][FAILED]["failedQuiescent"]["binding"])
        self.assertEqual(got[3],body["terminalProjection"]["verifiedAtMs"]+p.FRESHNESS_MS)
        self.assertEqual(state,before)

    def test_rejects_other_generation_history_replay_and_expiry(self):
        for case,reason in (("generation","RECOVERY_SCHEMA_OR_GENERATION"),("owner","RECOVERY_BINDING"),
                            ("terminal","RECOVERY_BINDING"),("replay","WORKFLOW_BINDING"),("runs","WORKFLOW_BINDING"),
                            ("approval","OWNER_PROTECTED_PLAN_PIN"),("expiry","APPROVAL_OR_TERMINAL_EXPIRED"),
                            ("older_witness","INCIDENT_LINEAGE"),("migration","BOOTSTRAP_MIGRATION_REQUIRED")):
            with self.subTest(case=case):
                scope,body,state,policy,_=inputs()
                now=T+200
                if case=="generation":body["terminalProjection"]["connectionGeneration"]=1
                if case=="owner":scope["ownerUserId"]="usr_"+PREPARE
                if case=="terminal":body["terminalProjection"]["terminalSha256"]="0"*64
                if case=="replay":scope["operationId"]=body["operationId"]=FAILED
                if case=="runs":body["terminalProjection"]["runId"]=body["approval"]["artifact"]["runId"]
                if case=="approval":scope["protectedPlanSha256"]="1"*64
                if case=="expiry":now=T+300_000
                if case=="older_witness":state["history"][fixture.OP]["recoveryPlacement"]["witness"]["observedAtMs"]=T-2400
                if case=="migration":scope["installerSha256"]="0"*64
                with self.assertRaisesRegex(p.Refused,reason):
                    p.validate_request(b,scope,packaged(scope,body),state,policy,now)

    def test_real_broker_normal_transition_rejects_this_predecessor(self):
        _,_,state,policy,_=inputs()
        with self.assertRaises(b.Refused):
            b.transition_prior({"nonce":PREPARE,"priorIntent":{},"priorIntentSha256":"a"*64,"priorGeneration":2},policy,state)

    def test_durable_file_modes_match_real_broker_acquisition_reader(self):
        _,body,*_=inputs()
        binding=body["plan"]["binding"]
        marker={"version":1,"operationId":PREPARE,"planSha256":"a"*64,
                "sourceCommit":binding["sourceCommit"],"archiveSha256":binding["archiveSha256"]}
        result={"status":"candidate-verified-off","operationId":PREPARE,"planSha256":marker["planSha256"],
                "artifact":body["approval"]["artifact"]}
        with tempfile.TemporaryDirectory() as temp:
            folder=Path(temp)
            result_path=folder/(PREPARE+".result.json")
            record_path=folder/(PREPARE+".maintenance.json")
            pending_path=folder/"pending.json"
            old_umask=os.umask(0o777)
            try:
                p.durable_new(result_path,b.compact(result),mode=0o600)
                p.durable_new(record_path,b.compact(marker),mode=0o600)
                p.durable_new(pending_path,b"{}",mode=0o400)
            finally:
                os.umask(old_umask)
            self.assertEqual([stat.S_IMODE(path.stat().st_mode) for path in (result_path,record_path,pending_path)],
                             [0o600,0o600,0o400])
            @contextlib.contextmanager
            def local_trusted_file(path, *, mode=None):
                # Substitute the root ownership/location check only; test with
                # real descriptors, modes, and the official read()/parser.
                self.assertEqual(path,b.STATE/"off-acquisition-operations"/result_path.name)
                with result_path.open("rb") as file:
                    meta=os.fstat(file.fileno())
                    b.need(stat.S_ISREG(meta.st_mode) and meta.st_nlink==1 and stat.S_IMODE(meta.st_mode)==mode)
                    yield file,meta
            with patch.object(b,"trusted_file",side_effect=local_trusted_file):
                self.assertTrue(b.acquisition_maintenance_allows_boot(binding,marker))
                result_path.chmod(0o400)
                with self.assertRaises(b.Refused):
                    b.acquisition_maintenance_allows_boot(binding,marker)

    def test_source_hashes_match_reviewed_checkout(self):
        for name,expected in (("mcp-vm2-launch-broker.py",p.REVIEWED_BROKER),
                              ("install-browser-only-vm2-off.py",p.REVIEWED_INSTALLER),
                              ("browser-only-vm2-off-artifact.mjs",p.REVIEWED_VERIFIER)):
            with self.subTest(name=name):
                self.assertEqual(p.sha((BROKER_DIR/name).read_bytes()),expected)

    def test_authentic_owner_projection_binds_both_plans_and_operation(self):
        scope,*_=inputs()
        evidence={"kind":"verified-owner-recovery-off-preparation-approval","decision":"approved",
                  **{k:scope[k] for k in ("ownerApprovalMessageId","ownerUserId","operationId","requestSha256",
                                          "protectedPlanSha256","approvedAtMs")}}
        raw=b.compact(evidence)+b"\n"
        scope["ownerEvidenceSha256"]=p.sha(raw)
        p.validate_owner_evidence(b,scope,raw)
        for k,v in (("operationId",FAILED),("protectedPlanSha256","1"*64),("decision","denied")):
            bad=b.compact({**evidence,k:v})+b"\n"
            with self.subTest(key=k),self.assertRaisesRegex(p.Refused,"OWNER_APPROVAL_EVIDENCE"):
                p.validate_owner_evidence(b,{**scope,"ownerEvidenceSha256":p.sha(bad)},bad)

    def test_mask_only_normalizes_captured_failure_when_explicitly_approved(self):
        for approved,needs_normalization in ((False,True),(True,True),(False,False)):
            with self.subTest(approved=approved,needs_normalization=needs_normalization):
                with tempfile.TemporaryDirectory() as temporary:
                    unit=Path(temporary)/"test.service"
                    unit.write_bytes(b"pinned unit")
                    broker=SimpleNamespace(UNIT_FILE=unit,UNIT="test.service",SYSTEMCTL="/mock/systemctl",
                        systemd_failed_before_peer=Mock(),read=lambda path,*_:path.read_bytes(),command=Mock())
                    states=[("failed","failed"),("inactive","dead")] if needs_normalization else [("inactive","dead")]
                    with patch.object(p,"systemd_masked_state",side_effect=states):
                        if needs_normalization and not approved:
                            with self.assertRaisesRegex(p.Refused,"MASKED_FAILURE_REQUIRES_REVIEW"):
                                p.mask_failed_unit(broker,{"normalizeMaskedFailure":approved},b"pinned unit",lambda:True)
                        else:
                            p.mask_failed_unit(broker,{"normalizeMaskedFailure":approved},b"pinned unit",lambda:True)
                    self.assertEqual(os.readlink(unit),"/dev/null")
                    calls=[call.args[0] for call in broker.command.call_args_list]
                    self.assertEqual(calls[0],["/mock/systemctl","--system","daemon-reload"])
                    self.assertEqual(len(calls),2 if needs_normalization and approved else 1)
                    if len(calls)==2:
                        self.assertEqual(calls[1],["/mock/systemctl","--system","reset-failed","--","test.service"])

    def test_effects_order_failed_verification_and_no_replay_after_partial_effect(self):
        for scenario in ("success","invalid_signature","post_repin_failure","stale_pin"):
            with self.subTest(scenario=scenario):
                scope,body,state,policy,runtime=inputs()
                request=packaged(scope,body)
                scope_raw=b.compact(scope)+b"\n"
                plan=body["plan"];old=policy["binding"];a=plan["artifact"]
                files={p.STATE/"slot.json":b.compact(state)+b"\n",p.LAUNCH_POLICY:b.compact(policy)+b"\n",
                       p.INSTALL_POLICY:b'{"enabled":false}\n',p.VERIFIER_POLICY:b.compact({"repositoryId":p.REPO_ID,"sourceCommit":old["sourceCommit"]})+b"\n"}
                snap={"slotSha256":files[p.STATE/"slot.json"],"launchPolicySha256":files[p.LAUNCH_POLICY],
                      "installPolicySha256":files[p.INSTALL_POLICY],"verifierPolicySha256":files[p.VERIFIER_POLICY],
                      "unitSha256":b"pinned original unit","maintenanceSha256":None}
                trail=[]
                modes={}
                key="b"*64;candidate="candidate-"+a["sourceCommit"]+"-"+a["archiveSha256"][:16]
                context=(snap,policy,plan,old,a,T+299_000,2,runtime,key,candidate)
                mock=SimpleNamespace(read=lambda path,*_:files[path],validate_host=Mock(),systemd_failed_before_peer=Mock(),
                                     prove_masked_off_preinstall=Mock(),compact=b.compact,json=b.json,parse=b.parse,
                                     RECOVERY_MIGRATION_DOMAIN=b.RECOVERY_MIGRATION_DOMAIN)
                def write(path, data, *, mode):
                    self.assertNotIn(path,files)
                    trail.append(path.name)
                    files[path]=data
                    modes[path]=mode
                def replace(path,data,mode,cas):
                    self.assertTrue(cas())
                    trail.append(path.name)
                    files[path]=data
                def verify(*args, next_source, timeout):
                    trail.append("sig-before" if next_source else "sig-after")
                    if scenario=="invalid_signature" or scenario=="post_repin_failure" and not next_source:
                        raise p.Refused("SIGNED_ARTIFACT_VERIFICATION")
                    if scenario=="stale_pin":
                        files[p.VERIFIER_POLICY]=b"different pin"
                fake_stat=SimpleNamespace(st_mode=0o400,st_gid=0)
                with (patch.object(p,"preparation_context",return_value=context),
                      patch.object(p,"initial_read",return_value=scope_raw),
                      patch.object(p.os.path,"lexists",side_effect=lambda path:path in files),
                      patch.object(p.Path,"lstat",return_value=fake_stat),patch.object(p,"verified_candidate",side_effect=verify),
                      patch.object(p,"durable_new",side_effect=write),patch.object(p,"durable_replace",side_effect=replace),
                      patch.object(p,"mask_failed_unit",side_effect=lambda *_:trail.append("unit-mask"))):
                    if scenario=="success":
                        self.assertEqual(p.prepare(mock,scope,scope_raw,request,lambda:T+1000),
                                         {"status":"recovery-pending-prepared-off","connectionGeneration":2})
                        positions=[trail.index(name) for name in ("sig-before",FAILED+".off-prepare.started.json","maintenance.active.json",
                                       "launch-broker-policy.v1.json","unit-mask","policy.v1.json",
                                       "sig-after",p.PENDING.name,PREPARE+".off-prepare.result.json")]
                        self.assertEqual(positions,sorted(positions))
                        pending=b.parse(files[p.PENDING])
                        self.assertEqual(set(pending),set(b.TRANSITION_GRANT))
                        self.assertLessEqual(pending["expiresAt"]*1000,plan["validUntilMs"])
                        self.assertEqual(pending["expectedCurrent"],plan["oldCurrent"])
                        self.assertFalse(b.parse(files[p.LAUNCH_POLICY])["enabled"])
                        self.assertEqual(modes[p.ACQUISITION/(PREPARE+".result.json")],0o600)
                        self.assertEqual(modes[p.ACQUISITION/(PREPARE+".maintenance.json")],0o600)
                        self.assertEqual(modes[p.PENDING],0o400)
                        marker=b.parse(files[p.MAINTENANCE])
                        with patch.object(b,"read",side_effect=lambda path,*_:files[path]):
                            self.assertTrue(b.acquisition_maintenance_allows_boot(plan["binding"],marker))
                            with self.assertRaises(b.Refused):
                                b.acquisition_maintenance_allows_boot(old,marker)
                    else:
                        reason="PREPARATION_CAS_CHANGED" if scenario=="stale_pin" else "SIGNED_ARTIFACT_VERIFICATION"
                        with self.assertRaisesRegex(p.Refused,reason):
                            p.prepare(mock,scope,scope_raw,request,lambda:T+1000)
                        self.assertNotIn(p.PENDING,files)
                        self.assertNotIn(p.ACQUISITION/(PREPARE+".result.json"),files)
                        if scenario in ("invalid_signature","stale_pin"):
                            self.assertEqual(trail,["sig-before"])
                    self.assertEqual(files[p.STATE/"slot.json"],snap["slotSha256"])
                    if scenario in ("success","post_repin_failure"):
                        next_scope={**scope,"operationId":"00000000-0000-4000-8000-000000000009"}
                        with self.assertRaisesRegex(p.Refused,"RECOVERY_PREPARE_RECONCILIATION_REQUIRED"):
                            p.prepare(mock,next_scope,scope_raw,request,lambda:T+1000)


if __name__=="__main__":unittest.main(verbosity=2)
