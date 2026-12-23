import contextlib
import importlib.util
import os
import pathlib
import shutil
import subprocess
import unittest
from copy import deepcopy
from unittest import mock

_path = pathlib.Path(__file__).with_name("mcp-vm2-launch-broker.py")
_spec = importlib.util.spec_from_file_location("launch_broker", _path)
broker = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(broker)

OP = "00000000-0000-4000-8000-000000000001"
NOW = 1_800_000_000_000
BIND = dict(zip(broker.BINDING, ("auxiliary", 1, "usr_" + OP, "brg_" + OP, "rt_" + OP, "a"*64,
                                "mcp-" + OP, "site", 1, "b"*64, "profile", "c"*40, "d"*64, "e"*64, "f"*64)))
POL = {"schemaVersion": 1, "enabled": True, "policyRevision": 1, "binding": BIND}


def intent(op=OP, prior=0, index=0):
    return dict(zip(broker.INTENT, (1, op, "relaunch" if prior else "start", 1, BIND, prior,
                                    NOW - 10 if prior else 0, NOW - 1 + index, NOW + 100)))


def genesis():
    return {"schemaVersion": 1, "generation": 0, "phase": "off", "activeOperationId": None,
            "lastIssuedAtMs": 0, "history": {}}


class HostBroker(unittest.TestCase):
    def test_broker_off_probe_sandbox_retains_only_existing_setuid_ambient(self):
        unit = _path.with_name("mcp-vm2-launch-broker@.service.in").read_text(encoding="ascii")
        service = unit.partition("[Service]")[2]
        pairs = [line.split("=", 1) for line in service.splitlines() if line and not line.startswith("#")]
        props = dict(pairs)
        self.assertEqual(len(props), len(pairs))
        self.assertEqual(props, {
            "Type": "oneshot",
            "User": "root",
            "Group": "root",
            "ExecStart": "/usr/bin/python3 -I -B /opt/mcp-vm2-browser-only/bootstrap/mcp-vm2-launch-broker.py",
            "StandardInput": "socket",
            "StandardOutput": "null",
            "StandardError": "null",
            "WorkingDirectory": "/",
            "UMask": "0077",
            "TimeoutStartSec": "40s",
            "NoNewPrivileges": "yes",
            "CapabilityBoundingSet": "CAP_SETUID CAP_SETGID",
            "AmbientCapabilities": "CAP_SETUID",
            "RestrictAddressFamilies": "AF_UNIX",
            "ProtectSystem": "strict",
            "ReadWritePaths": "/var/lib/mcp-vm2-launch-broker",
            "ProtectControlGroups": "yes",
            "ProtectKernelTunables": "yes",
            "ProtectKernelModules": "yes",
            "PrivateTmp": "yes",
        })

    def test_kernel_witness_requires_exact_dedicated_chain_and_drop(self):
        cgroup = "user.slice/user-993.slice"
        def match(left, right):
            return {"match": {"op": "==", "left": left, "right": right}}
        scope = match({"socket": {"key": "cgroupv2", "level": 2}}, cgroup)
        common = {"family": "inet", "table": "mcp_vm2_native_egress"}
        def rule(expr):
            return {"rule": {**common, "chain": "output", "expr": expr}}
        rows = {"nftables": [
            {"metainfo": {"json_schema_version": 1}},
            {"table": {"family": "inet", "name": common["table"]}},
            {"chain": {**common, "name": "output", "type": "filter", "hook": "output", "prio": 90, "policy": "accept"}},
            rule([scope, match({"meta": {"key": "oifname"}}, "lo"),
                  match({"payload": {"protocol": "ip", "field": "daddr"}}, "127.0.0.1"),
                  match({"payload": {"protocol": "tcp", "field": "dport"}}, {"set": [3361, 3362]}), {"accept": None}]),
            rule([deepcopy(scope), {"drop": None}]),
        ]}
        expected = broker.sha(broker.compact(["mcp-vm2-native-verified-nft-v1", cgroup, "1019", 3361, 3362]))
        self.assertEqual(broker.match_nft_native_acl(rows, cgroup, "1019"), expected)
        extra = deepcopy(rows)
        extra["nftables"].append(rule([{"accept": None}]))
        bad_level = deepcopy(rows)
        bad_level["nftables"][3]["rule"]["expr"][0]["match"]["left"]["socket"]["level"] = 1
        stale = deepcopy(rows)
        for entry in stale["nftables"][-2:]:
            entry["rule"]["expr"][0]["match"]["right"] = 1018
        no_drop = deepcopy(rows)
        no_drop["nftables"][-1]["rule"]["expr"][-1] = {"accept": None}
        broad_port = deepcopy(rows)
        broad_port["nftables"][3]["rule"]["expr"][3]["match"]["right"] = {"set": [3361, 3362, 8080]}
        for invalid in (extra, bad_level, stale, no_drop, broad_port):
            with self.assertRaises(broker.Refused):
                broker.match_nft_native_acl(invalid, cgroup, "1019")

    def test_kernel_witness_legacy_ubuntu_json_requires_same_atomic_text_semantics(self):
        relative = "user.slice/user-993.slice"
        inode = "711559"
        # Kernel readback from Ubuntu's pinned nftables 1.0.9: JSON omits the socket level.
        legacy = b'{"nftables":[{"metainfo":{"version":"1.0.9","release_name":"Old Doc Yak #3","json_schema_version":1}},{"table":{"family":"inet","name":"mcp_vm2_native_egress","handle":6}},{"chain":{"family":"inet","table":"mcp_vm2_native_egress","name":"output","handle":1,"type":"filter","hook":"output","prio":90,"policy":"accept"}},{"rule":{"family":"inet","table":"mcp_vm2_native_egress","chain":"output","handle":3,"expr":[{"match":{"op":"==","left":{"socket":{"key":"cgroupv2"}},"right":"user.slice/user-993.slice"}},{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"lo"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"daddr"}},"right":"127.0.0.1"}},{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":{"set":[3361,3362]}}},{"accept":null}]}},{"rule":{"family":"inet","table":"mcp_vm2_native_egress","chain":"output","handle":4,"expr":[{"match":{"op":"==","left":{"socket":{"key":"cgroupv2"}},"right":"user.slice/user-993.slice"}},{"drop":null}]}}]}'
        text = (
            b'table inet mcp_vm2_native_egress { # handle 6\n'
            b'\tchain output { # handle 1\n'
            b'\t\ttype filter hook output priority 90; policy accept;\n'
            b'\t\tsocket cgroupv2 level 2 "user.slice/user-993.slice" oifname "lo" ip daddr '
            b'127.0.0.1 tcp dport { 3361, 3362 } accept # handle 3\n'
            b'\t\tsocket cgroupv2 level 2 "user.slice/user-993.slice" drop # handle 4\n'
            b'\t}\n}\n'
        )
        expected = broker.sha(broker.compact(["mcp-vm2-native-verified-nft-v1", relative, inode, 3361, 3362]))
        known = "3f1c21553e62716ef1abfcf31f51ff94eb73ff4234a6653bac754a42f936d1c7"
        want_json, want_text = (("-n", "-j", "list", "table", "inet", "mcp_vm2_native_egress"),
                               ("-n", "-a", "list", "table", "inet", "mcp_vm2_native_egress"))
        with self.assertRaises(broker.Refused):
            broker.match_nft_native_acl(broker.parse(legacy), relative, inode)
        dump = mock.Mock(side_effect=[legacy, text, legacy])
        self.assertEqual(broker.observe_nft_native_acl(dump, (relative, "31", inode), known), expected)
        self.assertEqual(dump.call_args_list, [mock.call(want_json), mock.call(want_text), mock.call(want_json)])
        for alternate in (text.replace(b"level 2", b"level 1", 1),
                          text.replace(b"handle 4", b"handle 99"),
                          text.replace(b"tcp dport { 3361, 3362 }", b"tcp dport { 3361, 3362, 22 }"),
                          text.replace(b"slice/user-993.slice", b"slice/user-992.slice"),
                          text + b"\n"):
            with self.subTest(alternate=alternate):
                with self.assertRaises(broker.Refused):
                    broker.observe_nft_native_acl(mock.Mock(side_effect=[legacy, alternate, legacy]),
                                                  (relative, "31", inode), known)
        with self.assertRaises(broker.Refused):
            broker.observe_nft_native_acl(mock.Mock(side_effect=[legacy, text, legacy + b" "]),
                                          (relative, "31", inode), known)
        unpinned = mock.Mock(return_value=legacy)
        with self.assertRaises(broker.Refused):
            broker.observe_nft_native_acl(unpinned, (relative, "31", inode), "f"*64)
        unpinned.assert_called_once_with(want_json)
        modern = legacy.replace(b'"key":"cgroupv2"', b'"key":"cgroupv2","level":2')
        current = mock.Mock(return_value=modern)
        self.assertEqual(broker.observe_nft_native_acl(current, (relative, "31", inode), "f"*64), expected)
        current.assert_called_once_with(want_json)

    def test_readmission_rotates_release_metadata_and_renders_the_exact_protected_unit(self):
        prior={k:v for k,v in BIND.items() if k not in ("siteId","sitePolicyRevision","originSha256")}
        prior["browserProfile"]="personal-public-https-v1"
        policy={**POL,"schemaVersion":2,"binding":prior}
        v={"priorIntent":{"binding":prior},"artifact":{"sourceCommit":"1"*40,"archiveSha256":"2"*64}}
        old_config={"sourceCommit":prior["sourceCommit"],"archiveSha256":prior["archiveSha256"],
                    "catalogContractRevision":"3"*64,"viewerPolicyRevision":11,"extensionPublicKey":"unchanged",
                    "qualifierUnitSha256":"4"*64,"protectedOrigins":["https://control.example"]}
        future,config=broker.readmission_metadata(old_config,policy,v,"5"*64)
        self.assertEqual(future,{**policy,"binding":{**prior,"sourceCommit":"1"*40,"archiveSha256":"2"*64}})
        self.assertEqual(config,{**old_config,"sourceCommit":"1"*40,"archiveSha256":"2"*64,
                                 "catalogContractRevision":"5"*64})
        template=(b"[Service]\n"+
                  b"\n".join(b"LoadCredential="+name+b":"+pin for name,pin in broker.READMISSION_CREDENTIALS)+b"\n")
        unit=template
        for name,pin in broker.READMISSION_CREDENTIALS:
            unit=unit.replace(pin,b"/etc/mcp-vm2/credentials/"+name)
        rendered=broker.render_readmission_unit(template,unit)
        self.assertEqual(rendered,unit+b"LoadCredential=vm2-native-runtime:/etc/mcp-vm2/native-browser-runtime.v1.json\n")
        for wrong in (unit.replace(b"/etc/mcp-vm2/",b"/run/"),unit.replace(b"credentials/",b"../"),
                      unit+b"LoadCredential=vm2-ingress-token:/etc/mcp-vm2/other\n"):
            with self.assertRaises(broker.Refused):
                broker.render_readmission_unit(template,wrong)
        with self.assertRaises(broker.Refused):
            broker.readmission_metadata(old_config,policy,v,"untrusted-catalog")
        with self.assertRaises(broker.Refused):
            broker.readmission_metadata(old_config,{**policy,"binding":{**prior,"profileId":"other"}},v,"5"*64)

    def test_dynamic_boot_policy_does_not_pin_site_and_rejects_version_downgrade(self):
        boot = {k: v for k, v in BIND.items() if k not in ("siteId", "sitePolicyRevision", "originSha256")}
        boot["browserProfile"] = "personal-public-https-v1"
        v = {**intent(), "version": 2, "binding": boot}
        policy = {**POL, "schemaVersion": 2, "binding": boot}
        body = broker.intent_bytes(v)
        self.assertTrue(body.startswith(b"mcp-vm2-launch-intent/v2\n"))
        broker.active_intent(v, policy, NOW)
        self.assertEqual(broker.status({"operationId": None, "intentSha256": None, "connectionGeneration": 0},
            policy, genesis(), lambda _: None, lambda: None, lambda: NOW)["version"], 2)
        for invalid in ({**v, "binding": {**boot, "siteId": "fixture"}},
                        {**v, "binding": {**boot, "browserProfile": "arbitrary"}},
                        {**v, "version": 1}):
            with self.assertRaises(broker.Refused):
                broker.intent_bytes(invalid)
        for invalid in ({**policy, "schemaVersion": 1}, {**policy, "enabled": False},
                        {**policy, "binding": {**boot, "profileId": "other"}}):
            with self.assertRaises(broker.Refused):
                broker.active_intent(v, invalid, NOW)
        with self.assertRaises(broker.Refused):
            broker.active_intent(v, policy, v["expiresAtMs"])

    def test_release_transition_requires_exact_off_journal_and_settled_official_install(self):
        prior = {k:v for k,v in BIND.items() if k not in ("siteId","sitePolicyRevision","originSha256")}
        prior["browserProfile"] = "personal-public-https-v1"
        old = {**intent(), "version":2, "binding":prior}
        digest = broker.sha(broker.intent_bytes(old))
        newer = {**prior, "sourceCommit":"1"*40,"archiveSha256":"2"*64,"launcherSha256":"3"*64,"unitSha256":"4"*64}
        p = {**POL,"schemaVersion":2,"binding":newer,"machineId":"5"*32}
        s = {"schemaVersion":1,"generation":1,"phase":"off","activeOperationId":None,"lastIssuedAtMs":NOW-1,
             "history":{OP:{"intentSha256":digest,"generation":1,
              "hostClaimed":broker.receipt("host-claimed",OP,digest,NOW-1),
              "slotOff":broker.receipt("slot-off",OP,digest,NOW,1)}}}
        q={"nonce":OP[:-1]+"2","priorIntent":old,"priorIntentSha256":digest,"priorGeneration":1}
        grant={"schemaVersion":1,"machineId":"5"*32,"uid":993,"gid":985,"slotId":"auxiliary","ownerScope":newer["ownerUserId"],
               "repositoryId":"1379020190","sourceCommit":newer["sourceCommit"],"candidate":"candidate-fixture",
               "expectedCurrent":"releases/release-"+prior["sourceCommit"]+"-"+prior["archiveSha256"],
               "archiveLength":8387949,"archiveSha256":newer["archiveSha256"],"manifestSha256":"6"*64,"bundleSha256":"7"*64,
               "runId":"1234","runAttempt":1,"artifactId":"5678","issuedAt":100,"expiresAt":110}
        settled={"schemaVersion":1,"sourceCommit":grant["sourceCommit"],"archiveLength":grant["archiveLength"],"archiveSha256":grant["archiveSha256"]}
        claim={"state":"claimed","grant":grant}
        witness=broker.build_release_transition_witness(q,p,s,claim,settled,settled,993,985,"1379020190",NOW)
        self.assertEqual(witness["nonce"],q["nonce"])
        self.assertEqual(witness["binding"],newer)
        self.assertEqual(witness["artifact"]["artifactId"],"5678")
        for wrong in ({**q,"priorGeneration":2},{**q,"priorIntentSha256":"0"*64},
                      {**q,"priorIntent":{**old,"binding":{**prior,"ownerUserId":"usr_other"}}}):
            with self.assertRaises(broker.Refused):
                broker.build_release_transition_witness(wrong,p,s,claim,settled,settled,993,985,"1379020190",NOW)
        for wrong_claim in ({**claim,"state":"revoked"},{**claim,"grant":{**grant,"expectedCurrent":None}},
                            {**claim,"grant":{**grant,"runAttempt":2}},
                            {**claim,"grant":{**grant,"ownerScope":"usr_other"}}):
            with self.assertRaises(broker.Refused):
                broker.build_release_transition_witness(q,p,s,wrong_claim,settled,settled,993,985,"1379020190",NOW)
        with self.assertRaises(broker.Refused):
            broker.build_release_transition_witness(q,p,s,claim,{**settled,"archiveSha256":"0"*64},settled,993,985,"1379020190",NOW)

    def test_release_grant_requires_live_published_exact_predecessor_and_artifact(self):
        prior={k:v for k,v in BIND.items() if k not in ("siteId","sitePolicyRevision","originSha256")}
        prior["browserProfile"]="personal-public-https-v1"
        old={**intent(),"version":2,"binding":prior}
        digest=broker.sha(broker.intent_bytes(old))
        p={**POL,"schemaVersion":2,"binding":prior,"machineId":"5"*32}
        state={**genesis(),"generation":1,"lastIssuedAtMs":NOW-1,"history":{OP:{
            "intentSha256":digest,"generation":1,"hostClaimed":broker.receipt("host-claimed",OP,digest,NOW-1),
            "slotOff":broker.receipt("slot-off",OP,digest,NOW,1)}}}
        q={"nonce":OP[:-1]+"2","priorIntent":old,"priorIntentSha256":digest,"priorGeneration":1}
        grant={"schemaVersion":1,"machineId":"5"*32,"uid":993,"gid":985,"slotId":"auxiliary","ownerScope":prior["ownerUserId"],
               "repositoryId":"1379020190","sourceCommit":"1"*40,"candidate":"candidate-fixture",
               "expectedCurrent":"releases/release-"+prior["sourceCommit"]+"-"+prior["archiveSha256"],
               "archiveLength":8387949,"archiveSha256":"2"*64,"manifestSha256":"6"*64,"bundleSha256":"7"*64,
               "runId":"1234","runAttempt":1,"artifactId":"5678","issuedAt":NOW//1000-1,"expiresAt":NOW//1000+120}
        actual={k:grant[k] for k in ("sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256")}
        w=broker.build_release_grant_witness(q,p,state,grant,actual,993,985,"1379020190",NOW)
        self.assertEqual(w["kind"],"approved-release-off-grant")
        self.assertEqual(w["priorBinding"],prior)
        self.assertEqual(w["artifact"]["artifactId"],"5678")
        for bad in ({**grant,"expiresAt":NOW//1000},{**grant,"expectedCurrent":None},{**grant,"ownerScope":"usr_wrong"},{**grant,"runAttempt":2}):
            with self.assertRaises(broker.Refused):
                broker.build_release_grant_witness(q,p,state,bad,actual,993,985,"1379020190",NOW)
        with self.assertRaises(broker.Refused):
            broker.build_release_grant_witness(q,p,state,grant,{**actual,"bundleSha256":"0"*64},993,985,"1379020190",NOW)
        with self.assertRaises(broker.Refused):
            broker.build_release_grant_witness({**q,"priorGeneration":2},p,state,grant,actual,993,985,"1379020190",NOW)

    def test_off_install_permit_reserves_before_fixed_calls_and_rejects_replay(self):
        old_binding={k:v for k,v in BIND.items() if k not in ("siteId","sitePolicyRevision","originSha256")}
        old_binding["browserProfile"]="personal-public-https-v1"
        old={**intent(),"version":2,"binding":old_binding}
        old_digest=broker.sha(broker.intent_bytes(old))
        p={**POL,"schemaVersion":2,"binding":old_binding,"machineId":"5"*32}
        grant={"repositoryId":"1379020190","sourceCommit":"1"*40,"archiveLength":8387949,"archiveSha256":"2"*64,
               "manifestSha256":"6"*64,"bundleSha256":"7"*64,"runId":"1234","runAttempt":1,"artifactId":"5678"}
        v={"version":1,"kind":"install-off","operationId":OP[:-1]+"3","policyRevision":1,
           "priorIntent":old,"priorIntentSha256":old_digest,"priorGeneration":1,"candidateKey":"8"*64,
           "grantSha256":"9"*64,"artifact":grant,"issuedAtMs":NOW+100,"expiresAtMs":NOW+60_000}
        prepared={"kind":"prepared-release-off-grant","priorIntentSha256":old_digest,"priorGeneration":1,
                  "priorBinding":old_binding,"candidateKey":v["candidateKey"],"grantSha256":v["grantSha256"],
                  "artifact":grant,"grantExpiresAtMs":NOW+120_000}
        effects=[]; seen=set()
        def reserve(op,digest):
            if op in seen: raise broker.Uncertain()
            seen.add(op); effects.append("reserve")
        def fixed(flag,key,digest):
            self.assertEqual((key,digest),(v["candidateKey"],v["grantSha256"]))
            effects.append(flag)
            return {"--publish-off-once-grant":b'{"state":"published_unclaimed"}\n',
                    "--inspect-off-once":b'{"state":"installed_off"}\n' if "--install-verified-off-once" in effects else b'{"state":"published_unclaimed"}\n',
                    "--install-verified-off-once":b'VM2_RELEASE_INSTALLED_OFF:release-'+grant["sourceCommit"].encode()+b'-'+grant["archiveSha256"].encode()+b'\n'}[flag]
        self.assertEqual(broker.execute_off_install_once(v,p,prepared,reserve,fixed,lambda:NOW+101)["status"],"installed-off")
        self.assertEqual(effects,["reserve","--publish-off-once-grant","--inspect-off-once","--install-verified-off-once","--inspect-off-once"])
        with self.assertRaises(broker.Uncertain):
            broker.execute_off_install_once(v,p,prepared,reserve,fixed,lambda:NOW+101)
        self.assertEqual(len(effects),5)
        with self.assertRaises(broker.Refused):
            broker.execute_off_install_once({**v,"grantSha256":"0"*64},p,prepared,reserve,fixed,lambda:NOW+101)
        self.assertEqual(len(effects),5)

    def test_off_install_oneshot_dispatch_persists_claim_before_start_and_never_replays(self):
        prior={k:v for k,v in BIND.items() if k not in ("siteId","sitePolicyRevision","originSha256")}
        prior["browserProfile"]="personal-public-https-v1"
        old={**intent(),"version":2,"binding":prior}
        old_digest=broker.sha(broker.intent_bytes(old))
        artifact={"repositoryId":"1379020190","sourceCommit":"1"*40,"archiveLength":8387949,"archiveSha256":"2"*64,
          "manifestSha256":"6"*64,"bundleSha256":"7"*64,"runId":"1234","runAttempt":1,"artifactId":"5678"}
        v={"version":1,"kind":"install-off","operationId":OP[:-1]+"3","policyRevision":1,"priorIntent":old,
          "priorIntentSha256":old_digest,"priorGeneration":1,"candidateKey":"8"*64,"grantSha256":"9"*64,"artifact":artifact,
          "issuedAtMs":NOW+100,"expiresAtMs":NOW+60_000}
        prepared={"kind":"prepared-release-off-grant","priorIntentSha256":old_digest,"priorGeneration":1,"priorBinding":prior,
          "candidateKey":v["candidateKey"],"grantSha256":v["grantSha256"],"artifact":artifact,"grantExpiresAtMs":NOW+120_000}
        events=[];records={}
        def persist(path,row):
            self.assertNotIn(path,records)
            records[path]=row;events.append(path.name)
        def start():
            events.append("StartUnit")
            self.assertEqual(len(records),2)
        with (mock.patch.object(broker,"install_state_dir",lambda:pathlib.Path("/private-synthetic")),
              mock.patch.object(broker,"immutable_install_record",persist), mock.patch.object(broker.os.path,"lexists",lambda p:p in records)):
            receipt=broker.dispatch_off_install_claim(v,"a"*128,{},prepared,lambda:NOW+101,start)
            self.assertEqual(receipt["status"],"install-dispatched")
            self.assertEqual(events,[v["operationId"]+".json","active.json","StartUnit"])
            with self.assertRaises(broker.Refused):
                broker.dispatch_off_install_claim(v,"a"*128,{},prepared,lambda:NOW+102,start)
            self.assertEqual(len(events),3)

    def test_binding_matches_shared_v1_identity_constraints(self):
        self.assertTrue(broker.intent_bytes(intent()).startswith(broker.DOMAIN))
        for key, invalid in (("ownerUserId", "owner"), ("registrationId", "registration"),
                             ("runtimeId", "runtime"), ("mcpClientId", "client"),
                             ("siteId", "Site"), ("profileId", "profile:alias")):
            with self.subTest(key=key), self.assertRaises(broker.Refused):
                broker.intent_bytes({**intent(), "binding": {**BIND, key: invalid}})

    def test_launch_receipt_replay_and_relaunch_require_durable_off(self):
        s = broker.validate_state(genesis())
        effects = []
        save = lambda v: effects.append(("save", deepcopy(v)))
        prove = lambda: effects.append(("off", None))
        dispatch = lambda: effects.append(("dispatch", None))
        clock = lambda: NOW
        v = intent()
        off = broker.status({"operationId": None, "intentSha256": None, "connectionGeneration": 0},
                            POL, s, save, prove, clock)
        self.assertEqual(off["kind"], "host-off")
        claimed = broker.submit(v, broker.intent_bytes(v), POL, s, save, prove, dispatch, clock)
        self.assertEqual([kind for kind, _ in effects], ["off", "off", "save", "dispatch", "save"])
        self.assertEqual(effects[2][1]["phase"], "dispatching")
        self.assertEqual(claimed["kind"], "host-claimed")
        self.assertEqual(claimed, broker.submit(v, broker.intent_bytes(v), POL, s, save, prove, dispatch, clock))
        v2 = intent(OP[:-1] + "2", 1, 1)
        with self.assertRaises(broker.Refused):
            broker.submit(v2, broker.intent_bytes(v2), POL, s, save, prove, dispatch, clock)
        result = broker.status({"operationId": OP, "intentSha256": claimed["intentSha256"], "connectionGeneration": 1},
                               POL, s, save, prove, clock)
        self.assertEqual((result["kind"], result["connectionGeneration"]), ("slot-off", 1))
        broker.submit(v2, broker.intent_bytes(v2), POL, s, save, prove, dispatch, clock)
        self.assertEqual(sum(k == "dispatch" for k, _ in effects), 2)

    def test_failed_dispatch_never_retries_and_disabled_policy_blocks_before_effect(self):
        s=genesis()
        writes=[]
        launched=[]
        v=intent()
        def dispatch():
            launched.append(True)
            raise OSError()
        body=broker.intent_bytes(v)
        with self.assertRaises(broker.Refused):
            broker.submit(v, body, {**POL, "enabled":False}, s, writes.append, lambda: None, dispatch, lambda: NOW)
        self.assertEqual((writes, launched), ([], []))
        with self.assertRaises(broker.Uncertain):
            broker.submit(v, body, POL, s, writes.append, lambda: None, dispatch, lambda: NOW)
        self.assertEqual(s["phase"], "dispatching")
        with self.assertRaises(broker.Uncertain):
            broker.submit(v, body, POL, s, writes.append, lambda: None, dispatch, lambda: NOW)
        self.assertEqual(launched, [True])

    @unittest.skipUnless(shutil.which("openssl") and hasattr(os, "memfd_create"), "requires Linux OpenSSL")
    def test_signature_verification_is_exact_canonical_intent(self):
        # Ephemeral synthetic key never stored, printed, or provisioned.
        p = subprocess.run(["/usr/bin/openssl", "genpkey", "-algorithm", "Ed25519"], check=True,
                           capture_output=True)
        pub = subprocess.run(["/usr/bin/openssl", "pkey", "-pubout", "-outform", "DER"], input=p.stdout,
                             check=True, capture_output=True).stdout
        body = broker.intent_bytes(intent())
        fds = (os.memfd_create("synthetic-key"), os.memfd_create("synthetic-body"))
        try:
            for fd, value in zip(fds, (p.stdout, body)):
                os.write(fd, value)
                os.lseek(fd, 0, os.SEEK_SET)
            sig = subprocess.run(["/usr/bin/openssl", "pkeyutl", "-sign", "-rawin", "-inkey",
                                  f"/proc/self/fd/{fds[0]}", "-in", f"/proc/self/fd/{fds[1]}"],
                                 pass_fds=fds, check=True, capture_output=True).stdout.hex()
            # Runner identity/provisioning is not the cryptographic test. Still run
            # the actual pinned-path OpenSSL command; stub only file-owner checks.
            with mock.patch.object(broker, "trusted_file", lambda _p: contextlib.nullcontext()):
                broker.verify_signature(pub, body, sig)
                with self.assertRaises(broker.Refused):
                    broker.verify_signature(pub, body + b"\n", sig)
        finally:
            for fd in fds:
                os.close(fd)


class RecoveryBroker(unittest.TestCase):
    # No sockets, systemd, credentials, or real mutation. Every physical proof
    # port is an injected stub; independent root helper verification is separate.
    def setUp(self):
        self.boot = {k: v for k, v in BIND.items() if k not in ("siteId", "sitePolicyRevision", "originSha256")}
        self.boot["browserProfile"] = "personal-public-https-v1"
        self.boot = {k: self.boot[k] for k in broker.BOOT_BINDING}
        self.target = {**self.boot, "sourceCommit": "1"*40, "archiveSha256": "2"*64, "unitSha256": "3"*64}
        self.old_policy = {**POL, "schemaVersion": 2, "binding": self.boot, "issuerSpkiSha256": "4"*64}
        self.new_policy = {**self.old_policy, "binding": self.target}
        self.old = dict(zip(broker.INTENT, (2, OP, "start", 1, self.boot, 0, 0, NOW-3000, NOW-1000)))
        self.old_body = broker.intent_bytes(self.old)
        self.old_digest = broker.sha(self.old_body)
        self.query = {"intent": self.old, "intentSha256": self.old_digest, "connectionGeneration": 1}
        self.state = genesis()
        self.writes = []
        self.dispatch = mock.Mock()
        self.assert_off = mock.Mock()
        self.assert_failed = mock.Mock()
        self.approved = mock.Mock(return_value=True)
        self.verify_recovery = mock.Mock(return_value=True)
        broker.submit(self.old, self.old_body, self.old_policy, self.state,
            self.save, self.assert_off, self.dispatch, lambda: NOW-2000)
        self.dispatch.reset_mock()
        self.assert_off.reset_mock()
        self.writes.clear()

    def save(self, state):
        self.writes.append(deepcopy(broker.validate_state(deepcopy(state))))

    def observe_failure(self):
        return broker.failed_quiescent(self.query, self.old_policy, self.state,
            self.save, self.assert_failed, lambda: NOW)

    def placement(self, failed):
        import hashlib
        import json
        # Independent canonical wire digest, not a digest produced by the function under test.
        def commit(domain, obj):
            return hashlib.sha256(domain + json.dumps(obj, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()
        self.host_hash = commit(b"mcp-vm2-host-failed-quiescent/v1\n", failed)
        terminal = dict(version=1, kind="failed-before-peer", operationId=OP, intentSha256=self.old_digest,
            connectionGeneration=1, hostQuiescentSha256=self.host_hash, proofCursorSha256="5"*64, observedAtMs=NOW)
        self.terminal_hash = commit(b"mcp-vm2-failed-before-peer/v1\n", terminal)
        self.approval = dict(version=1, kind="approved-recovery-placement", operationId=OP,
            intentSha256=self.old_digest, hostQuiescentSha256=self.host_hash, terminalSha256=self.terminal_hash,
            binding=self.target, issuerSpkiSha256="4"*64,
            artifact=dict(repositoryId="1379020190", sourceCommit=self.target["sourceCommit"], archiveLength=8380000,
                archiveSha256=self.target["archiveSha256"], manifestSha256="6"*64, bundleSha256="7"*64,
                runId="100", runAttempt=1, artifactId="101"), approvedMigrationSha256="8"*64)
        return self.approval

    def observe_placement(self, approval):
        return broker.recovery_placement(approval, self.new_policy, self.state,
            self.save, self.assert_off, self.approved, lambda: NOW+100)

    def successor(self):
        return dict(version=3, operationId=OP[:-1]+"2", kind="recovery-relaunch", policyRevision=1,
            binding=self.target, priorGeneration=1, predecessor=dict(kind="failed-before-peer",
                operationId=OP, intentSha256=self.old_digest, hostQuiescentSha256=self.host_hash,
                terminalSha256=self.terminal_hash), issuedAtMs=NOW+200, expiresAtMs=NOW+30200)

    def legacy_relaunch(self, generation=1, op=OP[:-1]+"3", at=NOW+300):
        return dict(zip(broker.INTENT, (2, op, "relaunch", 1, self.target, generation, NOW+250, at, at+30000)))

    def test_recovery_failed_terminal_is_distinct_and_never_reuses_generation(self):
        snapshot=deepcopy(self.state)
        for bad in ({**self.query, "intentSha256":"f"*64}, {**self.query, "connectionGeneration":2},
                    {**self.query, "connectionGeneration":True}):
            with self.assertRaises(broker.Refused):
                broker.failed_quiescent(bad, self.old_policy, self.state,
                    self.save, self.assert_failed, lambda: NOW)
        with self.assertRaises(broker.Refused):
            broker.failed_quiescent(self.query, self.old_policy, self.state,
                self.save, self.assert_failed, lambda: NOW-1500)
        self.assertEqual(self.state, snapshot)
        self.assertEqual(self.writes, [])
        self.assert_failed.side_effect = broker.Refused()
        with self.assertRaises(broker.Refused):
            self.observe_failure()
        self.assertEqual(self.state, snapshot)
        self.assertEqual(self.writes, [])
        self.assert_failed.side_effect = None
        failed = self.observe_failure()
        self.assertEqual(failed, dict(version=1, kind="host-failed-quiescent", operationId=OP,
            intentSha256=self.old_digest, policyRevision=1, binding=self.boot, connectionGeneration=1,
            intentExpiresAtMs=self.old["expiresAtMs"], observedAtMs=NOW, reason="startup-exit-before-peer"))
        self.assertEqual(self.state["generation"],1)
        self.assertEqual(self.state["phase"],"failed-before-peer")
        self.assertIsNone(self.state["activeOperationId"])
        self.assertIsNone(self.state["history"][OP]["slotOff"])
        self.assertEqual(self.state["history"][OP]["failedQuiescent"],failed)
        self.assertEqual(len(self.writes),1)
        calls=self.assert_failed.call_count
        self.assertEqual(broker.failed_quiescent(self.query,self.old_policy,self.state,
            self.save,self.assert_failed,lambda:NOW+1),
            dict(version=1,kind="host-failed-quiescent-readback",observedAtMs=NOW+1,receipt=failed))
        self.assertEqual(self.assert_failed.call_count,calls+1)
        self.assertEqual(len(self.writes),1)
        with self.assertRaises(broker.Refused):
            broker.status({"operationId": OP,"intentSha256":self.old_digest,"connectionGeneration":1},
                self.old_policy,self.state,self.save,self.assert_off,lambda:NOW+1)
        v=self.legacy_relaunch()
        with self.assertRaises(broker.Refused):
            broker.submit(v,broker.intent_bytes(v),self.new_policy,self.state,
                self.save,self.assert_off,self.dispatch,lambda:NOW+300)
        self.dispatch.assert_not_called()
        self.assertEqual(len(self.writes),1)

    def test_recovery_placement_and_v3_successor_require_exact_authenticated_predecessor(self):
        failed=self.observe_failure()
        approval=self.placement(failed)
        before=deepcopy(self.state);writes=len(self.writes)
        for altered in ({**approval,"hostQuiescentSha256":"f"*64},
                        {**approval,"intentSha256":"f"*64},
                        {**approval,"issuerSpkiSha256":"f"*64},
                        {**approval,"artifact":{**approval["artifact"],"archiveSha256":"f"*64}}):
            with self.assertRaises(broker.Refused):
                self.observe_placement(altered)
        self.approved.return_value=False
        with self.assertRaises(broker.Refused):
            self.observe_placement(approval)
        self.assertEqual(self.state,before);self.assertEqual(len(self.writes),writes)
        self.approved.return_value=True
        physical=self.observe_placement(approval)
        self.assertEqual(physical,dict(version=1,kind="recovery-placement-off",operationId=OP,
            intentSha256=self.old_digest,hostQuiescentSha256=self.host_hash,terminalSha256=self.terminal_hash,
            binding=self.target,issuerSpkiSha256="4"*64,artifactAttestationSha256="7"*64,
            approvedMigrationSha256="8"*64,observedAtMs=NOW+100))
        self.assertEqual(self.state["history"][OP]["recoveryPlacement"],{"approval":approval,"witness":physical})
        self.assertEqual(self.state["generation"],1);self.assertIsNone(self.state["history"][OP]["slotOff"])
        calls=self.approved.call_count
        self.assertEqual(broker.recovery_placement(approval,self.new_policy,self.state,self.save,
            self.assert_off,self.approved,lambda:NOW+101),
            dict(version=1,kind="recovery-placement-readback",observedAtMs=NOW+101,receipt=physical))
        self.assertEqual(self.approved.call_count,calls+1)
        self.assertEqual(len(self.writes),writes+1)
        v=self.successor();body=broker.intent_bytes(v)
        import json
        self.assertEqual(body,b"mcp-vm2-launch-intent/v3\n"+json.dumps(v,separators=(",",":"),ensure_ascii=True).encode("ascii"))
        self.assertNotEqual(body,broker.intent_bytes(self.old))
        for changed in ({**v,"priorGeneration":2}, {**v,"predecessor":{**v["predecessor"],"terminalSha256":"f"*64}},
                        {**v,"predecessor":{**v["predecessor"],"hostQuiescentSha256":"f"*64}}):
            with self.assertRaises(broker.Refused):
                broker.submit(changed,broker.intent_bytes(changed),self.new_policy,self.state,
                    self.save,self.assert_off,self.dispatch,lambda:NOW+300,verify_recovery=self.verify_recovery)
        self.verify_recovery.return_value=False
        with self.assertRaises(broker.Refused):
            broker.submit(v,body,self.new_policy,self.state,self.save,self.assert_off,self.dispatch,
                lambda:NOW+300,verify_recovery=self.verify_recovery)
        self.dispatch.assert_not_called()
        self.assertEqual(self.state["generation"],1);self.assertEqual(len(self.writes),writes+1)
        self.verify_recovery.return_value=True
        claimed=broker.submit(v,body,self.new_policy,self.state,self.save,self.assert_off,self.dispatch,
            lambda:NOW+300,verify_recovery=self.verify_recovery)
        self.verify_recovery.assert_any_call(v,approval)
        self.assertEqual(claimed["kind"],"host-claimed")
        self.assertEqual(claimed["intentSha256"],broker.sha(body))
        self.assertEqual(self.state["generation"],2)
        self.dispatch.assert_called_once()
        # Same receipt is a readback, never a second effect. Old receipt remains distinct.
        self.assertEqual(broker.submit(v,body,self.new_policy,self.state,self.save,self.assert_off,self.dispatch,
            lambda:NOW+400,verify_recovery=self.verify_recovery),claimed)
        self.dispatch.assert_called_once()
        self.assertIsNone(self.state["history"][OP]["slotOff"])
        self.assertEqual(self.state["history"][OP]["failedQuiescent"],failed)
        # The ordinary path returns only after a real subsequent host OFF observation.
        off=broker.status({"operationId":v["operationId"],"intentSha256":claimed["intentSha256"],"connectionGeneration":2},
            self.new_policy,self.state,self.save,self.assert_off,lambda:NOW+400)
        self.assertEqual(off["kind"],"slot-off")
        normal=self.legacy_relaunch(generation=2,at=NOW+500)
        broker.submit(normal,broker.intent_bytes(normal),self.new_policy,self.state,self.save,self.assert_off,self.dispatch,
            lambda:NOW+500)
        self.assertEqual(self.state["generation"],3)
        self.assertEqual(self.dispatch.call_count,2)
        self.assertEqual(self.state["history"][OP]["failedQuiescent"],failed)
        self.assertIsNone(self.state["history"][OP]["slotOff"])


if __name__ == "__main__":
    unittest.main()
