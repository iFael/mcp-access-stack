import {EventEmitter} from "node:events";
import {mkdirSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe,expect,it,jest} from "@jest/globals";
import type WebSocket from "ws";
import {OracleReleaseControlConnector} from "../../src/oracle-control-connector.js";
import {bindOracleControlScope,createOracleHostApprovalGate,type OracleHostApproval} from "../../src/oracle-host-approval.js";
import {ReleaseOrchestrator} from "../../src/engine/release-orchestrator.js";
import {SqliteReleaseLedger} from "../../src/storage/sqlite-release-ledger.js";
import {composeReleaseCapabilities} from "../../src/release-capability-registry.js";
import {createTrustedOracleReleaseHost,type TrustedOracleReleaseHostOptions}
  from "../../src/release-trusted-host.js";
import {beta80ReleaseBlueprint} from "../../src/workflows/beta80-sequence.v1.js";
import {ORACLE_CONTROL_CONNECT_PATH,ORACLE_CONTROL_ORIGIN}
  from "@mcp-access-stack/update-control-contract";

const url=new URL("wss://mcp-v3-update-control.workers.dev"+ORACLE_CONTROL_CONNECT_PATH);
const credential="oracle-control-dedicated-token-".padEnd(48,"x");
const requestId="11111111-2222-4333-8444-555555555555";
const operationId="11111111-2222-4333-8444-555555555556";
const runId="11111111-2222-4333-8444-555555555557";
const command={
  version:1,type:"request",requestId,method:"advance_release",
  arguments:{runId,operationId,expectedSourceSha:"a".repeat(40),expectedLastSeq:9},
  principal:{workspaceId:"mcp-access-stack",authenticatedActorId:"mcp:v3-release-control",
    ownerScope:"trusted:release-operator"},
};
class Socket extends EventEmitter {
  readyState=1;
  messages:string[]=[];
  closeCode:number|undefined;
  send(message:string){this.messages.push(message);}
  close(code:number){this.closeCode=code;this.readyState=3;this.emit("close");}
  terminate(){this.readyState=3;this.emit("close");}
  feed(message:unknown){this.emit("message",Buffer.from(JSON.stringify(message)),false);}
}
async function settle(){for(let i=0;i<80;i++)await Promise.resolve();}
describe("Oracle control connector fixed outbound WSS boundary",()=>{
  it("relays exact signed CAS and operationId to the one-writer with sanitized receipt",async()=>{
    const socket=new Socket();
    const calls:unknown[]=[];
    const abort=new AbortController();
    const connector=new OracleReleaseControlConnector({url,credential},{
      advance:async(input,principal)=>{
        calls.push({input,principal});
        return {run:{runId,lastSeq:10,status:"paused_outcome_unknown"},
          stop:"outcome_unknown"};
      },
    },{socketFactory:(_url,options)=>{
      expect(options.origin).toBe(ORACLE_CONTROL_ORIGIN);
      expect(options.headers).toEqual({authorization:"Bearer "+credential});
      queueMicrotask(()=>socket.emit("open"));
      return socket as unknown as WebSocket;
    }});
    const running=connector.run(abort.signal);
    await settle();
    socket.feed(command);
    await settle();
    expect(calls).toEqual([{input:{
      runId,expectedSourceSha:"a".repeat(40),expectedLastSeq:9,
      requestOperationId:operationId,
    },principal:command.principal}]);
    expect(socket.messages).toHaveLength(1);
    expect(JSON.parse(socket.messages[0]!)).toEqual({
      version:1,type:"response",requestId,outcome:"success",
      result:{runId,lastSeq:10,status:"paused_outcome_unknown",stop:"outcome_unknown"},
    });
    abort.abort();await running;
  });
  it("uses the exact host approval to resolve a scoped ledger run over the wire",async()=>{
    const directory=mkdtempSync(join(tmpdir(),"oracle-control-scope-"));
    const releaseRoot=join(directory,"releases");
    mkdirSync(releaseRoot);
    const orchestrator=new ReleaseOrchestrator(SqliteReleaseLedger.open({
      databasePath:join(directory,"ledger.sqlite"),releaseRoot,
    }));
    const socket=new Socket();
    const abort=new AbortController();
    let running:Promise<void>|undefined;
    try{
      const scope={
        ownerScope:"user:usr_10000000-0000-4000-8000-000000000001",
        repositoryId:"repo_10000000-0000-4000-8000-000000000002",
        target:{kind:"materialization" as const,materializationId:"mat_10000000-0000-4000-8000-000000000003"},
      };
      const run=orchestrator.createRun({
        blueprintId:beta80ReleaseBlueprint.id,blueprintVersion:beta80ReleaseBlueprint.version,
        targetRelease:"v1.2.3",sourceCommitSha:command.arguments.expectedSourceSha,
        actorId:"test:setup",idempotencyKey:"socket-scope-fixture",
      },scope).run;
      const grant:OracleHostApproval={
        operationId,workspaceId:command.principal.workspaceId,
        authenticatedActorId:command.principal.authenticatedActorId,
        runId:run.runId,scope,sourceCommitSha:run.sourceCommitSha,expectedLastSeq:run.lastSeq,
        issuedAtMs:1000,expiresAtMs:3000,allowedEffects:["publish_release_tag"],
      };
      let current:OracleHostApproval|undefined=grant;
      let revokeBeforeAuthorization=false;
      const readApproval=async(id:string)=>{
        const value=id===operationId ? current : undefined;
        if(revokeBeforeAuthorization)current=undefined;
        return value;
      };
      const policy=jest.fn<TrustedOracleReleaseHostOptions["authorize"]>(async()=>true);
      const authorize=createOracleHostApprovalGate(readApproval,policy,()=>2000);
      const effects:string[]=[];
      const capabilities=composeReleaseCapabilities({other:beta80ReleaseBlueprint.steps.map(step=>({
        action:step.action,executionClass:step.executionClass,authorize:async()=>true,
        execute:async()=>{
          if(step.executionClass==="external_effect")effects.push(step.action);
          return {state:"succeeded" as const,evidence:[]};
        },
        reconcile:async()=>({outcome:"still_unknown" as const}),
      }))});
      const host=createTrustedOracleReleaseHost(orchestrator,{workspaceId:grant.workspaceId,capabilities,authorize});
      const connector=new OracleReleaseControlConnector({url,credential},
        bindOracleControlScope(host,readApproval,()=>2000),{
        socketFactory:()=>{
          queueMicrotask(()=>socket.emit("open"));
          return socket as unknown as WebSocket;
        },
      });
      running=connector.run(abort.signal);
      await settle();
      const message={...command,arguments:{...command.arguments,runId:run.runId,expectedLastSeq:run.lastSeq}};
      for(const sample of [
        undefined,
        {...grant,authenticatedActorId:"operator:another"},
        {...grant,expectedLastSeq:run.lastSeq+1},
        {...grant,expiresAtMs:2000},
        {...grant,scope:{...scope,ownerScope:"user:usr_10000000-0000-4000-8000-000000000004"}},
        {...grant,scope:{...scope,repositoryId:"repo_10000000-0000-4000-8000-000000000004"}},
        {...grant,scope:{...scope,target:{kind:"repository" as const}}},
        {...grant,scope:{...scope,target:{...scope.target,materializationId:"mat_10000000-0000-4000-8000-000000000004"}}},
      ]){
        current=sample;
        socket.feed(message);
        await settle();
        expect(JSON.parse(socket.messages.pop()!)).toMatchObject({
          outcome:"error",errorCode:"UPDATE_ORCHESTRATOR_UNAVAILABLE",
        });
        expect(orchestrator.getRunForScope(run.runId,scope).lastSeq).toBe(run.lastSeq);
      }
      expect(policy).not.toHaveBeenCalled();
      current=grant;
      revokeBeforeAuthorization=true;
      socket.feed(message);
      await settle();
      expect(JSON.parse(socket.messages.pop()!)).toMatchObject({outcome:"error"});
      expect(orchestrator.getRunForScope(run.runId,scope).lastSeq).toBe(run.lastSeq);
      expect(effects).toEqual([]);

      current=grant;
      revokeBeforeAuthorization=false;
      socket.feed(message);
      await settle();
      expect(JSON.parse(socket.messages.pop()!)).toMatchObject({
        outcome:"success",result:{runId:run.runId,stop:"blocked_unauthorized"},
      });
      expect(policy).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId:grant.workspaceId,authenticatedActorId:grant.authenticatedActorId,
        ownerScope:scope.ownerScope,scope,
      }),expect.anything(),expect.anything(),undefined);
      expect(effects).toEqual(["publish_release_tag"]);
      const after=orchestrator.getRunForScope(run.runId,scope);
      expect(after.lastSeq).toBeGreaterThan(run.lastSeq);
      socket.feed(message);
      await settle();
      expect(JSON.parse(socket.messages.pop()!)).toMatchObject({outcome:"error"});
      expect(orchestrator.getRunForScope(run.runId,scope).lastSeq).toBe(after.lastSeq);
      expect(effects).toEqual(["publish_release_tag"]);
    }finally{
      abort.abort();
      await running;
      orchestrator.close();
      rmSync(directory,{recursive:true,force:true});
    }
  });
  it("rejects spoofed identity without calling Oracle or acknowledging execution",async()=>{
    const socket=new Socket();
    const advance=jest.fn(async()=>({run:{runId,lastSeq:10,status:"running"},
      stop:"outcome_unknown"}));
    const abort=new AbortController();
    const connector=new OracleReleaseControlConnector({url,credential},{
      advance,
    },{socketFactory:()=>{
      queueMicrotask(()=>socket.emit("open"));
      return socket as unknown as WebSocket;
    }});
    const running=connector.run(abort.signal);
    await settle();
    socket.feed({...command,principal:{...command.principal,ownerScope:"operator:spoofed"}});
    await settle();
    expect(advance).not.toHaveBeenCalled();
    expect(socket.closeCode).toBe(1008);
    expect(socket.messages).toHaveLength(0);
    abort.abort();await running;
  });
});
