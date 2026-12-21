import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { makeOracleIsolatedSmokeVerifier } from "./oracle-smoke-controller.mjs";
import { connectDisposableSystemd } from "./vm1-systemd-bridge.mjs";
import { makeFixtureCapabilities, fixtureDigest } from "./vm1-controller-fixture.mjs";

const candidatePath="/var/lib/mcp-v3-oracle-candidate-smoke-inbox/candidate";
try {
  const [work,unitSha256,workerSha256]=process.argv.slice(2);
  const sourceCommit=process.env.EXPECTED_HEAD_SHA;
  const tmp=await realpath(process.env.RUNNER_TEMP);
  if(process.argv.length!==5 || work!==await realpath(work) || path.dirname(work)!==tmp ||
     !/^mcp-vm1-fence\.[A-Za-z0-9]{8}$/u.test(path.basename(work))) throw new Error();
  const workStat=await lstat(work);
  if (!workStat.isDirectory() || workStat.uid!==process.getuid?.() || (workStat.mode&0o077)!==0) throw new Error();
  const system=await connectDisposableSystemd();
  const fixture=makeFixtureCapabilities({fixture:candidatePath,work,owner:{uid:0,gid:0}});
  const verify=makeOracleIsolatedSmokeVerifier({...fixture,...system},{unitSha256,workerSha256});
  const artifactSha256=fixtureDigest();
  const proof=await verify({sourceCommit,artifactSha256,candidatePath});
  if(proof.status!=="passed" || proof.sourceCommit!==sourceCommit || proof.artifactSha256!==artifactSha256) throw new Error();
  console.log("VM1_CONTROLLER_SYSTEMD_STOPPED: reviewed fixture, fresh invocation, unit stopped");
} catch {
  console.error("VM1_CONTROLLER_SYSTEMD_REFUSED");
  process.exitCode=1;
}
