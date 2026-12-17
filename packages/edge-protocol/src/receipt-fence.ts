// Dedicated internal scope; never included in the public tool catalog or release grants.
import { COMPANION_INTERNAL_TOOL_PREFIX } from "./companion.js";

export const INTERNAL_RECEIPT_FENCE_PROBE_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}receipt_fence_probe` as const;
export const RECEIPT_FENCE_PROBE_SCOPE = "receipt:fence:verify" as const;
export const INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}receipt_snapshot_page` as const;
export const RECEIPT_SNAPSHOT_PAGE_SCOPE = "receipt:snapshot:read" as const;
