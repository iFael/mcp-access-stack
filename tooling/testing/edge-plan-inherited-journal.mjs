// OFF only. A caller supplies an already open, isolated laboratory v5 ledger.
// No file opener, network client, credential, CLI, activation or effect callback.
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {lstatSync, realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename, dirname} from "node:path";
import {isDeepStrictEqual as equal} from "node:util";
import {assessInheritedHistory} from "./edge-plan-inherited-history.mjs";
import {assessInheritedTrial, matchesInheritedDecision} from "../update-control-code-only.mjs";

const requireMatch = ok => { if(!ok)throw Error("Inconsistent offline journal"); };
const result = journal => ({mode:"offline",journal,authorizes:false,attempted:false,mayRetry:false,
  mayRelease:false,providerManifest:"unknown",aliasInventory:"unknown",exclusivePublisher:"unverified"});

function isolated(ledger) {
  const file=ledger.databasePath, root=dirname(file);
  requireMatch(process.platform==="linux" && ledger.isPinnedV5===true && basename(file)==="v5.sqlite" &&
    /^uc-reserve-[a-zA-Z0-9]{6}$/.test(basename(root)) && dirname(root)===realpathSync(tmpdir()) &&
    realpathSync(file)===file);
  const dir=lstatSync(root), s=lstatSync(file,{bigint:true});
  requireMatch(dir.isDirectory() && dir.uid===process.getuid() && (dir.mode & 0o077)===0 &&
    s.isFile() && s.nlink===1n && s.uid===BigInt(process.getuid()) && (s.mode & 0o077n)===0n);
  const databases=ledger.all("PRAGMA database_list");
  requireMatch(databases.length===1 && databases[0].name==="main" && databases[0].file===file);
  return [dir.dev,dir.ino,s.dev,s.ino];
}

// This experiment requires one reservation and no other runs. Never silently
// discard a second run, an extra row, a pending receipt or an incomplete audit.
function history(ledger) {
  const rows = sql => ledger.all(sql).map(row=>({...row}));
  const schema=rows("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
  // Pin both the installed DDL and the five ordered [version, checksum] pairs inside the lock.
  const migrations=rows("SELECT version,checksum FROM schema_migrations ORDER BY version LIMIT 6")
    .map(row=>[row.version,row.checksum]);
  const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  requireMatch(digest(schema)==="ae335bc134c99fc64ca3618dd5daf56ee7bcf49413a3ff197a6313ecba442c68" &&
    digest(migrations)==="a18458959f7415bfb84c269dd35f1420fb13edaa444c2c03fb9f02109623ccfb" &&
    ledger.get("PRAGMA journal_mode").journal_mode==="wal" && ledger.get("PRAGMA synchronous").synchronous===2 &&
    ledger.get("PRAGMA foreign_keys").foreign_keys===1 && !ledger.get("PRAGMA foreign_key_check") &&
    !ledger.get("SELECT 1 FROM mutation_receipts WHERE state!='completed' LIMIT 1"));
  return {
    runs:rows("SELECT * FROM release_runs LIMIT 2"),
    scopes:rows("SELECT * FROM release_run_scopes LIMIT 2"),
    blueprints:rows("SELECT * FROM workflow_blueprints WHERE blueprint_id='uc-worker-reservation' LIMIT 2"),
    events:rows("SELECT * FROM run_events ORDER BY seq LIMIT 4"),
    audit:rows("SELECT * FROM audit_log ORDER BY event_seq LIMIT 4"),
    steps:rows("SELECT step_id FROM run_steps LIMIT 1"),
    attempts:rows("SELECT attempt_id FROM step_attempts LIMIT 1"),
    gates:rows("SELECT gate_id FROM run_health_gates LIMIT 1"),
  };
}

function append(ledger, trial, after, now) {
  const {decision:d, binding, change, before} = trial;
  const claim=after===undefined, seq=claim?2:3;
  const when=new Date(now).toISOString(), type=claim?"worker.inherited_attempt":"worker.inherited_observation";
  const decisionSha256=binding.decisionSha256;
  const payload=claim
    ? {decisionSha256,bodySha256:change.bodySha256,publisherLeaseId:d.publisherLeaseId,workflowRun:d.runId}
    : {decisionSha256,candidateId:after.version.id,activeVersionId:before.version.id,activeDeploymentId:before.deployment.id};
  const encoded=JSON.stringify(Object.fromEntries(Object.entries(payload).sort(([a],[b])=>a.localeCompare(b))));
  ledger.run("UPDATE release_runs SET status='paused_outcome_unknown',updated_at=?,last_seq=? " +
    "WHERE run_id=? AND last_seq=? AND status=? AND create_request_sha256=?",
    [when,seq,d.operationId,seq-1,claim?"planned":"paused_outcome_unknown",decisionSha256]);
  requireMatch(ledger.get("SELECT changes() AS n").n===1);
  ledger.run("INSERT INTO run_events(run_id,seq,event_id,event_type,payload_json,occurred_at) VALUES(?,?,?,?,?,?)",
    [d.operationId,seq,randomUUID(),type,encoded,when]);
  ledger.run("INSERT INTO audit_log(audit_id,run_id,event_seq,actor_id,action,details_json,occurred_at) VALUES(?,?,?,?,?,?,?)",
    [randomUUID(),d.operationId,seq,d.ownerId,type,encoded,when]);
}

// Recheck the same private inputs around the transaction and on fresh
// readback. An echoed lease in the fixture cannot exclude another publisher.
export function recordInheritedEvent(ledger, input, observe) {
  try {
    const identity=isolated(ledger);
    const {kind,trial,after}=structuredClone(input);
    const claim=kind==="claim";
    requireMatch((claim || (kind==="observe" && after)) && equal(input,{kind,trial,...(claim?{}:{after})}));
    const {decision, binding, before, change, build, run, artifact}=trial;
    requireMatch(decision.ledgerPath===ledger.databasePath && (claim ||
      assessInheritedTrial({before,build,change,after}).comparison==="consistent"));
    const scope={ownerId:decision.ownerId,decision,binding,publisherLeaseId:decision.publisherLeaseId,
      held:true,run,artifact,current:after??before};
    let last=trial.now;
    function now() {
      const at=Date.now();
      requireMatch(last<=at && at<decision.expiresAt && equal(isolated(ledger),identity));
      last=at;
      return at;
    }
    function confirm() {
      const challenge=randomBytes(32).toString("hex");
      const r=observe(challenge);
      requireMatch(equal(r,{challenge,...scope}) && matchesInheritedDecision(r.binding,r.decision,ledger.databasePath,now()));
    }
    function checkHistory(expected, projection) {
      const data=history(ledger);
      requireMatch(assessInheritedHistory({trial, history:data, observedAt:now(),
        ...(projection?{after:projection}:{})}).history===expected);
      return data;
    }
    const expected=claim?"unknown":"candidate_observed";
    const saved=ledger.transaction(()=>{
      checkHistory(claim?"reserved":"unknown");
      confirm();
      append(ledger,trial,after,now());
      confirm();
      return checkHistory(expected,after);
    });
    ledger.transaction(()=>{
      confirm();
      requireMatch(equal(saved,checkHistory(expected,after)));
    });
    now();
    return result("recorded");
  } catch {
    // Includes commit ambiguity. Reconcile using the original identity, never retry.
    return result("unconfirmed");
  }
}
