import { createDeferredPromise } from "../../lib/deferredPromise";
import { retireComposerOutbox } from "../../composerOutbox";
import { activateSavedRelay, pairSavedRelay } from "../relay/saved";
import type { ActiveRelay } from "../relay/active";
import { readSavedEnvironmentSecret } from "./catalog";
import { uiText } from "@cafecode/shared/i18n";
import { readLiveWorkObservation } from "@cafecode/shared/liveWork";
import {
  type AuthSessionRole,
  type EnvironmentId,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamEvent,
  type OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadDetailSnapshotChunk,
  type ServerConfig,
  ThreadId,
  type RemoteCertificateInspection,
} from "@cafecode/contracts";
import {
  encodedJsonByteLength,
  PROVIDER_PIPELINE_POLICY,
} from "@cafecode/shared/providerPipelinePolicy";
import { type QueryClient } from "@tanstack/react-query";
import { Throttler } from "@tanstack/react-pacer";
import {
  createKnownEnvironment,
  getKnownEnvironmentWsBaseUrl,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@cafecode/client-runtime";

import {
  markPromotedDraftThreadByRef,
  markPromotedDraftThreadsByRef,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { ensureLocalApi } from "~/localApi";
import { coalesceOrchestrationUiEvents } from "./orchestrationUiEvents";
import { deriveOrchestrationBatchEffects } from "~/orchestrationEventEffects";
import { providerQueryKeys } from "~/lib/providerReactQuery";
import { fetchSessionState, getPrimaryKnownEnvironment } from "../primary";
import {
  RemoteEnvironmentCertificateError,
  RemoteCertificateReviewError,
  remoteCertificatePreparationMessage,
} from "../remote/certificate";
import { PrimaryEnvironmentConflictError } from "../remote/primaryConflict";
import {
  bootstrapRemoteBearerSession,
  bootstrapRemotePasswordBearerSession,
  fetchRemoteEnvironmentDescriptor,
  fetchRemoteSessionState,
  isRemoteEnvironmentAuthHttpError,
  isRetryableRemoteWebSocketUrlError,
  resolveRemoteWebSocketConnectionUrl,
} from "../remote/api";
import { resolveRemotePairingTarget, resolveRemoteServerTarget } from "../remote/target";
import {
  getSavedEnvironmentRecord,
  hasSavedEnvironmentRegistryHydrated,
  listSavedEnvironmentRecords,
  persistSavedEnvironmentRecord,
  readSavedEnvironmentBearerToken,
  removeSavedEnvironmentBearerToken,
  type SavedEnvironmentRecord,
  toPersistedSavedEnvironmentRecord,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
  waitForSavedEnvironmentRegistryHydration,
  writeSavedEnvironmentBearerToken,
} from "./catalog";
import { createEnvironmentConnection, type EnvironmentConnection } from "./connection";
import { applySavedEnvironmentEdit, type SavedEnvironmentEdit } from "./savedEnvironmentEdit";
import { createSavedSessionRenewal, savedSessionReplacement } from "./savedSessionRenewal";
import {
  useStore,
  selectProjectsAcrossEnvironments,
  selectSidebarThreadSummaryByRef,
  selectThreadByRef,
  selectThreadShellsAcrossEnvironments,
} from "~/store";
import type { SidebarThreadSummary, ThreadSession } from "~/types";
import { useUiStateStore } from "~/uiStateStore";
import type { WsProtocolCloseContext } from "../../rpc/protocol";
import { getServerConfig, onProvidersUpdated } from "../../rpc/serverState";
import { createAstreaAccountWatcher, retireAstreaAccount } from "../../astreaPrivacy";
import { projectServerConfigSettings } from "../../rpc/serverConfigSettingsProjection";
import { WsTransport } from "../../rpc/wsTransport";
import { getWsConnectionStatus } from "../../rpc/wsConnectionState";
import { createWsRpcClient, type WsRpcClient } from "../../rpc/wsRpcClient";
import { appendVersionMismatchHint, resolveServerConfigVersionMismatch } from "../../versionSkew";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
} from "../../logicalProject";
import { getClientSettings } from "~/hooks/useSettings";
import {
  appendThreadDetailSnapshotChunk,
  decodeThreadDetailSnapshotAssembly,
  type ThreadDetailSnapshotAssembly,
} from "./threadDetailSnapshotAssembly";
import {
  beginSavedEnvironmentReconnect,
  INITIAL_SAVED_ENVIRONMENT_CONNECTION_LIFECYCLE,
  recordSavedEnvironmentConnectionAttempt,
  recordSavedEnvironmentConnectionOpened,
  recordSavedEnvironmentManualDisconnect,
  recordSavedEnvironmentRetryScheduled,
  recordSavedEnvironmentTerminalError,
  recordSavedEnvironmentTransportFailure,
  type SavedEnvironmentConnectionLifecyclePatch,
  type SavedEnvironmentConnectionLifecycleState,
} from "./savedEnvironmentConnectionLifecycle";

type EnvironmentServiceState = {
  readonly queryClient: QueryClient;
  readonly queryInvalidationThrottler: Throttler<() => void>;
  refCount: number;
  stop: () => void;
};

type ThreadDetailSubscriptionEntry = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  unsubscribe: () => void;
  suspended?: boolean;
  subscriptionOwner?: object;
  unsubscribeConnectionListener: (() => void) | null;
  refCount: number;
  timelineCount: number;
  lastAccessedAt: number;
  catchUpUntil: number;
  evictionTimeoutId: ReturnType<typeof setTimeout> | null;
  snapshotAssembly: ThreadDetailSnapshotAssembly | null;
  snapshotVerificationInFlight: boolean;
  snapshotGeneration: number;
  bufferedSnapshotEvents: OrchestrationEvent[];
  bufferedSnapshotEventBytes: number;
  snapshotRecoveryTimeoutId: ReturnType<typeof setTimeout> | null;
};

const environmentConnections = new Map<EnvironmentId, EnvironmentConnection>();
class SavedEnvironmentConnectionCancelledError extends Error {
  constructor(environmentId: EnvironmentId) {
    super(
      uiText("Saved environment {environmentId} connection was cancelled.", {
        environmentId: environmentId,
      }),
    );
    this.name = "SavedEnvironmentConnectionCancelledError";
  }
}

class SavedEnvironmentUnauthenticatedError extends Error {
  readonly status = 401;

  constructor() {
    super("Saved environment session is not authenticated.");
    this.name = "SavedEnvironmentUnauthenticatedError";
  }
}

function isSavedEnvironmentAuthError(error: unknown): boolean {
  return (
    error instanceof SavedEnvironmentUnauthenticatedError ||
    (isRemoteEnvironmentAuthHttpError(error) && error.status === 401)
  );
}

function isSavedEnvironmentConnectionCancelledError(
  error: unknown,
): error is SavedEnvironmentConnectionCancelledError {
  return error instanceof SavedEnvironmentConnectionCancelledError;
}

interface PendingSavedEnvironmentConnection {
  cancelled: boolean;
  dispose?: () => Promise<void>;
  readonly promise: Promise<EnvironmentConnection>;
}

const pendingSavedEnvironmentConnections = new Map<
  EnvironmentId,
  PendingSavedEnvironmentConnection
>();
const pendingSavedCertificateReviews = new WeakMap<SavedEnvironmentRecord, Promise<void>>();
const environmentConnectionListeners = new Set<() => void>();
const threadDetailSubscriptions = new Map<string, ThreadDetailSubscriptionEntry>();
const lastAppliedProjectionVersionByEnvironment = new Map<
  EnvironmentId,
  {
    readonly sequence: number;
    readonly updatedAt: string | null;
  }
>();
const lastAppliedThreadDetailSequenceByKey = new Map<string, number>();
// Each chat owns its pending sequence and deadline. A busy returning chat must
// neither throttle another pane nor make it flush partial replay on every tick.
interface PendingThreadDetail {
  readonly entry: ThreadDetailSubscriptionEntry;
  events: OrchestrationEvent[];
  catchUpUntil: number;
  bytes: number;
}
const pendingThreadDetailEventsByEnvironment = new Map<
  EnvironmentId,
  Map<ThreadId, PendingThreadDetail>
>();
let pendingThreadDetailFlushTimeoutId: ReturnType<typeof setTimeout> | null = null;

let activeService: EnvironmentServiceState | null = null;
let needsProviderInvalidation = false;
let lastBrowserHiddenAt: number | null = null;
let lastBrowserResumeReconnectAt = Number.NEGATIVE_INFINITY;

// Thread detail subscription cache policy:
// - Active consumers keep a subscription retained via refCount.
// - Released subscriptions stay warm for a longer idle TTL to avoid churn
//   while moving around the UI.
// - Threads with active work or pending user action are sticky and are never
//   evicted while they remain non-idle.
// - Capacity eviction only targets idle cached subscriptions.
const THREAD_DETAIL_SUBSCRIPTION_IDLE_EVICTION_MS = 15 * 60 * 1000;
const MAX_CACHED_THREAD_DETAIL_SUBSCRIPTIONS = 32;
const THREAD_DETAIL_UI_EVENT_BATCH_MS = 16;
// Only dense bursts just after opening/rejoining qualify. A fixed deadline
// lets an uninterrupted stream make progress, even without an idle gap.
const THREAD_DETAIL_CATCH_UP_WINDOW_MS = 1_000;
const THREAD_DETAIL_CATCH_UP_BATCH_MS = 4 * THREAD_DETAIL_UI_EVENT_BATCH_MS;
const THREAD_DETAIL_CATCH_UP_MIN_EVENTS = 3;
const THREAD_DETAIL_SNAPSHOT_RECOVERY_DELAY_MS = 1_000;
const BROWSER_RESUME_RECONNECT_COOLDOWN_MS = 2_000;
const INITIAL_SERVER_CONFIG_SNAPSHOT_WAIT_MS = 150;
const NOOP = () => undefined;

async function waitForConfigSnapshot(
  promise: Promise<ServerConfig>,
  timeoutMs: number,
): Promise<ServerConfig | null> {
  return await new Promise<ServerConfig | null>((resolve) => {
    const timeoutId = globalThis.setTimeout(() => resolve(null), timeoutMs);
    promise.then(
      (config) => {
        clearTimeout(timeoutId);
        resolve(config);
      },
      () => {
        clearTimeout(timeoutId);
        resolve(null);
      },
    );
  });
}

function createSavedEnvironmentSyncScheduler() {
  let activeSync: Promise<void> | null = null;
  let queued = false;

  const run = async (): Promise<void> => {
    do {
      queued = false;
      await syncSavedEnvironmentConnections(listSavedEnvironmentRecords());
    } while (queued);
  };

  return () => {
    if (activeSync) {
      queued = true;
      return activeSync;
    }

    activeSync = run()
      .catch(() => undefined)
      .finally(() => {
        activeSync = null;
      });

    return activeSync;
  };
}
function compareAppliedProjectionVersion(
  left: { readonly sequence: number; readonly updatedAt: string | null },
  right: { readonly sequence: number; readonly updatedAt: string | null },
): number {
  if (left.sequence !== right.sequence) {
    return left.sequence - right.sequence;
  }

  const leftUpdatedAt = left.updatedAt ?? "";
  const rightUpdatedAt = right.updatedAt ?? "";
  if (leftUpdatedAt === rightUpdatedAt) {
    return 0;
  }

  return leftUpdatedAt < rightUpdatedAt ? -1 : 1;
}

function toAppliedProjectionVersion(
  snapshot: Pick<OrchestrationShellSnapshot, "snapshotSequence" | "updatedAt">,
): {
  readonly sequence: number;
  readonly updatedAt: string;
} {
  return {
    sequence: snapshot.snapshotSequence,
    updatedAt: snapshot.updatedAt,
  };
}

export function shouldApplyProjectionSnapshot(input: {
  readonly current: {
    readonly sequence: number;
    readonly updatedAt: string | null;
  } | null;
  readonly next: Pick<OrchestrationShellSnapshot, "snapshotSequence" | "updatedAt">;
}): boolean {
  if (input.current === null) {
    return true;
  }

  return compareAppliedProjectionVersion(input.current, toAppliedProjectionVersion(input.next)) < 0;
}

export function shouldApplyProjectionEvent(input: {
  readonly current: {
    readonly sequence: number;
    readonly updatedAt: string | null;
  } | null;
  readonly sequence: number;
}): boolean {
  if (input.current === null) {
    return true;
  }

  return input.sequence > input.current.sequence;
}

function readLastAppliedProjectionVersion(environmentId: EnvironmentId): {
  readonly sequence: number;
  readonly updatedAt: string | null;
} | null {
  return lastAppliedProjectionVersionByEnvironment.get(environmentId) ?? null;
}

function markAppliedProjectionSnapshot(
  environmentId: EnvironmentId,
  snapshot: Pick<OrchestrationShellSnapshot, "snapshotSequence" | "updatedAt">,
): void {
  const nextVersion = toAppliedProjectionVersion(snapshot);
  const currentVersion = readLastAppliedProjectionVersion(environmentId);
  if (
    currentVersion !== null &&
    compareAppliedProjectionVersion(currentVersion, nextVersion) >= 0
  ) {
    return;
  }

  lastAppliedProjectionVersionByEnvironment.set(environmentId, nextVersion);
}

function markAppliedProjectionEvent(environmentId: EnvironmentId, sequence: number): void {
  const currentVersion = readLastAppliedProjectionVersion(environmentId);
  if (currentVersion !== null && sequence <= currentVersion.sequence) {
    return;
  }

  lastAppliedProjectionVersionByEnvironment.set(environmentId, {
    sequence,
    updatedAt: currentVersion?.updatedAt ?? null,
  });
}

function readLastAppliedThreadDetailSequence(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): number | null {
  return (
    lastAppliedThreadDetailSequenceByKey.get(
      getThreadDetailSubscriptionKey(environmentId, threadId),
    ) ?? null
  );
}

function shouldApplyThreadDetailSnapshot(input: {
  readonly current: number | null;
  readonly snapshot: Pick<OrchestrationThreadDetailSnapshot, "snapshotSequence">;
}): boolean {
  return input.current === null || input.snapshot.snapshotSequence > input.current;
}

function shouldApplyThreadDetailEvent(input: {
  readonly current: number | null;
  readonly sequence: number;
}): boolean {
  return input.current === null || input.sequence > input.current;
}

function markAppliedThreadDetailSequence(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sequence: number,
): void {
  const key = getThreadDetailSubscriptionKey(environmentId, threadId);
  const current = lastAppliedThreadDetailSequenceByKey.get(key);
  if (current !== undefined && sequence <= current) {
    return;
  }
  lastAppliedThreadDetailSequenceByKey.set(key, sequence);
}

function scheduleThreadDetailEventFlush(): void {
  if (pendingThreadDetailFlushTimeoutId !== null) {
    return;
  }

  pendingThreadDetailFlushTimeoutId = setTimeout(() => {
    pendingThreadDetailFlushTimeoutId = null;
    flushPendingThreadDetailEvents();
  }, THREAD_DETAIL_UI_EVENT_BATCH_MS);
}

function clearPendingThreadDetailEventsForEnvironment(environmentId: EnvironmentId): void {
  pendingThreadDetailEventsByEnvironment.delete(environmentId);
}

function clearPendingThreadDetailEvents(): void {
  if (pendingThreadDetailFlushTimeoutId !== null) {
    clearTimeout(pendingThreadDetailFlushTimeoutId);
    pendingThreadDetailFlushTimeoutId = null;
  }
  pendingThreadDetailEventsByEnvironment.clear();
}

function isCatchUpContent(event: OrchestrationEvent): boolean {
  // Anything outside this narrow list, including completion, permission,
  // input and session changes, drains the entire prefix on the normal tick.
  if (event.type === "thread.message-sent") {
    return event.payload.role === "assistant" && event.payload.streaming;
  }
  if (event.type !== "thread.activity-appended") return false;
  const { activity } = event.payload;
  return (
    (activity.kind === "tool.started" ||
      activity.kind === "tool.updated" ||
      activity.kind === "tool.completed") &&
    readLiveWorkObservation(activity) === null
  );
}

function enqueueThreadDetailEvent(
  entry: ThreadDetailSubscriptionEntry,
  event: OrchestrationEvent,
): void {
  const { environmentId, threadId } = entry;
  const pending =
    pendingThreadDetailEventsByEnvironment.get(environmentId) ??
    new Map<ThreadId, PendingThreadDetail>();
  let batch = pending.get(threadId);
  const current =
    batch?.events.at(-1)?.sequence ?? readLastAppliedThreadDetailSequence(environmentId, threadId);
  if (!shouldApplyThreadDetailEvent({ current, sequence: event.sequence })) {
    return;
  }

  if (!batch) {
    const now = performance.now();
    batch = {
      entry,
      events: [],
      catchUpUntil:
        entry.timelineCount > 0 && entry.catchUpUntil > now
          ? Math.min(entry.catchUpUntil, now + THREAD_DETAIL_CATCH_UP_BATCH_MS)
          : 0,
      bytes: 0,
    };
    pending.set(threadId, batch);
    pendingThreadDetailEventsByEnvironment.set(environmentId, pending);
  }
  batch.events.push(event);
  if (batch.catchUpUntil > 0) {
    // Charge only the optional longer hold. Ordinary streaming should never
    // pay to serialize each incoming token a second time.
    if (!isCatchUpContent(event)) batch.catchUpUntil = 0;
    else batch.bytes += encodedJsonByteLength(event);
  }
  if (
    batch.events.length >= PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxEvents ||
    batch.bytes >= PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxBytes
  ) {
    // A large synchronous delivery or a throttled background timer must
    // drain the queue without dropping events or waiting for another tick.
    batch.catchUpUntil = 0;
    flushPendingThreadDetailEvents();
    return;
  }
  scheduleThreadDetailEventFlush();
}

function flushPendingThreadDetailEvents(): void {
  const now = performance.now();
  for (const [environmentId, pending] of pendingThreadDetailEventsByEnvironment) {
    const applicableEvents: OrchestrationEvent[] = [];
    const ready: PendingThreadDetail[] = [];
    for (const [threadId, batch] of pending) {
      if (batch.catchUpUntil > now && batch.events.length >= THREAD_DETAIL_CATCH_UP_MIN_EVENTS) {
        scheduleThreadDetailEventFlush();
        continue;
      }
      pending.delete(threadId);
      ready.push(batch);
      applicableEvents.push(...batch.events);
    }
    if (pending.size === 0) pendingThreadDetailEventsByEnvironment.delete(environmentId);

    if (applicableEvents.length === 0) {
      continue;
    }

    // Keep the existing event order and coalescing barriers within each
    // publication. The only frames held over are independent chat content.
    applicableEvents.sort((left, right) => left.sequence - right.sequence);
    applyRecoveredEventBatch(applicableEvents, environmentId);
    // Admission is strictly increasing per chat. Advance once per owner;
    // publishing can evict a background chat or replace its subscription.
    for (const { entry, events } of ready) {
      const { threadId } = entry;
      if (
        threadDetailSubscriptions.get(getThreadDetailSubscriptionKey(environmentId, threadId)) ===
        entry
      ) {
        markAppliedThreadDetailSequence(environmentId, threadId, events.at(-1)!.sequence);
      }
    }
  }
}

function applyThreadDetailSnapshot(
  entry: ThreadDetailSubscriptionEntry,
  snapshot: OrchestrationThreadDetailSnapshot,
  bufferedEvents: readonly OrchestrationEvent[] = [],
): void {
  const current = readLastAppliedThreadDetailSequence(entry.environmentId, entry.threadId);
  if (!shouldApplyThreadDetailSnapshot({ current, snapshot })) {
    for (const event of bufferedEvents) enqueueThreadDetailEvent(entry, event);
    return;
  }

  // During digest verification a busy chat can already have moved on. Fold
  // its pending frame and verified buffer into the baseline *before* the
  // store notifies React. A newer snapshot supersedes only its own prefix.
  const { environmentId, threadId } = entry;
  const queued = takePendingThreadDetailEvents(environmentId, threadId);
  let sequence = snapshot.snapshotSequence;
  const tail: OrchestrationEvent[] = [];
  for (const events of [queued, bufferedEvents]) {
    for (const event of events) {
      if (
        event.aggregateKind !== "thread" ||
        event.aggregateId !== threadId ||
        event.sequence <= sequence
      )
        continue;
      tail.push(event);
      sequence = event.sequence;
    }
  }
  entry.catchUpUntil = performance.now() + THREAD_DETAIL_CATCH_UP_WINDOW_MS;
  if (tail.length) applyRecoveredEventBatch(tail, environmentId, snapshot);
  else useStore.getState().syncServerThreadDetail(snapshot.thread, environmentId, sequence);
  // Reconciliation of the combined result can evict an unretained chat.
  if (
    threadDetailSubscriptions.get(getThreadDetailSubscriptionKey(environmentId, threadId)) === entry
  ) {
    markAppliedThreadDetailSequence(environmentId, threadId, sequence);
  }
}

function resetThreadDetailSnapshotHydration(entry: ThreadDetailSubscriptionEntry): void {
  // Invalidate any asynchronous digest/schema verification that was started by
  // an older subscription generation. This is also called before reconnecting,
  // so late promises can never apply a stale snapshot over the replacement.
  entry.snapshotGeneration += 1;
  entry.snapshotAssembly = null;
  entry.snapshotVerificationInFlight = false;
  entry.bufferedSnapshotEvents = [];
  entry.bufferedSnapshotEventBytes = 0;
}

function clearThreadDetailSnapshotRecovery(entry: ThreadDetailSubscriptionEntry): void {
  if (entry.snapshotRecoveryTimeoutId === null) {
    return;
  }
  clearTimeout(entry.snapshotRecoveryTimeoutId);
  entry.snapshotRecoveryTimeoutId = null;
}

function scheduleThreadDetailSnapshotRecovery(
  entry: ThreadDetailSubscriptionEntry,
  reason: "assembly-invalid" | "buffer-overflow" | "verification-failed",
): void {
  if (entry.snapshotRecoveryTimeoutId !== null) {
    return;
  }

  // Snapshot transport failures are recoverable projection resyncs, not user
  // action failures. Keep them out of toast state and avoid logging snapshot
  // bytes, provider output, or remote error bodies.
  console.warn("Thread detail snapshot hydration failed; resubscribing", {
    environmentId: entry.environmentId,
    threadId: entry.threadId,
    reason,
  });

  const unsubscribe = entry.unsubscribe;
  entry.unsubscribe = NOOP;
  unsubscribe();
  resetThreadDetailSnapshotHydration(entry);
  entry.snapshotRecoveryTimeoutId = setTimeout(() => {
    entry.snapshotRecoveryTimeoutId = null;
    const current = threadDetailSubscriptions.get(
      getThreadDetailSubscriptionKey(entry.environmentId, entry.threadId),
    );
    if (current !== entry) {
      return;
    }
    if (!attachThreadDetailSubscription(entry)) {
      watchThreadDetailSubscriptionConnection(entry);
    }
  }, THREAD_DETAIL_SNAPSHOT_RECOVERY_DELAY_MS);
}

function bufferThreadDetailEventDuringSnapshot(
  entry: ThreadDetailSubscriptionEntry,
  event: OrchestrationEvent,
): boolean {
  if (entry.snapshotAssembly === null && !entry.snapshotVerificationInFlight) {
    return false;
  }

  const eventBytes = encodedJsonByteLength(event);
  if (
    entry.bufferedSnapshotEvents.length >= PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxEvents ||
    entry.bufferedSnapshotEventBytes + eventBytes >
      PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxBytes
  ) {
    scheduleThreadDetailSnapshotRecovery(entry, "buffer-overflow");
    return true;
  }

  entry.bufferedSnapshotEvents.push(event);
  entry.bufferedSnapshotEventBytes += eventBytes;
  return true;
}

function beginThreadDetailSnapshotAssembly(entry: ThreadDetailSubscriptionEntry): void {
  resetThreadDetailSnapshotHydration(entry);
}

function receiveThreadDetailSnapshotChunk(
  entry: ThreadDetailSubscriptionEntry,
  chunk: OrchestrationThreadDetailSnapshotChunk,
): void {
  const current = entry.snapshotAssembly;
  const metadataChanged =
    current !== null &&
    (current.snapshotSequence !== chunk.snapshotSequence ||
      current.sha256 !== chunk.sha256 ||
      current.chunkCount !== chunk.chunkCount ||
      current.encodedBytes !== chunk.encodedBytes);

  if (metadataChanged) {
    if (chunk.chunkIndex !== 0) {
      scheduleThreadDetailSnapshotRecovery(entry, "assembly-invalid");
      return;
    }
    beginThreadDetailSnapshotAssembly(entry);
  } else if (current === null) {
    beginThreadDetailSnapshotAssembly(entry);
  }

  const generation = entry.snapshotGeneration;
  const expectedSha256 = chunk.sha256;
  const expectedSnapshotSequence = chunk.snapshotSequence;
  try {
    const result = appendThreadDetailSnapshotChunk(entry.snapshotAssembly, chunk);
    entry.snapshotAssembly = result.assembly;
    if (result.completedBytes === null) {
      return;
    }

    entry.snapshotVerificationInFlight = true;
    void decodeThreadDetailSnapshotAssembly({
      bytes: result.completedBytes,
      expectedSha256,
      expectedSnapshotSequence,
      expectedThreadId: entry.threadId,
    })
      .then((snapshot) => {
        const currentEntry = threadDetailSubscriptions.get(
          getThreadDetailSubscriptionKey(entry.environmentId, entry.threadId),
        );
        if (currentEntry !== entry || entry.snapshotGeneration !== generation) {
          return;
        }

        entry.snapshotVerificationInFlight = false;
        const bufferedEvents = entry.bufferedSnapshotEvents;
        entry.bufferedSnapshotEvents = [];
        entry.bufferedSnapshotEventBytes = 0;
        applyThreadDetailSnapshot(entry, snapshot, bufferedEvents);
      })
      .catch(() => {
        if (entry.snapshotGeneration === generation) {
          scheduleThreadDetailSnapshotRecovery(entry, "verification-failed");
        }
      });
  } catch {
    scheduleThreadDetailSnapshotRecovery(entry, "assembly-invalid");
  }
}

function getThreadDetailSubscriptionKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}

function clearThreadDetailSubscriptionEviction(
  entry: ThreadDetailSubscriptionEntry,
): ThreadDetailSubscriptionEntry {
  if (entry.evictionTimeoutId !== null) {
    clearTimeout(entry.evictionTimeoutId);
    entry.evictionTimeoutId = null;
  }
  return entry;
}

function isActiveSessionState(session: ThreadSession | null | undefined): boolean {
  if (!session) {
    return false;
  }
  if (session.orchestrationStatus === "starting" || session.orchestrationStatus === "running") {
    return true;
  }
  return session.activeTurnId != null;
}

function hasActiveLiveWork(
  liveWork: SidebarThreadSummary["liveWork"],
  session: ThreadSession | null | undefined,
): boolean {
  if (!liveWork) {
    return false;
  }
  const hasWorkOrUnknownAgentLiveness =
    liveWork.taskCount > 0 ||
    liveWork.agentCount > 0 ||
    (liveWork.unconfirmedAgentIds?.length ?? 0) > 0 ||
    liveWork.unconfirmedAgentIdsTruncated === true;
  if (!hasWorkOrUnknownAgentLiveness) {
    return false;
  }
  if (session?.orchestrationStatus === "stopped" || session?.orchestrationStatus === "idle") {
    return false;
  }
  return session?.subagentRuntimeId == null || liveWork.runtimeId === session.subagentRuntimeId;
}

function isNonIdleThreadDetailSubscription(entry: ThreadDetailSubscriptionEntry): boolean {
  const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
  const state = useStore.getState();
  const sidebarThread = selectSidebarThreadSummaryByRef(state, threadRef);

  // Prefer shell/sidebar state first because it carries the coarse thread
  // readiness flags used throughout the UI (pending approvals/input/plan and
  // current-runtime live background work). Quiet "ready", "interrupted", or
  // "error" sessions with no active turn, pending attention, or live work are
  // idle so background Codex subscriptions can evict and let the backend reaper
  // reclaim inactive processes.
  if (sidebarThread) {
    if (
      sidebarThread.hasPendingApprovals ||
      sidebarThread.hasPendingUserInput ||
      sidebarThread.hasActionableProposedPlan
    ) {
      return true;
    }

    if (isActiveSessionState(sidebarThread.session)) {
      return true;
    }

    if (sidebarThread.latestTurn?.state === "running") {
      return true;
    }

    if (hasActiveLiveWork(sidebarThread.liveWork, sidebarThread.session)) {
      return true;
    }
  }

  const thread = selectThreadByRef(state, threadRef);
  if (!thread) {
    return false;
  }

  return (
    isActiveSessionState(thread.session) ||
    thread.latestTurn?.state === "running" ||
    thread.pendingSourceProposedPlan !== undefined
  );
}

function shouldEvictThreadDetailSubscription(entry: ThreadDetailSubscriptionEntry): boolean {
  return entry.refCount === 0 && !isNonIdleThreadDetailSubscription(entry);
}

function attachThreadDetailSubscription(entry: ThreadDetailSubscriptionEntry): boolean {
  if (entry.suspended) return true;
  if (entry.snapshotRecoveryTimeoutId !== null) {
    return false;
  }
  if (entry.unsubscribeConnectionListener !== null) {
    entry.unsubscribeConnectionListener();
    entry.unsubscribeConnectionListener = null;
  }
  if (entry.unsubscribe !== NOOP) {
    return true;
  }

  const connection = readEnvironmentConnection(entry.environmentId);
  if (!connection) {
    return false;
  }

  resetThreadDetailSnapshotHydration(entry);
  // A retained entry can be attached to a new connection while the previous
  // transport still has queued callbacks. Retire the exact listener before
  // unsubscribe so a late frame cannot seed its replacement's batch.
  const owner = {};
  entry.subscriptionOwner = owner;
  const unsubscribe = connection.client.orchestration.subscribeThread(
    { threadId: entry.threadId },
    (item) => {
      if (
        entry.subscriptionOwner !== owner ||
        entry.suspended ||
        entry.snapshotRecoveryTimeoutId !== null
      )
        return;
      if (item.kind === "snapshot") {
        if (item.snapshot.thread.id !== entry.threadId) {
          scheduleThreadDetailSnapshotRecovery(entry, "assembly-invalid");
          return;
        }
        resetThreadDetailSnapshotHydration(entry);
        applyThreadDetailSnapshot(entry, item.snapshot);
        return;
      }
      if (item.kind === "snapshot-chunk") {
        receiveThreadDetailSnapshotChunk(entry, item);
        return;
      }
      const event = item.event;
      if (
        event.aggregateKind !== "thread" ||
        event.aggregateId !== entry.threadId ||
        ("threadId" in event.payload && event.payload.threadId !== entry.threadId)
      ) {
        scheduleThreadDetailSnapshotRecovery(entry, "assembly-invalid");
        return;
      }
      if (bufferThreadDetailEventDuringSnapshot(entry, event)) {
        return;
      }
      enqueueThreadDetailEvent(entry, event);
    },
    {
      // Detail streams carry assistant text, tool logs, and turn terminal
      // markers. A one-off stream failure must never leave the visible thread
      // pinned to an old snapshot while the backend projection keeps moving.
      retryNonTransportErrors: true,
    },
  );
  // A synchronous first item can already have requested recovery before
  // subscribeThread hands us its cleanup function.
  const retire = () => {
    if (entry.subscriptionOwner === owner) delete entry.subscriptionOwner;
    unsubscribe();
  };
  if (
    entry.snapshotRecoveryTimeoutId !== null ||
    entry.subscriptionOwner !== owner ||
    entry.suspended
  ) {
    retire();
    return true;
  }
  entry.unsubscribe = retire;
  return true;
}

function watchThreadDetailSubscriptionConnection(entry: ThreadDetailSubscriptionEntry): void {
  if (entry.unsubscribeConnectionListener !== null) {
    return;
  }

  entry.unsubscribeConnectionListener = subscribeEnvironmentConnections(() => {
    if (attachThreadDetailSubscription(entry)) {
      entry.lastAccessedAt = Date.now();
    }
  });
  attachThreadDetailSubscription(entry);
}

function takePendingThreadDetailEvents(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): OrchestrationEvent[] {
  const pending = pendingThreadDetailEventsByEnvironment.get(environmentId);
  const batch = pending?.get(threadId);
  pending?.delete(threadId);
  if (pending?.size === 0) pendingThreadDetailEventsByEnvironment.delete(environmentId);
  return batch?.events ?? [];
}

function disposeThreadDetailSubscriptionByKey(key: string): boolean {
  const entry = threadDetailSubscriptions.get(key);
  if (!entry) {
    return false;
  }

  clearThreadDetailSubscriptionEviction(entry);
  clearThreadDetailSnapshotRecovery(entry);
  resetThreadDetailSnapshotHydration(entry);
  entry.unsubscribeConnectionListener?.();
  entry.unsubscribeConnectionListener = null;
  threadDetailSubscriptions.delete(key);
  entry.unsubscribe();
  entry.unsubscribe = NOOP;
  // Clear cached sequence high-water mark and release detail-only Zustand
  // slices so reopening the thread later hydrates cleanly from a fresh
  // snapshot without retaining unbounded closed-thread transcripts in RAM.
  lastAppliedThreadDetailSequenceByKey.delete(key);
  takePendingThreadDetailEvents(entry.environmentId, entry.threadId);
  useStore.getState().evictServerThreadDetail?.(entry.threadId, entry.environmentId);
  return true;
}

function disposeThreadDetailSubscriptionsForEnvironment(environmentId: EnvironmentId): void {
  for (const [key, entry] of threadDetailSubscriptions) {
    if (entry.environmentId === environmentId) {
      disposeThreadDetailSubscriptionByKey(key);
    }
  }
}

function detachThreadDetailSubscriptionsForEnvironment(environmentId: EnvironmentId): void {
  clearPendingThreadDetailEventsForEnvironment(environmentId);
  for (const entry of threadDetailSubscriptions.values()) {
    if (entry.environmentId !== environmentId) {
      continue;
    }
    entry.unsubscribe();
    entry.unsubscribe = NOOP;
    resetThreadDetailSnapshotHydration(entry);
    watchThreadDetailSubscriptionConnection(entry);
  }
}

function attachThreadDetailSubscriptionsForEnvironment(environmentId: EnvironmentId): void {
  for (const entry of threadDetailSubscriptions.values()) {
    if (entry.environmentId === environmentId) {
      attachThreadDetailSubscription(entry);
    }
  }
}

function reconcileThreadDetailSubscriptionsForEnvironment(
  environmentId: EnvironmentId,
  threadIds: ReadonlyArray<ThreadId>,
): void {
  const activeThreadIds = new Set(threadIds);
  for (const [key, entry] of threadDetailSubscriptions) {
    if (entry.environmentId === environmentId && !activeThreadIds.has(entry.threadId)) {
      disposeThreadDetailSubscriptionByKey(key);
    }
  }
}

function scheduleThreadDetailSubscriptionEviction(entry: ThreadDetailSubscriptionEntry): void {
  clearThreadDetailSubscriptionEviction(entry);
  if (!shouldEvictThreadDetailSubscription(entry)) {
    return;
  }

  entry.evictionTimeoutId = setTimeout(() => {
    const currentEntry = threadDetailSubscriptions.get(
      getThreadDetailSubscriptionKey(entry.environmentId, entry.threadId),
    );
    if (!currentEntry) {
      return;
    }

    currentEntry.evictionTimeoutId = null;
    if (!shouldEvictThreadDetailSubscription(currentEntry)) {
      return;
    }
    disposeThreadDetailSubscriptionByKey(
      getThreadDetailSubscriptionKey(entry.environmentId, entry.threadId),
    );
  }, THREAD_DETAIL_SUBSCRIPTION_IDLE_EVICTION_MS);
}

function evictIdleThreadDetailSubscriptionsToCapacity(): void {
  if (threadDetailSubscriptions.size <= MAX_CACHED_THREAD_DETAIL_SUBSCRIPTIONS) {
    return;
  }

  const idleEntries = [...threadDetailSubscriptions.entries()]
    .filter(([, entry]) => shouldEvictThreadDetailSubscription(entry))
    .toSorted(([, left], [, right]) => left.lastAccessedAt - right.lastAccessedAt);

  for (const [key] of idleEntries) {
    if (threadDetailSubscriptions.size <= MAX_CACHED_THREAD_DETAIL_SUBSCRIPTIONS) {
      return;
    }
    disposeThreadDetailSubscriptionByKey(key);
  }
}

function reconcileThreadDetailSubscriptionEvictionState(
  entry: ThreadDetailSubscriptionEntry,
): void {
  clearThreadDetailSubscriptionEviction(entry);
  if (!shouldEvictThreadDetailSubscription(entry)) {
    return;
  }

  scheduleThreadDetailSubscriptionEviction(entry);
}

function reconcileThreadDetailSubscriptionEvictionForThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): void {
  const entry = threadDetailSubscriptions.get(
    getThreadDetailSubscriptionKey(environmentId, threadId),
  );
  if (!entry) {
    return;
  }

  reconcileThreadDetailSubscriptionEvictionState(entry);
}

function reconcileThreadDetailSubscriptionEvictionForEnvironment(
  environmentId: EnvironmentId,
): void {
  for (const entry of threadDetailSubscriptions.values()) {
    if (entry.environmentId === environmentId) {
      reconcileThreadDetailSubscriptionEvictionState(entry);
    }
  }
  evictIdleThreadDetailSubscriptionsToCapacity();
}

export function retainThreadDetailSubscription(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  usage: "observer" | "timeline" = "observer",
): () => void {
  const key = getThreadDetailSubscriptionKey(environmentId, threadId);
  const existing = threadDetailSubscriptions.get(key);
  const entry: ThreadDetailSubscriptionEntry = existing ?? {
    environmentId,
    threadId,
    unsubscribe: NOOP,
    unsubscribeConnectionListener: null,
    refCount: 0,
    timelineCount: 0,
    lastAccessedAt: Date.now(),
    catchUpUntil: 0,
    evictionTimeoutId: null,
    snapshotAssembly: null,
    snapshotVerificationInFlight: false,
    snapshotGeneration: 0,
    bufferedSnapshotEvents: [],
    bufferedSnapshotEventBytes: 0,
    snapshotRecoveryTimeoutId: null,
  };
  if (existing) {
    clearThreadDetailSubscriptionEviction(entry);
    entry.lastAccessedAt = Date.now();
  } else {
    threadDetailSubscriptions.set(key, entry);
  }
  entry.refCount++;
  // Follow-up queues, metadata dialogs and Atrium also retain the stream.
  // A chat can become visible after hours away without ever dropping its
  // last observer. Only the first visible pane begins a return window.
  if (usage === "timeline") {
    if (entry.timelineCount === 0) {
      entry.catchUpUntil = performance.now() + THREAD_DETAIL_CATCH_UP_WINDOW_MS;
    }
    entry.timelineCount++;
  }
  if (!attachThreadDetailSubscription(entry)) {
    watchThreadDetailSubscriptionConnection(entry);
  }
  if (!existing) evictIdleThreadDetailSubscriptionsToCapacity();

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (usage === "timeline") entry.timelineCount--;
    entry.lastAccessedAt = Date.now();
    if (entry.refCount === 0) {
      reconcileThreadDetailSubscriptionEvictionState(entry);
      evictIdleThreadDetailSubscriptionsToCapacity();
    }
  };
}

function emitEnvironmentConnectionRegistryChange() {
  for (const listener of environmentConnectionListeners) {
    listener();
  }
}

function getRuntimeErrorFields(error: unknown) {
  const isAuthError =
    isSavedEnvironmentAuthError(error) ||
    (error instanceof Error &&
      /credential.*(?:expired|missing)|missing.*credential/iu.test(error.message));
  return {
    lastError:
      error instanceof RemoteEnvironmentCertificateError
        ? error.message
        : isAuthError
          ? uiText("Saved environment credential is missing or expired. Add it again to sign in.")
          : uiText("Saved environment connection failed."),
    lastErrorAt: new Date().toISOString(),
  } as const;
}

function isoNow(): string {
  return new Date().toISOString();
}

function buildSavedEnvironmentRegistryById(
  records: ReadonlyArray<SavedEnvironmentRecord>,
): Record<EnvironmentId, SavedEnvironmentRecord> {
  return Object.fromEntries(records.map((record) => [record.environmentId, record])) as Record<
    EnvironmentId,
    SavedEnvironmentRecord
  >;
}

type SavedEnvironmentRegistrySnapshot = ReadonlyMap<EnvironmentId, SavedEnvironmentRecord | null>;

function snapshotSavedEnvironmentRegistry(
  environmentIds: ReadonlyArray<EnvironmentId>,
): SavedEnvironmentRegistrySnapshot {
  return new Map(
    environmentIds.map((environmentId) => [
      environmentId,
      getSavedEnvironmentRecord(environmentId) ?? null,
    ]),
  );
}

async function persistSavedEnvironmentRegistryRollback(
  snapshot: SavedEnvironmentRegistrySnapshot,
): Promise<void> {
  const byId = buildSavedEnvironmentRegistryById(listSavedEnvironmentRecords());
  for (const [environmentId, record] of snapshot) {
    if (record) {
      byId[environmentId] = record;
      continue;
    }
    delete byId[environmentId];
  }
  const records = Object.values(byId);
  await ensureLocalApi().persistence.setSavedEnvironmentRegistry(
    records.map((entry) => toPersistedSavedEnvironmentRecord(entry)),
  );
  useSavedEnvironmentRegistryStore.setState({
    byId,
  });
}

function transitionSavedEnvironmentConnection(
  environmentId: EnvironmentId,
  transition: (
    current: SavedEnvironmentConnectionLifecycleState,
  ) => SavedEnvironmentConnectionLifecyclePatch,
): void {
  const runtimeStore = useSavedEnvironmentRuntimeStore.getState();
  const current =
    runtimeStore.byId?.[environmentId] ?? INITIAL_SAVED_ENVIRONMENT_CONNECTION_LIFECYCLE;
  runtimeStore.patch(environmentId, transition(current));
}

function setRuntimeConnecting(environmentId: EnvironmentId) {
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { certificateStatus: null });
  transitionSavedEnvironmentConnection(environmentId, beginSavedEnvironmentReconnect);
}

function recordRuntimeConnectionAttempt(environmentId: EnvironmentId) {
  transitionSavedEnvironmentConnection(environmentId, recordSavedEnvironmentConnectionAttempt);
}

function setRuntimeConnected(environmentId: EnvironmentId) {
  const connectedAt = isoNow();
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    authState: "authenticated",
    certificateStatus: null,
    ...recordSavedEnvironmentConnectionOpened(connectedAt),
  });
  useSavedEnvironmentRegistryStore.getState().markConnected(environmentId, connectedAt);
}

function recordRuntimeTransportFailure(environmentId: EnvironmentId, message: string | null) {
  transitionSavedEnvironmentConnection(environmentId, (current) =>
    recordSavedEnvironmentTransportFailure(current, {
      message: message?.trim() || "Saved environment connection failed.",
      nowMs: Date.now(),
    }),
  );
}

function setRuntimeDisconnected(environmentId: EnvironmentId) {
  useSavedEnvironmentRuntimeStore
    .getState()
    .patch(environmentId, recordSavedEnvironmentManualDisconnect(isoNow()));
}

function setRuntimeError(environmentId: EnvironmentId, error: unknown) {
  const previousCertificateStatus =
    useSavedEnvironmentRuntimeStore.getState().byId?.[environmentId]?.certificateStatus;
  const fields = getRuntimeErrorFields(
    !(error instanceof RemoteEnvironmentCertificateError) && previousCertificateStatus
      ? new RemoteEnvironmentCertificateError(previousCertificateStatus)
      : error,
  );
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    ...(error instanceof RemoteEnvironmentCertificateError
      ? { certificateStatus: error.certificateStatus }
      : {}),
    ...recordSavedEnvironmentTerminalError({
      message: fields.lastError,
      occurredAt: fields.lastErrorAt,
    }),
  });
}

export { coalesceOrchestrationUiEvents } from "./orchestrationUiEvents";

function readHydratedEnvironmentIds(): ReadonlySet<EnvironmentId> {
  const byId = useStore.getState().environmentStateById;
  const hydrated = new Set<EnvironmentId>();
  for (const [envId, envState] of Object.entries(byId)) {
    if (envState?.bootstrapComplete) {
      hydrated.add(envId as EnvironmentId);
    }
  }
  return hydrated;
}

function syncProjectUiFromStore() {
  const projects = selectProjectsAcrossEnvironments(useStore.getState());
  const clientSettings = getClientSettings();
  useUiStateStore.getState().syncProjects(
    projects.map((project) => ({
      key: derivePhysicalProjectKey(project),
      logicalKey: deriveLogicalProjectKeyFromSettings(project, clientSettings),
      cwd: project.cwd,
      environmentId: project.environmentId,
    })),
    readHydratedEnvironmentIds(),
  );
}

function syncThreadUiStateFromStore() {
  const threads = selectThreadShellsAcrossEnvironments(useStore.getState());
  useUiStateStore.getState().syncThreads(
    threads.map((thread) => ({
      key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      // Environments with server-authoritative read cursors (`lastReadAt`) do
      // not seed local `threadLastVisitedAtById` timestamps.
      ...(thread.lastReadAt === undefined
        ? { seedVisitedAt: thread.updatedAt ?? thread.createdAt }
        : {}),
    })),
    readHydratedEnvironmentIds(),
  );
  return threads;
}

function syncThreadUiFromStore() {
  const threads = syncThreadUiStateFromStore();
  markPromotedDraftThreadsByRef(
    threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
  );
}

function reconcileSnapshotDerivedState() {
  syncProjectUiFromStore();
  syncThreadUiFromStore();
}

function applyRecoveredEventBatch(
  events: ReadonlyArray<OrchestrationEvent>,
  environmentId: EnvironmentId,
  snapshot?: OrchestrationThreadDetailSnapshot,
) {
  if (events.length === 0) {
    return;
  }

  const batchEffects = deriveOrchestrationBatchEffects(events);
  const uiEvents = coalesceOrchestrationUiEvents(events);
  const needsProjectUiSync = events.some(
    (event) =>
      event.type === "project.created" ||
      event.type === "project.meta-updated" ||
      event.type === "project.deleted",
  );

  if (batchEffects.needsProviderInvalidation) {
    needsProviderInvalidation = true;
    void activeService?.queryInvalidationThrottler.maybeExecute();
  }

  if (snapshot) {
    useStore
      .getState()
      .syncServerThreadDetail(snapshot.thread, environmentId, snapshot.snapshotSequence, uiEvents);
  } else {
    useStore.getState().applyOrchestrationEvents(uiEvents, environmentId);
  }
  if (needsProjectUiSync) {
    syncProjectUiFromStore();
  }

  const needsThreadUiSync = events.some(
    (event) =>
      event.type === "thread.created" ||
      event.type === "thread.deleted" ||
      event.type === "thread.restored",
  );
  if (needsThreadUiSync) {
    syncThreadUiStateFromStore();
  }

  const draftStore = useComposerDraftStore.getState();
  for (const threadId of batchEffects.promoteDraftThreadIds) {
    markPromotedDraftThreadByRef(scopeThreadRef(environmentId, threadId));
  }
  for (const threadId of batchEffects.clearDeletedThreadIds) {
    // A newer exact-thread snapshot can have restored the row before this
    // other channel's older deletion arrived. Preserve its local view state.
    if (useStore.getState().environmentStateById[environmentId]?.threadShellById[threadId])
      continue;
    // thread.deleted is the reversible move to Trash. Only a confirmed
    // hard delete can discard local text, attachments and parked edits.
    useUiStateStore
      .getState()
      .clearThreadUi(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  }
  for (const event of events) {
    if (event.type === "project.deleted") {
      draftStore.clearProjectDraftThreadId(scopeProjectRef(environmentId, event.payload.projectId));
    }
  }
  reconcileThreadDetailSubscriptionEvictionForEnvironment(environmentId);
}

function applyShellEvent(event: OrchestrationShellStreamEvent, environmentId: EnvironmentId) {
  if (event.kind === "thread-read-updated") {
    useStore.getState().applyShellEvent(event, environmentId);
    return;
  }

  if (
    !shouldApplyProjectionEvent({
      current: readLastAppliedProjectionVersion(environmentId),
      sequence: event.sequence,
    })
  ) {
    return;
  }

  const threadId =
    event.kind === "thread-upserted"
      ? event.thread.id
      : event.kind === "thread-removed"
        ? event.threadId
        : null;
  const threadRef = threadId ? scopeThreadRef(environmentId, threadId) : null;
  const previousThread = threadRef ? selectThreadByRef(useStore.getState(), threadRef) : undefined;

  useStore.getState().applyShellEvent(event, environmentId);
  markAppliedProjectionEvent(environmentId, event.sequence);

  switch (event.kind) {
    case "project-upserted":
    case "project-removed":
      syncProjectUiFromStore();
      return;
    case "thread-upserted": {
      const threadKey = threadRef ? scopedThreadKey(threadRef) : null;
      const missingVisitedAt =
        threadKey !== null &&
        useUiStateStore.getState().threadLastVisitedAtById[threadKey] === undefined;
      if (!previousThread || missingVisitedAt) {
        syncThreadUiStateFromStore();
      }
      if (!previousThread && threadRef) {
        markPromotedDraftThreadByRef(threadRef);
      }
      reconcileThreadDetailSubscriptionEvictionForThread(environmentId, event.thread.id);
      evictIdleThreadDetailSubscriptionsToCapacity();
      return;
    }
    case "thread-removed":
      // The store rejects removal older than a focused policy/row witness.
      // Do not invalidate that retained row's detail generation or local draft.
      if (useStore.getState().environmentStateById[environmentId]?.threadShellById[event.threadId])
        return;
      if (threadRef) {
        disposeThreadDetailSubscriptionByKey(scopedThreadKey(threadRef));
        // Shell removal also covers archive. It proves no permanent deletion.
        useUiStateStore.getState().clearThreadUi(scopedThreadKey(threadRef));
      }
      syncThreadUiStateFromStore();
      return;
  }
}

function createEnvironmentConnectionHandlers() {
  return {
    applyShellEvent,
    syncShellSnapshot: (snapshot: OrchestrationShellSnapshot, environmentId: EnvironmentId) => {
      if (
        !shouldApplyProjectionSnapshot({
          current: readLastAppliedProjectionVersion(environmentId),
          next: snapshot,
        })
      ) {
        return;
      }

      useStore.getState().syncServerShellSnapshot(snapshot, environmentId);
      markAppliedProjectionSnapshot(environmentId, snapshot);
      reconcileThreadDetailSubscriptionsForEnvironment(
        environmentId,
        useStore.getState().environmentStateById[environmentId]?.threadIds ?? [],
      );
      reconcileThreadDetailSubscriptionEvictionForEnvironment(environmentId);
      reconcileSnapshotDerivedState();
    },
  };
}

function createPrimaryEnvironmentClient(
  knownEnvironment: ReturnType<typeof getPrimaryKnownEnvironment>,
) {
  const wsBaseUrl = getKnownEnvironmentWsBaseUrl(knownEnvironment);
  if (!wsBaseUrl) {
    throw new Error(
      uiText("Unable to resolve websocket URL for {value1}.", {
        value1: knownEnvironment?.label ?? "primary environment",
      }),
    );
  }
  const connectionLabel = knownEnvironment?.label ?? null;

  return createWsRpcClient(
    new WsTransport(wsBaseUrl, {
      getConnectionLabel: () => connectionLabel,
      getVersionMismatchHint: () =>
        resolveServerConfigVersionMismatch(getServerConfig())?.hint ?? null,
    }),
  );
}

function createSavedEnvironmentClient(
  environmentId: EnvironmentId,
  getBearerToken: () => string,
): WsRpcClient {
  useSavedEnvironmentRuntimeStore.getState().ensure(environmentId);
  // Retain only our finite, sanitized certificate classification. The protocol's
  // live-session terminal callback owns publication; late retired probes cannot
  // mutate a replacement environment or expose arbitrary URL-provider errors.
  let certificateError: RemoteEnvironmentCertificateError | undefined;
  let authError: unknown;

  return createWsRpcClient(
    new WsTransport(
      async () => {
        const record = getSavedEnvironmentRecord(environmentId);
        if (!record) {
          throw new Error(
            uiText("Saved environment {environmentId} not found.", {
              environmentId: environmentId,
            }),
          );
        }
        if (record.transport === "relay") {
          const url = new URL("/ws", record.wsBaseUrl);
          if (url.protocol !== "ws:" && url.protocol !== "wss:") {
            throw new Error(uiText("Remote WebSocket URLs must use WS or WSS."));
          }
          return url.toString();
        }
        return await resolveRemoteWebSocketConnectionUrl({
          wsBaseUrl: record.wsBaseUrl,
          httpBaseUrl: record.httpBaseUrl,
          bearerToken: getBearerToken(),
        });
      },
      {
        // The global WebSocket atom drives the primary-backend bootstrap and
        // header state. Saved environments publish their lifecycle into the
        // environment-scoped runtime store below instead, preventing an
        // unrelated auxiliary socket from overwriting primary connection
        // truth.
        trackGlobalConnectionStatus: false,
        ...(getSavedEnvironmentRecord(environmentId)?.transport === "relay"
          ? { serialization: "ndjson" as const }
          : {}),
        getConnectionLabel: () => getSavedEnvironmentRecord(environmentId)?.label ?? null,
        getVersionMismatchHint: () =>
          resolveServerConfigVersionMismatch(
            useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.serverConfig,
          )?.hint ?? null,
        onSessionStart: () => {
          setRuntimeConnecting(environmentId);
        },
        onAttempt: () => {
          certificateError = undefined;
          authError = undefined;
          recordRuntimeConnectionAttempt(environmentId);
        },
        // Only transient token issuance is replayable. The saved bearer is
        // authoritative; enrollment and credential rejection need user action.
        shouldRetryUrlError: (error) => {
          certificateError = error instanceof RemoteEnvironmentCertificateError ? error : undefined;
          authError =
            isRemoteEnvironmentAuthHttpError(error) && error.status === 401 ? error : undefined;
          return isRetryableRemoteWebSocketUrlError(error);
        },
        onTerminalError: (message) => {
          if (authError) {
            useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
              authState: "requires-auth",
              role: null,
            });
          }
          setRuntimeError(environmentId, certificateError ?? authError ?? new Error(message));
        },
        onRetryScheduled: (info) => {
          useSavedEnvironmentRuntimeStore
            .getState()
            .patch(environmentId, recordSavedEnvironmentRetryScheduled(info));
        },
        onOpen: () => {
          setRuntimeConnected(environmentId);
        },
        onError: () => {
          const mismatch = resolveServerConfigVersionMismatch(
            useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.serverConfig,
          );
          recordRuntimeTransportFailure(
            environmentId,
            appendVersionMismatchHint(uiText("Saved environment connection failed."), mismatch),
          );
        },
        onClose: (
          _details: { readonly code: number; readonly reason: string },
          context: WsProtocolCloseContext,
        ) => {
          if (context.intentional) {
            return;
          }
          recordRuntimeTransportFailure(
            environmentId,
            appendVersionMismatchHint(
              uiText("Saved environment connection closed unexpectedly."),
              resolveServerConfigVersionMismatch(
                useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.serverConfig,
              ),
            ),
          );
        },
        onHeartbeatTimeout: () => {
          recordRuntimeTransportFailure(
            environmentId,
            appendVersionMismatchHint(
              uiText("Saved environment connection heartbeat timed out."),
              resolveServerConfigVersionMismatch(
                useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.serverConfig,
              ),
            ),
          );
        },
      },
    ),
  );
}

async function refreshSavedEnvironmentMetadata(
  environmentId: EnvironmentId,
  bearerToken: string,
  client: WsRpcClient,
  roleHint?: AuthSessionRole | null,
  configHint?: ServerConfig | null,
  isRetired: () => boolean = () => false,
) {
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record) {
    throw new Error(
      uiText("Saved environment {environmentId} not found.", { environmentId: environmentId }),
    );
  }

  const [configResult, sessionStateResult] = await Promise.allSettled([
    configHint ? Promise.resolve(configHint) : client.server.getConfig(),
    fetchRemoteSessionState({
      httpBaseUrl: record.httpBaseUrl,
      bearerToken,
    }),
  ]);

  const current = getSavedEnvironmentRecord(environmentId);
  if (isRetired() || !current || current.httpBaseUrl !== record.httpBaseUrl) return;

  const serverConfig = configResult.status === "fulfilled" ? configResult.value : null;
  const patchRequiresAuth = () => {
    useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
      authState: "requires-auth",
      role: null,
      ...(serverConfig
        ? {
            descriptor: serverConfig.environment,
            serverConfig,
          }
        : {}),
    });
  };

  if (sessionStateResult.status === "rejected") {
    if (isSavedEnvironmentAuthError(sessionStateResult.reason)) {
      patchRequiresAuth();
    }
    throw sessionStateResult.reason;
  }

  const sessionState = sessionStateResult.value;
  if (!sessionState.authenticated) {
    patchRequiresAuth();
    if (serverConfig && !current.label.trim()) {
      useSavedEnvironmentRegistryStore
        .getState()
        .rename(record.environmentId, serverConfig.environment.label);
    }
    throw new SavedEnvironmentUnauthenticatedError();
  }

  if (configResult.status === "rejected") {
    throw configResult.reason;
  }

  const resolvedConfig = configResult.value;
  useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
    authState: "authenticated",
    descriptor: resolvedConfig.environment,
    serverConfig: resolvedConfig,
    role: sessionState.role ?? roleHint ?? null,
  });
  if (!current.label.trim()) {
    useSavedEnvironmentRegistryStore
      .getState()
      .rename(record.environmentId, resolvedConfig.environment.label);
  }
  return sessionState;
}

function registerConnection(connection: EnvironmentConnection): EnvironmentConnection {
  const existing = environmentConnections.get(connection.environmentId);
  if (existing && existing !== connection) {
    throw new Error(`Environment ${connection.environmentId} already has an active connection.`);
  }
  environmentConnections.set(connection.environmentId, connection);
  attachThreadDetailSubscriptionsForEnvironment(connection.environmentId);
  emitEnvironmentConnectionRegistryChange();
  return connection;
}

async function removeConnection(environmentId: EnvironmentId): Promise<boolean> {
  const connection = environmentConnections.get(environmentId);
  if (!connection) {
    return false;
  }

  lastAppliedProjectionVersionByEnvironment.delete(environmentId);
  environmentConnections.delete(environmentId);
  emitEnvironmentConnectionRegistryChange();
  detachThreadDetailSubscriptionsForEnvironment(environmentId);
  await connection.dispose();
  return true;
}

function readKnownPrimaryEnvironmentId(): EnvironmentId | null {
  try {
    return getPrimaryKnownEnvironment()?.environmentId ?? null;
  } catch {
    return null;
  }
}

function isPrimaryEnvironmentId(environmentId: EnvironmentId): boolean {
  if (environmentConnections.get(environmentId)?.kind === "primary") {
    return true;
  }
  return readKnownPrimaryEnvironmentId() === environmentId;
}

function createPrimaryEnvironmentConnection(): EnvironmentConnection {
  const knownEnvironment = getPrimaryKnownEnvironment();
  if (!knownEnvironment?.environmentId) {
    throw new Error(uiText("Unable to resolve the primary environment."));
  }

  const existing = environmentConnections.get(knownEnvironment.environmentId);
  if (existing?.kind === "primary") {
    return existing;
  }
  if (existing?.kind === "saved") {
    // Detach any saved connection that collided with the primary id before the
    // primary descriptor resolved so it cannot take over primary's slot.
    environmentConnections.delete(knownEnvironment.environmentId);
    emitEnvironmentConnectionRegistryChange();
    detachThreadDetailSubscriptionsForEnvironment(knownEnvironment.environmentId);
    void existing.dispose().catch(() => undefined);
    useSavedEnvironmentRuntimeStore.getState().clear(knownEnvironment.environmentId);
  }

  return registerConnection(
    createEnvironmentConnection({
      kind: "primary",
      knownEnvironment,
      client: createPrimaryEnvironmentClient(knownEnvironment),
      onResubscribe: () => {
        if (!window.desktopBridge) {
          void fetchSessionState().catch(() => undefined);
        }
      },
      ...createEnvironmentConnectionHandlers(),
    }),
  );
}

function maybeCreatePrimaryEnvironmentConnection(): EnvironmentConnection | null {
  return getPrimaryKnownEnvironment()?.environmentId ? createPrimaryEnvironmentConnection() : null;
}

async function ensureSavedEnvironmentConnection(
  record: SavedEnvironmentRecord,
  options?: {
    readonly client?: WsRpcClient;
    readonly bearerToken?: string;
    readonly role?: AuthSessionRole | null;
    readonly serverConfig?: ServerConfig | null;
  },
): Promise<EnvironmentConnection> {
  if (isPrimaryEnvironmentId(record.environmentId)) {
    throw new PrimaryEnvironmentConflictError();
  }
  const existing = environmentConnections.get(record.environmentId);
  if (existing) {
    return existing;
  }

  const pending = pendingSavedEnvironmentConnections.get(record.environmentId);
  if (pending) {
    return pending.promise;
  }

  const pendingEntry: PendingSavedEnvironmentConnection = {
    cancelled: false,
    promise: Promise.resolve().then(async () => {
      const activeRecord = record;
      let relayOwner: ActiveRelay | undefined;
      let connectionOwner: EnvironmentConnection | undefined;
      let renewal: ReturnType<typeof createSavedSessionRenewal> | undefined;
      let disposal: Promise<void> | undefined;
      const disposeResources = () => {
        relayOwner?.retire();
        return (disposal ??= (async () => {
          // Both owners must close even when one rejects. A late encrypted
          // credential write must finish before removal or replacement.
          const results = await Promise.allSettled([
            connectionOwner?.dispose(),
            relayOwner?.close(),
            renewal?.close(),
          ]);
          if (results.some((result) => result.status === "rejected"))
            throw new Error("Saved environment transport could not close.");
        })());
      };
      const dispose = () => {
        pendingEntry.cancelled = true;
        return disposeResources();
      };
      pendingEntry.dispose = dispose;
      try {
        const roleHint = options?.role ?? null;
        const bearerToken =
          options?.bearerToken ??
          (await (record.transport === "relay"
            ? readSavedEnvironmentSecret(record.environmentId)
            : readSavedEnvironmentBearerToken(record.environmentId)));
        const assertCurrent = () => {
          if (
            pendingEntry.cancelled ||
            pendingSavedEnvironmentConnections.get(record.environmentId) !== pendingEntry
          ) {
            throw new SavedEnvironmentConnectionCancelledError(record.environmentId);
          }
        };
        assertCurrent();
        if (!bearerToken) {
          useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
            authState: "requires-auth",
            role: null,
          });
          setRuntimeError(
            record.environmentId,
            // This legacy error text is a canonical classifier input above.
            // getRuntimeErrorFields translates the safe outward explanation.
            new Error("Saved environment is missing its saved credential."),
          );
          throw new Error("Saved environment is missing its saved credential.");
        }

        let relayTransport: ReturnType<typeof activateSavedRelay> | undefined;
        if (activeRecord.transport === "relay") {
          try {
            relayTransport = activateSavedRelay(activeRecord, bearerToken);
          } catch {
            // Corrupt/private state or a changed metadata binding cannot fall
            // back to native HTTP or become a retryable pairing submission.
            useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
              authState: "requires-auth",
              role: null,
            });
            const error = new Error("Saved environment is missing its saved credential.");
            setRuntimeError(record.environmentId, error);
            throw error;
          }
        }
        relayOwner = relayTransport?.relay;
        let activeBearerToken = relayTransport?.bearerToken ?? bearerToken;
        const replaceSecret =
          !activeRecord.transport && savedSessionReplacement(activeRecord.httpBaseUrl);
        if (replaceSecret) {
          renewal = createSavedSessionRenewal({
            record: activeRecord,
            replaceSecret,
            isCurrent: () => {
              const current = getSavedEnvironmentRecord(activeRecord.environmentId);
              return (
                !pendingEntry.cancelled &&
                current?.httpBaseUrl === activeRecord.httpBaseUrl &&
                current.wsBaseUrl === activeRecord.wsBaseUrl &&
                !current.transport
              );
            },
            getBearerToken: () => activeBearerToken,
            onRenewed: (token) => {
              activeBearerToken = token;
              // Adopt the new lifetime on the socket through its normal reconnect.
              void connectionOwner?.reconnect().catch(() => undefined);
            },
          });
        }
        const client =
          options?.client ??
          createSavedEnvironmentClient(activeRecord.environmentId, () => activeBearerToken);
        const refreshMetadata = async (
          role?: AuthSessionRole | null,
          config?: ServerConfig | null,
        ) => {
          const token = activeBearerToken;
          const state = await refreshSavedEnvironmentMetadata(
            activeRecord.environmentId,
            token,
            client,
            role,
            config,
            () => pendingEntry.cancelled,
          );
          if (state && token === activeBearerToken) renewal?.observe(state);
        };
        const initialConfigSnapshot = createDeferredPromise<ServerConfig>();
        const knownEnvironment = createKnownEnvironment({
          id: activeRecord.environmentId,
          label: activeRecord.label,
          source: "manual",
          target: {
            httpBaseUrl: activeRecord.httpBaseUrl,
            wsBaseUrl: activeRecord.wsBaseUrl,
          },
        });
        const baseConnection = createEnvironmentConnection({
          kind: "saved",
          knownEnvironment: {
            ...knownEnvironment,
            environmentId: activeRecord.environmentId,
          },
          client,
          refreshMetadata: () => refreshMetadata(),
          onConfigSnapshot: (config) => {
            if (pendingEntry.cancelled) return;
            initialConfigSnapshot.resolve(config);
            useSavedEnvironmentRuntimeStore.getState().patch(activeRecord.environmentId, {
              descriptor: config.environment,
              serverConfig: config,
            });
          },
          onSettingsUpdated: (payload) => {
            if (pendingEntry.cancelled) return;
            const store = useSavedEnvironmentRuntimeStore.getState();
            const current = store.byId[activeRecord.environmentId]?.serverConfig;
            if (current)
              store.patch(activeRecord.environmentId, {
                serverConfig: projectServerConfigSettings(current, payload),
              });
          },
          onClientSettingsUpdated: (payload) => {
            if (pendingEntry.cancelled) return;
            const store = useSavedEnvironmentRuntimeStore.getState();
            const current = store.byId[activeRecord.environmentId]?.serverConfig;
            if (current)
              store.patch(activeRecord.environmentId, {
                serverConfig: { ...current, clientSettings: payload.clientSettings },
              });
          },
          onKeybindingsUpdated: (payload) => {
            if (pendingEntry.cancelled) return;
            const store = useSavedEnvironmentRuntimeStore.getState();
            const current = store.byId[activeRecord.environmentId]?.serverConfig;
            if (current)
              store.patch(activeRecord.environmentId, {
                serverConfig: {
                  ...current,
                  keybindings: payload.keybindings,
                  issues: payload.issues,
                },
              });
          },
          onWorkspaceStateUpdated: (payload) => {
            if (pendingEntry.cancelled) return;
            const store = useSavedEnvironmentRuntimeStore.getState();
            const current = store.byId[activeRecord.environmentId]?.serverConfig;
            if (current)
              store.patch(activeRecord.environmentId, {
                serverConfig: {
                  ...current,
                  workspaceState: payload.workspaceState,
                },
              });
          },
          onProviderStatuses: (payload) => {
            if (pendingEntry.cancelled) return;
            const store = useSavedEnvironmentRuntimeStore.getState();
            const current = store.byId[activeRecord.environmentId]?.serverConfig;
            if (current)
              store.patch(activeRecord.environmentId, {
                serverConfig: { ...current, providers: payload.providers },
              });
          },
          onWelcome: (payload) => {
            if (pendingEntry.cancelled) return;
            useSavedEnvironmentRuntimeStore.getState().patch(activeRecord.environmentId, {
              descriptor: payload.environment,
            });
          },
          ...createEnvironmentConnectionHandlers(),
        });
        connectionOwner = baseConnection;
        const connection: EnvironmentConnection = { ...baseConnection, dispose };

        try {
          try {
            const initialServerConfig =
              options?.serverConfig ??
              (await waitForConfigSnapshot(
                initialConfigSnapshot.promise,
                INITIAL_SERVER_CONFIG_SNAPSHOT_WAIT_MS,
              ));
            await refreshMetadata(roleHint, initialServerConfig);
          } catch (error) {
            assertCurrent();
            if (!isSavedEnvironmentAuthError(error)) {
              throw error;
            }
            await disposeResources();
            await removeSavedEnvironmentBearerToken(activeRecord.environmentId);
            throw new Error("Saved environment credential expired. Add it again to sign in.", {
              cause: error,
            });
          }
          if (
            pendingEntry.cancelled ||
            pendingSavedEnvironmentConnections.get(activeRecord.environmentId) !== pendingEntry
          ) {
            throw new SavedEnvironmentConnectionCancelledError(activeRecord.environmentId);
          }
          if (isPrimaryEnvironmentId(activeRecord.environmentId)) {
            throw new PrimaryEnvironmentConflictError();
          }
          registerConnection(connection);
          return connection;
        } catch (error) {
          if (pendingEntry.cancelled || error instanceof SavedEnvironmentConnectionCancelledError) {
            await dispose().catch(() => undefined);
            throw new SavedEnvironmentConnectionCancelledError(activeRecord.environmentId);
          }
          setRuntimeError(activeRecord.environmentId, error);
          const removed = await removeConnection(activeRecord.environmentId).catch(() => false);
          if (!removed) {
            await disposeResources().catch(() => undefined);
          }
          throw error;
        }
      } catch (error) {
        await disposeResources().catch(() => undefined);
        throw error;
      }
    }),
  };

  pendingSavedEnvironmentConnections.set(record.environmentId, pendingEntry);
  return await pendingEntry.promise.finally(() => {
    if (pendingSavedEnvironmentConnections.get(record.environmentId) === pendingEntry) {
      pendingSavedEnvironmentConnections.delete(record.environmentId);
    }
  });
}

async function syncSavedEnvironmentConnections(
  records: ReadonlyArray<SavedEnvironmentRecord>,
): Promise<void> {
  const remoteRecords = records.filter((record) => !isPrimaryEnvironmentId(record.environmentId));
  const expectedEnvironmentIds = new Set(remoteRecords.map((record) => record.environmentId));
  const staleEnvironmentIds = [...environmentConnections.values()]
    .filter((connection) => connection.kind === "saved")
    .map((connection) => connection.environmentId)
    .filter((environmentId) => !expectedEnvironmentIds.has(environmentId));

  await Promise.all(
    staleEnvironmentIds.map((environmentId) => disconnectSavedEnvironment(environmentId)),
  );
  await Promise.all(
    remoteRecords.map((record) => ensureSavedEnvironmentConnection(record).catch(() => undefined)),
  );
}

function stopActiveService() {
  activeService?.stop();
  activeService = null;
}

function reconnectEnvironmentConnectionsAfterBrowserResume(reason: string): void {
  const now = Date.now();
  if (now - lastBrowserResumeReconnectAt < BROWSER_RESUME_RECONNECT_COOLDOWN_MS) {
    return;
  }

  for (const connection of environmentConnections.values()) {
    const reconnectPhase =
      connection.kind === "primary"
        ? getWsConnectionStatus().reconnectPhase
        : useSavedEnvironmentRuntimeStore.getState().byId?.[connection.environmentId]
            ?.reconnectPhase;
    // Waiting/attempting protocols own their backoff; focus cannot reset it.
    // Definitive admission/protocol rejection also requires explicit Retry.
    if (reconnectPhase !== undefined && reconnectPhase !== "idle") continue;
    if (connection.client.isHeartbeatFresh()) {
      continue;
    }
    lastBrowserResumeReconnectAt = now;
    void connection.reconnect().catch((error) => {
      console.warn("Environment reconnect after browser resume failed", {
        environmentId: connection.environmentId,
        reason,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    });
  }
}

function subscribeBrowserResumeReconnects(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return NOOP;
  }

  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      lastBrowserHiddenAt = Date.now();
      return;
    }
    if (document.visibilityState === "visible" && lastBrowserHiddenAt !== null) {
      lastBrowserHiddenAt = null;
      reconnectEnvironmentConnectionsAfterBrowserResume("visibilitychange");
    }
  };

  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted || lastBrowserHiddenAt !== null) {
      lastBrowserHiddenAt = null;
      reconnectEnvironmentConnectionsAfterBrowserResume("pageshow");
    }
  };

  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("pageshow", handlePageShow);
  return () => {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("pageshow", handlePageShow);
  };
}

export function subscribeEnvironmentConnections(listener: () => void): () => void {
  environmentConnectionListeners.add(listener);
  return () => {
    environmentConnectionListeners.delete(listener);
  };
}

export function listEnvironmentConnections(): ReadonlyArray<EnvironmentConnection> {
  return [...environmentConnections.values()];
}

export function readEnvironmentConnection(
  environmentId: EnvironmentId,
): EnvironmentConnection | null {
  return environmentConnections.get(environmentId) ?? null;
}

export function requireEnvironmentConnection(environmentId: EnvironmentId): EnvironmentConnection {
  const connection = readEnvironmentConnection(environmentId);
  if (!connection) {
    throw new Error(
      uiText("No websocket client registered for environment {environmentId}.", {
        environmentId: environmentId,
      }),
    );
  }
  return connection;
}

export function getPrimaryEnvironmentConnection(): EnvironmentConnection {
  return createPrimaryEnvironmentConnection();
}

export async function disconnectSavedEnvironment(environmentId: EnvironmentId): Promise<void> {
  const pendingConnection = pendingSavedEnvironmentConnections.get(environmentId);
  if (pendingConnection) {
    pendingConnection.cancelled = true;
    pendingSavedEnvironmentConnections.delete(environmentId);
    await pendingConnection.dispose?.().catch(() => undefined);
  }
  const connection = environmentConnections.get(environmentId);

  if (connection?.kind === "saved") {
    await removeConnection(environmentId).catch(() => false);
  }
  if (!isPrimaryEnvironmentId(environmentId)) {
    setRuntimeDisconnected(environmentId);
  }
}

async function reconnectSavedEnvironmentTransport(record: SavedEnvironmentRecord): Promise<void> {
  const { environmentId } = record;

  const connection = environmentConnections.get(environmentId);
  if (!connection) {
    setRuntimeConnecting(environmentId);
    try {
      await ensureSavedEnvironmentConnection(record);
      return;
    } catch (error) {
      if (isSavedEnvironmentConnectionCancelledError(error)) {
        return;
      }
      setRuntimeError(environmentId, error);
      throw error;
    }
  }

  setRuntimeConnecting(environmentId);
  try {
    await connection.reconnect();
  } catch (error) {
    if (environmentConnections.get(environmentId) !== connection) {
      return;
    }
    if (isSavedEnvironmentAuthError(error)) {
      await removeConnection(environmentId).catch(() => false);
      await removeSavedEnvironmentBearerToken(environmentId).catch(() => undefined);
    }
    setRuntimeError(environmentId, error);
    throw error;
  }
}

function needsSavedCertificateReview(
  status: RemoteCertificateInspection | null | undefined,
): status is "changed" | "untrusted" {
  return status === "changed" || status === "untrusted";
}

/** Explicit UI action. Startup, background retries and sign-in renewal use the transport. */
export async function reconnectSavedEnvironment(environmentId: EnvironmentId): Promise<void> {
  if (isPrimaryEnvironmentId(environmentId)) {
    throw new PrimaryEnvironmentConflictError();
  }
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record) throw new Error(uiText("Saved environment not found."));

  const desktop = globalThis.window?.desktopBridge;
  if (
    record.transport === "relay" ||
    !record.httpBaseUrl.startsWith("https://") ||
    !desktop?.prepareRemoteCertificate
  ) {
    return reconnectSavedEnvironmentTransport(record);
  }

  const inspection = await desktop
    .inspectRemoteCertificate?.(record.httpBaseUrl)
    .catch(() => undefined);
  if (getSavedEnvironmentRecord(environmentId) !== record) return;
  if (needsSavedCertificateReview(inspection)) {
    setRuntimeError(environmentId, new RemoteEnvironmentCertificateError(inspection));
    return reviewSavedEnvironmentCertificate(environmentId);
  }

  // The certificate can change between inspection and the connection attempt.
  // Preserve normal browser trust and reuse its finite TLS failure classification.
  try {
    await reconnectSavedEnvironmentTransport(record);
  } catch (error) {
    if (getSavedEnvironmentRecord(environmentId) !== record) return;
    const status =
      error instanceof RemoteEnvironmentCertificateError
        ? error.certificateStatus
        : useSavedEnvironmentRuntimeStore.getState().byId?.[environmentId]?.certificateStatus;
    if (!needsSavedCertificateReview(status)) throw error;
    return reviewSavedEnvironmentCertificate(environmentId);
  }
}

/** Only explicit Reconnect and Review certificate actions can enter this path. */
export async function reviewSavedEnvironmentCertificate(
  environmentId: EnvironmentId,
): Promise<void> {
  if (isPrimaryEnvironmentId(environmentId)) {
    throw new PrimaryEnvironmentConflictError();
  }
  const record = getSavedEnvironmentRecord(environmentId);
  const prepare = window.desktopBridge?.prepareRemoteCertificate;
  if (
    !record ||
    record.transport === "relay" ||
    new URL(record.httpBaseUrl).protocol !== "https:" ||
    !prepare
  ) {
    throw new RemoteCertificateReviewError(
      uiText("Certificate review is available only for saved HTTPS servers in the desktop app."),
    );
  }
  const pending = pendingSavedCertificateReviews.get(record);
  if (pending) return pending;

  const assertCurrent = () => {
    if (getSavedEnvironmentRecord(environmentId) !== record) {
      throw new RemoteCertificateReviewError(
        uiText(
          "The saved server changed during certificate review. Review its current address before reconnecting.",
        ),
      );
    }
  };
  const review = (async () => {
    const result = await prepare(record.httpBaseUrl);
    assertCurrent();
    if (result === "declined") return;
    if (result !== "approved" && result !== "unchanged") {
      throw new RemoteCertificateReviewError(remoteCertificatePreparationMessage(result));
    }
    // Check the public identity before allowing the saved bearer to be used again.
    const descriptor = await fetchRemoteEnvironmentDescriptor({ httpBaseUrl: record.httpBaseUrl });
    assertCurrent();
    if (descriptor.environmentId !== environmentId) {
      throw new RemoteCertificateReviewError(
        uiText(
          "This address now belongs to a different Cafe Code server. Add it separately to sign in.",
        ),
      );
    }
    // A failed first connection may still be awaiting its config snapshot. Retire
    // that exact session so approval cannot rejoin the already failed attempt.
    await disconnectSavedEnvironment(environmentId);
    assertCurrent();
    await reconnectSavedEnvironmentTransport(record);
  })();
  pendingSavedCertificateReviews.set(record, review);
  try {
    await review;
  } finally {
    pendingSavedCertificateReviews.delete(record);
  }
}

export async function removeSavedEnvironment(environmentId: EnvironmentId): Promise<void> {
  const isPrimary = isPrimaryEnvironmentId(environmentId);
  await disconnectSavedEnvironment(environmentId);
  if (!isPrimary) {
    disposeThreadDetailSubscriptionsForEnvironment(environmentId);
  }
  await removeSavedEnvironmentBearerToken(environmentId);
  if (!isPrimary) {
    retireComposerOutbox(environmentId);
  }
  useSavedEnvironmentRegistryStore.getState().remove(environmentId);
  useSavedEnvironmentRuntimeStore.getState().clear(environmentId);
  if (!isPrimary) {
    useStore.getState().removeEnvironmentState(environmentId);
  }
}

export async function updateSavedEnvironment(
  environmentId: EnvironmentId,
  input: SavedEnvironmentEdit,
): Promise<void> {
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record) throw new Error(uiText("Saved environment not found."));
  const updated = applySavedEnvironmentEdit(record, input);
  const addressChanged =
    updated.httpBaseUrl !== record.httpBaseUrl || updated.wsBaseUrl !== record.wsBaseUrl;
  // Save locally without requiring the old or new server to be reachable.
  await persistSavedEnvironmentRecord(updated);
  if (addressChanged) {
    await disconnectSavedEnvironment(environmentId);
    useSavedEnvironmentRuntimeStore.getState().clear(environmentId);
  }
  // Publishing after retiring the old connection lets the service reconnect
  // using the edited address and the existing credential for this environment.
  useSavedEnvironmentRegistryStore.getState().upsert(updated);
}

export async function addSavedEnvironment(
  input: {
    readonly label: string;
    readonly pairingUrl?: string;
    readonly relayInvitation?: string;
    readonly host?: string;
    readonly pairingCode?: string;
    readonly password?: string;
  } & import("../remote/secondFactor").SecondFactorContinuation,
): Promise<SavedEnvironmentRecord> {
  if (input.relayInvitation !== undefined) {
    const paired = await pairSavedRelay(
      {
        label: input.label,
        relayInvitation: input.relayInvitation,
        ...(input.secondFactor ? { secondFactor: input.secondFactor } : {}),
        ...(input.requestSecondFactor ? { requestSecondFactor: input.requestSecondFactor } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      },
      readKnownPrimaryEnvironmentId() ?? undefined,
    );
    const environmentId = paired.record.environmentId;
    if (isPrimaryEnvironmentId(environmentId)) {
      throw new PrimaryEnvironmentConflictError();
    }
    const registrySnapshot = snapshotSavedEnvironmentRegistry([environmentId]);
    const existing = getSavedEnvironmentRecord(environmentId);
    const record = {
      ...paired.record,
      label: input.label.trim() || existing?.label || paired.record.label,
      createdAt: existing?.createdAt ?? paired.record.createdAt,
    };
    await disconnectSavedEnvironment(environmentId);
    await persistSavedEnvironmentRecord(record);
    if (!(await writeSavedEnvironmentBearerToken(environmentId, paired.secret))) {
      await persistSavedEnvironmentRegistryRollback(registrySnapshot);
      throw new Error(uiText("Unable to persist saved environment credentials."));
    }
    useSavedEnvironmentRegistryStore.getState().upsert(record);
    await ensureSavedEnvironmentConnection(record, {
      bearerToken: paired.secret,
      role: paired.role,
    });
    return record;
  }
  const password = input.password?.trim();
  if (password !== undefined && !password) {
    throw new Error(uiText("Enter the server admin password."));
  }
  if (
    password !== undefined &&
    (input.pairingUrl !== undefined || input.pairingCode !== undefined)
  ) {
    throw new Error(uiText("Choose one remote sign-in method."));
  }
  const pairingTarget =
    password === undefined
      ? resolveRemotePairingTarget({
          ...(input.pairingUrl !== undefined ? { pairingUrl: input.pairingUrl } : {}),
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.pairingCode !== undefined ? { pairingCode: input.pairingCode } : {}),
        })
      : null;
  const resolvedTarget = pairingTarget ?? resolveRemoteServerTarget(input.host ?? "");
  const rememberDevice = Boolean(savedSessionReplacement(resolvedTarget.httpBaseUrl));
  const descriptor = await fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: resolvedTarget.httpBaseUrl,
    approveCertificate: true,
  });
  const environmentId = descriptor.environmentId;
  if (isPrimaryEnvironmentId(environmentId)) {
    throw new PrimaryEnvironmentConflictError();
  }
  const registrySnapshot = snapshotSavedEnvironmentRegistry([environmentId]);
  const existingRecord = getSavedEnvironmentRecord(environmentId);

  // Both bootstrap methods converge on the existing encrypted bearer lifecycle.
  // Reconnects mint new WebSocket tokens without retaining or replaying passwords.
  const { withSecondFactor } = await import("../remote/secondFactor");
  const bearerSession = await withSecondFactor(
    (secondFactor) =>
      pairingTarget
        ? bootstrapRemoteBearerSession({
            httpBaseUrl: resolvedTarget.httpBaseUrl,
            credential: pairingTarget.credential,
            ...(rememberDevice ? { rememberDevice: true } : {}),
            ...(secondFactor ? { secondFactor } : {}),
          })
        : bootstrapRemotePasswordBearerSession({
            httpBaseUrl: resolvedTarget.httpBaseUrl,
            password: password!,
            ...(rememberDevice ? { rememberDevice: true } : {}),
            ...(secondFactor ? { secondFactor } : {}),
          }),
    input,
  );

  const record: SavedEnvironmentRecord = {
    environmentId,
    label: input.label.trim() || existingRecord?.label || descriptor.label,
    wsBaseUrl: resolvedTarget.wsBaseUrl,
    httpBaseUrl: resolvedTarget.httpBaseUrl,
    createdAt: existingRecord?.createdAt ?? isoNow(),
    lastConnectedAt: isoNow(),
  };

  await disconnectSavedEnvironment(environmentId);
  await persistSavedEnvironmentRecord(record);
  const didPersistBearerToken = await writeSavedEnvironmentBearerToken(
    environmentId,
    bearerSession.sessionToken,
  );
  if (!didPersistBearerToken) {
    await persistSavedEnvironmentRegistryRollback(registrySnapshot);
    throw new Error(uiText("Unable to persist saved environment credentials."));
  }
  useSavedEnvironmentRegistryStore.getState().upsert(record);
  await ensureSavedEnvironmentConnection(record, {
    bearerToken: bearerSession.sessionToken,
    role: bearerSession.role,
  });
  return record;
}

export async function ensureEnvironmentConnectionBootstrapped(
  environmentId: EnvironmentId,
): Promise<void> {
  await environmentConnections.get(environmentId)?.ensureBootstrapped();
}

export function startEnvironmentConnectionService(queryClient: QueryClient): () => void {
  if (activeService?.queryClient === queryClient) {
    activeService.refCount += 1;
    return () => {
      if (!activeService || activeService.queryClient !== queryClient) {
        return;
      }
      activeService.refCount -= 1;
      if (activeService.refCount === 0) {
        stopActiveService();
      }
    };
  }

  stopActiveService();
  needsProviderInvalidation = false;
  const queryInvalidationThrottler = new Throttler(
    () => {
      if (!needsProviderInvalidation) {
        return;
      }
      needsProviderInvalidation = false;
      void queryClient.invalidateQueries({ queryKey: providerQueryKeys.all });
    },
    {
      wait: 100,
      leading: false,
      trailing: true,
    },
  );
  const requestSavedEnvironmentSync = createSavedEnvironmentSyncScheduler();

  maybeCreatePrimaryEnvironmentConnection();

  const unsubscribeSavedEnvironments = useSavedEnvironmentRegistryStore.subscribe(
    (state, previous) => {
      if (!hasSavedEnvironmentRegistryHydrated()) {
        return;
      }
      const records = Object.values(state.byId);
      // Reordering or renaming must not reconnect a deliberately disconnected server.
      if (
        records.length === Object.keys(previous.byId).length &&
        records.every((record) => {
          const old = previous.byId[record.environmentId];
          return old?.httpBaseUrl === record.httpBaseUrl && old.wsBaseUrl === record.wsBaseUrl;
        })
      )
        return;
      return requestSavedEnvironmentSync();
    },
  );

  void waitForSavedEnvironmentRegistryHydration()
    .then(() => requestSavedEnvironmentSync())
    .catch(() => undefined);

  const unsubscribeBrowserResumeReconnects = subscribeBrowserResumeReconnects();
  const accounts = createAstreaAccountWatcher((environmentId, instanceId, available) => {
    for (const threadId of retireAstreaAccount(environmentId, instanceId)) {
      const key = getThreadDetailSubscriptionKey(environmentId, threadId);
      lastAppliedThreadDetailSequenceByKey.delete(key);
      clearPendingThreadDetailEventsForThread(environmentId, threadId);
      const entry = threadDetailSubscriptions.get(key);
      if (!entry) continue;
      delete entry.subscriptionOwner;
      entry.suspended = !available;
      entry.unsubscribe();
      entry.unsubscribe = NOOP;
      clearThreadDetailSnapshotRecovery(entry);
      resetThreadDetailSnapshotHydration(entry);
      if (available && !attachThreadDetailSubscription(entry))
        watchThreadDetailSubscriptionConnection(entry);
    }
  });
  const unsubscribePrimaryAccounts = onProvidersUpdated(({ providers }) => {
    const id = readKnownPrimaryEnvironmentId();
    if (id) accounts.update(id, providers);
  });
  const updateRemoteAccounts = ({
    byId,
  }: ReturnType<typeof useSavedEnvironmentRuntimeStore.getState>) => {
    for (const [key, state] of Object.entries(byId)) {
      const id = state.serverConfig?.environment.environmentId;
      if (id && id === key)
        accounts.update(
          id,
          state.authState === "requires-auth" ? [] : (state.serverConfig?.providers ?? []),
        );
    }
  };
  updateRemoteAccounts(useSavedEnvironmentRuntimeStore.getState());
  const unsubscribeRemoteAccounts = useSavedEnvironmentRuntimeStore.subscribe((next, previous) => {
    if (next.byId === previous.byId) return;
    for (const state of Object.values(previous.byId)) {
      const id = state.serverConfig?.environment.environmentId;
      if (id && !next.byId[id]?.serverConfig) accounts.update(id, []);
    }
    updateRemoteAccounts(next);
  });

  activeService = {
    queryClient,
    queryInvalidationThrottler,
    refCount: 1,
    stop: () => {
      unsubscribeSavedEnvironments();
      unsubscribeBrowserResumeReconnects();
      unsubscribePrimaryAccounts();
      unsubscribeRemoteAccounts();
      accounts.dispose();
      queryInvalidationThrottler.cancel();
    },
  };

  return () => {
    if (!activeService || activeService.queryClient !== queryClient) {
      return;
    }
    activeService.refCount -= 1;
    if (activeService.refCount === 0) {
      stopActiveService();
    }
  };
}

export async function resetEnvironmentServiceForTests(): Promise<void> {
  stopActiveService();
  lastBrowserHiddenAt = null;
  lastBrowserResumeReconnectAt = Number.NEGATIVE_INFINITY;
  lastAppliedProjectionVersionByEnvironment.clear();
  lastAppliedThreadDetailSequenceByKey.clear();
  clearPendingThreadDetailEvents();
  pendingSavedEnvironmentConnections.clear();
  for (const key of Array.from(threadDetailSubscriptions.keys())) {
    disposeThreadDetailSubscriptionByKey(key);
  }
  await Promise.all(
    [...environmentConnections.keys()].map((environmentId) => removeConnection(environmentId)),
  );
}
