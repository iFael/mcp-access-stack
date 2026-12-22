// Durable topology for negotiated VM2 v2 only. V1 keeps its string claim.
export const MAX_VM2_GROUP_MEMBERS = 2;
export const MAX_VM2_GROUP_RECEIPTS = 4;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
type State = "reserved" | "opened" | "closing" | "closed";
type Member = Readonly<{ operationId: string; state: State }>;
type Group = Readonly<{ version: 2; scope: string; members: readonly Member[] }>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function readVm2MemberGroup(input: unknown): Group | null {
  if (!record(input) || Object.keys(input).length !== 3 || input.version !== 2 ||
      typeof input.scope !== "string" || input.scope.length < 1 || input.scope.length > 2048 ||
      !Array.isArray(input.members) || input.members.length < 1 ||
      input.members.length > MAX_VM2_GROUP_RECEIPTS) return null;
  const members: Member[] = [];
  const seen = new Set<string>();
  for (const entry of input.members) {
    if (!record(entry) || Object.keys(entry).length !== 2 || typeof entry.operationId !== "string" ||
        !uuid.test(entry.operationId) || seen.has(entry.operationId) ||
        (entry.state !== "reserved" && entry.state !== "opened" && entry.state !== "closing" && entry.state !== "closed")) return null;
    seen.add(entry.operationId);
    members.push({ operationId: entry.operationId, state: entry.state });
  }
  if (members.filter(entry => entry.state !== "closed").length > MAX_VM2_GROUP_MEMBERS ||
      members.filter(entry => entry.state === "reserved" || entry.state === "closing").length > 1) return null;
  return { version: 2, scope: input.scope, members };
}

export function reserveVm2Member(prior: unknown, scope: string, operationId: string): Group | null {
  if (!uuid.test(operationId) || scope.length < 1 || scope.length > 2048) return null;
  if (prior === undefined) return { version: 2, scope, members: [{ operationId, state: "reserved" }] };
  const group = readVm2MemberGroup(prior);
  if (!group || group.scope !== scope || group.members.length >= MAX_VM2_GROUP_RECEIPTS ||
      group.members.some(row => row.operationId === operationId || row.state === "reserved" || row.state === "closing")) return null;
  const opened = group.members.filter(row => row.state === "opened").length;
  if (opened === 0 || opened >= MAX_VM2_GROUP_MEMBERS) return null;
  return { ...group, members: [...group.members, { operationId, state: "reserved" }] };
}

export function moveVm2Member(prior: unknown, scope: string, operationId: string,
  transition: "opened" | "closing" | "closed"): Group | null {
  const group = readVm2MemberGroup(prior);
  if (!group || group.scope !== scope) return null;
  const previous = transition === "opened" ? "reserved" : transition === "closing" ? "opened" : "closing";
  const member = group.members.find(row => row.operationId === operationId);
  if (member?.state !== previous ||
      (transition === "closing" && group.members.some(row => row.state === "reserved" || row.state === "closing"))) return null;
  return { ...group, members: group.members.map(row => row === member ? { operationId, state: transition } : row) };
}
