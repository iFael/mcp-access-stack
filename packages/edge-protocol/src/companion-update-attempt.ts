// Keep this extension outside the pinned credential qualification bundle.
// Reuse the strict V1 envelope/status parser for every field except attempt.
import {
  parseCompanionToEdgeMessage as parseLegacyCompanionMessage,
  parseEdgeToConnectorMessage as parseLegacyConnectorMessage,
  type CompanionToEdgeMessage,
  type EdgeToConnectorMessage,
  type CompanionUpdateStatus as LegacyStatus,
} from "./index.js";

export type CompanionUpdateStatus = LegacyStatus & { attempt?: number };
type AttemptAware<T> = T extends { status: LegacyStatus }
  ? Omit<T, "status"> & { status: CompanionUpdateStatus }
  : T;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extension(value: string, type: string): { legacy: string; attempt: number } | null {
  let frame: unknown;
  try { frame = JSON.parse(value); } catch { return null; }
  if (!record(frame) || frame.type !== type || !record(frame.status)) return null;
  const { attempt, ...status } = frame.status;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 99) return null;
  return { legacy: JSON.stringify({ ...frame, status }), attempt };
}

export function parseCompanionToEdgeMessage(value: string): AttemptAware<CompanionToEdgeMessage> | null {
  const legacy = parseLegacyCompanionMessage(value);
  if (legacy) return legacy;
  const extended = extension(value, "companion-update-status");
  if (!extended) return null;
  const parsed = parseLegacyCompanionMessage(extended.legacy);
  return parsed?.type === "companion-update-status"
    ? { ...parsed, status: { ...parsed.status, attempt: extended.attempt } }
    : null;
}

export function parseEdgeToConnectorMessage(value: string): AttemptAware<EdgeToConnectorMessage> | null {
  const legacy = parseLegacyConnectorMessage(value);
  if (legacy) return legacy;
  const extended = extension(value, "edge-companion-update-status");
  if (!extended) return null;
  const parsed = parseLegacyConnectorMessage(extended.legacy);
  return parsed?.type === "edge-companion-update-status"
    ? { ...parsed, status: { ...parsed.status, attempt: extended.attempt } }
    : null;
}
