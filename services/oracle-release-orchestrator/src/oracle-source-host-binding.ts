import {resolve} from "node:path";
import {readCredentialFromEnvironment} from "./oracle-channel-connector.js";
import {composeReleaseCapabilities, type ReleaseCapabilityComposition, type ReleaseCapabilityRegistry} from "./release-capability-registry.js";
import type {ReleaseRunSnapshot} from "./types.js";
import {OracleRemoteSourceReadPort} from "./oracle-remote-source-read-port.js";
import {resolveOracleRemoteWorkflowPort} from "./oracle-workflow-host-binding.js";
import {assertOracleAttestationVerifierReady,createAttestedGitHubDistributionInspector}
  from "./github-release-provenance-policy.js";
import {ORACLE_PUBLIC_RELEASE_REPOSITORY,assertGitHubAttestationReadToken}
  from "./github-release-artifact-staging.js";

const ATTESTATION_TOKEN="UPDATE_CONTROL_ORACLE_ATTESTATION_TOKEN_FILE";
const SEPARATE_CREDENTIALS=[
  "UPDATE_CONTROL_ORACLE_SOURCE_HMAC_FILE","UPDATE_CONTROL_ORACLE_WORKFLOW_HMAC_FILE",
  "UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE","UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN_FILE",
  "UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE",
] as const;

export function readOracleAttestationToken(environment:Readonly<Record<string,string|undefined>>):string {
  const token=readCredentialFromEnvironment(environment,ATTESTATION_TOKEN);
  assertGitHubAttestationReadToken(token);
  if(environment.UPDATE_CONTROL_ORCHESTRATOR_TOKEN?.trim()===token ||
    SEPARATE_CREDENTIALS.some(name=>environment[name]?.trim() &&
      (resolve(environment[name]!)===resolve(environment[ATTESTATION_TOKEN]!) ||
        readCredentialFromEnvironment(environment,name)===token)))
    throw new Error("ORACLE_ATTESTATION_CREDENTIAL_REUSED");
  return token;
}

/** Opt-in host-owned read capability. Never part of the Oracle GET-only API.
 * The release registry must still be fully populated and authorized before
 * any Oracle release run can be advanced. */
export function resolveOracleRemoteSourceReadPort(
  environment:Readonly<Record<string,string|undefined>>,
):OracleRemoteSourceReadPort|undefined {
  const enabled=environment.UPDATE_CONTROL_ORACLE_SOURCE_ENABLED;
  const url=environment.UPDATE_CONTROL_ORACLE_SOURCE_URL;
  const file=environment.UPDATE_CONTROL_ORACLE_SOURCE_HMAC_FILE;
  if(enabled===undefined && url===undefined && file===undefined)return undefined;
  if(enabled!=="1" || !url?.trim() || !file?.trim())
    throw new Error("ORACLE_SOURCE_HOST_CONFIG_INCOMPLETE");
  // Source-read HMAC must never share a credential file with Oracle control
  // or its GET-only bearer, even when the two scopes are configured together.
  if(["UPDATE_CONTROL_ORACLE_CONTROL_TOKEN_FILE",
    "UPDATE_CONTROL_ORCHESTRATOR_TOKEN_FILE"].some(name=>
    environment[name]?.trim() && resolve(environment[name]!)===resolve(file))) {
    throw new Error("ORACLE_SOURCE_HOST_CREDENTIAL_REUSED");
  }
  const readKey=()=>{
    const value=readCredentialFromEnvironment(environment,
      "UPDATE_CONTROL_ORACLE_SOURCE_HMAC_FILE");
    if(!/^[0-9a-f]{64}$/u.test(value))throw new Error("ORACLE_SOURCE_HOST_HMAC_INVALID");
    return value;
  };
  readKey(); // Reject invalid enrollment immediately; revalidate on every request.
  return new OracleRemoteSourceReadPort({endpoint:url,key:async()=>readKey()});
}

/** Host-owned composition: source reads use the authenticated reverse bridge,
 * while every other step must be supplied as an independently authorized typed
 * port. No arbitrary `other` capabilities or implicit allow policy are accepted.
 * Incomplete composition remains NO-GO for the single Oracle writer. */
export interface OracleHostReleaseBindings
  extends Omit<ReleaseCapabilityComposition,"sourceControl"|"other"|"publicDistribution"> {
  /** Explicit in-process opt-in. The host supplies the protected read token. */
  readonly attestedPublicDistribution?: true;
  readonly authorizeRead?: (run:ReleaseRunSnapshot)=>Promise<boolean>;
  readonly authorizeWorkflow?: (run:ReleaseRunSnapshot)=>Promise<boolean>;
}
export function composeOracleHostReleaseCapabilities(
  environment:Readonly<Record<string,string|undefined>>,
  bindings:OracleHostReleaseBindings,
):ReleaseCapabilityRegistry {
  if("publicDistribution" in bindings)
    throw new Error("ORACLE_CONTROL_ATTESTED_DISTRIBUTION_REQUIRED");
  const source=resolveOracleRemoteSourceReadPort(environment);
  if(source && typeof bindings.authorizeRead!=="function") {
    throw new Error("ORACLE_SOURCE_HOST_AUTH_REQUIRED");
  }
  const workflow=resolveOracleRemoteWorkflowPort(environment);
  if(workflow && typeof bindings.authorizeWorkflow!=="function") {
    throw new Error("ORACLE_WORKFLOW_HOST_AUTH_REQUIRED");
  }
  if(workflow && bindings.tagBootstrap) {
    throw new Error("ORACLE_WORKFLOW_HOST_DUPLICATE_BOOTSTRAP");
  }
  const distribution=bindings.attestedPublicDistribution;
  let publicDistribution:ReleaseCapabilityComposition["publicDistribution"];
  if(distribution) {
    if(!workflow || workflow.owner+"/"+workflow.repository!==ORACLE_PUBLIC_RELEASE_REPOSITORY)
      throw new Error("ORACLE_CONTROL_DISTRIBUTION_WORKFLOW_REQUIRED");
    if(distribution!==true)throw new Error("ORACLE_CONTROL_ATTESTED_DISTRIBUTION_REQUIRED");
    const getReadToken=()=>readOracleAttestationToken(environment);
    getReadToken();
    assertOracleAttestationVerifierReady();
    const authorizeWorkflow=bindings.authorizeWorkflow!;
    publicDistribution={workspaceId:workflow.workspaceId,owner:workflow.owner,
      repository:workflow.repository,authorized:(_action,run)=>authorizeWorkflow(run),
      port:{workflowOperation:request=>workflow.workflowOperation(request),
        inspectDistribution:createAttestedGitHubDistributionInspector({
          inspect:input=>workflow.inspectPublicDistribution(input),getReadToken,
        })}};
  }
  return composeReleaseCapabilities({
    ...(source ? {sourceControl:{port:source,authorizeRead:bindings.authorizeRead!}} : {}),
    ...(bindings.cleanup ? {cleanup:bindings.cleanup} : {}),
    ...(workflow ? {tagBootstrap:{workspaceId:workflow.workspaceId,
      owner:workflow.owner,repository:workflow.repository,port:workflow,
      authorized:bindings.authorizeWorkflow!}} :
      bindings.tagBootstrap ? {tagBootstrap:bindings.tagBootstrap} : {}),
    ...(bindings.verifications ? {verifications:bindings.verifications} : {}),
    ...(bindings.effects ? {effects:bindings.effects} : {}),
    ...(publicDistribution ? {publicDistribution} : {}),
  });
}
