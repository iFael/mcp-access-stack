// Pure protected deployment composition. This module intentionally has no CLI,
// no environment/network reader, and no generic variable or secret upload mechanism.
// It must be called only by a reviewed protected CAS workflow with an actual
// independent authenticated witness adapter. A caller-supplied JSON file is NOT that adapter.
import {createHash} from "node:crypto";
const REC="MCP_VM2_NATIVE_RECOVERY_ENABLED",PLACEMENT="MCP_VM2_NATIVE_RECOVERY_PLACEMENT_POLICY";
const NATIVE="MCP_BROWSER_ONLY_SITE_APPROVAL_POLICY",BOOT="MCP_VM2_HOST_LAUNCH_POLICY";
const ISSUER="03d80030c70857d1bf8645448ebbe316e066010982b2ab1f2aa23555bc129e28";
const sha=x=>createHash("sha256").update(x).digest("hex"),eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const record=x=>x!==null&&typeof x==="object"&&!Array.isArray(x),exact=(x,k)=>record(x)&&eq(Object.keys(x).sort(),[...k].sort());
const dig=x=>typeof x==="string"&&/^[a-f0-9]{64}$/u.test(x)&&x!=="0".repeat(64);
const commit=x=>typeof x==="string"&&/^[a-f0-9]{40}$/u.test(x);
const id=x=>typeof x==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/u.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const deny=()=>{throw Error("VM2_RECOVERY_METADATA_UNVERIFIED");};
const need=x=>{if(!x)deny();};
const stableBinding=b=>Object.fromEntries(Object.entries(b).filter(([k])=>!["sourceCommit","archiveSha256","unitSha256"].includes(k)));
function canonical(raw,max){need(typeof raw==="string"&&raw.length>0&&raw.length<=max);try{const x=JSON.parse(raw);need(JSON.stringify(x)===raw);return x;}catch{deny();}}
const normalized=x=>Array.isArray(x)?x.map(normalized):record(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,normalized(x[k])])):x;
const same=(a,b)=>eq(normalized(a),normalized(b));
function map(value){
  const a=Array.isArray(value)?value.map(({name,...rest})=>[name,rest]):record(value)?Object.entries(value):null;
  need(a&&a.every(([k,v])=>typeof k==="string"&&record(v)&&typeof v.type==="string"&&(!Object.hasOwn(v,"name")||v.name===k))&&new Set(a.map(([k])=>k)).size===a.length);
  return Object.fromEntries(a.map(([k,{name:_ignored,...v}])=>[k,v]));
}
export function recoveryGuardedConfig(preserveConfig,mode){
  need(["observe","placement"].includes(mode)&&record(preserveConfig)&&record(preserveConfig.vars)&&
    !Object.hasOwn(preserveConfig.vars,REC)&&!Object.hasOwn(preserveConfig.vars,PLACEMENT)&&
    Array.isArray(preserveConfig.secrets?.required)&&preserveConfig.secrets.required.includes(NATIVE)&&preserveConfig.secrets.required.includes(BOOT)&&
    !preserveConfig.secrets.required.includes(PLACEMENT)&&!preserveConfig.secrets.required.includes(REC)&&
    preserveConfig.name==="mcp-access-stack"&&preserveConfig.workers_dev===true&&preserveConfig.route===undefined&&preserveConfig.routes===undefined&&
    (preserveConfig.preview_urls===undefined||preserveConfig.preview_urls===false)&&Array.isArray(preserveConfig.services)&&preserveConfig.services.length===1&&
    same(preserveConfig.services[0],{binding:"MCP_VM2_LAUNCH_SIGNER",service:"mcp-vm2-launch-signer"}));
  return {...preserveConfig,vars:{...preserveConfig.vars,[REC]:"true"},secrets:{...preserveConfig.secrets,
    required:[...preserveConfig.secrets.required,...(mode==="placement"?[PLACEMENT]:[])]}};
}
/** Call with existing official observeVm2LaunchBindingDelta as preserve comparator,
 * including its complete native/launch/namespace/automation baseline. */
function recoveryState(a){
  if(!Object.hasOwn(a,REC)&&!Object.hasOwn(a,PLACEMENT))return "dark";
  if(!same(a[REC],{type:"plain_text",text:"true"}))return "invalid";
  return !Object.hasOwn(a,PLACEMENT)?"observe":same(a[PLACEMENT],{type:"secret_text"})?"placement":"invalid";
}
export function recoveryPreserveBindingState(value){
  try{
    const state=recoveryState(map(value));
    return state==="observe"||state==="placement"?state:"unverified";
  }catch{return "unverified";}
}
export function recoveryBindingDelta(before,after,mode,comparePreserve,automation=null){
  try{
    const a=map(before),b=map(after),sa=recoveryState(a),sb=recoveryState(b);
    if(!["observe","placement","terminal","preserve"].includes(mode)||typeof comparePreserve!=="function"||sa==="invalid"||sb==="invalid")return "unverified";
    delete a[REC];delete a[PLACEMENT];delete b[REC];delete b[PLACEMENT];
    if(comparePreserve(a,b,"preserve",false,automation)!=="unchanged"){
      // First protected recovery observation may also bootstrap the existing six
      // automation bindings. The preserve comparator authenticates the exact
      // absent source, exact configured target, and every remaining descriptor.
      // Never repair a partial/mismatched policy or add it during later lanes.
      if(mode!=="observe"||sa!=="dark"||sb!=="observe"||automation===null||
        comparePreserve(a,a,"preserve",false,null)!=="unchanged"||
        comparePreserve(b,b,"preserve",false,automation)!=="unchanged")return "different";
      const withoutAutomation={...b};
      for(const name of Object.keys(automation))delete withoutAutomation[name];
      if(comparePreserve(a,withoutAutomation,"preserve",false,null)!=="unchanged")return "different";
    }
    if(sa===sb&&(mode==="observe"&&["dark","observe"].includes(sa)||mode==="terminal"&&["observe","placement"].includes(sa)||
      mode==="preserve"&&["observe","placement"].includes(sa)||
      mode==="placement"&&["observe","placement"].includes(sa)))return "unchanged";
    return (mode==="observe"&&sa==="dark"&&sb==="observe"||mode==="placement"&&sa==="observe"&&sb==="placement")?"added":"different";
  }catch{return "unverified";}
}
export function recoverySourceBindingState(value,mode,comparePreserve,automation=null){
  try{
    const a=map(value),state=recoveryState(a);
    if(mode==="observe"&&state==="dark"&&automation!==null&&
      comparePreserve(a,a,"preserve",false,null)==="unchanged")return "ready";
    return ((mode==="observe"&&state==="dark"||["placement","terminal"].includes(mode)&&["observe","placement"].includes(state)||
      mode==="preserve"&&["observe","placement"].includes(state))&&
      recoveryBindingDelta(a,a,mode,comparePreserve,automation)==="unchanged")?"ready":"unverified";
  }catch{return "unverified";}
}
/** Placement replacing placement has identical provider descriptors. The
 * protected artifact, plan, OIDC receipt and host witness verify its values. */
export function expectedVm2BindingDelta(lane,rotation,recoverySourceState){
  return rotation||["preserve","recovery-preserve"].includes(lane)||
    lane==="recovery-placement"&&recoverySourceState==="placement"?"unchanged":"added";
}
export function exactRecoveryBindingDelta(before,after,mode,comparePreserve,automation=null){
  return recoveryBindingDelta(before,after,mode,comparePreserve,automation)==="added";
}
function validArtifact(a,b){
 return exact(a,["repositoryId","sourceCommit","archiveLength","archiveSha256","manifestSha256","bundleSha256","runId","runAttempt","artifactId"])&&
   a.repositoryId==="1379020190"&&a.sourceCommit===b.sourceCommit&&a.archiveSha256===b.archiveSha256&&positive(a.archiveLength)&&a.archiveLength<=128*1024*1024&&
   dig(a.manifestSha256)&&dig(a.bundleSha256)&&typeof a.runId==="string"&&/^[1-9][0-9]{0,19}$/u.test(a.runId)&&typeof a.artifactId==="string"&&/^[1-9][0-9]{0,19}$/u.test(a.artifactId)&&a.runAttempt===1;
}
function exactPlan(p){
 need(exact(p,["version","operationId","activeDeploymentId","activeVersionId","expectedMainSha","catalogContractRevision","terminalSha256",
   "approvedMigrationSha256","issuerSpkiSha256","targetBinding"])&&p.version===1&&id(p.operationId)&&id(p.activeDeploymentId)&&id(p.activeVersionId)&&
   commit(p.expectedMainSha)&&dig(p.catalogContractRevision)&&dig(p.terminalSha256)&&dig(p.approvedMigrationSha256)&&p.issuerSpkiSha256===ISSUER&&record(p.targetBinding));
 return p;
}
// The protected OIDC placement reader proves these are the active policies:
// it binds the failed v3 intent to the active boot policy and checks the
// active placement artifact against the native policy before returning consent.
function authenticatedSuccessorBaseline(w,shared){
  const prior=shared.readVm2NativeLaunchIntent(w?.priorIntent),consent=w?.consent;
  const redirectUri=consent?.facts?.redirectUri;
  need(prior?.version===3&&positive(consent?.observedAtMs)&&typeof redirectUri==="string"&&URL.canParse(redirectUri));
  const redirect=new URL(redirectUri);
  // Match the pinned callback shape already enforced by the active consent reader.
  need(redirectUri.length<=512&&redirect.href===redirectUri&&redirect.origin==="https://chatgpt.com"&&
    !redirect.username&&!redirect.password&&!redirect.search&&!redirect.hash&&/^\/connector\/oauth\/[A-Za-z0-9._~-]+$/u.test(redirect.pathname));
  const binding=prior.binding;
  const boot=shared.readVm2LaunchBootAuthority({version:2,enabled:true,policyRevision:prior.policyRevision,
    binding,notBeforeMs:consent.observedAtMs});
  need(boot);
  const native={version:2,scope:binding.browserProfile,revision:prior.policyRevision,clientId:binding.mcpClientId,
    redirectUri:consent.facts.redirectUri,profileId:binding.profileId,sourceCommit:binding.sourceCommit,
    archiveSha256:binding.archiveSha256,catalogContractRevision:w.catalogContractRevision};
  return Object.freeze({[NATIVE]:JSON.stringify(native),[BOOT]:JSON.stringify(boot)});
}

/** Authenticated witness must independently verify the deployed Edge CAS, exact
 * signed predecessor/terminal, signed official GitHub artifact attestation,
 * root-owned immutable placement witness (broker independently rechecks actual OFF/current/mask,
 * installer grant and settled record) and current owner consent. Return no credential values.
 * No file-based or generic JSON witness reader is supplied. */
export async function composeRecoveryPlacementMetadata(p,protectedEnv,{
  readAuthenticatedWitness,shared,clock=Date.now,planSourceCommit=protectedEnv.GITHUB_SHA,sourceRecoveryState="observe",
}={}){
  exactPlan(p);need(typeof readAuthenticatedWitness==="function"&&shared&&typeof shared.readVm2NativeLaunchIntent==="function"&&
    ["observe","placement"].includes(sourceRecoveryState));
  const target=shared.readVm2LaunchBootBinding(p.targetBinding);
  need(target&&same(target,p.targetBinding)&&p.expectedMainSha===planSourceCommit);
  const request=Object.freeze({activeDeploymentId:p.activeDeploymentId,activeVersionId:p.activeVersionId,
    expectedMainSha:p.expectedMainSha,catalogContractRevision:p.catalogContractRevision,terminalSha256:p.terminalSha256,
    approvedMigrationSha256:p.approvedMigrationSha256,issuerSpkiSha256:p.issuerSpkiSha256,targetBinding:target});
  // On a placement successor the previous workflow changed the Worker values,
  // not their GitHub mirrors. Use the current OIDC proof, never those stale copies.
  const successor=sourceRecoveryState==="placement";
  const authenticated=successor?await readAuthenticatedWitness(request):null;
  const baseline=successor?authenticatedSuccessorBaseline(authenticated,shared):protectedEnv;
  const oldRaw=baseline[NATIVE],bootRaw=baseline[BOOT],old=canonical(oldRaw,2048),boot=shared.readVm2LaunchBootAuthority(canonical(bootRaw,2048));
  need(boot&&
    exact(old,["version","scope","revision","clientId","redirectUri","profileId","sourceCommit","archiveSha256","catalogContractRevision",
      ...(Object.hasOwn(old,"approvedArtifact")?["approvedArtifact","installGrantSha256"]:[])])&&old.version===2&&old.scope==="personal-public-https-v1"&&
    old.revision===boot.policyRevision&&old.clientId===boot.binding.mcpClientId&&old.profileId===boot.binding.profileId&&old.sourceCommit===boot.binding.sourceCommit&&
    old.archiveSha256===boot.binding.archiveSha256&&old.catalogContractRevision===p.catalogContractRevision&&same(stableBinding(boot.binding),stableBinding(target))&&
    old.sourceCommit!==target.sourceCommit&&old.archiveSha256!==target.archiveSha256&&clock()>=boot.notBeforeMs);
  const w=successor?authenticated:await readAuthenticatedWitness(request);
  need(exact(w,["activeDeploymentId","activeVersionId","catalogContractRevision","priorIntent","priorIntentSha256","terminal","consent","signedArtifact","approval","placementWitness"])&&
    w.activeDeploymentId===p.activeDeploymentId&&w.activeVersionId===p.activeVersionId&&w.catalogContractRevision===p.catalogContractRevision);
  const prior=shared.readVm2NativeLaunchIntent(w.priorIntent),terminal=shared.readVm2FailedBeforePeerTerminal(w.terminal);
  need(prior&&terminal&&w.priorIntentSha256===await shared.vm2NativeLaunchIntentSha256(prior)&&
    terminal.intentSha256===w.priorIntentSha256&&terminal.operationId===prior.operationId&&terminal.connectionGeneration===prior.priorGeneration+1&&
    terminal.observedAtMs>=prior.expiresAtMs&&await shared.vm2FailedBeforePeerTerminalSha256(terminal)===p.terminalSha256&&
    same(prior.binding,boot.binding)&&prior.policyRevision===boot.policyRevision);
  const a=w.approval,physical=w.placementWitness;
  need(exact(a,["version","kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256","binding","issuerSpkiSha256","artifact","approvedMigrationSha256"])&&
    a.version===1&&a.kind==="approved-recovery-placement"&&a.operationId===terminal.operationId&&a.intentSha256===terminal.intentSha256&&
    a.hostQuiescentSha256===terminal.hostQuiescentSha256&&a.terminalSha256===p.terminalSha256&&a.issuerSpkiSha256===p.issuerSpkiSha256&&
    a.approvedMigrationSha256===p.approvedMigrationSha256&&same(a.binding,target)&&validArtifact(a.artifact,target)&&same(a.artifact,w.signedArtifact)&&
    exact(physical,["version","kind","operationId","intentSha256","hostQuiescentSha256","terminalSha256","binding","issuerSpkiSha256","artifactAttestationSha256","approvedMigrationSha256","observedAtMs"])&&
    physical.version===1&&physical.kind==="recovery-placement-off"&&physical.operationId===a.operationId&&physical.intentSha256===a.intentSha256&&
    physical.hostQuiescentSha256===a.hostQuiescentSha256&&physical.terminalSha256===a.terminalSha256&&same(physical.binding,target)&&
    physical.issuerSpkiSha256===a.issuerSpkiSha256&&physical.artifactAttestationSha256===a.artifact.bundleSha256&&physical.approvedMigrationSha256===a.approvedMigrationSha256&&
    positive(physical.observedAtMs)&&physical.observedAtMs>=terminal.observedAtMs&&physical.observedAtMs<=clock());
  const c=w.consent,f=c?.facts,b=boot.binding;
  need(exact(c,["version","state","operationId","revision","facts","decidedAtMs","observedAtMs"])&&c.version===1&&c.state==="approved"&&id(c.operationId)&&positive(c.revision)&&
    positive(c.decidedAtMs)&&positive(c.observedAtMs)&&c.decidedAtMs<=c.observedAtMs&&c.observedAtMs===boot.notBeforeMs&&
    exact(f,["ownerUserId","registrationId","runtimeId","slotRevision","keyFingerprint","enrollmentOperationId","credentialVersion","clientId","redirectUri","profileId","scope","policyRevision"])&&
    f.ownerUserId===b.ownerUserId&&f.registrationId===b.registrationId&&f.runtimeId===b.runtimeId&&f.slotRevision===b.slotRevision&&f.keyFingerprint===b.keyFingerprint&&
    f.clientId===b.mcpClientId&&f.redirectUri===old.redirectUri&&f.profileId===b.profileId&&f.scope===b.browserProfile&&f.policyRevision===boot.policyRevision&&
    id(f.enrollmentOperationId)&&typeof f.credentialVersion==="string"&&f.credentialVersion.length>0&&
    baseline[NATIVE]===oldRaw&&baseline[BOOT]===bootRaw);
  // Return exactly two existing typed policy replacements and one new policy;
  // unrelated native ingress, credential, channel, contract secret and expiry are inherited.
  const {approvedArtifact:_historicalArtifact,installGrantSha256:_historicalGrant,...oldCore}=old;
  const replacement={...oldCore,sourceCommit:target.sourceCommit,archiveSha256:target.archiveSha256,catalogContractRevision:p.catalogContractRevision};
  const approval={version:1,kind:"approved-recovery-placement",operationId:a.operationId,intentSha256:a.intentSha256,
    hostQuiescentSha256:a.hostQuiescentSha256,terminalSha256:a.terminalSha256,binding:target,issuerSpkiSha256:a.issuerSpkiSha256,
    artifact:a.artifact,approvedMigrationSha256:a.approvedMigrationSha256};
  const secretValues={[NATIVE]:JSON.stringify(replacement),[BOOT]:JSON.stringify({...boot,binding:target}),[PLACEMENT]:JSON.stringify(approval)};
  return {secretValues,metadataCommitment:sha(JSON.stringify(secretValues)),placementWitnessSha256:sha(JSON.stringify(physical)),
    terminalSha256:p.terminalSha256,approvedMigrationSha256:p.approvedMigrationSha256,expectedMainSha:p.expectedMainSha,
    activeDeploymentId:p.activeDeploymentId,activeVersionId:p.activeVersionId,operationId:p.operationId};
}
