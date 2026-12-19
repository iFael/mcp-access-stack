import type { BrowserOnlyLocalSelection } from "./browser-only-inherited-authority.js";

type OpenScope = Readonly<{
  operationId: string;
  siteId: string;
  ownerScope: string;
  sessionId: string;
  taskId: string;
}>;

/** Private, local result of an already authorized B open. Never constructed
 * from a Viewer URL, a passive ref, a frame grant or the active/focused tab. */
export type BrowserOnlyOpenedSiteReceipt = OpenScope & Readonly<{
  tabId: string;
  selectionRevision: number;
  ended: AbortSignal;
  current(): BrowserOnlyLocalSelection | null;
}>;

export type BrowserOnlySiteAdmission = OpenScope & Readonly<{
  expiresAtMs: number;
  ended: AbortSignal;
}>;

type OpenedSiteSelection = Readonly<{
  current(): BrowserOnlyLocalSelection | null;
  close(): void;
}>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const OPAQUE = /^[A-Za-z0-9:_-]{1,256}(?![\s\S])/u;
const MAX_SITE_LIFETIME_MS = 10 * 60 * 1_000;

function sameOpen(a: OpenScope, b: OpenScope): boolean {
  return a.operationId === b.operationId && a.siteId === b.siteId && a.ownerScope === b.ownerScope &&
    a.sessionId === b.sessionId && a.taskId === b.taskId;
}

/** Join the exact result produced by B to an independent, already-consumed
 * site allowance. The resolver must return its stable in-process record only
 * while the same authenticated owner's operation, site policy and B lease
 * remain current. This cannot open URLs, make a grant or authorize another
 * selection and is not mounted on HTTP, WSS, or the public tool catalogue. */
export function bindBrowserOnlyOpenedSiteSelection(
  opened: BrowserOnlyOpenedSiteReceipt,
  resolveAuthorizedOpen: (operationId: string) => BrowserOnlySiteAdmission | null,
  lease: AbortSignal,
): OpenedSiteSelection | null {
  if (!(lease instanceof AbortSignal) || lease.aborted || !(opened.ended instanceof AbortSignal) ||
      opened.ended.aborted || !UUID.test(opened.operationId) || !UUID.test(opened.sessionId) ||
      !opened.taskId.startsWith("task-") || !UUID.test(opened.taskId.slice(5)) ||
      !OPAQUE.test(opened.siteId) || opened.siteId.length > 128 || !OPAQUE.test(opened.ownerScope) ||
      opened.ownerScope === "legacy-local" || !OPAQUE.test(opened.tabId) || opened.tabId.length > 128 ||
      !Number.isSafeInteger(opened.selectionRevision) || opened.selectionRevision <= 0) return null;
  const {
    operationId, siteId, ownerScope, sessionId, taskId, tabId, selectionRevision, ended: documentEnded,
  } = opened;
  const expected = Object.freeze({ operationId, siteId, ownerScope, sessionId, taskId, tabId, selectionRevision });
  const readPage = opened.current.bind(opened);
  const initial = Date.now();
  let admission: BrowserOnlySiteAdmission | null;
  try { admission = resolveAuthorizedOpen(operationId); } catch { return null; }
  if (!admission || !sameOpen(expected, admission) || !(admission.ended instanceof AbortSignal) || admission.ended.aborted ||
      !Number.isSafeInteger(admission.expiresAtMs) || !(admission.expiresAtMs > initial) ||
      admission.expiresAtMs - initial > MAX_SITE_LIFETIME_MS) return null;
  const approved = admission;
  const { expiresAtMs, ended: approvalEnded } = approved;
  const retirement = new AbortController();
  const ended = AbortSignal.any([lease, documentEnded, approvalEnded, retirement.signal]);
  if (ended.aborted) return null;
  const selected: BrowserOnlyLocalSelection = Object.freeze({
    phase: "view-only-safe", ownerScope, sessionId, taskId, tabId, selectionRevision, ended,
  });
  let lastCheck = initial;
  const close = () => retirement.abort();
  const timer = setTimeout(close, Math.max(0, expiresAtMs - Date.now()));
  timer.unref();
  ended.addEventListener("abort", () => clearTimeout(timer), { once: true });

  function current(): BrowserOnlyLocalSelection | null {
    if (ended.aborted) return null;
    try {
      const page = readPage();
      const live = resolveAuthorizedOpen(operationId);
      const now = Date.now();
      if (!ended.aborted && now >= lastCheck && now < expiresAtMs &&
          live === approved && sameOpen(expected, live) && live.expiresAtMs === expiresAtMs && live.ended === approvalEnded &&
          page?.phase === "view-only-safe" && page.ownerScope === ownerScope && page.sessionId === sessionId &&
          page.taskId === taskId && page.tabId === tabId && page.selectionRevision === selectionRevision &&
          page.ended === documentEnded) {
        lastCheck = now;
        return selected;
      }
    } catch { /* No authority in an uncertain or drifted state. */ }
    close();
    return null;
  }
  return current() ? Object.freeze({ current, close }) : null;
}

type OpenedSite = Omit<BrowserOnlyOpenedSiteReceipt, "current">;
export type BrowserOnlyOpenedSitePorts = Readonly<{
  readOpenedSite(): OpenedSite | null;
  readLocalSelection(): BrowserOnlyLocalSelection | null;
  resolveAuthorizedOpen(operationId: string): BrowserOnlySiteAdmission | null;
}>;

/** Supply the existing inherited frame receiver with an explicitly composed
 * site-bound selection, never a browser open operation or default fallback. */
export function createBrowserOnlyOpenedSiteReader(
  scope: Pick<OpenScope, "ownerScope" | "sessionId" | "taskId">,
  lease: AbortSignal,
  ports?: BrowserOnlyOpenedSitePorts,
): () => BrowserOnlyLocalSelection | null {
  if (!ports) return () => null;
  const { ownerScope, sessionId, taskId } = scope;
  const used = new Set<string>();
  let active: { opened: OpenedSite; select: OpenedSiteSelection } | undefined;
  const retire = () => { const prior = active; active = undefined; prior?.select.close(); };
  lease.addEventListener("abort", retire, { once: true });
  return () => {
    try {
      if (lease.aborted) { retire(); return null; }
      const opened = ports.readOpenedSite();
      if (!opened || opened.ownerScope !== ownerScope || opened.sessionId !== sessionId || opened.taskId !== taskId) {
        retire(); return null;
      }
      if (active?.opened === opened) return active.select.current();
      retire();
      if (!UUID.test(opened.operationId) || used.size >= 128 || used.has(opened.operationId)) return null;
      used.add(opened.operationId);
      const select = bindBrowserOnlyOpenedSiteSelection({ ...opened, current: () => ports.readLocalSelection() },
        id => ports.resolveAuthorizedOpen(id), lease);
      if (!select) return null;
      active = { opened, select };
      return select.current();
    } catch { retire(); return null; }
  };
}
