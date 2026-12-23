import copy, importlib.util, pathlib, types, unittest
_path=pathlib.Path(__file__).with_name("mcp-vm2-launch-broker.py")
_spec=importlib.util.spec_from_file_location("broker",_path)
b=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(b)
OP="00000000-0000-4000-8000-000000000001"
NOW=1_800_000_000_000
BIND=dict(zip(b.BOOT_BINDING,("auxiliary",1,"usr_"+OP,"brg_"+OP,"rt_"+OP,"a"*64,"mcp-"+OP,"profile","b"*40,
 "c"*64,"d"*64,"e"*64,"personal-public-https-v1")))

def fixture():
 old=dict(zip(b.INTENT,(2,OP,"start",1,BIND,0,0,NOW-2000,NOW-1000)))
 digest=b.sha(b.intent_bytes(old))
 old_policy={"schemaVersion":2,"enabled":False,"policyRevision":1,"binding":BIND,"issuerSpkiSha256":"1"*64,"machineId":"2"*32}
 state={"schemaVersion":1,"generation":1,"phase":"claimed","activeOperationId":OP,"lastIssuedAtMs":old["issuedAtMs"],
     "history":{OP:{"intentSha256":digest,"generation":1,"hostClaimed":b.receipt("host-claimed",OP,digest,NOW-1500),"slotOff":None}}}
 f=b.failed_quiescent({"intent":old,"intentSha256":digest,"connectionGeneration":1},old_policy,state,lambda _:None,lambda:None,lambda:NOW)
 target={**BIND,"sourceCommit":"f"*40,"archiveSha256":"3"*64,"unitSha256":"4"*64}
 policy={**old_policy,"binding":target}
 artifact=dict(zip(b.OFF_INSTALL_ARTIFACT,("1379020190",target["sourceCommit"],100,target["archiveSha256"],"5"*64,"6"*64,"123",1,"456")))
 plan=dict(zip(b.RECOVERY_PLAN_KEYS,(1,"vm2-owner-recovery-placement",OP,digest,b.failed_host_sha(f),"7"*64,1,
     "releases/release-"+BIND["sourceCommit"]+"-"+BIND["archiveSha256"],target,policy["issuerSpkiSha256"],artifact,policy["machineId"],NOW,NOW+300000)))
 plan_raw=b.compact(plan)+b"\n"
 q={"version":1,"kind":"approved-recovery-placement","operationId":OP,"intentSha256":digest,"hostQuiescentSha256":plan["hostQuiescentSha256"],
     "terminalSha256":plan["terminalSha256"],"binding":target,"issuerSpkiSha256":policy["issuerSpkiSha256"],"artifact":artifact,
     "approvedMigrationSha256":b.sha(b.RECOVERY_MIGRATION_DOMAIN+b.compact(plan))}
 grant={"schemaVersion":1,"machineId":policy["machineId"],"uid":993,"gid":985,"slotId":"auxiliary","ownerScope":target["ownerUserId"],
    "repositoryId":artifact["repositoryId"],"sourceCommit":artifact["sourceCommit"],"candidate":"candidate-"+target["sourceCommit"]+"-"+target["archiveSha256"][:16],
    "expectedCurrent":plan["oldCurrent"],**{k:artifact[k] for k in b.OFF_INSTALL_ARTIFACT if k not in ("repositoryId","sourceCommit")},
    "issuedAt":NOW//1000,"expiresAt":(NOW+300000)//1000}
 claim=b.compact({"state":"claimed","grant":grant})
 identity={"schemaVersion":1,"sourceCommit":artifact["sourceCommit"],"archiveLength":artifact["archiveLength"],"archiveSha256":artifact["archiveSha256"]}
 settled=b.compact(identity);installed=settled+b"\n"
 key=b.sha(b.compact([grant[k] for k in ("machineId","slotId","repositoryId","sourceCommit","archiveSha256")]))
 gd=b.sha(b.json.dumps(grant,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii"))
 rec=dict(zip(b.RECOVERY_INSTALL_RECORD,(1,"recovery-placement-install-record",q,key,gd,b.sha(claim),b.sha(settled),b.sha(installed),NOW+1000)))
 return [q,policy,state,types.SimpleNamespace(pw_uid=993,pw_gid=985),plan_raw,b.compact(rec)+b"\n",claim,settled,installed,
         {"repositoryId":artifact["repositoryId"],"sourceCommit":target["sourceCommit"]},NOW+2000]


class RecoveryPlacementProof(unittest.TestCase):
 def test_recovery_exact_official_install_records(self):
    data=fixture();self.assertTrue(b.verify_recovery_placement_records(*data))
    # Plan, receipt, claim, settled and installed identity are independent inputs.
    for index,key,value in [(4,"oldCurrent","releases/release-bad"),(5,"candidateKey","8"*64),(5,"installedRecordSha256","9"*64),
       (6,"state","revoked"),(7,"archiveLength",101),(8,"archiveSha256","8"*64)]:
        altered=copy.deepcopy(data);x=b.parse(altered[index]);x[key]=value;altered[index]=b.compact(x)+(b"\n" if index in (4,5,8) else b"")
        with self.assertRaises(b.Refused): b.verify_recovery_placement_records(*altered)
    changed=copy.deepcopy(data);changed[9]["sourceCommit"]="a"*40
    with self.assertRaises(b.Refused): b.verify_recovery_placement_records(*changed)
 def test_recovery_no_naked_digest_and_exact_launcher(self):
    data=fixture();q,policy,state,_,*_=data
    old=state["history"][OP]["failedQuiescent"]["binding"]
    self.assertFalse(b.recovery_binding_compatible(old,{**old,"unitSha256":"9"*64}))
    self.assertFalse(b.recovery_binding_compatible(old,{**q["binding"],"launcherSha256":"9"*64}))
    bad=copy.deepcopy(data);bad[0]["approvedMigrationSha256"]="9"*64
    with self.assertRaises(b.Refused): b.verify_recovery_placement_records(*bad)
    bad=copy.deepcopy(data);bad[1]["issuerSpkiSha256"]="9"*64
    with self.assertRaises(b.Refused): b.verify_recovery_placement_records(*bad)


if __name__=="__main__": unittest.main()
