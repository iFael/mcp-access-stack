// Private, volatile input from the independent supervisor. Never populate
// this from a request, an attachment, a runtime declaration or a wait frame.
import type { ConnectorRuntimeIdentity } from "@mcp-access-stack/edge-protocol";
import type { OwnerBinding } from "@mcp-access-stack/edge-protocol/vm1-owner-transport";
import { pilotOperationId } from "./vm1-owner-session.js";
import type { OwnerDevice } from "./vm1-owner-device.js";

type Target = Readonly<{ ownerId: string; operationId: string; action: "prepare" | "activate" | "revert"; mainSha: string }>;
export type OwnerPhase = OwnerDevice & Target & Readonly<{
  connectorInstanceId: string;
  connectionGeneration: number;
  catalogContractRevision: string;
  // Take once without supplying the peer's proposed values to this reader.
  take: () => Target & Readonly<{ scopeSha256: string; expiresAt: number; signal: AbortSignal }> | undefined;
}>;

export function preparePhase(input: OwnerPhase) {
  const { ownerId, clientId, deviceId, operationId, action, mainSha, connectorInstanceId, connectionGeneration,
          catalogContractRevision, take, signal: custody } = input;
  const lost = new AbortController();
  const signal = AbortSignal.any([custody, lost.signal]);
  const stop = () => lost.abort();
  if (operationId === pilotOperationId) stop();
  let armed = false;
  function ready(runtime: ConnectorRuntimeIdentity) {
    return !signal.aborted && runtime.connectorInstanceId === connectorInstanceId &&
      runtime.connectionGeneration === connectionGeneration && runtime.catalogContractRevision === catalogContractRevision;
  }
  function wait(key: OwnerBinding) {
    if (!armed && !signal.aborted) {
      armed = true;
      try {
        const proof = take();
        if (proof && proof.ownerId === ownerId && matches(proof) &&
            proof.scopeSha256 === key.scope && proof.expiresAt === key.until &&
            proof.signal instanceof AbortSignal && proof.signal !== custody && !proof.signal.aborted) {
          proof.signal.addEventListener("abort", stop, { once: true, signal });
          if (!signal.aborted) return true;
        }
      } catch { /* No retry or fallback on a missing witness. */ }
    }
    stop();
    return false;
  }
  function matches(proposal: { operationId: string; action: string; mainSha: string }) {
    return !signal.aborted && armed && proposal.operationId === operationId &&
      proposal.action === action && proposal.mainSha === mainSha;
  }
  return Object.freeze({ ownerId, clientId, deviceId, signal, ready, wait, matches, stop });
}
