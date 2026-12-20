import { z } from "zod";
import { errorCodes } from "./errors.js";
import { operationLifecycleSchema } from "./timeout-policy.js";
import {
  browserDomIndexInputSchema,
  browserDomIndexResultSchema,
  browserFrameSequenceInputSchema,
  browserFrameSequenceResultSchema,
  browserNavigatePathInputSchema,
  browserNavigatePathResultSchema,
  browserProfilePageInputSchema,
  browserProfilePageResultSchema,
} from "./legacy-browser-contracts.js";

export const browserOwnershipSchema = z.enum(["user", "mcp"]);
export type BrowserOwnership = z.infer<typeof browserOwnershipSchema>;

export const browserModeSchema = z.enum(["managed", "personal"]);
export type BrowserMode = z.infer<typeof browserModeSchema>;

export const browserConnectionStateSchema = z.enum([
  "disconnected",
  "connecting",
  "connected",
]);
export type BrowserConnectionState = z.infer<typeof browserConnectionStateSchema>;

export const browserSnapshotKindSchema = z.enum([
  "full",
  "delta",
  "unchanged",
  "unavailable",
]);
export type BrowserSnapshotKind = z.infer<typeof browserSnapshotKindSchema>;

export const browserStateEventSchema = z
  .object({
    sequence: z.number().int().nonnegative(),
    type: z.enum([
      "console",
      "pageerror",
      "request",
      "response",
      "requestfailed",
      "dialog",
      "download",
      "filechooser",
    ]),
    timestamp: z.string().datetime(),
    text: z.string().max(10_000).optional(),
    url: z.string().max(20_000).optional(),
    status: z.number().int().min(100).max(999).optional(),
  })
  .strict();
export type BrowserStateEvent = z.infer<typeof browserStateEventSchema>;

export const browserStateUpdateSchema = z
  .object({
    documentId: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    baseRevision: z.number().int().nonnegative().optional(),
    kind: browserSnapshotKindSchema,
    snapshot: z.string().max(2_000_000).optional(),
    events: z.array(browserStateEventSchema).max(500).optional(),
    refsValid: z.boolean(),
  })
  .strict();
export type BrowserStateUpdate = z.infer<typeof browserStateUpdateSchema>;

export const browserOperationTimingSchema = z
  .object({
    queueMs: z.number().nonnegative().optional(),
    actionMs: z.number().nonnegative(),
    snapshotMs: z.number().nonnegative(),
    totalMs: z.number().nonnegative(),
  })
  .strict();
export type BrowserOperationTiming = z.infer<typeof browserOperationTimingSchema>;

const knownRevisionSchema = z.number().int().nonnegative().optional();
const taskIdSchema = z.string().min(1).max(128);
export const browserTabLifecycleSchema = z.enum([
  "task-scoped",
  "persistent",
  "external",
]);
export type BrowserTabLifecycle = z.infer<typeof browserTabLifecycleSchema>;

export const browserTabSchema = z
  .object({
    tabId: z.string().min(1).max(128),
    taskId: taskIdSchema.optional(),
    lifecycle: browserTabLifecycleSchema.optional(),
    ownership: browserOwnershipSchema,
    purpose: z.string().min(1).max(200),
    reusable: z.boolean(),
    protected: z.boolean(),
    sticky: z.boolean(),
    createdAt: z.string().min(1),
    lastUsedAt: z.string().min(1),
    url: z.url().optional(),
    requestedUrl: z.url().optional(),
    title: z.string().max(500).optional(),
    lockedUrl: z.url().optional(),
    viewerUrl: z.url().optional(),
    paused: z.boolean().optional(),
    localHtmlShared: z.literal(true).optional(),
  })
  .strict();
export type BrowserTab = z.infer<typeof browserTabSchema>;

export const browserStatusInputSchema = z.object({}).strict();
export type BrowserStatusInput = z.infer<typeof browserStatusInputSchema>;

export const browserIdempotencyMetricsSchema = z
  .object({
    entries: z.number().int().nonnegative(),
    hits: z.number().int().nonnegative(),
    misses: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
    evictions: z.number().int().nonnegative(),
    expirations: z.number().int().nonnegative(),
  })
  .strict();
export type BrowserIdempotencyMetrics = z.infer<
  typeof browserIdempotencyMetricsSchema
>;

export const browserContextRecoveryMetricsSchema = z
  .object({
    zeroPageDetections: z.number().int().nonnegative(),
    contextRecoveriesAttempted: z.number().int().nonnegative(),
    contextRecoveriesSucceeded: z.number().int().nonnegative(),
    contextRecoveriesFailed: z.number().int().nonnegative(),
    pagesRecreated: z.number().int().nonnegative(),
    contextsRestarted: z.number().int().nonnegative(),
    staleBindingsRemoved: z.number().int().nonnegative(),
    staleReferencesRemoved: z.number().int().nonnegative(),
    recoveryContentionCount: z.number().int().nonnegative(),
    recoveryDurationMs: z.number().nonnegative(),
  })
  .strict();
export type BrowserContextRecoveryMetrics = z.infer<
  typeof browserContextRecoveryMetricsSchema
>;

export const browserStatusResultSchema = z
  .object({
    state: browserConnectionStateSchema,
    ready: z.boolean(),
    browser: z.literal("chrome"),
    profile: z.enum(["default", "dedicated-persistent", "personal"]),
    autoLaunch: z.boolean(),
    tabGroup: z.literal("MCP"),
    edgeFallback: z.literal("technical-necessity-only"),
    tabCount: z.number().int().nonnegative(),
    taskCount: z.number().int().nonnegative().optional(),
    idempotency: browserIdempotencyMetricsSchema.optional(),
    recovery: browserContextRecoveryMetricsSchema.optional(),
    engine: z.literal("playwright-direct").optional(),
    engineVersion: z.string().min(1).max(100).optional(),
    protocolVersion: z.number().int().positive().optional(),
    playwrightVersion: z.string().min(1).max(100).optional(),
    browserChannel: z.enum(["chromium", "chrome"]).optional(),
    chromiumRevision: z.string().min(1).max(100).optional(),
    capabilities: z
      .object({
        semanticSnapshots: z.boolean(),
        incrementalSnapshots: z.boolean(),
        actionState: z.boolean(),
        perTabConcurrency: z.boolean(),
        zeroPageRecovery: z.boolean().optional(),
        taskLifecycle: z.boolean().optional(),
      })
      .strict()
      .optional(),
    personal: z
      .object({
        connected: z.boolean(),
        browser: z.literal("chrome"),
        profile: z.literal("personal"),
        protocolVersion: z.number().int().positive(),
        extensionVersion: z.string().min(1).max(100).optional(),
        expectedExtensionVersion: z.string().min(1).max(100).optional(),
        reloadPending: z.boolean().optional(),
        reloadReason: z.string().min(1).max(300).optional(),
        capabilities: z.array(z.string().min(1).max(64)).max(64),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BrowserStatusResult = z.infer<typeof browserStatusResultSchema>;

export const browserConnectInputSchema = z.object({}).strict();
export type BrowserConnectInput = z.infer<typeof browserConnectInputSchema>;
export const browserConnectResultSchema = browserStatusResultSchema;
export type BrowserConnectResult = BrowserStatusResult;

export const browserTabsInputSchema = z
  .object({ taskId: taskIdSchema.optional() })
  .strict();
export type BrowserTabsInput = z.infer<typeof browserTabsInputSchema>;
export const browserOpenTabContextSchema = z
  .object({
    url: z.string().min(1).max(500),
    title: z.string().max(200).optional(),
    active: z.boolean(),
  })
  .strict();
export const browserTabsResultSchema = z
  .object({
    tabs: z.array(browserTabSchema).max(100),
    // The user's other tabs, read-only, present only while the user allows it.
    openTabs: z.array(browserOpenTabContextSchema).max(100).optional(),
    // Only registered group identity/counts and sanitized refusals. No
    // titles, URLs or tab identifiers from unshared/orphan groups.
    sharing: z.object({
      groups: z.array(z.object({
        groupId: z.number().int().nonnegative(),
        taskId: taskIdSchema.optional(),
        tabCount: z.number().int().positive(),
      }).strict()).max(100),
      unregisteredGroupCount: z.number().int().nonnegative(),
      detachedTabCount: z.number().int().nonnegative(),
      lastRefusal: z.object({
        code: z.enum(["LOCAL_FILE_ACCESS_REQUIRED", "NAVIGATION_BLOCKED", "GROUP_LIMIT", "SHARE_FAILED"]),
        at: z.string().min(1).max(64),
      }).strict().optional(),
    }).strict().optional(),
  })
  .strict();
export type BrowserTabsResult = z.infer<typeof browserTabsResultSchema>;

export const browserOpenInputSchema = z
  .object({
    taskId: taskIdSchema.optional(),
    browserMode: browserModeSchema.optional(),
    url: z.url().optional(),
    purpose: z.string().min(1).max(200).optional(),
    reusable: z.boolean().optional(),
    protected: z.boolean().optional(),
    sticky: z.boolean().optional(),
    knownRevision: knownRevisionSchema,
  })
  .strict();
export type BrowserOpenInput = z.infer<typeof browserOpenInputSchema>;

// Public MCP argument contract for the isolated Edge opener only. The ordinary
// managed/personal BrowserExecutor contract above does not accept this mode.
export const browserOnlyOpenInputSchema = z.object({
  browserMode: z.literal("browser-only"),
  siteId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u),
  operationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u),
}).strict();

export const browserTabResultSchema = z
  .object({
    tab: browserTabSchema,
    restoredFromCache: z.boolean().optional(),
    cacheAgeMs: z.number().int().nonnegative().optional(),
    state: browserStateUpdateSchema.optional(),
    timing: browserOperationTimingSchema.optional(),
  })
  .strict();
export type BrowserTabResult = z.infer<typeof browserTabResultSchema>;

const tabIdSchema = z.string().min(1).max(128);
const confirmationIdSchema = z.string().min(1).max(128).optional();

// Internal owner-viewer protocol, deliberately not a public MCP operation.
const manualPoint = { x: z.number().min(0).lt(1), y: z.number().min(0).lt(1) };
export const browserViewerInputEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("click"), ...manualPoint }).strict(),
  z.object({ kind: z.literal("wheel"), ...manualPoint,
    dx: z.number().int().min(-2000).max(2000), dy: z.number().int().min(-2000).max(2000) }).strict(),
  z.object({ kind: z.literal("key"), key: z.enum(["Enter", "Tab", "Shift+Tab", "Backspace",
    "Delete", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End",
    "PageUp", "PageDown", "ControlOrMeta+A"]) }).strict(),
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u) }).strict(),
]);
export type BrowserViewerInputEvent = z.infer<typeof browserViewerInputEventSchema>;
const viewerBinding = { taskId: taskIdSchema, tabId: tabIdSchema, controlId: z.uuid() };
export const browserViewerControlSchema = z.discriminatedUnion("action", [
  z.object({ ...viewerBinding, action: z.literal("take") }).strict(),
  z.object({ ...viewerBinding, action: z.literal("input"), event: browserViewerInputEventSchema }).strict(),
  z.object({ ...viewerBinding, action: z.literal("release"), keepSession: z.boolean().optional() }).strict(),
]);
export type BrowserViewerControlInput = z.infer<typeof browserViewerControlSchema>;

export const browserOpenAuthorizedSiteInputSchema = z
  .object({
    siteId: z.string().min(1).max(128),
    purpose: z.string().min(1).max(200),
    taskId: taskIdSchema.optional(),
    confirmationId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type BrowserOpenAuthorizedSiteInput = z.infer<
  typeof browserOpenAuthorizedSiteInputSchema
>;

export const browserOpenAuthorizedSiteConfirmationResultSchema = z
  .object({
    status: z.literal("confirmation_required"),
    taskId: taskIdSchema,
    siteId: z.string().min(1).max(128),
    confirmationId: z.string().min(1).max(128),
    expiresAt: z.iso.datetime(),
    reasons: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const browserAuthenticationStatusSchema = z.enum([
  "not-required",
  "session-reused",
  "performed",
  "interaction-required",
  "failed",
]);
export type BrowserAuthenticationStatus = z.infer<
  typeof browserAuthenticationStatusSchema
>;

export const browserAuthenticationReasonSchema = z.enum([
  "mfa-or-captcha",
  "credential-unavailable",
  "broker-unavailable",
  "broker-access-denied",
  "broker-protocol-mismatch",
  "credentials-invalid",
  "login-form-not-found",
  "submit-outcome-unknown",
  "postcondition-not-reached",
  "capability-unavailable",
  "diagnostic-active",
]);
export type BrowserAuthenticationReason = z.infer<
  typeof browserAuthenticationReasonSchema
>;

export const browserOpenAuthorizedSiteOpenedResultSchema = z
  .object({
    status: z.literal("opened"),
    taskId: taskIdSchema,
    tabId: tabIdSchema,
    authorization: z
      .object({
        status: z.literal("granted"),
        expiresAt: z.iso.datetime(),
      })
      .strict(),
    authentication: z
      .object({
        status: browserAuthenticationStatusSchema,
        reason: browserAuthenticationReasonSchema.optional(),
      })
      .strict(),
    site: z
      .object({
        siteId: z.string().min(1).max(128),
        accessMode: z.literal("business-read-only"),
      })
      .strict(),
    state: browserStateUpdateSchema.optional(),
    timing: browserOperationTimingSchema.optional(),
  })
  .strict();

export const browserOpenAuthorizedSiteResultSchema = z.discriminatedUnion(
  "status",
  [
    browserOpenAuthorizedSiteConfirmationResultSchema,
    browserOpenAuthorizedSiteOpenedResultSchema,
  ],
);
export type BrowserOpenAuthorizedSiteResult = z.infer<
  typeof browserOpenAuthorizedSiteResultSchema
>;

/**
 * Object-shaped representation published through MCP tools/list. Runtime
 * validation still delegates to the canonical discriminated union above.
 */
export const browserOpenAuthorizedSiteToolResultSchema = z
  .object({
    status: z.enum(["confirmation_required", "opened"]),
    taskId: taskIdSchema,
    siteId: z.string().min(1).max(128),
    confirmationId: z.string().min(1).max(128).optional(),
    expiresAt: z.iso.datetime().optional(),
    reasons: z.array(z.string().min(1)).min(1).optional(),
    tabId: tabIdSchema.optional(),
    authorization:
      browserOpenAuthorizedSiteOpenedResultSchema.shape.authorization.optional(),
    authentication:
      browserOpenAuthorizedSiteOpenedResultSchema.shape.authentication.optional(),
    site: browserOpenAuthorizedSiteOpenedResultSchema.shape.site.optional(),
    state: browserStateUpdateSchema.optional(),
    timing: browserOperationTimingSchema.optional(),
  })
  .strict()
  .superRefine((result, context) => {
    if (browserOpenAuthorizedSiteResultSchema.safeParse(result).success) return;
    context.addIssue({
      code: "custom",
      message: "Authorized-site output must match confirmation_required or opened.",
    });
  });

export const browserNavigateInputSchema = z
  .object({
    tabId: tabIdSchema,
    url: z.url(),
    waitUntil: z.enum(["commit", "domcontentloaded", "load"]).optional(),
    confirmationId: confirmationIdSchema,
    knownRevision: knownRevisionSchema,
  })
  .strict();
export type BrowserNavigateInput = z.infer<typeof browserNavigateInputSchema>;

export const browserAccessibilitySummarySchema = z.object({
  source: z.literal("cdp"),
  coverage: z.literal("main-frame-only"),
  frameCount: z.number().int().min(0).max(200),
  nodes: z.array(z.object({
    role: z.string().max(100),
    name: z.string().max(500),
    depth: z.number().int().min(0).max(40),
  }).strict()).max(1000),
  truncated: z.boolean(),
}).strict();
export type BrowserAccessibilitySummary = z.infer<typeof browserAccessibilitySummarySchema>;

export const browserPointSchema = z.object({
  x: z.number().int().min(0).max(20_000),
  y: z.number().int().min(0).max(20_000),
}).strict();
export type BrowserPoint = z.infer<typeof browserPointSchema>;

export const browserSnapshotInputSchema = z
  .object({
    tabId: tabIdSchema,
    knownRevision: knownRevisionSchema,
    forceFull: z.boolean().optional(),
    filter: z.enum(["interactive", "all"]).optional(),
    depth: z.number().int().min(1).max(40).optional(),
    refId: z.string().min(1).max(128).optional(),
    maxChars: z.number().int().min(50).max(200_000).optional(),
    includeAccessibility: z.boolean().optional(),
    point: browserPointSchema.optional(),
  })
  .strict();
export type BrowserSnapshotInput = z.infer<typeof browserSnapshotInputSchema>;
export const browserSnapshotResultSchema = z
  .object({
    tabId: tabIdSchema,
    url: z.url(),
    title: z.string().max(500).optional(),
    pageInstanceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u).optional(),
    accessibility: browserAccessibilitySummarySchema.optional(),
    frameSummary: z.string().max(100_000).optional(),
    pointTarget: z.object({ ref: z.string().min(1).max(128), role: z.string().max(100), name: z.string().max(500) }).strict().optional(),
    content: z.string().max(2_000_000),
    truncated: z.boolean().optional(),
    refs: z
      .array(
        z
          .object({
            ref: z.string().min(1).max(128),
            role: z.string().min(1).max(100),
            name: z.string().max(500),
          })
          .strict(),
      )
      .max(10_000),
    state: browserStateUpdateSchema.optional(),
    timing: browserOperationTimingSchema.optional(),
  })
  .strict();
export type BrowserSnapshotResult = z.infer<typeof browserSnapshotResultSchema>;

export const browserFindInputSchema = z.object({
  tabId: tabIdSchema,
  query: z.string().trim().min(1).max(200),
  role: z.string().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();
export type BrowserFindInput = z.infer<typeof browserFindInputSchema>;

export const browserFindResultSchema = z.object({
  tabId: tabIdSchema,
  url: z.url(),
  matches: z.array(z.object({
    ref: z.string().min(1).max(128),
    role: z.string().min(1).max(100),
    name: z.string().max(500),
    score: z.number().int().min(0).max(100),
  }).strict()).max(20),
}).strict();
export type BrowserFindResult = z.infer<typeof browserFindResultSchema>;

// One observable transition; a pre-existing condition is not proof of a click.
export const browserClickExpectationSchema = z.union([
  z.object({ text: z.string().min(1).max(10000), timeoutMs: z.number().int().positive().max(10000).optional() }).strict(),
  z.object({ absentText: z.string().min(1).max(10000), timeoutMs: z.number().int().positive().max(10000).optional() }).strict(),
  z.object({ url: z.url(), timeoutMs: z.number().int().positive().max(10000).optional() }).strict(),
]);
export type BrowserClickExpectation = z.infer<typeof browserClickExpectationSchema>;

export const browserClickInputSchema = z
  .object({
    tabId: tabIdSchema,
    ref: z.string().min(1).max(128).optional(),
    x: browserPointSchema.shape.x.optional(),
    y: browserPointSchema.shape.y.optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional(),
    confirmationId: confirmationIdSchema,
    knownRevision: knownRevisionSchema,
    expect: browserClickExpectationSchema.optional(),
  })
  .strict()
  .refine((input) => Boolean(input.ref) !== (input.x !== undefined && input.y !== undefined) && ((input.x === undefined) === (input.y === undefined)), { message: "Specify either ref or both x and y." });
export type BrowserClickInput = z.infer<typeof browserClickInputSchema>;

export const browserHoverInputSchema = z.object({
  tabId: tabIdSchema,
  ref: z.string().min(1).max(128).optional(),
  x: browserPointSchema.shape.x.optional(),
  y: browserPointSchema.shape.y.optional(),
  knownRevision: knownRevisionSchema,
}).strict().refine((input) => Boolean(input.ref) !== (input.x !== undefined && input.y !== undefined) && ((input.x === undefined) === (input.y === undefined)), { message: "Specify either ref or both x and y." });
export type BrowserHoverInput = z.infer<typeof browserHoverInputSchema>;

export const browserScrollInputSchema = z.object({
  tabId: tabIdSchema,
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.number().int().min(1).max(10000),
  ref: z.string().min(1).max(128).optional(),
  x: browserPointSchema.shape.x.optional(),
  y: browserPointSchema.shape.y.optional(),
  knownRevision: knownRevisionSchema,
}).strict().refine((v) => (v.x === undefined) === (v.y === undefined) &&
  !(v.ref && v.x !== undefined), { message: "Provide a ref, CSS x/y, or neither." });
export type BrowserScrollInput = z.infer<typeof browserScrollInputSchema>;

export const browserFillInputSchema = z
  .object({
    tabId: tabIdSchema,
    ref: z.string().min(1).max(128),
    value: z.string().max(200_000),
    confirmationId: confirmationIdSchema,
    knownRevision: knownRevisionSchema,
  })
  .strict();
export type BrowserFillInput = z.infer<typeof browserFillInputSchema>;

export const browserDragEndpointSchema = z.union([
  z.object({ ref: z.string().min(1).max(128) }).strict(),
  browserPointSchema,
]);
export type BrowserDragEndpoint = z.infer<typeof browserDragEndpointSchema>;
export const browserDragInputSchema = z.object({
  tabId: tabIdSchema,
  from: browserDragEndpointSchema,
  to: browserDragEndpointSchema,
  steps: z.number().int().min(2).max(40).optional(),
  confirmationId: confirmationIdSchema,
  knownRevision: knownRevisionSchema,
}).strict();
export type BrowserDragInput = z.infer<typeof browserDragInputSchema>;

export const browserFormInputInputSchema = z.object({
  tabId: tabIdSchema,
  ref: z.string().min(1).max(128),
  value: z.union([
    z.string().max(200_000),
    z.number().finite(),
    z.boolean(),
    z.array(z.string().max(500)).min(1).max(100),
  ]),
  confirmationId: confirmationIdSchema,
  knownRevision: knownRevisionSchema,
}).strict();
export type BrowserFormInputInput = z.infer<typeof browserFormInputInputSchema>;

export const browserEvaluateInputSchema = z.object({
  tabId: tabIdSchema,
  function: z.string().trim().min(5).max(8192),
  ref: z.string().min(1).max(128).optional(),
  confirmationId: confirmationIdSchema,
}).strict();
export type BrowserEvaluateInput = z.infer<typeof browserEvaluateInputSchema>;

export const browserEvaluateResultSchema = z.object({
  tabId: tabIdSchema,
  value: z.unknown(),
}).strict();
export type BrowserEvaluateResult = z.infer<typeof browserEvaluateResultSchema>;

export const browserTypeInputSchema = z.object({
  tabId: tabIdSchema,
  text: z.string().max(100_000),
  slowly: z.boolean().optional(),
  submit: z.boolean().optional(),
  confirmationId: confirmationIdSchema,
  knownRevision: knownRevisionSchema,
}).strict();
export type BrowserTypeInput = z.infer<typeof browserTypeInputSchema>;

export const browserPressInputSchema = z
  .object({
    tabId: tabIdSchema,
    key: z.string().min(1).max(100),
    repeat: z.number().int().min(1).max(100).optional(),
    confirmationId: confirmationIdSchema,
    knownRevision: knownRevisionSchema,
  })
  .strict();
export type BrowserPressInput = z.infer<typeof browserPressInputSchema>;

export const browserWaitInputSchema = z
  .object({
    tabId: tabIdSchema,
    timeoutMs: z.number().int().positive().max(120_000).optional(),
    text: z.string().min(1).max(10_000).optional(),
    absentText: z.string().min(1).max(10_000).optional(),
    url: z.url().optional(),
    ref: z.string().min(1).max(128).optional(),
    // Hands the tab to the user with this reason until they hand it back.
    forUser: z.string().trim().min(1).max(200).optional(),
    knownRevision: knownRevisionSchema,
  })
  .strict()
  .refine((input) => input.text !== undefined || input.absentText !== undefined ||
    input.url !== undefined || input.ref !== undefined || input.timeoutMs !== undefined ||
    input.forUser !== undefined, {
    message: "Provide timeoutMs, text, absentText, url, ref, or forUser.",
  })
  .refine((input) => input.forUser === undefined || (input.text === undefined &&
    input.absentText === undefined && input.url === undefined && input.ref === undefined), {
    message: "forUser waits for the user and cannot be combined with page conditions.",
  });
export type BrowserWaitInput = z.infer<typeof browserWaitInputSchema>;

export const browserExtractionCompletionModeSchema = z.enum([
  "visible",
  "document",
  "document-and-safe-pagination",
]);
export type BrowserExtractionCompletionMode = z.infer<
  typeof browserExtractionCompletionModeSchema
>;

export const browserExtractionCompletenessSchema = z
  .object({
    status: z.enum(["complete", "partial"]),
    reason: z.enum([
      "targeted",
      "visible-only",
      "end-of-document",
      "pagination-end",
      "pagination-available",
      "scroll-limit",
      "page-limit",
      "byte-limit",
      "time-limit",
      "no-progress",
      "cycle",
      "unsafe-pagination",
      "virtualized-content",
    ]),
    mode: browserExtractionCompletionModeSchema,
    pages: z.number().int().min(1).max(100),
    scrolls: z.number().int().nonnegative().max(10_000),
    bytes: z.number().int().nonnegative(),
    paginationAvailable: z.boolean().optional(),
  })
  .strict();
export type BrowserExtractionCompleteness = z.infer<
  typeof browserExtractionCompletenessSchema
>;

export const browserExtractInputSchema = z
  .object({
    tabId: tabIdSchema,
    ref: z.string().min(1).max(128).optional(),
    selector: z.string().min(1).max(2_000).optional(),
    format: z.enum(["text", "html", "json"]).optional(),
    completion: browserExtractionCompletionModeSchema.optional(),
  })
  .strict();
export type BrowserExtractInput = z.infer<typeof browserExtractInputSchema>;
export const browserExtractResultSchema = z
  .object({
    tabId: tabIdSchema,
    format: z.enum(["text", "html", "json"]),
    value: z.unknown(),
    completeness: browserExtractionCompletenessSchema.optional(),
  })
  .strict();
export type BrowserExtractResult = z.infer<typeof browserExtractResultSchema>;

const browserSequenceStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("navigate"),
    url: z.url(),
    waitUntil: z.enum(["commit", "domcontentloaded", "load"]).optional(),
  }).strict(),
  z.object({
    action: z.literal("click"),
    ref: z.string().min(1).max(128),
    button: z.enum(["left", "right", "middle"]).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional(),
    confirmationId: confirmationIdSchema,
  }).strict(),
  z.object({
    action: z.literal("fill"),
    ref: z.string().min(1).max(128),
    value: z.string().max(100_000),
  }).strict(),
  z.object({
    action: z.literal("press"),
    key: z.string().min(1).max(100),
    repeat: z.number().int().min(1).max(100).optional(),
    confirmationId: confirmationIdSchema,
  }).strict(),
  z.object({
    action: z.literal("hover"),
    ref: z.string().min(1).max(128).optional(),
    x: browserPointSchema.shape.x.optional(),
    y: browserPointSchema.shape.y.optional(),
  }).strict(),
  z.object({
    action: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right"]),
    amount: z.number().int().min(1).max(10000),
    ref: z.string().min(1).max(128).optional(),
    x: browserPointSchema.shape.x.optional(),
    y: browserPointSchema.shape.y.optional(),
  }).strict(),
  z.object({
    action: z.literal("drag"),
    from: browserDragEndpointSchema,
    to: browserDragEndpointSchema,
    steps: z.number().int().min(2).max(40).optional(),
    confirmationId: confirmationIdSchema,
  }).strict(),
  z.object({
    action: z.literal("formInput"),
    ref: z.string().min(1).max(128),
    value: browserFormInputInputSchema.shape.value,
    confirmationId: confirmationIdSchema,
  }).strict(),
  z.object({
    action: z.literal("type"),
    text: z.string().max(100_000),
    slowly: z.boolean().optional(),
    submit: z.boolean().optional(),
    confirmationId: confirmationIdSchema,
  }).strict(),
  z.object({
    action: z.literal("wait"),
    timeoutMs: z.number().int().positive().max(120_000).optional(),
    text: z.string().min(1).max(10_000).optional(),
    ref: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({
    action: z.literal("extract"),
    ref: z.string().min(1).max(128).optional(),
    selector: z.string().min(1).max(2_000).optional(),
    format: z.enum(["text", "html", "json"]).optional(),
    completion: browserExtractionCompletionModeSchema.optional(),
  }).strict(),
]);
export const browserSequenceInputSchema = z
  .object({
    tabId: tabIdSchema,
    steps: z.array(browserSequenceStepSchema).min(1).max(20),
    finalSnapshot: z.boolean().optional(),
    finalScreenshot: z.boolean().optional(),
    knownRevision: knownRevisionSchema,
  })
  .strict()
  .superRefine((input, context) => {
    input.steps.forEach((step, index) => {
      if (step.action === "hover" &&
          (Boolean(step.ref) === (step.x !== undefined && step.y !== undefined) ||
            (step.x === undefined) !== (step.y === undefined))) {
        context.addIssue({ code: "custom", path: ["steps", index],
          message: "Hover requires a ref or a viewport CSS x/y point." });
      }
      if (step.action === "scroll" &&
          ((step.x === undefined) !== (step.y === undefined) ||
            (step.ref !== undefined && step.x !== undefined))) {
        context.addIssue({ code: "custom", path: ["steps", index],
          message: "Scroll requires either a ref, coordinates, or the page." });
      }
      if (
        step.action === "wait" &&
        step.timeoutMs === undefined &&
        step.text === undefined &&
        step.ref === undefined
      ) {
        context.addIssue({
          code: "custom",
          path: ["steps", index],
          message: "A wait step requires timeoutMs, text, or ref.",
        });
      }
    });
  });
export type BrowserSequenceInput = z.infer<typeof browserSequenceInputSchema>;
export type BrowserSequenceStep = BrowserSequenceInput["steps"][number];
export const browserSequenceStepResultSchema = z
  .object({
    index: z.number().int().nonnegative(),
    action: z.enum(["navigate", "click", "fill", "hover", "scroll", "drag", "formInput", "type", "press", "wait", "extract"]),
    completed: z.literal(true),
    unverified: z.boolean().optional(),
    value: z.unknown().optional(),
    completeness: browserExtractionCompletenessSchema.optional(),
    durationMs: z.number().nonnegative().optional(),
  })
  .strict();
export const browserSequenceResultSchema = z
  .object({
    tabId: tabIdSchema,
    completed: z.literal(true),
    steps: z.array(browserSequenceStepResultSchema).max(20),
    unverified: z.boolean().optional(),
    snapshot: browserSnapshotResultSchema.optional(),
    screenshot: z.lazy(() => browserScreenshotResultSchema).optional(),
    actionSummary: z.array(z.object({ index: z.number().int().nonnegative(), action: z.string().max(64), durationMs: z.number().nonnegative() }).strict()).max(200).optional(),
    state: browserStateUpdateSchema.optional(),
    timing: browserOperationTimingSchema.optional(),
  })
  .strict();
export type BrowserSequenceResult = z.infer<typeof browserSequenceResultSchema>;

const browserFrameNameSchema = z.string().min(1).max(200);
const browserFrameSelectorSchema = z.string().min(1).max(2_000);

export const browserFrameExtractInputSchema = z
  .object({
    tabId: tabIdSchema,
    frame: browserFrameNameSchema,
    selector: browserFrameSelectorSchema.optional(),
    format: z.enum(["text", "html", "json"]).optional(),
    completion: z.enum(["visible", "document"]).optional(),
  })
  .strict();
export type BrowserFrameExtractInput = z.infer<typeof browserFrameExtractInputSchema>;

export const browserFrameExtractResultSchema = z
  .object({
    tabId: tabIdSchema,
    frame: browserFrameNameSchema,
    format: z.enum(["text", "html", "json"]),
    value: z.unknown(),
    completeness: browserExtractionCompletenessSchema.optional(),
  })
  .strict();
export type BrowserFrameExtractResult = z.infer<typeof browserFrameExtractResultSchema>;

export const browserFrameClickInputSchema = z
  .object({
    tabId: tabIdSchema,
    frame: browserFrameNameSchema,
    selector: browserFrameSelectorSchema.optional(),
    text: z.string().min(1).max(500).optional(),
    match: z.enum(["exact", "contains"]).optional(),
    index: z.number().int().nonnegative().optional(),
    confirmationId: confirmationIdSchema,
    knownRevision: knownRevisionSchema,
  })
  .strict()
  .refine((input) => input.selector !== undefined || input.text !== undefined, {
    message: "Provide selector or text.",
  });
export type BrowserFrameClickInput = z.infer<typeof browserFrameClickInputSchema>;

export const browserFrameFillInputSchema = z
  .object({
    tabId: tabIdSchema,
    frame: browserFrameNameSchema,
    selector: browserFrameSelectorSchema,
    value: z.string().max(200_000),
    confirmationId: confirmationIdSchema,
    knownRevision: knownRevisionSchema,
  })
  .strict();
export type BrowserFrameFillInput = z.infer<typeof browserFrameFillInputSchema>;

export const browserScreenshotRegionSchema = z.object({
  x: z.number().int().min(0).max(20_000),
  y: z.number().int().min(0).max(20_000),
  width: z.number().int().min(1).max(10_000),
  height: z.number().int().min(1).max(10_000),
}).strict().refine((value) => value.width * value.height <= 12_000_000, {
  message: "Screenshot region exceeds the 12 megapixel cap.",
});
export type BrowserScreenshotRegion = z.infer<typeof browserScreenshotRegionSchema>;
export const browserScreenshotInputSchema = z
  .object({
    tabId: tabIdSchema,
    fullPage: z.boolean().optional(),
    region: browserScreenshotRegionSchema.optional(),
    scale: z.enum(["css", "device"]).optional(),
    zoom: z.number().min(1).max(8).optional(),
  })
  .strict()
  .refine((value) => !(value.fullPage && value.region), {
    message: "A screenshot cannot be both full-page and clipped.",
  })
  .refine((value) => value.zoom === undefined || value.region !== undefined, {
    message: "Zoom magnifies a clipped region; provide region.",
  });
export type BrowserScreenshotInput = z.infer<typeof browserScreenshotInputSchema>;
export const browserScreenshotImageContentSchema = z
  .object({
    type: z.literal("image"),
    data: z.string().min(1).max(3_200_000),
    mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  })
  .strict();
export type BrowserScreenshotImageContent = z.infer<typeof browserScreenshotImageContentSchema>;
export const browserScreenshotResultSchema = z
  .object({
    tabId: tabIdSchema,
    path: z.string().min(1).max(4_096),
    sizeBytes: z.number().int().nonnegative(),
    imageContent: browserScreenshotImageContentSchema.optional(),
  })
  .strict();
export type BrowserScreenshotResult = z.infer<typeof browserScreenshotResultSchema>;
export const browserScreenshotTransportResultSchema = browserScreenshotResultSchema
  .extend({
    mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]).optional(),
    contentBase64: z.string().min(1).max(3_200_000).optional(),
  })
  .superRefine((result, context) => {
    if ((result.mimeType === undefined) !== (result.contentBase64 === undefined)) {
      context.addIssue({
        code: "custom",
        message: "Screenshot image transport requires mimeType and contentBase64 together.",
      });
    }
  });

export const browserViewportInputSchema = z.object({
  tabId: tabIdSchema,
  preset: z.enum(["desktop", "tablet", "mobile", "custom", "window", "reset"]),
  width: z.number().int().min(240).max(3840).optional(),
  height: z.number().int().min(240).max(2160).optional(),
  deviceScaleFactor: z.number().min(0.5).max(4).optional(),
  colorScheme: z.enum(["light", "dark", "no-preference"]).optional(),
  touch: z.boolean().optional(),
  userAgent: z.string().min(1).max(512).regex(/^[\x20-\x7e]+$/u).optional(),
}).strict().superRefine((input, ctx) => {
  const sized = input.preset === "custom" || input.preset === "window";
  if (sized && (input.width === undefined || input.height === undefined)) {
    ctx.addIssue({ code: "custom", message: "Custom viewport and window resize require width and height." });
  }
  if (!sized && (input.width !== undefined || input.height !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Dimensions are only valid with custom viewport or window resize." });
  }
  if ((input.preset === "reset" || input.preset === "window") && (input.deviceScaleFactor !== undefined || input.colorScheme !== undefined || input.touch !== undefined || input.userAgent !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Reset and window resize do not allow emulation overrides." });
  }
});
export type BrowserViewportInput = z.infer<typeof browserViewportInputSchema>;
export const browserViewportResultSchema = z.object({
  tabId: tabIdSchema,
  width: z.number().int().min(1),
  height: z.number().int().min(1),
  deviceScaleFactor: z.number().positive(),
  mobile: z.boolean(),
  touch: z.boolean(),
  colorScheme: z.enum(["light", "dark", "no-preference"]),
  emulated: z.boolean(),
  userAgent: z.string().max(512),
  window: z.object({
    width: z.number().int().min(1),
    height: z.number().int().min(1),
  }).strict().optional(),
}).strict();
export type BrowserViewportResult = z.infer<typeof browserViewportResultSchema>;

export const browserDialogInputSchema = z.object({
  tabId: tabIdSchema,
  action: z.enum(["arm", "inspect", "respond", "cancel"]),
  response: z.enum(["accept", "dismiss"]).optional(),
  expectedMessage: z.string().max(2000).optional(),
  promptText: z.string().max(2000).optional(),
  confirmationId: confirmationIdSchema,
}).strict().superRefine((input, ctx) => {
  if (input.action === "respond" && (!input.response || input.expectedMessage === undefined)) {
    ctx.addIssue({ code: "custom", message: "Respond requires the inspected exact message and a response." });
  }
  if (input.action !== "respond" && (input.response || input.expectedMessage !== undefined || input.promptText || input.confirmationId)) {
    ctx.addIssue({ code: "custom", message: "Only response actions accept message, response and confirmation." });
  }
  if (input.promptText !== undefined && (input.action !== "respond" || input.response !== "accept")) {
    ctx.addIssue({ code: "custom", message: "Prompt text is only allowed for accepting a prompt." });
  }
});
export type BrowserDialogInput = z.infer<typeof browserDialogInputSchema>;
export const browserDialogResultSchema = z.object({
  tabId: tabIdSchema,
  state: z.enum(["idle", "armed", "open"]),
  dialogType: z.enum(["alert", "confirm", "prompt", "beforeunload"]).optional(),
  message: z.string().max(2000).optional(),
  expiresAt: z.string().datetime().optional(),
}).strict();
export type BrowserDialogResult = z.infer<typeof browserDialogResultSchema>;

export const browserTabActionInputSchema = z.object({ tabId: tabIdSchema }).strict();
export type BrowserTabActionInput = z.infer<typeof browserTabActionInputSchema>;

export const browserCloseTabInputSchema = z
  .object({
    tabId: tabIdSchema,
    confirmationId: confirmationIdSchema,
  })
  .strict();
export type BrowserCloseTabInput = z.infer<typeof browserCloseTabInputSchema>;

export const browserFinishTaskInputSchema = z
  .object({
    taskId: taskIdSchema.optional(),
    keepOpen: z.boolean().optional(),
    pause: z.boolean().optional(),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.keepOpen === true && input.taskId === undefined) {
      context.addIssue({
        code: "custom",
        path: ["taskId"],
        message: "browser_finish_task keepOpen requires an explicit taskId.",
      });
    }
    if (input.pause === true && input.taskId === undefined) {
      context.addIssue({
        code: "custom",
        path: ["taskId"],
        message: "browser_finish_task pause requires an explicit taskId.",
      });
    }
    if (input.pause === true && input.keepOpen === true) {
      context.addIssue({
        code: "custom",
        path: ["pause"],
        message: "browser_finish_task takes either pause or keepOpen, not both.",
      });
    }
  });
export type BrowserFinishTaskInput = z.infer<typeof browserFinishTaskInputSchema>;
export const browserFinishTaskResultSchema = z
  .object({
    completed: z.literal(true),
    taskId: taskIdSchema.optional(),
    closedTabs: z.number().int().nonnegative(),
    closedTabIds: z.array(tabIdSchema).max(100).optional(),
    releasedTabs: z.number().int().nonnegative().optional(),
    releasedTabIds: z.array(tabIdSchema).max(100).optional(),
    pausedTabs: z.number().int().nonnegative().optional(),
    pausedTabIds: z.array(tabIdSchema).max(100).optional(),
    browserClosed: z.boolean(),
  })
  .strict();
export type BrowserFinishTaskResult = z.infer<typeof browserFinishTaskResultSchema>;

// Notes the user writes in the ChatGPT task reply card for a running
// task: answers, test confirmations, errors they saw. Each one is delivered once.
export const browserUserMessageSchema = z
  .object({
    id: z.string().regex(/^msg_[a-z0-9-]{8,64}$/),
    text: z.string().min(1).max(2_000),
    sentAt: z.iso.datetime(),
    taskId: taskIdSchema.optional(),
  })
  .strict();
export type BrowserUserMessage = z.infer<typeof browserUserMessageSchema>;
export const browserUserMessagesInputSchema = z
  .object({
    taskId: taskIdSchema.optional(),
    question: z.string().trim().min(1).max(500).optional(),
    // The choices the card shows as buttons, A to D.
    options: z.array(z.string().trim().min(1).max(120)).min(2).max(4).optional(),
    waitMs: z.number().int().min(0).max(50_000).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.question !== undefined && input.taskId === undefined) {
      context.addIssue({
        code: "custom",
        path: ["taskId"],
        message: "browser_user_messages question requires the taskId it is asked for.",
      });
    }
    if (input.options !== undefined && input.question === undefined) {
      context.addIssue({
        code: "custom",
        path: ["options"],
        message: "browser_user_messages options require the question they answer.",
      });
    }
  });
export type BrowserUserMessagesInput = z.infer<typeof browserUserMessagesInputSchema>;
export const browserUserMessagesResultSchema = z
  .object({
    messages: z.array(browserUserMessageSchema).max(50),
    asked: z.boolean().optional(),
    /** When the Edge showed this card; an older card of the task folds into one line. */
    shownAt: z.iso.datetime().optional(),
  })
  .strict();
export type BrowserUserMessagesResult = z.infer<typeof browserUserMessagesResultSchema>;
// The reply card asks when the newest card of its task was shown, to fold when it is not that one.
export const browserUserCardInputSchema = z.object({ taskId: taskIdSchema.optional() }).strict();
export const browserUserCardResultSchema = z.object({ shownAt: z.iso.datetime().optional() }).strict();
// What the user writes in the card browser_user_messages shows in the ChatGPT
// conversation. Only that card calls it; the model never does.
export const browserUserReplyInputSchema = z
  .object({
    taskId: taskIdSchema.optional(),
    text: z.string().trim().min(1).max(2_000),
    /** Chosen by the card, so sending the same message again after a lost answer never delivers it twice. */
    id: z.string().regex(/^msg_[a-z0-9-]{8,64}$/).optional(),
  })
  .strict();
export type BrowserUserReplyInput = z.infer<typeof browserUserReplyInputSchema>;
export const browserUserReplyResultSchema = z
  .object({
    id: z.string().regex(/^msg_[a-z0-9-]{8,64}$/),
    accepted: z.boolean(),
    /** The MCP forwarded it with a tool result or submitted it to the conversation; this is not a model-read acknowledgement. */
    delivered: z.boolean().optional(),
  })
  .strict();
export type BrowserUserReplyResult = z.infer<typeof browserUserReplyResultSchema>;

export const browserProgressStepSchema = z
  .object({
    text: z.string().trim().min(1).max(200),
    state: z.enum(["done", "doing", "todo", "failed", "skipped"]),
    /** Why the step is waiting, or what it is doing now, in a few words. */
    detail: z.string().trim().min(1).max(160).optional(),
    /** The GitHub page that shows this step (a workflow run, a pull request). */
    link: z.string().regex(/^https:\/\/github\.com\/[^\s"<>]{1,280}$/u).optional(),
  })
  .strict();
const progressPlanIdSchema = z.string().regex(/^plan_[0-9a-f-]{36}$/);
export const browserProgressInputSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    steps: z.array(browserProgressStepSchema).min(1).max(20).optional(),
    /** Shows the card of this plan again, as it is now, where the answer is. */
    planId: progressPlanIdSchema.optional(),
  })
  .strict()
  .refine((value) => value.planId !== undefined
    ? value.title === undefined && value.steps === undefined
    : value.title !== undefined && value.steps !== undefined, {
    message: "Pass title and steps to open a plan, or only planId to show its card again.",
  });
export type BrowserProgressInput = z.infer<typeof browserProgressInputSchema>;
export const browserProgressUpdateInputSchema = z
  .object({
    planId: progressPlanIdSchema,
    title: z.string().trim().min(1).max(120).optional(),
    steps: z.array(browserProgressStepSchema).min(1).max(20),
  })
  .strict();
export const browserProgressReadInputSchema = z.object({ planId: progressPlanIdSchema.optional() }).strict();
export const browserProgressPlanSchema = z
  .object({
    planId: progressPlanIdSchema,
    title: z.string().min(1).max(120),
    steps: z.array(browserProgressStepSchema.extend({
      /** When the step began and ended, as the Edge saw its states change. */
      startedAt: z.iso.datetime().optional(),
      endedAt: z.iso.datetime().optional(),
    }).strict()).min(1).max(20),
    updatedAt: z.iso.datetime(),
    activity: z.object({ status: z.enum(["running", "waiting", "idle"]), observedAt: z.iso.datetime() }).strict().optional(),
    observedSteps: z.array(browserProgressStepSchema.extend({ startedAt: z.iso.datetime().optional(), endedAt: z.iso.datetime().optional() }).strict()).max(20).optional(),
    /** When its card was last shown; an older card of the plan folds into one line. */
    shownAt: z.iso.datetime().optional(),
  })
  .strict();
export type BrowserProgressPlan = z.infer<typeof browserProgressPlanSchema>;

export const browserDownloadInputSchema = z
  .object({
    tabId: tabIdSchema,
    ref: z.string().min(1).max(128).optional(),
    url: z.url().optional(),
    confirmationId: confirmationIdSchema,
  })
  .strict()
  .refine((input) => input.ref !== undefined || input.url !== undefined, {
    message: "Provide ref or url.",
  });
export type BrowserDownloadInput = z.infer<typeof browserDownloadInputSchema>;
export const browserDownloadResultSchema = z
  .object({
    tabId: tabIdSchema,
    path: z.string().min(1).max(4_096),
    suggestedFilename: z.string().min(1).max(500).optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type BrowserDownloadResult = z.infer<typeof browserDownloadResultSchema>;

export const browserUploadFileSchema = z
  .object({
    name: z.string().trim().min(1).max(255).regex(/^[^/\\\x00]+$/u),
    contentBase64: z.string().max(8 * 1024 * 1024).optional(),
    // A browser_screenshot result: an in-memory handle for personal Chrome, or a path for managed mode.
    screenshotPath: z.string().min(1).max(4_096).optional(),
    mimeType: z.string().trim().min(1).max(255).optional(),
  })
  .strict()
  .refine((file) => (file.contentBase64 === undefined) !== (file.screenshotPath === undefined), {
    message: "Provide exactly one of contentBase64 or screenshotPath.",
  });
export type BrowserUploadFile = z.infer<typeof browserUploadFileSchema>;

export const browserUploadInputSchema = z
  .object({
    tabId: tabIdSchema,
    files: z.array(browserUploadFileSchema).min(1).max(10),
    triggerRef: z.string().min(1).max(128).optional(),
    inputRef: z.string().min(1).max(128).optional(),
    selector: z.string().min(1).max(2_000).optional(),
    dropRef: z.string().min(1).max(128).optional(),
    confirmationId: confirmationIdSchema,
  })
  .strict()
  .superRefine((input, context) => {
    if (input.dropRef !== undefined &&
        (input.triggerRef !== undefined || input.inputRef !== undefined || input.selector !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["dropRef"],
        message: "dropRef targets a drop zone and cannot be combined with a file input target.",
      });
    }
    const names = new Set<string>();
    for (const [index, file] of input.files.entries()) {
      const normalized = file.name.toLocaleLowerCase("en-US");
      if (names.has(normalized)) {
        context.addIssue({
          code: "custom",
          path: ["files", index, "name"],
          message: "Upload file names must be unique.",
        });
      }
      names.add(normalized);
    }
  });
export type BrowserUploadInput = z.infer<typeof browserUploadInputSchema>;

export const browserUploadResultSchema = z
  .object({
    tabId: tabIdSchema,
    completed: z.literal(true),
    fileCount: z.number().int().positive(),
    totalBytes: z.number().int().nonnegative(),
  })
  .strict();
export type BrowserUploadResult = z.infer<typeof browserUploadResultSchema>;

export const browserActionResultSchema = z
  .object({
    tabId: tabIdSchema,
    completed: z.literal(true),
    // Input was dispatched, but the page could not prove whether it changed.
    // Never invite an automatic retry of a potentially duplicated insertion.
    unverified: z.boolean().optional(),
    // Verified semantic target of a coordinate click, including child frames.
    clicked: z.object({
      frame: z.string().max(200),
      role: z.string().max(100),
      name: z.string().max(200),
    }).strict().optional(),
    // Side-effect-free Chrome hit-test used by the personal-browser bridge.
    dialog: z.object({
      state: z.enum(["open", "handled"]),
      dialogType: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
      message: z.string().max(2000),
    }).strict().optional(),
    inspected: z.object({
      frame: z.string().max(200),
      role: z.string().max(100),
      name: z.string().max(200),
      tag: z.string().max(100),
      type: z.string().max(100),
      submitLike: z.boolean(),
      formMethod: z.string().max(20),
      elementToken: z.string().uuid(),
      frameUrl: z.string().max(2048),
      frameTitle: z.string().max(200),
    }).strict().optional(),
    state: browserStateUpdateSchema.optional(),
    timing: browserOperationTimingSchema.optional(),
  })
  .strict();
export type BrowserActionResult = z.infer<typeof browserActionResultSchema>;

export const browserConsoleLevelSchema = z.enum([
  "error",
  "warning",
  "info",
  "debug",
]);
export type BrowserConsoleLevel = z.infer<typeof browserConsoleLevelSchema>;

export const browserNetworkDetailSchema = z.enum([
  "request",
  "request-headers",
  "request-body",
  "response-headers",
  "response-body",
]);
export type BrowserNetworkDetail = z.infer<typeof browserNetworkDetailSchema>;

export const browserArtifactKindSchema = z.enum(["trace", "video", "pdf"]);
export type BrowserArtifactKind = z.infer<typeof browserArtifactKindSchema>;

export const browserDiagnosticTextSchema = z
  .object({
    text: z.string().max(4 * 1024 * 1024),
    truncated: z.boolean(),
    collectedAt: z.string().datetime(),
  })
  .strict();
export type BrowserDiagnosticText = z.infer<typeof browserDiagnosticTextSchema>;
export type BrowserDiagnosticTextResult = BrowserDiagnosticText;

export const browserArtifactSchema = z
  .object({
    kind: browserArtifactKindSchema,
    path: z.string().min(1).max(4_096),
    sizeBytes: z.number().int().nonnegative(),
    createdAt: z.string().datetime(),
  })
  .strict();
export type BrowserArtifact = z.infer<typeof browserArtifactSchema>;

export const browserArtifactCollectionSchema = z
  .object({
    kind: browserArtifactKindSchema,
    files: z.array(browserArtifactSchema).max(5_000),
    totalBytes: z.number().int().nonnegative(),
    createdAt: z.string().datetime(),
  })
  .strict();
export type BrowserArtifactCollection = z.infer<
  typeof browserArtifactCollectionSchema
>;

const browserNetworkFilterSchema = z
  .string()
  .max(500)
  .refine((value) => !/[\r\n\0]/.test(value), {
    message: "Browser network filter contains forbidden control characters.",
  })
  .refine((value) => {
    try {
      void new RegExp(value);
      return true;
    } catch {
      return false;
    }
  }, { message: "Browser network filter must be a valid regular expression." });

const browserArtifactFilenameSchema = z
  .string()
  .min(1)
  .max(180)
  .refine(
    (value) =>
      !value.includes("/") &&
      !value.includes("\\") &&
      !value.includes("..") &&
      !/[\r\n\0]/.test(value),
    { message: "Browser artifact filename must be a simple filename." },
  );

export const browserConsoleInputSchema = z
  .object({
    tabId: tabIdSchema,
    level: browserConsoleLevelSchema.optional(),
    pattern: browserNetworkFilterSchema.optional(),
    onlyErrors: z.boolean().optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
    clear: z.boolean().optional(),
  })
  .strict();
export type BrowserConsoleInput = z.infer<typeof browserConsoleInputSchema>;

export const browserConsoleResultSchema = browserDiagnosticTextSchema
  .extend({ tabId: tabIdSchema })
  .strict();
export type BrowserConsoleResult = z.infer<typeof browserConsoleResultSchema>;

export const browserNetworkListInputSchema = z
  .object({
    tabId: tabIdSchema,
    includeStatic: z.boolean().optional(),
    filter: browserNetworkFilterSchema.optional(),
    capture: z.enum(["start", "read", "stop"]).optional(),
    captureHeaders: z.boolean().optional(),
    captureBodies: z.boolean().optional(),
    clear: z.boolean().optional(),
  })
  .strict();
export type BrowserNetworkListInput = z.infer<
  typeof browserNetworkListInputSchema
>;

export const browserNetworkInspectInputSchema = z
  .object({
    tabId: tabIdSchema,
    index: z.number().int().positive(),
    detail: browserNetworkDetailSchema.optional(),
  })
  .strict();
export type BrowserNetworkInspectInput = z.infer<
  typeof browserNetworkInspectInputSchema
>;

export const browserNetworkResultSchema = browserDiagnosticTextSchema
  .extend({ tabId: tabIdSchema })
  .strict();
export type BrowserNetworkResult = z.infer<typeof browserNetworkResultSchema>;

export const browserTraceInputSchema = z.object({ tabId: tabIdSchema }).strict();
export type BrowserTraceInput = z.infer<typeof browserTraceInputSchema>;

export const browserTraceStartResultSchema = z
  .object({
    tabId: tabIdSchema,
    active: z.literal(true),
  })
  .strict();
export type BrowserTraceStartResult = z.infer<
  typeof browserTraceStartResultSchema
>;

export const browserTraceStopResultSchema = browserArtifactCollectionSchema
  .extend({
    tabId: tabIdSchema,
    kind: z.literal("trace"),
  })
  .strict();
export type BrowserTraceStopResult = z.infer<
  typeof browserTraceStopResultSchema
>;

export const browserVideoStartInputSchema = z
  .object({
    tabId: tabIdSchema,
    filename: browserArtifactFilenameSchema.optional(),
    width: z.number().int().min(64).max(3_840).optional(),
    height: z.number().int().min(64).max(2_160).optional(),
  })
  .strict()
  .refine(
    (input) =>
      (input.width === undefined && input.height === undefined) ||
      (input.width !== undefined && input.height !== undefined),
    { message: "Browser video width and height must be provided together." },
  );
export type BrowserVideoStartInput = z.infer<
  typeof browserVideoStartInputSchema
>;

export const browserVideoStartResultSchema = z
  .object({
    tabId: tabIdSchema,
    path: z.string().min(1).max(4_096),
    active: z.literal(true),
  })
  .strict();
export type BrowserVideoStartResult = z.infer<
  typeof browserVideoStartResultSchema
>;

export const browserVideoStopInputSchema = browserTraceInputSchema;
export type BrowserVideoStopInput = BrowserTraceInput;

export const browserVideoStopResultSchema = browserArtifactSchema
  .extend({
    tabId: tabIdSchema,
    kind: z.literal("video"),
  })
  .strict();
export type BrowserVideoStopResult = z.infer<
  typeof browserVideoStopResultSchema
>;

export const browserPdfInputSchema = z
  .object({
    tabId: tabIdSchema,
    filename: browserArtifactFilenameSchema.optional(),
  })
  .strict();
export type BrowserPdfInput = z.infer<typeof browserPdfInputSchema>;

export const browserPdfResultSchema = browserArtifactSchema
  .extend({
    tabId: tabIdSchema,
    kind: z.literal("pdf"),
  })
  .strict();
export type BrowserPdfResult = z.infer<typeof browserPdfResultSchema>;
export const browserPdfTransportResultSchema = z.object({
  tabId: tabIdSchema,
  kind: z.literal("pdf"),
  contentBase64: z.string().min(12).max(17 * 1024 * 1024),
  sizeBytes: z.number().int().min(8).max(12 * 1024 * 1024),
  createdAt: z.string().datetime(),
}).strict();

export const browserDiagnosticsInputSchema = z
  .object({
    tabId: tabIdSchema,
    consoleLevel: browserConsoleLevelSchema.optional(),
    includeStaticRequests: z.boolean().optional(),
    requestFilter: browserNetworkFilterSchema.optional(),
    clearAfterRead: z.boolean().optional(),
  })
  .strict();
export type BrowserDiagnosticsInput = z.infer<
  typeof browserDiagnosticsInputSchema
>;

export const browserDiagnosticsResultSchema = z
  .object({
    tabId: tabIdSchema,
    console: browserDiagnosticTextSchema,
    network: browserDiagnosticTextSchema,
    traceActive: z.boolean(),
    videoActive: z.boolean(),
    collectedAt: z.string().datetime(),
  })
  .strict();
export type BrowserDiagnosticsResult = z.infer<
  typeof browserDiagnosticsResultSchema
>;

export const browserOperationSchema = z.enum([
  "status",
  "connect",
  "tabs",
  "selectTab",
  "dialog",
  "viewport",
  "open",
  "openAuthorizedSite",
  "navigate",
  "snapshot",
  "find",
  "evaluate",
  "click",
  "hover",
  "drag",
  "scroll",
  "fill",
  "formInput",
  "type",
  "press",
  "wait",
  "extract",
  "sequence",
  "frameExtract",
  "frameClick",
  "frameFill",
  "profilePage",
  "domIndex",
  "frameSequence",
  "navigatePath",
  "screenshot",
  "goBack",
  "goForward",
  "closeTab",
  "finishTask",
  "download",
  "upload",
  "console",
  "networkList",
  "networkInspect",
  "traceStart",
  "traceStop",
  "videoStart",
  "videoStop",
  "pdf",
  "diagnostics",
]);
export type BrowserOperation = z.infer<typeof browserOperationSchema>;

export const browserOperationRequestSchema = z
  .object({
    operation: browserOperationSchema,
    input: z.unknown(),
  })
  .strict();
export type BrowserOperationRequest = z.infer<typeof browserOperationRequestSchema>;

export const browserOperationResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          code: z.enum(errorCodes),
          message: z.string().min(1).max(2_000),
          lifecycle: operationLifecycleSchema.optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type BrowserOperationResponse = z.infer<typeof browserOperationResponseSchema>;

export const browserOperationInputSchemas = {
  status: browserStatusInputSchema,
  connect: browserConnectInputSchema,
  tabs: browserTabsInputSchema,
  selectTab: browserTabActionInputSchema,
  dialog: browserDialogInputSchema,
  viewport: browserViewportInputSchema,
  open: browserOpenInputSchema,
  openAuthorizedSite: browserOpenAuthorizedSiteInputSchema,
  navigate: browserNavigateInputSchema,
  snapshot: browserSnapshotInputSchema,
  find: browserFindInputSchema,
  evaluate: browserEvaluateInputSchema,
  click: browserClickInputSchema,
  hover: browserHoverInputSchema,
  drag: browserDragInputSchema,
  scroll: browserScrollInputSchema,
  fill: browserFillInputSchema,
  formInput: browserFormInputInputSchema,
  type: browserTypeInputSchema,
  press: browserPressInputSchema,
  wait: browserWaitInputSchema,
  extract: browserExtractInputSchema,
  sequence: browserSequenceInputSchema,
  frameExtract: browserFrameExtractInputSchema,
  frameClick: browserFrameClickInputSchema,
  frameFill: browserFrameFillInputSchema,
  profilePage: browserProfilePageInputSchema,
  domIndex: browserDomIndexInputSchema,
  frameSequence: browserFrameSequenceInputSchema,
  navigatePath: browserNavigatePathInputSchema,
  screenshot: browserScreenshotInputSchema,
  goBack: browserTabActionInputSchema,
  goForward: browserTabActionInputSchema,
  closeTab: browserCloseTabInputSchema,
  finishTask: browserFinishTaskInputSchema,
  download: browserDownloadInputSchema,
  upload: browserUploadInputSchema,
  console: browserConsoleInputSchema,
  networkList: browserNetworkListInputSchema,
  networkInspect: browserNetworkInspectInputSchema,
  traceStart: browserTraceInputSchema,
  traceStop: browserTraceInputSchema,
  videoStart: browserVideoStartInputSchema,
  videoStop: browserVideoStopInputSchema,
  pdf: browserPdfInputSchema,
  diagnostics: browserDiagnosticsInputSchema,
} as const;

export const browserOperationResultSchemas = {
  status: browserStatusResultSchema,
  connect: browserConnectResultSchema,
  tabs: browserTabsResultSchema,
  selectTab: browserTabResultSchema,
  dialog: browserDialogResultSchema,
  viewport: browserViewportResultSchema,
  open: browserTabResultSchema,
  openAuthorizedSite: browserOpenAuthorizedSiteResultSchema,
  navigate: browserTabResultSchema,
  snapshot: browserSnapshotResultSchema,
  find: browserFindResultSchema,
  evaluate: browserEvaluateResultSchema,
  click: browserActionResultSchema,
  hover: browserActionResultSchema,
  drag: browserActionResultSchema,
  scroll: browserActionResultSchema,
  fill: browserActionResultSchema,
  formInput: browserActionResultSchema,
  type: browserActionResultSchema,
  press: browserActionResultSchema,
  wait: browserActionResultSchema,
  extract: browserExtractResultSchema,
  sequence: browserSequenceResultSchema,
  frameExtract: browserFrameExtractResultSchema,
  frameClick: browserActionResultSchema,
  frameFill: browserActionResultSchema,
  profilePage: browserProfilePageResultSchema,
  domIndex: browserDomIndexResultSchema,
  frameSequence: browserFrameSequenceResultSchema,
  navigatePath: browserNavigatePathResultSchema,
  screenshot: browserScreenshotTransportResultSchema,
  goBack: browserTabResultSchema,
  goForward: browserTabResultSchema,
  closeTab: browserActionResultSchema,
  finishTask: browserFinishTaskResultSchema,
  download: browserDownloadResultSchema,
  upload: browserUploadResultSchema,
  console: browserConsoleResultSchema,
  networkList: browserNetworkResultSchema,
  networkInspect: browserNetworkResultSchema,
  traceStart: browserTraceStartResultSchema,
  traceStop: browserTraceStopResultSchema,
  videoStart: browserVideoStartResultSchema,
  videoStop: browserVideoStopResultSchema,
  pdf: browserPdfResultSchema,
  diagnostics: browserDiagnosticsResultSchema,
} as const;
