import { describe, expect, it } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { ownerPair } from "../src/control-plane/vm1-owner-pair.js";
import { pilotOperationId } from "../src/control-plane/vm1-owner-session.js";

function hash(fields: unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

async function exchange(fault: string) {
  const instance = randomUUID(),
    generation = 3,
    revision = "a".repeat(64);
  const ownerId = "usr_" + randomUUID(),
    clientId = "mcp-" + randomUUID(),
    deviceId = "dev_" + randomUUID();
  const role = ["vm1-registered-v1", ownerId, clientId, deviceId];
  const recipient = { ownerId, clientId, deviceId };
  const action = "prepare",
    operationId = randomUUID(),
    mainSha = "b".repeat(40);
  const target = { operationId, action, mainSha };
  const until = Date.now() + 70_000,
    scope = "c".repeat(64);
  const input = [operationId, action, mainSha, scope, until];
  const profile = hash(role),
    commitment = hash(["vm1-selection-v1", profile, ...input, instance, generation, revision]);
  const socket = { hello: randomUUID(), instance, generation };
  const key = { ...socket, attempt: randomUUID(), scope, until };
  const pair = ownerPair();
  const runtime = {
    version: 1 as const,
    connectorInstanceId: instance,
    connectionGeneration: generation,
    catalogContractRevision: revision,
    toolSetRevision: "d".repeat(64),
    processStartedAt: new Date().toISOString(),
    toolCount: 1,
    serverVersion: "unit",
    nodePid: 2,
    hostPid: 1,
  };
  try {
    if (fault === "owner") recipient.ownerId = "usr_" + randomUUID();
    if (fault === "device") recipient.deviceId = "dev_" + randomUUID();
    if (fault === "client") recipient.clientId = "mcp-" + randomUUID();
    if (fault === "pilot") input[0] = pilotOperationId;
    if (fault === "expired") input[4] = Date.now() - 1;
    if (fault === "future") input[4] = Date.now() + 2_000_000;
    if (fault === "deadline") key.until++;
    if (fault === "digest") key.scope = "e".repeat(64);
    if (fault === "generation") runtime.connectionGeneration++;
    if (fault === "instance") runtime.connectorInstanceId = randomUUID();
    if (fault === "revision") runtime.catalogContractRevision = "1".repeat(64);
    const first = JSON.stringify(["vm1-seen-v1", ...input]);
    const second = JSON.stringify(["vm1-pair-v1", socket.hello, instance, generation, commitment]);
    if (fault !== "no-owner") pair.seen(first + (fault === "owner-extra" ? " " : ""), recipient);
    if (fault === "repeat-owner") pair.seen(first, recipient);
    if (fault !== "no-ready") pair.ready(runtime);
    if (fault === "hello") socket.hello = randomUUID();
    if (fault !== "no-connector") pair.presented(second + (fault === "connector-extra" ? " " : ""), socket);
    if (fault === "repeat-connector") pair.presented(second, socket);
    expect(pair.matches(target)).toBe(false);
    const pending = pair.wait(key);
    if (fault === "interrupted") pair.stop();
    expect(await pending).toBe(fault === "none");
    expect(pair.matches(target)).toBe(fault === "none");
    if (fault === "none") expect(pair.marker()).toBe("vm1:first-owner:v1:" + operationId + ":prepare");
    expect(pair.matches({ ...target, action: "revert" })).toBe(false);
    expect(await pair.wait(key)).toBe(false);
  } finally {
    pair.stop();
  }
  expect(pair.signal.aborted).toBe(true);
  expect(pair.matches(target)).toBe(false);
}

describe("Private pairing for an existing owner and primary connector", () => {
  it.each([
    "none",
    "owner",
    "device",
    "client",
    "pilot",
    "expired",
    "future",
    "deadline",
    "digest",
    "generation",
    "instance",
    "revision",
    "no-owner",
    "owner-extra",
    "repeat-owner",
    "no-ready",
    "hello",
    "no-connector",
    "connector-extra",
    "repeat-connector",
    "interrupted",
  ])("checks a single preselection (%s)", exchange);
});

describe("A single negotiated primary across distinct selections", () => {
  it.each([
    "activate",
    "revert",
    "repeat",
    "return",
    "finished",
    "device",
    "owner",
    "client",
    "operation",
    "target",
    "digest",
    "generation",
    "absent",
    "stopped",
  ])("keeps the phase boundary (%s)", async (fault) => {
    const instance = randomUUID(),
      generation = 1,
      revision = "a".repeat(64);
    const first = fault === "return" ? "activate" : fault === "finished" ? "revert" : "prepare";
    const person = {
      ownerId: "usr_" + randomUUID(),
      clientId: "mcp-" + randomUUID(),
      deviceId: "dev_" + randomUUID(),
    };
    const operation = randomUUID(),
      head = "b".repeat(40);
    const runtime = {
      version: 1 as const,
      connectorInstanceId: instance,
      connectionGeneration: generation,
      catalogContractRevision: revision,
      toolSetRevision: "d".repeat(64),
      processStartedAt: new Date().toISOString(),
      toolCount: 1,
      serverVersion: "unit",
      nodePid: 2,
      hostPid: 1,
    };
    const link = { hello: randomUUID(), instance, generation };
    const until = Date.now() + 70_000;
    async function submit(pair: ReturnType<typeof ownerPair>, next: boolean) {
      const id = { ...person };
      const scope = (next && fault !== "digest" ? "d" : "c").repeat(64);
      const action = !next
        ? first
        : fault === "repeat" || fault === "return"
          ? "prepare"
          : fault === "revert"
            ? "revert"
            : "activate";
      if (next && fault === "device") id.deviceId = "dev_" + randomUUID();
      if (next && fault === "owner") id.ownerId = "usr_" + randomUUID();
      if (next && fault === "client") id.clientId = "mcp-" + randomUUID();
      const profile = hash(["vm1-registered-v1", id.ownerId, id.clientId, id.deviceId]);
      const fields = [
        next && fault === "operation" ? randomUUID() : operation,
        action,
        next && fault === "target" ? "f".repeat(40) : head,
        scope,
        until,
      ];
      const pin = hash([
        "vm1-selection-v1",
        profile,
        ...fields,
        instance,
        next && fault === "generation" ? generation + 1 : generation,
        revision,
      ]);
      pair.seen(JSON.stringify(["vm1-seen-v1", ...fields]), id);
      if (!next || fault !== "absent") {
        pair.presented(JSON.stringify(["vm1-pair-v1", link.hello, instance, generation, pin]), link);
      }
      return pair.wait({ ...link, attempt: randomUUID(), scope, until });
    }
    const original = ownerPair();
    try {
      expect(original.ready(runtime)).toBe(true);
      expect(original.previousPhase()).toBeUndefined();
      expect(await submit(original, false)).toBe(true);
      if (fault === "stopped") original.stop();
      const previous = original.previousPhase();
      if (fault === "finished" || fault === "stopped") return expect(previous).toBeUndefined();
      expect(previous).toBeDefined();
      original.stop();
      const successor = ownerPair(previous);
      try {
        expect(await submit(successor, true)).toBe(fault === "activate" || fault === "revert");
        expect(original.signal.aborted).toBe(true);
        expect(original.previousPhase()).toBeUndefined();
      } finally {
        successor.stop();
      }
    } finally {
      original.stop();
    }
  });
});
