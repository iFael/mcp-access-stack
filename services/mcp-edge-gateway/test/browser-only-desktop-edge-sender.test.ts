import { describe, expect, it, jest } from "@jest/globals";
import type { BrowserOnlyDesktopWireRequest } from "@vs-code-gpt/shared";
import { createBrowserOnlyDesktopEdgeSender } from "../src/control-plane/browser-only-desktop-edge-sender.js";

const id = "c7ec3885-e60c-4077-aaed-b23bf79b8c7c";
const desktopId = "42e094fe-8894-4b86-8264-051cc4258d66";
const scope = {
  ownerUserId: "usr_fixture", registrationId: "brg_reg", runtimeId: "rt_runtime",
  browserEpoch: id, attemptId: "bca_" + id, operationId: id, sessionId: id, taskId: "task-" + id,
  siteId: "allowed", tabId: "direct:tab", originSha256: "a".repeat(64),
  policyRevision: 3, slotRevision: 5, connectionGeneration: 7, selectionRevision: 8,
};
function request(): BrowserOnlyDesktopWireRequest {
  return { version: 1, type: "desktop-input", requestId: crypto.randomUUID(), desktopId,
    sequence: 1, expiresAtMs: Date.now() + 900, binding: { ...scope, leaseExpiresAtMs: Date.now() + 30_000 },
    event: { kind: "text", text: "fixture" } };
}
const ack = (r: BrowserOnlyDesktopWireRequest) => JSON.stringify({ version: 1, type: "desktop-input-result",
  requestId: r.requestId, desktopId: r.desktopId, sequence: r.sequence, status: "applied" });
const socket = () => ({ readyState: 1, send: jest.fn<(text: string) => void>() });

describe("VM2 Edge input ACK on exact admitted socket", () => {
  it("sends in the mutation fence and accepts only the correlated reply on the exact B socket", async () => {
    const edge = createBrowserOnlyDesktopEdgeSender();
    const correct = socket(); const other = socket();
    const candidate = request();
    const pending = edge.dispatch(correct, candidate, new AbortController().signal, () => true);
    expect(correct.send).toHaveBeenCalledTimes(1);
    expect(correct.send).toHaveBeenCalledWith(JSON.stringify(candidate));
    expect(edge.receive(other, ack(candidate))).toBe(true);
    expect(edge.receive(correct, ack(candidate))).toBe(true);
    expect(await pending).toBe("applied");
  });

  it("retires on a matching socket with stale scope or unknown ACK, without retrying", async () => {
    const edge = createBrowserOnlyDesktopEdgeSender();
    const peer = socket();
    let current = true;
    const candidate = request();
    const accepted = edge.dispatch(peer, candidate, new AbortController().signal, () => current);
    current = false;
    expect(edge.receive(peer, ack(candidate))).toBe(true);
    expect(await accepted).toBeNull();
    expect(edge.dispatch(peer, request(), new AbortController().signal, () => current)).toBeNull();
    expect(peer.send).toHaveBeenCalledTimes(1);
  });

  it("socket retirement aborts only its pending action and never consumes a foreign ACK", async () => {
    const edge = createBrowserOnlyDesktopEdgeSender();
    const peer = socket(); const unrelated = socket();
    const candidate = request();
    const accepted = edge.dispatch(peer, candidate, new AbortController().signal, () => true);
    edge.retire(unrelated);
    expect(edge.receive(peer, '{"type":"site-message"}')).toBe(false);
    edge.retire(peer);
    expect(await accepted).toBeNull();
    expect(peer.send).toHaveBeenCalledTimes(1);
  });
});
