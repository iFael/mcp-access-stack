// First native boot only. Never log request or response data, identifiers,
// HTTP values, exceptions, or credentials. These markers convey control flow.
const stages = [
  "off-enqueue-denied",
  "off-enqueue-exception",
  "off-transport-exception",
  "off-await-aborted",
  "off-await-timeout",
  "off-await-ended",
  "off-finish-accepted",
  "off-finish-rejected",
  "off-transport-missing",
  "off-receipt-rejected",
  "off-receipt-accepted",
  "boot-owner-or-proof-denied",
  "boot-cooldown-denied",
  "boot-post-off-authority-ended",
  "boot-host-proof-mismatch",
  "boot-reservation-window-ended",
  "reserve-intent-denied",
  "reserve-digest-denied",
  "reserve-cas-denied",
  "reserve-prior-off-denied",
  "reserve-owner-authority-denied",
  "reserve-prewrite-exception",
  "reserve-write-exception",
  "reserve-commit-window-ended",
  "reserve-accepted",
  "sign-attempt",
  "sign-config-denied",
  "sign-http-rejected",
  "sign-response-rejected",
  "sign-aborted",
  "sign-transport-exception",
  "sign-accepted",
  "boot-submit-denied",
] as const;
export type Vm2LaunchDiagnosticStage = typeof stages[number];
const known = new Set<string>(stages);

export function vm2LaunchDiagnostic(stage: Vm2LaunchDiagnosticStage): void {
  if (typeof stage !== "string" || !known.has(stage)) return;
  try { console.info("VM2_NATIVE_LAUNCH_DIAGNOSTIC " + stage); }
  catch { /* Observability must not affect authorization or dispatch. */ }
}
