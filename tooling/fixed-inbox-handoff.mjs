import {stageOracleRuntimeForFixedInbox,recheckOracleFixedInbox} from "./fixed-inbox-stager.mjs";

const op=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha=/^[a-f0-9]{40}$/u;
const dig=/^[a-f0-9]{64}$/u;

function planIdentity(options, plan) {
  if(!op.test(plan?.operationId??"")||!dig.test(plan?.planSha256??"")||
     !sha.test(plan?.sourceCommitSha??"")||!dig.test(plan?.artifactSha256??"")||
     plan.sourceCommitSha!==options?.expectedSourceCommit||
     plan.artifactSha256!==options?.expectedArtifactSha256)throw new Error("Fixed-inbox plan mismatch.");
  return Object.freeze({operationId:plan.operationId,planSha256:plan.planSha256,
    sourceCommitSha:plan.sourceCommitSha,artifactSha256:plan.artifactSha256});
}

// One trusted operation session under the controller's maintenance lock.
// The worker is only invoked via verifyUnit, never by importing the package.
export function createFixedInboxHandoff({assertLease,verifyUnit,prepareVerified}) {
  if([assertLease,verifyUnit,prepareVerified].some(f=>typeof f!=="function")){
    throw new Error("Fixed-inbox capabilities unavailable.");
  }
  let pending;
  let busy=false;
  let uncertain=false;
  const unknown=identity=>Object.freeze({...identity,status:"outcome_unknown",cleanupConfirmed:false});
  return Object.freeze({
    async qualify(options,plan) {
      const identity=planIdentity(options,plan);
      if(busy||pending||uncertain)return unknown(identity);
      busy=true;
      const opts=Object.freeze({
        artifactPath:options.artifactPath, inboxRoot:options.inboxRoot,
        expectedSourceCommit:identity.sourceCommitSha, expectedArtifactSha256:identity.artifactSha256,
        expectedOwner:options.expectedOwner===undefined?undefined:Object.freeze({...options.expectedOwner}),
      });
      try {
        if(await assertLease(identity)!==true)throw new Error();
        const staged=await stageOracleRuntimeForFixedInbox(opts);
        await recheckOracleFixedInbox(opts,staged);
        if(await assertLease(identity)!==true)throw new Error();
        const verified=await verifyUnit(Object.freeze({
          ...identity, candidatePath:staged.candidatePath, stageFingerprint:staged.stageFingerprint,
        }));
        if(!["passed","rejected"].includes(verified?.status) || verified.cleanupConfirmed!==true ||
          verified.sourceCommit!==identity.sourceCommitSha || verified.artifactSha256!==identity.artifactSha256 ||
          verified.stageFingerprint!==staged.stageFingerprint)throw new Error();
        if(await assertLease(identity)!==true)throw new Error();
        await recheckOracleFixedInbox(opts,staged);
        const proof=Object.freeze({...identity,status:verified.status,cleanupConfirmed:true,
          stageFingerprint:staged.stageFingerprint});
        if(verified.status==="passed")pending={opts,identity,staged,proof};
        // A clean negative is not permission to delete files at this boundary.
        return proof;
      }catch{
        uncertain=true;
        return unknown(identity);
      }finally{busy=false;}
    },
    async consume(proof) {
      if(busy||uncertain||!pending || Object.keys(pending.proof).some(k=>pending.proof[k]!==proof?.[k])){
        throw new Error("Fixed-inbox proof is absent, uncertain, or mismatched.");
      }
      const {opts,identity,staged}=pending;
      busy=true;
      pending=undefined; // consume once, even if later verification or commit fails
      try{
        if(await assertLease(identity)!==true)throw new Error();
        const rechecked=await recheckOracleFixedInbox(opts,staged);
        if(await assertLease(identity)!==true)throw new Error();
        return await prepareVerified(Object.freeze({...identity,candidatePath:rechecked.candidatePath,
          stageFingerprint:rechecked.stageFingerprint}));
      }catch{
        uncertain=true;
        throw new Error("Fixed-inbox consume outcome requires reconciliation.");
      }finally{busy=false;}
    },
  });
}

