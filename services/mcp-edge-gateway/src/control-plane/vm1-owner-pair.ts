/** Import-only recipient matching. Neither input can choose both endpoints.
 * The only possible result is a one-shot non-authorizing observation. */
import type { ConnectorRuntimeIdentity } from "@mcp-access-stack/edge-protocol";
import type { OwnerBinding, OwnerSocket } from "@mcp-access-stack/edge-protocol/vm1-owner-transport";
import { preparePhase } from "./vm1-owner-phase.js";
import { firstOwnerMarkerPrefix, pilotOperationId } from "./vm1-owner-session.js";

export const appPrefix = '["vm1-seen-v1",';
export const connectorPrefix = '["vm1-pair-v1",';
type Authenticated = { ownerId: string; clientId: string; deviceId: string };
type Selection = Authenticated & {
  operationId: string;
  action: "prepare" | "activate" | "revert";
  mainSha: string;
  scopeSha256: string;
  expiresAt: number;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
function hex(value: unknown, size: number) {
  return (
    typeof value === "string" && value.length === size && /^[a-f0-9]+$/u.test(value) && value !== "0".repeat(size)
  );
}
function parse(line: string, length: number) {
  if (line.length > 400) throw new Error("Unavailable");
  const data: unknown = JSON.parse(line);
  if (!Array.isArray(data) || data.length !== length || JSON.stringify(data) !== line)
    throw new Error("Unavailable");
  return data;
}
async function hash(parts: unknown[]) {
  const result = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return [...new Uint8Array(result)].map((c) => c.toString(16).padStart(2, "0")).join("");
}
type Previous = Readonly<{ selected: Selection; runtime: ConnectorRuntimeIdentity }>;
export function ownerPair(previous?: Previous) {
  const custody = new AbortController(),
    witness = new AbortController();
  const signal = custody.signal;
  let selected: Selection | undefined, commitment: string | undefined;
  let runtime = previous?.runtime;
  let phase: ReturnType<typeof preparePhase> | undefined;
  let spent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    clearTimeout(timer);
    selected = runtime = commitment = undefined;
    custody.abort();
    witness.abort();
  }
  function seen(raw: string, identity: Authenticated | undefined) {
    try {
      if (!identity || selected || spent || signal.aborted) return stop();
      const [kind, operationId, action, mainSha, scopeSha256, expiresAt] = parse(raw, 6);
      const now = Date.now();
      if (
        kind !== "vm1-seen-v1" ||
        typeof operationId !== "string" ||
        !uuid.test(operationId) ||
        operationId === pilotOperationId ||
        !["prepare", "activate", "revert"].includes(action) ||
        !hex(mainSha, 40) ||
        mainSha === "1e9cf46ad49287450d03ca697655e141abc89aed" ||
        !hex(scopeSha256, 64) ||
        !Number.isSafeInteger(expiresAt) ||
        now >= expiresAt ||
        expiresAt - now > 1_800_000
      )
        return stop();
      if (previous) {
        const last = previous.selected;
        if (
          operationId !== last.operationId ||
          mainSha !== last.mainSha ||
          scopeSha256 === last.scopeSha256 ||
          identity.ownerId !== last.ownerId ||
          identity.clientId !== last.clientId ||
          identity.deviceId !== last.deviceId ||
          (last.action === "prepare" ? action === "prepare" : last.action !== "activate" || action !== "revert")
        )
          return stop();
      }
      selected = { ...identity, operationId, action, mainSha, scopeSha256, expiresAt };
      timer = setTimeout(stop, Math.min(10_000, expiresAt - now));
    } catch {
      stop();
    }
  }
  function ready(value: ConnectorRuntimeIdentity) {
    if (runtime || signal.aborted) return false;
    runtime = value;
    return true;
  }
  function presented(raw: string, link: OwnerSocket) {
    try {
      if (signal.aborted || !runtime || commitment || spent) return stop();
      const [kind, hello, instance, generation, pin] = parse(raw, 5);
      if (
        kind !== "vm1-pair-v1" ||
        hello !== link.hello ||
        instance !== link.instance ||
        generation !== link.generation ||
        !hex(pin, 64)
      )
        return stop();
      commitment = pin;
    } catch {
      stop();
    }
  }
  async function wait(key: OwnerBinding) {
    if (spent || !selected || !runtime || !commitment || signal.aborted) return false;
    spent = true;
    const { ownerId, clientId, deviceId, operationId, action, mainSha, scopeSha256, expiresAt } = selected;
    const { connectorInstanceId, connectionGeneration, catalogContractRevision } = runtime;
    const profile = await hash(["vm1-registered-v1", ownerId, clientId, deviceId]);
    const expected = await hash([
      "vm1-selection-v1",
      profile,
      operationId,
      action,
      mainSha,
      scopeSha256,
      expiresAt,
      connectorInstanceId,
      connectionGeneration,
      catalogContractRevision,
    ]);
    if (signal.aborted || expected !== commitment || scopeSha256 !== key.scope || expiresAt !== key.until)
      return false;
    phase = preparePhase({
      ownerId,
      clientId,
      deviceId,
      operationId,
      action,
      mainSha,
      connectorInstanceId,
      connectionGeneration,
      catalogContractRevision,
      signal,
      take: () => ({ ownerId, operationId, action, mainSha, scopeSha256, expiresAt, signal: witness.signal }),
    });
    clearTimeout(timer);
    return phase.ready(runtime) && phase.wait(key);
  }
  function previousPhase(): Previous | undefined {
    if (
      selected &&
      selected.action !== "revert" &&
      runtime &&
      phase &&
      !phase.signal.aborted &&
      phase.matches(selected)
    )
      return Object.freeze({
        selected: Object.freeze({ ...selected }),
        runtime: Object.freeze({ ...runtime }),
      });
  }
  return Object.freeze({
    signal,
    seen,
    ready,
    presented,
    wait,
    stop,
    previousPhase,
    marker: () => selected && firstOwnerMarkerPrefix + selected.operationId + ":" + selected.action,
    get ownerId() {
      return selected?.ownerId ?? "";
    },
    get clientId() {
      return selected?.clientId ?? "";
    },
    get deviceId() {
      return selected?.deviceId ?? "";
    },
    matches: (candidate: { operationId: string; action: string; mainSha: string }) =>
      phase?.matches(candidate) === true,
  });
}
