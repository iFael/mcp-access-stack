// Separate processes contend only for the temporary reservation fixture.
import assert from "node:assert/strict";
import {once} from "node:events";
import {lstatSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename,dirname,join} from "node:path";
import process from "node:process";
import {SqliteReleaseLedger} from "../../services/oracle-release-orchestrator/dist/storage/sqlite-release-ledger.js";
import {recordInheritedEvent} from "./edge-plan-inherited-journal.mjs";

assert.ok(process.send && process.env.UC_FIXTURE_PROCESS==="test-only" && process.platform==="linux");
const [request]=await once(process,"message");
const {trial,kind,after}=request;
const {binding,decision,run,artifact,before}=trial;
const file=decision.ledgerPath, root=dirname(file);
assert.equal(process.cwd(),root);
assert.equal(dirname(root),realpathSync(tmpdir()));
assert.match(basename(root),/^uc-reserve-[a-zA-Z0-9]{6}$/);
assert.equal(file,join(root,"v5.sqlite"));
assert.equal(realpathSync(file),file);
assert.equal(lstatSync(file).nlink,1);
const ledger=SqliteReleaseLedger.open({databasePath:file,existingSchema:5,releaseRoot:join(root,"artifacts")});
let reads=0,report;
try {
  const start=once(process,"message");
  process.send("ready");
  const [signal]=await start;
  assert.equal(signal,"start");
  report=recordInheritedEvent(ledger,request,challenge=>{
    reads++;
    if(reads===3 && kind==="claim")throw Error("lost reply after commit");
    return structuredClone({challenge,ownerId:decision.ownerId,decision,binding,run,artifact,
      publisherLeaseId:decision.publisherLeaseId,held:true,current:after??before});
  });
} finally { ledger.close(); }
await new Promise((resolve,reject)=>process.send({report,reads},e=>e?reject(e):resolve()));
process.disconnect();
