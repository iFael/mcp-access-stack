// Dedicated internal relay contract. Do not re-export from the root protocol:
// the isolated credential qualification runtime has an independent pinned bundle.
import { COMPANION_INTERNAL_TOOL_PREFIX } from "./companion.js";

export const COMPANION_INTERNAL_RECEIPT_ORIGIN_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}receipt_origin` as const;
export const COMPANION_RECEIPT_ORIGIN_SCOPE = "receipt:origin:read" as const;
