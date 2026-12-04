import {mkdirSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe,expect,it} from "@jest/globals";
import {ReleaseOrchestrator} from "../../src/engine/release-orchestrator.js";
import {SqliteReleaseLedger} from "../../src/storage/sqlite-release-ledger.js";
import {composeReleaseCapabilities} from "../../src/release-capability-registry.js";
import {createTrustedOracleReleaseHost,type TrustedReleasePrincipal} from "../../src/release-trusted-host.js";
import {createOracleHostApprovalGate,type OracleHostApproval} from "../../src/oracle-host-approval.js";
import {beta80ReleaseBlueprint} from "../../src/workflows/beta80-sequence.v1.js";

const SHA="a".repeat(40);
const operationId="11111111-2222-4333-8444-555555555555";
const scope={ownerScope:"user:usr_10000000-0000-4000-8000-000000000001",repositoryId:"repo_10000000-0000-4000-8000-000000000001",target:{kind:"repository" as const}};
const principal:TrustedReleasePrincipal={
  workspaceId:"mcp-access-stack",authenticatedActorId:"operator:fixture",
  ownerScope:scope.ownerScope,scope,
};

describe("host-owned Oracle approval with an isolated one-writer ledger",()=>{
  it("binds approval to the exact request and scope, rechecks before effects and does not replay",async()=>{
    const folder=mkdtempSync(join(tmpdir(),"oracle-approval-test-"));
    const releaseRoot=join(folder,"releases");
    mkdirSync(releaseRoot);
    const orchestrator=new ReleaseOrchestrator(SqliteReleaseLedger.open({
      databasePath:join(folder,"ledger.sqlite"),releaseRoot,
    }));
    try {
      const run=orchestrator.createRun({
        blueprintId:beta80ReleaseBlueprint.id,blueprintVersion:beta80ReleaseBlueprint.version,
        targetRelease:"v1.2.3",sourceCommitSha:SHA,actorId:"test:setup",
        idempotencyKey:"oracle-approval-fixture",
      },scope).run;
      const input={runId:run.runId,expectedSourceSha:SHA,expectedLastSeq:run.lastSeq,requestOperationId:operationId};
      const effect=run.steps.find(s=>s.executionClass==="external_effect")!;
      const before={workspaceId:principal.workspaceId,authenticatedActorId:principal.authenticatedActorId,
        scope,runId:run.runId,sourceCommitSha:SHA,expectedLastSeq:run.lastSeq,
        operationId,issuedAtMs:1000,expiresAtMs:5000,allowedEffects:[effect.action,"build_and_sign_release"]} satisfies OracleHostApproval;
      let approval:OracleHostApproval|undefined=before;
      let independent=true;
      let publicationAllowed=true;
      let unavailable=false;
      const authorize=createOracleHostApprovalGate(async id=>{
        if(unavailable)throw new Error("approval unavailable");
        return id===operationId ? approval : undefined;
      },async(_principal,_input,_run,step)=>independent &&
        (step?.action!=="publish_signed_release" || publicationAllowed),()=>2000);

      expect(await authorize(principal,input,run,effect)).toBe(true);
      expect(await authorize(principal,input,{...run,lastSeq:run.lastSeq+1},effect)).toBe(true);
      expect(await authorize(principal,input,run,{...effect,action:"publish_signed_release"})).toBe(false);
      const signing=run.steps.find(step=>step.action==="build_and_sign_release")!;
      expect(await authorize(principal,input,run,signing)).toBe(false);
      approval={...before,allowedEffects:[...before.allowedEffects,"publish_signed_release"]};
      publicationAllowed=false;
      expect(await authorize(principal,input,run,signing)).toBe(false);
      publicationAllowed=true;
      expect(await authorize(principal,input,run,signing)).toBe(true);
      for(const change of [{expectedLastSeq:run.lastSeq+1},{sourceCommitSha:"b".repeat(40)},
        {authenticatedActorId:"operator:other"},{expiresAtMs:2000},{issuedAtMs:2001},
        {scope:{...scope,repositoryId:"repo_other"}},
        {scope:{...scope,target:{kind:"materialization" as const,materializationId:"mat_other"}}}]){
        approval={...before,...change};
        expect(await authorize(principal,input,run)).toBe(false);
      }
      approval=before;
      await expect(authorize({workspaceId:principal.workspaceId,
        authenticatedActorId:principal.authenticatedActorId,ownerScope:principal.ownerScope},input,run))
        .resolves.toBe(false);
      await expect(authorize(principal,{runId:input.runId,expectedSourceSha:input.expectedSourceSha,
        expectedLastSeq:input.expectedLastSeq},run)).resolves.toBe(false);
      independent=false;
      await expect(authorize(principal,input,run)).resolves.toBe(false);
      independent=true;
      unavailable=true;
      await expect(authorize(principal,input,run)).resolves.toBe(false);
      unavailable=false;

      let effects=0,reads=0;
      const capabilities=composeReleaseCapabilities({other:beta80ReleaseBlueprint.steps.map(step=>({
        action:step.action,executionClass:step.executionClass,authorize:async()=>true,
        execute:async()=>{
          if(step.executionClass==="external_effect"){
            effects++;
            approval=undefined; // Owner revokes between tag and build.
          }else reads++;
          return {state:"succeeded" as const,evidence:[]};
        },
        reconcile:async()=>({outcome:"still_unknown" as const}),
      }))});
      const host=createTrustedOracleReleaseHost(orchestrator,{workspaceId:principal.workspaceId,capabilities,authorize});
      approval=undefined;
      await expect(host.advance(input,principal)).rejects.toThrow("PERMISSION_DENIED");
      expect(orchestrator.getRunForScope(run.runId,scope).lastSeq).toBe(run.lastSeq);
      approval=before;
      const result=await host.advance(input,principal);
      expect(result.run.lastSeq).toBeGreaterThan(run.lastSeq);
      expect(result.stop).toBe("blocked_unauthorized");
      expect(result.run.steps.find(step=>step.action==="build_and_sign_release"))
        .toMatchObject({status:"pending",operationId:null});
      expect(reads).toBe(2);
      await expect(host.advance(input,principal)).rejects.toThrow("EXPECTED_STATE_MISMATCH");
      expect(reads).toBe(2);
      expect(effects).toBe(1);
      approval=undefined;
      expect(await authorize(principal,input,run,effect)).toBe(false);
    } finally {
      orchestrator.close();
      rmSync(folder,{recursive:true,force:true});
    }
  });
});
