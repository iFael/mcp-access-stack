import { z } from "zod";
import { MAX_BROWSER_ONLY_JPEG_BYTES } from "./browser-only-frame-wire.js";

export const BROWSER_VM2_READ_TOOL = "browser_vm2_read";
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u);
// Never publish the native/legacy tab ID in a VM2 MCP tool result.
export const BROWSER_VM2_TAB_REF_PREFIX = "vm2-tab:";
const tabRef = z.string().regex(/^vm2-tab:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u);
export function browserVm2TabRef(openOperationId: string): string {
  return BROWSER_VM2_TAB_REF_PREFIX + openOperationId;
}

export function isBrowserVm2TabRef(value: string): boolean {
  return tabRef.safeParse(value).success;
}

export function browserVm2ReadDeadline(now: number, lease: number, bearer: number, consent: number): number | null {
  if (![now, lease, bearer, consent].every(value => Number.isSafeInteger(value) && value > 0)) return null;
  const expiresAtMs = Math.min(lease, bearer, consent);
  return now < expiresAtMs ? expiresAtMs : null;
}
const branches = z.union([
  z.object({ operation: z.literal("tabs"), openOperationId: uuid }).strict(),
  z.object({ operation: z.literal("screenshot"), openOperationId: uuid, captureId: uuid }).strict(),
]);
export type BrowserVm2ReadInput = z.infer<typeof branches>;
export function readBrowserVm2Input(value: unknown): BrowserVm2ReadInput | null {
  const parsed = branches.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// The MCP SDK needs a top-level object; publish the same strict alternatives
// checked by the actual Edge handler.
export const browserVm2ReadInputSchema = z.object({
  operation: z.enum(["tabs", "screenshot"]),
  openOperationId: uuid,
  captureId: uuid.optional(),
}).strict().refine(value => readBrowserVm2Input(value) !== null)
  .meta({ anyOf: z.toJSONSchema(branches, { target: "draft-7", io: "input" }).anyOf });

const groupTabRefs = z.array(tabRef).min(1).max(2).refine(refs => new Set(refs).size === refs.length)
  .meta({ uniqueItems: true });
const outputBranches = z.union([
  z.object({ operation: z.literal("tabs"), tabRefs: groupTabRefs }).strict(),
  z.object({ operation: z.literal("screenshot"), tabId: tabRef,
    mimeType: z.literal("image/jpeg"), sizeBytes: z.number().int().min(4).max(MAX_BROWSER_ONLY_JPEG_BYTES) }).strict(),
]);
export const browserVm2ReadOutputSchema = z.object({
  operation: z.enum(["tabs", "screenshot"]), tabRefs: groupTabRefs.optional(),
  tabId: tabRef.optional(), mimeType: z.literal("image/jpeg").optional(),
  sizeBytes: z.number().int().min(4).max(MAX_BROWSER_ONLY_JPEG_BYTES).optional(),
}).strict().refine(value => outputBranches.safeParse(value).success)
  .meta({ anyOf: z.toJSONSchema(outputBranches, { target: "draft-7", io: "output" }).anyOf });
