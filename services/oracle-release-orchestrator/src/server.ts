import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ReleaseOrchestratorError } from "./errors.js";
import { ReleaseOrchestrator } from "./engine/release-orchestrator.js";
import { createOraclePlanningHost } from "./oracle-edge-planning.js";
import { createOracleReleaseReadApi } from "./read-api.js";
import { captureRuntimeReadback } from "./runtime-readback.js";
import { createOracleReadApiServer } from "./node-read-server.js";
import { SqliteReleaseLedger } from "./storage/sqlite-release-ledger.js";
import { createTrustedOracleReleaseHost, type TrustedOracleReleaseHostOptions } from "./release-trusted-host.js";
import { OracleReleaseControlConnector,validateOracleControlSocketConfig,validateOracleControlUrl, type OracleControlSocketConfig } from "./oracle-control-connector.js";
import {readCredentialFromEnvironment} from "./oracle-channel-connector.js";
import { composeOracleHostReleaseCapabilities, type OracleHostReleaseBindings } from "./oracle-source-host-binding.js";
import {bindOracleControlScope,createOracleHostApprovalGate,type OracleHostApprovalReader}
  from "./oracle-host-approval.js";
import {createOracleApprovalFileReader} from "./oracle-host-approval-source.js";

export interface OracleReadApiServiceConfig {
  readonly ledgerPath: string;
  readonly releaseRoot: string;
  readonly bearerToken: string;
  readonly host: string;
  readonly port: number;
  readonly existingSchema?: 5;
}

interface PlanningProfile {
  readonly directory:string;
  readonly bindingId:string;
  readonly url:URL;
  readonly tokenFile:string|undefined;
  readonly credentialDirectory:string|undefined;
}

export function startOracleReleaseReadApiService(
  config: OracleReadApiServiceConfig,
  trustedExecution?: TrustedOracleReleaseHostOptions,
  controlTransport?: OracleControlSocketConfig,
  readControlApproval?: OracleHostApprovalReader,
  planning?: PlanningProfile,
): {
  close():Promise<void>;
  trustedControl:ReturnType<typeof createTrustedOracleReleaseHost>|null;
} {
  if (planning) {
    if(config.existingSchema!==5)throw Error("EDGE_PLAN_REQUIRES_PINNED_LEDGER");
    validateOracleControlUrl(planning.url);
  }
  if(config.existingSchema!==undefined && (trustedExecution||controlTransport||readControlApproval))
    throw Error("V5_CONTROL_MUST_BE_OFF");
  if(controlTransport && typeof readControlApproval!=="function")
    throw new Error("ORACLE_CONTROL_HOST_APPROVAL_REQUIRED");
  if(controlTransport && (!trustedExecution || !trustedExecution.capabilities.ready))
    throw new Error("ORACLE_CONTROL_REQUIRES_AUTHORIZED_CAPABILITIES");
  validateConfig(config);
  let authority=planning ? createOraclePlanningHost({
    directory:planning.directory,bindingId:planning.bindingId,issuer:"https://"+planning.url.hostname,
  }) : undefined;
  mkdirSync(config.releaseRoot, { recursive: true });
  const ledger = SqliteReleaseLedger.open({
    databasePath: config.ledgerPath,
    releaseRoot: config.releaseRoot,
    preserveInstalledV5:true,
    ...(config.existingSchema===undefined?{}:{existingSchema:config.existingSchema}),
  });
  let orchestrator:ReleaseOrchestrator;
  let planningTransport:OracleControlSocketConfig|undefined;
  try {
    if(ledger.isPinnedV5&&(trustedExecution||controlTransport||readControlApproval))
      throw Error("V5_CONTROL_MUST_BE_OFF");
    // Never infer ownership of a plan predating the authenticated subject binding.
    if(authority && ledger.get(
      "SELECT 1 FROM release_runs r LEFT JOIN run_events e ON e.run_id=r.run_id AND e.seq=1 "+
      "WHERE r.blueprint_id='edge-code-only' "+
      "AND CASE WHEN json_valid(e.payload_json) THEN "+
      "coalesce(length(json_extract(e.payload_json,'$.subjectBinding')),0)<>64 OR "+
      "coalesce(json_extract(e.payload_json,'$.approval.purpose'),'')<>'edge-plan' ELSE 1 END LIMIT 1"))
      authority=undefined;
    // A withdrawn enrollment may already have lost its transport credential.
    // Standby must not depend on or open that credential.
    if(planning && authority)planningTransport=readControlSocket({
      UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE:planning.tokenFile,
      CREDENTIALS_DIRECTORY:planning.credentialDirectory,
    },planning.url.href,config.bearerToken);
    orchestrator=new ReleaseOrchestrator(ledger,undefined,authority?.host);
  } catch(error) {
    ledger.close();
    throw error;
  }
  try {
    if(config.existingSchema===5 && !planning){
      try { orchestrator.applyWorkerDecision(); }
      catch(error){
        // A conflicting or withdrawn decision cannot stop ordinary read service.
        if(!(error instanceof ReleaseOrchestratorError))throw error;
        process.stderr.write("update-control: worker reservation refused ("+error.code+")\n");
      }
    }
    orchestrator.recoverInterruptedOperations("system:oracle-startup");
    // Share this EXACT Oracle ledger instance; do not instantiate a second writer.
    const trustedControl = trustedExecution ? createTrustedOracleReleaseHost(orchestrator,
      controlTransport && readControlApproval ? {...trustedExecution,
        authorize:createOracleHostApprovalGate(readControlApproval,trustedExecution.authorize),
      } : trustedExecution) : null;
    // An opt-in outbound control connection stays inside this SAME ledger process.
    // No credential is read from the GET-only read API environment.
    const controlAbort=new AbortController();
    const planner=authority;
    const connection=planningTransport && planner
      ? new OracleReleaseControlConnector(planningTransport,{plan:command=>planner.handle(orchestrator,command)})
      : controlTransport && trustedControl && readControlApproval
      ? new OracleReleaseControlConnector(controlTransport,
        bindOracleControlScope(trustedControl,readControlApproval)) : null;
    const runtimeReadback = config.existingSchema === 5 && ledger.isPinnedV5 &&
      config.ledgerPath === "/var/lib/mcp-access-stack-update-control/orchestrator.sqlite" &&
      config.releaseRoot === "/var/lib/mcp-access-stack-update-control/artifacts" &&
      config.host === "127.0.0.1" && config.port === 9381 &&
      !planning && !connection && !trustedControl && !controlTransport && !readControlApproval
      ? captureRuntimeReadback(fileURLToPath(import.meta.url), process.env.INVOCATION_ID, ledger)
      : undefined;
    const handler = createOracleReleaseReadApi({
      orchestrator,
      bearerToken: config.bearerToken,
      ...(runtimeReadback ? { runtimeReadback } : {}),
    });
    const server = createOracleReadApiServer({ handler, host: config.host });
    server.listen(config.port, config.host);
    const controlTask=connection?.run(controlAbort.signal).catch(()=>undefined);
    return {
      trustedControl,
      close: async () => {
        controlAbort.abort();
        await controlTask?.catch(()=>undefined);
        await new Promise<void>((resolveClose,rejectClose)=>{
          server.close(error=>{
            orchestrator.close();
            if(error)rejectClose(error);else resolveClose();
          });
        });
      },
    };
  } catch (error) {
    orchestrator.close();
    throw error;
  }
}

function validateConfig(config: OracleReadApiServiceConfig): void {
  if (!isAbsolute(config.ledgerPath) || !isAbsolute(config.releaseRoot)) {
    throw new Error("ORCHESTRATOR_LEDGER_PATH and ORCHESTRATOR_RELEASE_ROOT must be absolute paths.");
  }
  if (config.host !== "127.0.0.1" && config.host !== "::1") {
    throw new Error("ORCHESTRATOR_READ_API_HOST must be 127.0.0.1 or ::1.");
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
    throw new Error("ORCHESTRATOR_READ_API_PORT must be between 1 and 65535.");
  }
  if (config.bearerToken.length < 32 || config.bearerToken.length > 2048 ||
      /[\r\n\0]/u.test(config.bearerToken)) {
    throw new Error("UPDATE_CONTROL_ORCHESTRATOR_TOKEN must be 32 to 2048 safe characters.");
  }
}

function requireEnv(name: string, environment: NodeJS.ProcessEnv = process.env): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

export function resolveOrchestratorReadApiToken(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const credentialFile = environment.UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE?.trim();
  const environmentToken = environment.UPDATE_CONTROL_ORCHESTRATOR_TOKEN?.trim();
  if (credentialFile && environmentToken) {
    throw new Error("Configure exactly one Oracle read API token source.");
  }
  if (!credentialFile) return requireEnv("UPDATE_CONTROL_ORCHESTRATOR_TOKEN", environment);
  if (!isAbsolute(credentialFile)) {
    throw new Error("UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE must be an absolute path.");
  }

  const credential = lstatSync(credentialFile);
  if (!credential.isFile()) {
    throw new Error("UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE must reference a regular file.");
  }
  if (process.platform !== "win32") {
    const permissions = credential.mode & 0o777;
    const strictFilePermissions = (permissions & 0o077) === 0;
    const systemdLoadCredentialPermissions =
      permissions === 0o440 &&
      isSystemdCredentialFile(credentialFile, environment);
    if (!strictFilePermissions && !systemdLoadCredentialPermissions) {
      throw new Error("UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE permissions are too broad.");
    }
  }

  const raw = readFileSync(credentialFile, "utf8");
  const token = raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (!token) throw new Error("UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE is empty.");
  return token;
}

function isSystemdCredentialFile(
  credentialFile: string,
  environment: NodeJS.ProcessEnv,
): boolean {
  const credentialDirectory = environment.CREDENTIALS_DIRECTORY?.trim();
  if (!credentialDirectory || !isAbsolute(credentialDirectory)) return false;
  try {
    return dirname(realpathSync(credentialFile)) === realpathSync(credentialDirectory);
  } catch {
    return false;
  }
}

function readPort(value: string): number {
  if (!/^\d{1,5}$/u.test(value)) throw new Error("ORCHESTRATOR_READ_API_PORT is invalid.");
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("ORCHESTRATOR_READ_API_PORT is invalid.");
  }
  return port;
}

/**
 * Oracle read API stays read-only. The only control channel is the dedicated
 * outbound socket, opt-in and sharing this exact SQLite writer. A missing
 * typed capability registry is an explicit startup NO-GO.
 */
export function resolveOracleControlTransport(
  environment: NodeJS.ProcessEnv = process.env,
  readBearer?: string,
): OracleControlSocketConfig | undefined {
  const enabled=environment.UPDATE_CONTROL_ORACLE_CONTROL_ENABLED;
  const endpoint=environment.UPDATE_CONTROL_ORACLE_CONTROL_URL;
  const tokenFile=environment.UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE;
  if(enabled===undefined && endpoint===undefined && tokenFile===undefined)return undefined;
  if(enabled!=="1" || !endpoint?.trim() || !tokenFile?.trim()) {
    throw new Error("ORACLE_CONTROL_CONFIG_INCOMPLETE");
  }
  return readControlSocket(environment,endpoint,readBearer);
}

function readControlSocket(environment:NodeJS.ProcessEnv,endpoint:string,readBearer?:string):OracleControlSocketConfig {
  const token=readCredentialFromEnvironment(environment,
    "UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE");
  if(token===readBearer)throw new Error("ORACLE_CONTROL_MUST_NOT_REUSE_READ_CREDENTIAL");
  try {
    const config={url:new URL(endpoint),credential:token};
    validateOracleControlSocketConfig(config);
    return config;
  } catch {
    throw new Error("ORACLE_CONTROL_CONFIG_INVALID");
  }
}

/** Passed only by a trusted in-process host, never from an HTTP request or env. */
export type OracleHostControlEnrollment = {
  readonly workspaceId: "mcp-access-stack";
  readonly bindings: OracleHostReleaseBindings;
  readonly authorize: TrustedOracleReleaseHostOptions["authorize"];
} & (
  | { readonly readApproval: OracleHostApprovalReader; readonly approvalDirectory?: never }
  | { readonly approvalDirectory: string; readonly readApproval?: never }
);

function composeTrustedExecution(
  environment: NodeJS.ProcessEnv,
  enrollment: OracleHostControlEnrollment,
): {options:TrustedOracleReleaseHostOptions;readApproval:OracleHostApprovalReader} {
  if (enrollment.workspaceId !== "mcp-access-stack" || typeof enrollment.authorize !== "function") {
    throw new Error("ORACLE_CONTROL_HOST_POLICY_REQUIRED");
  }
  if ((typeof enrollment.readApproval==="function") === (typeof enrollment.approvalDirectory==="string")) {
    throw new Error("ORACLE_CONTROL_HOST_APPROVAL_REQUIRED");
  }
  if (enrollment.bindings.attestedPublicDistribution && enrollment.approvalDirectory===undefined) {
    throw new Error("ORACLE_CONTROL_DISTRIBUTION_ROOT_APPROVAL_REQUIRED");
  }
  const readApproval = enrollment.approvalDirectory === undefined
    ? enrollment.readApproval
    : createOracleApprovalFileReader(enrollment.approvalDirectory);
  return {
    options:{
      workspaceId:enrollment.workspaceId,
      capabilities:composeOracleHostReleaseCapabilities(environment,enrollment.bindings),
      authorize:enrollment.authorize,
    },
    readApproval,
  };
}

export function startFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  trustedHost?: TrustedOracleReleaseHostOptions | OracleHostControlEnrollment,
): ReturnType<typeof startOracleReleaseReadApiService> {
  const schema=environment.ORCHESTRATOR_EXISTING_SCHEMA;
  if(schema!==undefined && schema!=="5")throw Error("ORACLE_LEDGER_PROFILE_INVALID");
  const flag=environment.UPDATE_CONTROL_ORACLE_PLAN_ENABLED;
  const directory=environment.UPDATE_CONTROL_ORACLE_PLAN_DIRECTORY;
  const bindingId=environment.UPDATE_CONTROL_ORACLE_PLAN_BINDING_ID;
  const planning=flag==="1";
  if(!planning && ((flag!==undefined && flag!=="0") || directory!==undefined || bindingId!==undefined))
    throw Error("ORACLE_PLANNING_CONFIG_INVALID");
  if(planning && (schema!=="5" || !directory || !bindingId || !environment.UPDATE_CONTROL_ORACLE_CONTROL_URL))
    throw Error("EDGE_PLAN_REQUIRES_PINNED_LEDGER");
  if(schema==="5" && (trustedHost || environment.UPDATE_CONTROL_ORACLE_CONTROL_ENABLED!==undefined))
    throw Error("V5_CONTROL_MUST_BE_OFF");
  const ledgerPath = resolve(requireEnv("ORCHESTRATOR_LEDGER_PATH", environment));
  const releaseRoot = resolve(requireEnv("ORCHESTRATOR_RELEASE_ROOT", environment));
  const host = environment.ORCHESTRATOR_READ_API_HOST?.trim() || "127.0.0.1";
  const port = readPort(environment.ORCHESTRATOR_READ_API_PORT?.trim() || "9381");
  const bearerToken=resolveOrchestratorReadApiToken(environment);
  const profile=planning ? {
    directory:directory!,bindingId:bindingId!,
    url:new URL(environment.UPDATE_CONTROL_ORACLE_CONTROL_URL!),
    tokenFile:environment.UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE,
    credentialDirectory:environment.CREDENTIALS_DIRECTORY,
  } : undefined;
  const control=profile?undefined:resolveOracleControlTransport(environment,bearerToken);
  if (control && trustedHost && !("bindings" in trustedHost)) {
    throw new Error("ORACLE_CONTROL_HOST_APPROVAL_REQUIRED");
  }
  const enrollment=control && trustedHost && "bindings" in trustedHost
    ? composeTrustedExecution(environment,trustedHost) : undefined;
  const trustedExecution=trustedHost && "bindings" in trustedHost
    ? enrollment?.options : trustedHost;
  if(control && (!trustedExecution || !trustedExecution.capabilities.ready)) {
    throw new Error("ORACLE_CONTROL_REQUIRES_AUTHORIZED_CAPABILITIES");
  }
  return startOracleReleaseReadApiService({
    ledgerPath,
    releaseRoot,
    bearerToken,
    host,
    port,
    // The installed read unit has no schema switch. Never create or migrate its database.
    ...(schema==="5" || ledgerPath==="/var/lib/mcp-access-stack-update-control/orchestrator.sqlite"
      ? {existingSchema:5 as const}:{}),
  },trustedExecution,control,enrollment?.readApproval,profile);
}

async function main(): Promise<void> {
  const service = startFromEnvironment();
  const shutdown = () => {
    void service.close().then(
      () => { process.exitCode = 0; },
      () => { process.exitCode = 1; },
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function isDirectExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) return false;
  try {
    return realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void main().catch(() => {
    process.stderr.write("oracle-release-orchestrator: startup failed\n");
    process.exitCode = 1;
  });
}
