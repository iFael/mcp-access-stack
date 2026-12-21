const COMMIT = /^[a-f0-9]{40}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const INVOCATION = /^[a-f0-9]{32}$/u;
const ZERO_INVOCATION = "0".repeat(32);

function refuse(reason) { throw new Error("Isolated smoke controller refused: " + reason); }

function idle(state) {
  return state?.activeState === "inactive" && state.mainPid === 0 && state.jobId === 0;
}

function noExtraConfig(state, pins) {
  return state?.unitSha256 === pins.unitSha256 && state.workerSha256 === pins.workerSha256 &&
    state.noDropIns === true && state.needsReload === false &&
    state.loaded === true && state.serviceType === "oneshot" && state.remainAfterExit === true;
}

// Trusted infrastructure supplies io. This module is a state machine for the
// disposable runner; it does not grant host authorization or sign anything.
export function makeOracleIsolatedSmokeVerifier(io, pins) {
  if (!DIGEST.test(pins?.unitSha256 ?? "") || !DIGEST.test(pins?.workerSha256 ?? "")) refuse("pins");
  const trustedPins = Object.freeze({ unitSha256: pins.unitSha256, workerSha256: pins.workerSha256 });
  return async function verify(request) {
    if (!COMMIT.test(request?.sourceCommit ?? "") || !DIGEST.test(request?.artifactSha256 ?? "") ||
        typeof request?.candidatePath !== "string" || !request.candidatePath.startsWith("/")) refuse("candidate");
    const candidate = Object.freeze({
      candidatePath: request.candidatePath,
      sourceCommit: request.sourceCommit,
      artifactSha256: request.artifactSha256,
    });
    const lease = await io.acquire(candidate);
    if (!lease) refuse("busy");
    let stageAttempted = false;
    let stage;
    let launchAttempted = false;
    let result;
    try {
      const before = await io.observe(lease);
      if (!idle(before) || !noExtraConfig(before, trustedPins)) refuse("initial state");
      stageAttempted = true;
      stage = await io.stageReadOnly(lease, candidate);
      if (!stage || stage.readOnly !== true || stage.sourceCommit !== candidate.sourceCommit ||
          stage.artifactSha256 !== candidate.artifactSha256) refuse("stage identity");
      launchAttempted = true;
      await io.startAndWait(lease);
      const after = await io.observe(lease);
      if (!noExtraConfig(after, trustedPins) || after.activeState !== "active" ||
          after.subState !== "exited" || after.mainPid !== 0 || after.jobId !== 0 ||
          after.result !== "success" || after.execMainCode !== 1 || after.execMainStatus !== 0 ||
          !INVOCATION.test(after.invocationId ?? "") || after.invocationId === ZERO_INVOCATION ||
          after.invocationId === before.invocationId) refuse("execution evidence");
      if (await io.sameReadOnlyStage(lease, stage, candidate) !== true) refuse("stage changed");
      result = Object.freeze({
        status: "passed", sourceCommit: candidate.sourceCommit, artifactSha256: candidate.artifactSha256,
      });
    } finally {
      // An unknown result leaves the lease and staging to trusted reconciliation;
      // never delete a possibly active staging directory or unlock for another run.
      if (launchAttempted) {
        await io.stopAndWait(lease);
        if (!idle(await io.observe(lease))) refuse("cleanup unconfirmed");
      }
      if (stageAttempted && !stage) refuse("stage outcome unknown");
      if (stage) await io.removeOwnedStage(lease, stage);
      await io.release(lease);
    }
    return result;
  };
}

