// Dedicated internal scope; never included in the public tool catalog or release grants.
import { COMPANION_INTERNAL_TOOL_PREFIX } from "./companion.js";

export const INTERNAL_RECEIPT_FENCE_PROBE_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}receipt_fence_probe` as const;
export const RECEIPT_FENCE_PROBE_SCOPE = "receipt:fence:verify" as const;
export const INTERNAL_RECEIPT_SNAPSHOT_PAGE_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}receipt_snapshot_page` as const;
export const RECEIPT_SNAPSHOT_PAGE_SCOPE = "receipt:snapshot:read" as const;

// A validation ref consumes a mutation receipt and must respect the writer fence.
export const INTERNAL_VALIDATION_REF_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}validation_ref` as const;
export const VALIDATION_REF_SCOPE = "github:validation-ref:create-only" as const;

// Independent owner relay. Never alias a validation or release approval.
export const INTERNAL_COMMIT_BRANCH_TOOL = `${COMPANION_INTERNAL_TOOL_PREFIX}commit_branch` as const;
export const COMMIT_BRANCH_SCOPE = "github:commit-branch:create-only" as const;
