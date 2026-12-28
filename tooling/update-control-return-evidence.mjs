// Actions entry point. GitHub and Worker observations are separate processes.
// Only the second step is given the dedicated production credential.
import { appendFileSync, readFileSync } from "node:fs";
import { source, verify, checkTiming } from "./update-control-return-evidence-gate.mjs";
import { inspectReturn } from "./update-control-return-provider.mjs";

// Bind the already consumed first read to the unchanged historical result.
const history = {
  "update-control-rollback-read.yml": [1, "9f1495a32171ce54406fbf4e63a94e0d01d95d4d6044f3eda83349329ae7c0f8"],
  "update-control-deploy.yml": [34, "095829a92f090ccd540bf9a4588b3a9cd91439258ee5888e15e7281150b68963"],
  "update-control-admin-bootstrap.yml": [5, "4917bee75bfad85a7da06b38921e359ab14f97fa5a74dcf1c24f9ccfcf1be5d8"],
  "update-control-oauth-reprovision.yml": [18, "16a548a6adf5492b34b7c5b39b5b21f4ed96deb88d91809b1461fc58990e0b76"],
};

process.exitCode = 1;
const env = process.env;
const mode = process.argv[2];
let phase = "source";
try {
  if (process.argv.length !== 3 || process.version !== "v26.10.0" || !process.permission ||
      process.permission.has("child") || !process.permission.has("net")) throw Error();
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const scope = source(env, event, readFileSync(".git/HEAD", "utf8"), Date.now());
  if (mode === "verify" && !env.UPDATE_CONTROL_CF_API_TOKEN && !env.CLOUDFLARE_ACCOUNT_ID) {
    phase = "github";
    const { at, until } = await verify(scope, fetch, Date.now, history);
    appendFileSync(env.GITHUB_OUTPUT, "checked_sha=" + scope.sha + "\nchecked_at=" + at + "\nwindow_end=" + until + "\n");
    console.log("Protected source, first dispatch, artifact and prior queues checked.");
    process.exitCode = 0;
  } else if (mode === "read" && !process.permission.has("fs.write")) {
    phase = "window";
    const until = checkTiming(env.UC_CHECKED_AT, env.UC_WINDOW_END, Date.now());
    phase = "provider";
    const report = await inspectReturn({ account: env.CLOUDFLARE_ACCOUNT_ID, token: env.UPDATE_CONTROL_CF_API_TOKEN,
      send: fetch, now: Date.now, until });
    console.log(JSON.stringify(report));
    if (report.status === "observed" && report.activeAt100 && report.latestDeployable && report.authorizes === false)
      process.exitCode = 0;
  } else throw Error();
} catch {
  console.error("Rollback observation blocked at " + phase + ". Preserve the original run and do not retry.");
}
