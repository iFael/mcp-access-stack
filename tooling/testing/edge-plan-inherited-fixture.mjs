// Disposable process only. Replace the decision parser in the experiment,
// leaving the v5 transaction, restart and authenticated receipt path intact.
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isPlanId } from "../../packages/update-control-contract/dist/index.js";
import { createOraclePlanReader } from
  "../../services/oracle-release-orchestrator/dist/oracle-protected-approval-reader.js";
import { matchesInheritedDecision } from "../update-control-code-only.mjs";
export { workerReservation, workerScope } from
  "../../services/oracle-release-orchestrator/dist/worker-reservation.js";

if (!process.send || !globalThis.__ucFixture?.syntheticFs || process.env.UC_FIXTURE_PROCESS !== "test-only"
    || process.env.UC_TEST_INHERIT !== "1" || !basename(process.cwd()).startsWith("uc-reserve-")) {
  throw Error("Isolated reservation test required");
}

const read = createOraclePlanReader("/etc/mcp-access-stack/update-control/worker-reservation");
const slot = "68a4c956-49c6-42f7-97e2-3cdfa40956ed";
export function readWorkerDecision(ledgerPath) {
  if (ledgerPath !== join(process.cwd(), "v5.sqlite")) return;
  const binding = read(slot);
  if (!isPlanId(binding?.decisionId) || binding.decisionId === slot) return;
  const decision = read(binding.decisionId);
  if (!matchesInheritedDecision(binding, decision, ledgerPath, Date.now())
      || !isDeepStrictEqual(binding, read(slot))) return;
  const { operationId, ownerId, decisionId, sourceSha, runId } = decision;
  return { action: "reserve", operationId, ownerId, decisionId, sourceSha, runId, digest: binding.decisionSha256 };
}
