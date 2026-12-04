import {chmodSync,existsSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach,describe,expect,it} from "@jest/globals";
import {resolveOracleControlTransport,startFromEnvironment,startOracleReleaseReadApiService} from "../../src/server.js";
import {readOracleAttestationToken} from "../../src/oracle-source-host-binding.js";

let folder:string|undefined;
afterEach(()=>{if(folder)rmSync(folder,{recursive:true,force:true});folder=undefined;});
function setup(mode=0o600){
  folder=mkdtempSync(path.join(tmpdir(),"oracle-control-enrollment-"));
  const file=path.join(folder,"control-token");
  writeFileSync(file,"c".repeat(48)+"\n",{mode:0o600});
  chmodSync(file,mode);
  return {
    UPDATE_CONTROL_ORACLE_CONTROL_ENABLED:"1",
    UPDATE_CONTROL_ORACLE_CONTROL_URL:
      "wss://mcp-v3-update-control.workers.dev/_internal/oracle-release-control",
    UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE:file,
  };
}
describe("Oracle single-writer secure control enrollment",()=>{
  it("stays disabled by default; rejects incomplete or explicitly off configuration",()=>{
    expect(resolveOracleControlTransport({})).toBeUndefined();
    expect(()=>resolveOracleControlTransport({UPDATE_CONTROL_ORACLE_CONTROL_ENABLED:"1"}))
      .toThrow("ORACLE_CONTROL_CONFIG_INCOMPLETE");
    expect(()=>resolveOracleControlTransport({
      ...setup(),UPDATE_CONTROL_ORACLE_CONTROL_ENABLED:"0",
    })).toThrow("ORACLE_CONTROL_CONFIG_INCOMPLETE");
  });
  it("loads protected independent credential for the exact outbound WSS route",()=>{
    const config=resolveOracleControlTransport(setup(),"r".repeat(48));
    expect(config?.url.pathname).toBe("/_internal/oracle-release-control");
    expect(config?.credential).toBe("c".repeat(48));
  });
  it("rejects the read credential and any wrong or HTTP endpoint",()=>{
    const config=setup();
    expect(()=>resolveOracleControlTransport(config,"c".repeat(48)))
      .toThrow("ORACLE_CONTROL_MUST_NOT_REUSE_READ_CREDENTIAL");
    expect(()=>resolveOracleControlTransport({
      ...config,UPDATE_CONTROL_ORACLE_CONTROL_URL:
        "https://mcp-v3-update-control.workers.dev/_internal/oracle-release-control",
    })).toThrow("ORACLE_CONTROL_CONFIG_INVALID");
    expect(()=>resolveOracleControlTransport({
      ...config,UPDATE_CONTROL_ORACLE_CONTROL_URL:
        "wss://example.com/_internal/oracle-release-control",
    })).toThrow("ORACLE_CONTROL_CONFIG_INVALID");
  });
  it("rejects symlinks and unprotected files",()=>{
    if(process.platform==="win32")return;
    const config=setup(0o644);
    expect(()=>resolveOracleControlTransport(config)).toThrow("unavailable or invalid");
    chmodSync(config.UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE,0o600);
    const linked=path.join(folder!,"link");
    symlinkSync(config.UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE,linked);
    expect(()=>resolveOracleControlTransport({
      ...config,UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE:linked,
    })).toThrow("unavailable or invalid");
  });
  it("requires an independent protected credential for GitHub attestations",()=>{
    const config=setup();
    const file=path.join(folder!,"attestation-token");
    const token="a".repeat(48);
    writeFileSync(file,token+"\n",{mode:0o600});
    const env={...config,UPDATE_CONTROL_ORACLE_ATTESTATION_TOKEN_FILE:file};
    expect(readOracleAttestationToken(env)).toBe(token);
    expect(()=>readOracleAttestationToken({...env,
      UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_FILE:file})).toThrow("ORACLE_ATTESTATION_CREDENTIAL_REUSED");
    expect(()=>readOracleAttestationToken({...env,
      UPDATE_CONTROL_ORCHESTRATOR_TOKEN:token})).toThrow("ORACLE_ATTESTATION_CREDENTIAL_REUSED");
    writeFileSync(file,"c".repeat(48)+"\n");
    expect(()=>readOracleAttestationToken(env)).toThrow("ORACLE_ATTESTATION_CREDENTIAL_REUSED");
  });
  it("requires the host approval reader before opening the ledger for control",()=>{
    const config=setup();
    const ledger=path.join(folder!,"ledger.sqlite");
    const env={...config,ORCHESTRATOR_LEDGER_PATH:ledger,
      ORCHESTRATOR_RELEASE_ROOT:path.join(folder!,"releases"),
      UPDATE_CONTROL_ORCHESTRATOR_TOKEN:"r".repeat(48)};
    const enrollment={workspaceId:"mcp-access-stack",bindings:{},authorize:async()=>true};
    expect(()=>Reflect.apply(startFromEnvironment,null,[env,enrollment]))
      .toThrow("ORACLE_CONTROL_HOST_APPROVAL_REQUIRED");
    expect(()=>startFromEnvironment(env,{...enrollment,workspaceId:"mcp-access-stack",
      readApproval:async()=>undefined})).toThrow("ORACLE_CONTROL_REQUIRES_AUTHORIZED_CAPABILITIES");
    expect(()=>startFromEnvironment(env,{...enrollment,workspaceId:"mcp-access-stack",
      approvalDirectory:"/etc/mcp-access-stack/update-control/approvals"}))
      .toThrow("ORACLE_CONTROL_REQUIRES_AUTHORIZED_CAPABILITIES");
    expect(()=>startFromEnvironment(env,{...enrollment,workspaceId:"mcp-access-stack",
      approvalDirectory:"relative/approvals"})).toThrow("ORACLE_CONTROL_APPROVAL_DIRECTORY_INVALID");
    expect(()=>Reflect.apply(startFromEnvironment,null,[env,{...enrollment,
      approvalDirectory:"/etc/mcp-access-stack/update-control/approvals",readApproval:async()=>undefined}]))
      .toThrow("ORACLE_CONTROL_HOST_APPROVAL_REQUIRED");
    expect(existsSync(ledger)).toBe(false);
  });
  it("refuses an outbound socket without an approval source at the service entry point",()=>{
    const transport=resolveOracleControlTransport(setup());
    const ledgerPath=path.join(folder!,"ledger.sqlite");
    expect(()=>startOracleReleaseReadApiService({
      ledgerPath,releaseRoot:path.join(folder!,"releases"),host:"127.0.0.1",port:9381,
      bearerToken:"r".repeat(48),
    },undefined,transport)).toThrow("ORACLE_CONTROL_HOST_APPROVAL_REQUIRED");
    expect(existsSync(ledgerPath)).toBe(false);
  });
  it("rejects a host-supplied distribution proof before opening the ledger",()=>{
    const config=setup();
    const ledger=path.join(folder!,"ledger.sqlite");
    const env={...config,ORCHESTRATOR_LEDGER_PATH:ledger,
      ORCHESTRATOR_RELEASE_ROOT:path.join(folder!,"releases"),
      UPDATE_CONTROL_ORCHESTRATOR_TOKEN:"r".repeat(48)};
    expect(()=>Reflect.apply(startFromEnvironment,null,[env,{
      workspaceId:"mcp-access-stack",authorize:async()=>true,
      approvalDirectory:"/etc/mcp-access-stack/update-control/approvals",
      bindings:{publicDistribution:{port:{inspectDistribution:async()=>({integrityVerified:true})}}},
    }])).toThrow("ORACLE_CONTROL_ATTESTED_DISTRIBUTION_REQUIRED");
    expect(existsSync(ledger)).toBe(false);
  });
  it("requires the root approval source when enrolling public distribution",()=>{
    const config=setup();
    const ledger=path.join(folder!,"ledger.sqlite");
    const env={...config,ORCHESTRATOR_LEDGER_PATH:ledger,
      ORCHESTRATOR_RELEASE_ROOT:path.join(folder!,"releases"),
      UPDATE_CONTROL_ORCHESTRATOR_TOKEN:"r".repeat(48)};
    const bindings={attestedPublicDistribution:true} as const;
    const host={workspaceId:"mcp-access-stack",authorize:async()=>true,bindings} as const;
    expect(()=>startFromEnvironment(env,{...host,readApproval:async()=>undefined}))
      .toThrow("ORACLE_CONTROL_DISTRIBUTION_ROOT_APPROVAL_REQUIRED");
    expect(()=>startFromEnvironment(env,{...host,approvalDirectory:"/etc/mcp-access-stack/update-control/approvals"}))
      .toThrow("ORACLE_CONTROL_DISTRIBUTION_WORKFLOW_REQUIRED");
    expect(existsSync(ledger)).toBe(false);
  });
  it("cannot start any mutating Oracle channel without complete typed capability registry",()=>{
    const config=setup();
    expect(()=>startFromEnvironment({
      ...config,
      ORCHESTRATOR_LEDGER_PATH:path.join(folder!,"ledger.sqlite"),
      ORCHESTRATOR_RELEASE_ROOT:path.join(folder!,"releases"),
      UPDATE_CONTROL_ORCHESTRATOR_TOKEN:"r".repeat(48),
    })).toThrow("ORACLE_CONTROL_REQUIRES_AUTHORIZED_CAPABILITIES");
  });
});
