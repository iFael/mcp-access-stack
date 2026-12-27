import type { OwnerOAuthStorage } from "./owner-oauth.js";
import type { Vm1OwnerTransport } from "./vm1-owner-transport.js";

// Only one writer composition per live handle. This cannot fence another
// isolate, an independent storage client or a process after a restart.
type Pending = { storage: OwnerOAuthStorage; transport: Vm1OwnerTransport | undefined };
const stores = new WeakMap<DurableObjectStorage, "ordinary" | "observed" | Pending>();
const unavailable = () => new Error("First VM1 owner session unavailable");

// Consume the transport and its exact guarded writers together, before
// constructing the fixed pilot. An ordinary constructor has no selector.
export function takeOwnerTransport(raw: DurableObjectStorage) {
  const pending = stores.get(raw);
  if (!pending || typeof pending === "string" || !pending.transport) return;
  stores.set(raw, "observed");
  return { storage: pending.storage, transport: pending.transport };
}

export function gatewayOwnerStorage(raw: DurableObjectStorage): OwnerOAuthStorage {
  const state = stores.get(raw);
  if (state === "observed") throw unavailable();
  if (state === undefined || state === "ordinary") {
    stores.set(raw, "ordinary");
    return raw;
  }
  if (state.transport) throw unavailable();
  stores.set(raw, "observed");
  return state.storage;
}

// The alternate Durable Object has to call super directly. Hold the
// same one-shot claim across that synchronous call and close it in finally.
export function claimFirstOwnerWriters(raw: DurableObjectStorage, guarded: OwnerOAuthStorage,
  transport?: Vm1OwnerTransport) {
  if (stores.has(raw) || raw === guarded || (transport && !transport.ownsWriters(raw, guarded))) throw unavailable();
  stores.set(raw, { storage: guarded, transport });
  let closed = false;
  return () => {
    const taken = !closed && stores.get(raw) === "observed";
    stores.set(raw, "observed");
    closed = true;
    return taken;
  };
}

export function withFirstOwnerWriters<T>(raw: DurableObjectStorage, guarded: OwnerOAuthStorage,
  construct: () => T, transport?: Vm1OwnerTransport): T {
  const finish = claimFirstOwnerWriters(raw, guarded, transport);
  let complete = false;
  try {
    const gateway = construct();
    complete = true;
    return gateway;
  } finally {
    if (!finish() && complete) throw unavailable();
  }
}
