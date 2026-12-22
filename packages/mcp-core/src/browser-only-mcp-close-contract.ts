import { z } from "zod";
import { BROWSER_VM2_TAB_REF_PREFIX } from "./browser-only-mcp-read-contract.js";

export const BROWSER_VM2_CLOSE_TOOL = "browser_vm2_close";
export const BROWSER_VM2_CLOSE_NEXT_STEP =
  "Do not reuse a closed VM2 tab. A new opening requires a new operation ID and current authorization; after the browser slot closes it also requires a new attempt. If close is uncertain, reuse the exact same IDs only to read its recorded result; do not send a new close or switch browsers.";

const aliasPattern = /^vm2-tab:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}(?![\s\S])/u;
const vm2Alias = z.string().regex(aliasPattern);
const uuid = z.string().regex(uuidPattern);

export const browserVm2CloseInputSchema = z.object({ tabId: vm2Alias, closeOperationId: uuid }).strict();
export const browserVm2CloseOutputSchema = z.object({ tabId: vm2Alias, completed: z.literal(true) }).strict();
export type BrowserVm2CloseInput = z.infer<typeof browserVm2CloseInputSchema>;
export function readBrowserVm2CloseInput(value: unknown): BrowserVm2CloseInput | null {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, "tabId") || !Object.hasOwn(value, "closeOperationId")) return null;
  const { tabId, closeOperationId } = value as Record<string, unknown>;
  if (typeof tabId !== "string" || typeof closeOperationId !== "string" || !uuidPattern.test(closeOperationId)) return null;
  const openOperationId = browserVm2OpenOperationOf(tabId);
  return openOperationId !== null && openOperationId !== closeOperationId ? Object.freeze({ tabId, closeOperationId }) : null;
}

export function browserVm2OpenOperationOf(tabId: string): string | null {
  return aliasPattern.test(tabId) ? tabId.slice(BROWSER_VM2_TAB_REF_PREFIX.length) : null;
}
