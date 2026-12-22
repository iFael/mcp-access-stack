// Test-only observers. Keep only a bounded UUID/timestamp trace; never inspect
// a request body, an auth header, an image, an origin, or a runtime identifier.
type Hop = "worker" | "forwarded";
type Observation = { enteredAtMs: number; abortedAtMs: number | null };
const requests = new Map<string, Partial<Record<Hop, Observation>>>();
export const qualificationUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

export function observeVm2QualificationSignal(request: Request, hop: Hop): void {
  const id = request.headers.get("x-vm2-fixture-request");
  if (!id || !qualificationUuid.test(id)) return;
  let trace = requests.get(id);
  if (!trace) {
    if (requests.size >= 16) return;
    requests.set(id, trace = {});
  }
  if (trace[hop]) return;
  const observation: Observation = { enteredAtMs: Date.now(), abortedAtMs: null };
  trace[hop] = observation;
  const observe = () => { observation.abortedAtMs = Date.now(); };
  if (request.signal.aborted) observe();
  else request.signal.addEventListener("abort", observe, { once: true });
}

export function readVm2QualificationSignals(id: unknown): Partial<Record<Hop, Observation>> | null {
  return typeof id === "string" && qualificationUuid.test(id) ? requests.get(id) ?? null : null;
}
