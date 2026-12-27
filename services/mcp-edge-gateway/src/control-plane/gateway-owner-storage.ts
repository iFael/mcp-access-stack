import type { OwnerOAuthStorage } from "./owner-oauth.js";

// Only one writer composition per live handle. This cannot fence another
// isolate, an independent storage client or a process after a restart.
const stores = new WeakMap<DurableObjectStorage, "ordinary" | "observed" | OwnerOAuthStorage>();
const unavailable = () => new Error("First VM1 owner session unavailable");

export function gatewayOwnerStorage(raw: DurableObjectStorage): OwnerOAuthStorage {
  const state = stores.get(raw);
  if (state === "observed") throw unavailable();
  if (state === undefined || state === "ordinary") {
    stores.set(raw, "ordinary");
    return raw;
  }
  stores.set(raw, "observed");
  return state;
}

// Both the pilot and the import-only fixture bind synchronously to the
// first gateway on this handle. Never make a failed claim reusable.
export function withFirstOwnerWriters<T>(raw: DurableObjectStorage, guarded: OwnerOAuthStorage,
  construct: () => T): T {
  if (stores.has(raw) || raw === guarded) throw unavailable();
  stores.set(raw, guarded);
  try {
    const gateway = construct();
    if (stores.get(raw) !== "observed") throw unavailable();
    return gateway;
  } finally {
    stores.set(raw, "observed");
  }
}
