/** Small native-owner scalars only. No source, JSON, identity, URL or path field exists. */
export interface VisualizationSurfaceDiagnostics {
  readonly phase:
    | "uncreated"
    | "bootstrap"
    | "admitted"
    | "active"
    | "retiring"
    | "retired"
    | "quarantined";
  readonly rejection:
    | "none"
    | "native-policy"
    | "renderer-separation"
    | "child-frame"
    | "heartbeat-frame"
    | "heartbeat-sequence"
    | "owner-window"
    | "owner-navigation"
    | "renderer-exit"
    | "resource-request"
    | "page-navigation"
    | "heartbeat-missed";
  readonly exclusiveProcess: boolean;
  readonly frameCount: number;
  readonly rendererCount: number;
  readonly gone: boolean;
  readonly destroyed: boolean;
  readonly watchdogArmed: boolean;
  readonly heartbeatMissed: boolean;
  readonly assetBytes: number;
  readonly requestCount: number;
  readonly servedBytes: number;
  readonly captureOutcome:
    | "not-attempted"
    | "native-error"
    | "empty"
    | "oversize"
    | "encoding-error"
    | "ready";
  readonly captureWidth: number;
  readonly captureHeight: number;
  /** Fixed geometry scalars only; positions, page content and native objects stay private. */
  readonly geometryOutcome: "uncommitted" | "full" | "partial" | "refused";
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly clipWidth: number;
  readonly clipHeight: number;
  readonly ownerZoom: number;
  readonly nativeVisibility: "hidden" | "visible" | "unknown";
  readonly visibilityHintSent: "hidden" | "visible" | "not-sent";
  readonly visibilityCommitted: boolean;
  readonly layoutHeight: number;
  readonly layoutConstrained: boolean;
  readonly layoutSequence: number;
  readonly layoutPublications: number;
  readonly layoutRefusals: number;
  readonly layoutRefusal:
    | "none"
    | "owner"
    | "frame"
    | "invalid"
    | "rate"
    | "geometry"
    | "visibility";
}
export interface VisualizationHostDiagnostics {
  readonly available: boolean;
  readonly status: "ready" | "unavailable" | "quarantined";
  readonly activeCount: number;
  readonly pendingViewerCount: number;
  readonly pendingPreviewCount: number;
  readonly retainedInputBytes: number;
  readonly retirementCount: number;
  readonly lastRetirementReason:
    | "none"
    | "busy"
    | "invalid"
    | "expired"
    | "unavailable"
    | "timeout"
    | "resource-denied"
    | "capture-failed"
    | "retirement-uncertain"
    | "owner-revoked";
  readonly native: VisualizationSurfaceDiagnostics | null;
  readonly viewerCount: number;
  readonly previewCount: number;
  readonly nativeWorkCount: number;
  readonly continuationCount: number;
  /** A finite failure classification, not a received exception or authority. */
  readonly failureCount: number;
  readonly lastFailure: VisualizationFailureDiagnostics | null;
  /** The first pool quarantine is immutable even if a sibling later retires. */
  readonly quarantine: VisualizationQuarantineDiagnostics | null;
}

export interface VisualizationFailureDiagnostics {
  readonly lane: "viewer" | "preview";
  readonly stage: "create" | "initialize" | "install" | "capture" | "retire";
  readonly outcome: "exception" | "deadline" | "refused";
  /** Observed against the original monotonic operation allowance, never inferred from a timer. */
  readonly allowanceSpent: boolean;
}

export interface VisualizationQuarantineDiagnostics {
  readonly stage: "create" | "retire";
  readonly reason: "create-failed" | "retirement-uncertain";
  readonly failure: VisualizationFailureDiagnostics;
  /** A copied scalar snapshot of the exact quarantining record, not a native reference. */
  readonly native: VisualizationSurfaceDiagnostics | null;
}

type ScalarRule = (value: unknown) => boolean;
const member =
  (...values: readonly string[]): ScalarRule =>
  (value) =>
    typeof value === "string" && values.includes(value);
const boolean: ScalarRule = (value) => typeof value === "boolean";
const integer =
  (maximum = Number.MAX_SAFE_INTEGER): ScalarRule =>
  (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
const finite =
  (maximum: number): ScalarRule =>
  (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximum;

/** Copy only the expected native scalars without invoking getters or serializers. */
function dataRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Object.getOwnPropertySymbols(value).length) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const names = Object.keys(descriptors);
  if (names.includes("toJSON") || names.some((name) => !("value" in descriptors[name]!)))
    return null;
  if (names.length !== keys.length || names.some((name) => !keys.includes(name))) return null;
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return null;
    result[key] = descriptor.value;
  }
  return result;
}

function scalarRecord<T>(value: unknown, rules: Record<keyof T & string, ScalarRule>): T | null {
  const fields = Object.keys(rules) as (keyof T & string)[];
  const record = dataRecord(value, fields);
  if (!record || fields.some((field) => !rules[field](record[field]))) return null;
  return record as T;
}

const surfaceRules: Record<keyof VisualizationSurfaceDiagnostics, ScalarRule> = {
  phase: member(
    "uncreated",
    "bootstrap",
    "admitted",
    "active",
    "retiring",
    "retired",
    "quarantined",
  ),
  rejection: member(
    "none",
    "native-policy",
    "renderer-separation",
    "child-frame",
    "heartbeat-frame",
    "heartbeat-sequence",
    "owner-window",
    "owner-navigation",
    "renderer-exit",
    "resource-request",
    "page-navigation",
    "heartbeat-missed",
  ),
  exclusiveProcess: boolean,
  frameCount: integer(1024),
  rendererCount: integer(1024),
  gone: boolean,
  destroyed: boolean,
  watchdogArmed: boolean,
  heartbeatMissed: boolean,
  assetBytes: integer(8 * 1024 * 1024),
  requestCount: integer(),
  servedBytes: integer(),
  captureOutcome: member(
    "not-attempted",
    "native-error",
    "empty",
    "oversize",
    "encoding-error",
    "ready",
  ),
  captureWidth: integer(1600),
  captureHeight: integer(2000),
  geometryOutcome: member("uncommitted", "full", "partial", "refused"),
  viewportWidth: integer(1600),
  viewportHeight: integer(2000),
  clipWidth: integer(1600),
  clipHeight: integer(2000),
  ownerZoom: finite(Number.MAX_SAFE_INTEGER),
  nativeVisibility: member("hidden", "visible", "unknown"),
  visibilityHintSent: member("hidden", "visible", "not-sent"),
  visibilityCommitted: boolean,
  layoutHeight: integer(2000),
  layoutConstrained: boolean,
  layoutSequence: integer(100000),
  layoutPublications: integer(),
  layoutRefusals: integer(),
  layoutRefusal: member("none", "owner", "frame", "invalid", "rate", "geometry", "visibility"),
};

/** Independent copying is also used before freezing the first quarantine.
 * Returning null means diagnostic uncertainty, never healthy native cleanup. */
export function copyVisualizationSurfaceDiagnostics(
  value: unknown,
): VisualizationSurfaceDiagnostics | null {
  try {
    return scalarRecord<VisualizationSurfaceDiagnostics>(value, surfaceRules);
  } catch {
    return null;
  }
}
