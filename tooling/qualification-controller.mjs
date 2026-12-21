import {
  stageOracleRuntimeForQualification,
  recheckOracleQualificationStage,
} from "./qualification-stager.mjs";

const operation=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha=/^[a-f0-9]{40}$/u;
const digest=/^[a-f0-9]{64}$/u;

// Only a trusted maintenance controller constructs these capabilities under
// its existing lock. Nothing in a candidate artifact supplies a capability.
export function makeArtifactQualificationController({assertLease, bind, verify}) {
  if (typeof assertLease!=="function" || typeof verify!=="function" ||
      !["stageReadOnly","confirm","remove"].every(k=>typeof bind?.[k]==="function")) {
    throw new Error("Qualification controller capabilities are unavailable.");
  }
  return async function qualify(options, planIdentity) {
    if (!operation.test(planIdentity?.operationId??"") || !digest.test(planIdentity?.planSha256??"") ||
        !sha.test(planIdentity?.sourceCommitSha??"") || !digest.test(planIdentity?.artifactSha256??"") ||
        planIdentity.sourceCommitSha!==options?.expectedSourceCommit ||
        planIdentity.artifactSha256!==options?.expectedArtifactSha256) {
      throw new Error("Qualification plan identity does not match the exact package.");
    }
    const identity=Object.freeze({
      operationId:planIdentity.operationId,planSha256:planIdentity.planSha256,
      sourceCommitSha:planIdentity.sourceCommitSha,artifactSha256:planIdentity.artifactSha256,
    });
    const request=Object.freeze({
      artifactPath:options.artifactPath,stageRoot:options.stageRoot,
      expectedSourceCommit:identity.sourceCommitSha,expectedArtifactSha256:identity.artifactSha256,
      expectedOwner:options.expectedOwner===undefined ? undefined : Object.freeze({...options.expectedOwner}),
    });
    let stage, mounted;
    try {
      if(await assertLease(identity)!==true) throw new Error();
      stage=await stageOracleRuntimeForQualification(request);
      await recheckOracleQualificationStage(request,stage);
      if(await assertLease(identity)!==true) throw new Error();
      mounted=await bind.stageReadOnly(stage.candidatePath);
      if(await bind.confirm(mounted)!==true || await assertLease(identity)!==true) throw new Error();
      const result=await verify(Object.freeze({
        candidatePath:stage.candidatePath, sourceCommit:identity.sourceCommitSha,
        artifactSha256:identity.artifactSha256, stageFingerprint:stage.stageFingerprint,
      }));
      if(!["passed","rejected"].includes(result?.status) ||
          result.sourceCommit!==identity.sourceCommitSha || result.artifactSha256!==identity.artifactSha256 ||
          result.stageFingerprint!==stage.stageFingerprint || result.cleanupConfirmed!==true) throw new Error();
      if(await bind.confirm(mounted)!==true || await assertLease(identity)!==true) throw new Error();
      await recheckOracleQualificationStage(request,stage);
      await bind.remove(mounted); // Independently verifies unit stopped and original slot restored.
      mounted=undefined;
      await recheckOracleQualificationStage(request,stage);
      // The private, verified stage intentionally remains for the later
      // prepared/consumed operation. Cleanup here means unit and bind only.
      return Object.freeze({
        ...identity,status:result.status,cleanupConfirmed:true,stageFingerprint:stage.stageFingerprint,
      });
    } catch {
      // Do not guess the state of an attempted privileged operation. Leave
      // the lease, stage and any mount to reconciliation by the controller.
      return Object.freeze({...identity,status:"outcome_unknown",cleanupConfirmed:false});
    }
  };
}

