import { uiText } from "@cafecode/shared/i18n";
import type {
  ModelSelection,
  ProviderDeliveryPriority,
  ProviderDriverKind,
} from "@cafecode/contracts";
import type { SessionPhase, Thread, ThreadSession } from "../../types";

type PrioritySteerSession = Pick<ThreadSession, "provider" | "providerInstanceId"> &
  Partial<Pick<ThreadSession, "activeTurnId" | "createdAt" | "subagentRuntimeId">>;

export type FollowUpDeliveryAction = "send" | "queue" | "steer";

export interface FollowUpDeliveryInput {
  phase: SessionPhase;
  explicitAccountSwitch?: boolean;
  requestedSteer: boolean;
  liveSteerSupported: boolean;
}

export function decideFollowUpDelivery(input: FollowUpDeliveryInput): FollowUpDeliveryAction {
  if (input.phase !== "running") {
    return "send";
  }
  if (!input.requestedSteer) {
    return input.explicitAccountSwitch ? "send" : "queue";
  }
  return input.liveSteerSupported ? "steer" : "queue";
}

/** A steer cannot select a new provider account. Keep explicit Claude priority
 * bound to the captured snapshot's account; a mismatch must queue that same
 * snapshot until its selected account can start a turn. Ordinary steering has
 * no priority override and retains its existing active-session behavior. */
export function canSteerPriorityToSession(
  snapshot: {
    readonly provider: ProviderDriverKind;
    readonly modelSelection: Pick<ModelSelection, "instanceId">;
    readonly deliveryPriority?: ProviderDeliveryPriority;
  },
  session: PrioritySteerSession | null | undefined,
  expectedSession?: PrioritySteerSession,
): boolean {
  return (
    snapshot.deliveryPriority === undefined ||
    (snapshot.provider === "claudeAgent" &&
      session?.provider === snapshot.provider &&
      session.providerInstanceId === snapshot.modelSelection.instanceId &&
      (expectedSession === undefined ||
        (expectedSession.activeTurnId !== undefined &&
          session.provider === expectedSession.provider &&
          session.providerInstanceId === expectedSession.providerInstanceId &&
          session.activeTurnId === expectedSession.activeTurnId &&
          session.createdAt === expectedSession.createdAt &&
          session.subagentRuntimeId === expectedSession.subagentRuntimeId)))
  );
}

/** A native Muse insertion inherits the running process's model and
 * policy. A different selection, or a replacement while preparing files,
 * must wait for an ordinary turn with the original composer choices. */
export function canSteerMuseToThread(
  snapshot: Pick<Thread, "modelSelection" | "runtimeMode" | "interactionMode"> & {
    readonly provider: ProviderDriverKind;
    readonly deliveryPriority?: ProviderDeliveryPriority;
  },
  expected: ThreadSession | null,
  thread:
    | Pick<Thread, "session" | "latestTurn" | "modelSelection" | "runtimeMode" | "interactionMode">
    | undefined,
): boolean {
  const current = thread?.session;
  if (
    snapshot.provider !== "muse" &&
    expected?.provider !== "muse" &&
    current?.provider !== "muse"
  ) {
    return true;
  }
  if (
    snapshot.provider !== "muse" ||
    snapshot.deliveryPriority !== undefined ||
    expected?.provider !== "muse" ||
    current?.provider !== "muse" ||
    expected.status !== "running" ||
    current.status !== "running" ||
    !expected.subagentRuntimeId ||
    expected.subagentRuntimeId !== current.subagentRuntimeId ||
    !expected.activeTurnId ||
    expected.activeTurnId !== current.activeTurnId ||
    expected.providerInstanceId !== current.providerInstanceId ||
    current.providerInstanceId !== snapshot.modelSelection.instanceId ||
    thread?.latestTurn?.turnId !== current.activeTurnId ||
    thread.latestTurn.state !== "running" ||
    thread.runtimeMode !== snapshot.runtimeMode ||
    thread.interactionMode !== snapshot.interactionMode ||
    thread.modelSelection.instanceId !== snapshot.modelSelection.instanceId ||
    thread.modelSelection.model !== snapshot.modelSelection.model
  )
    return false;
  const options = snapshot.modelSelection.options ?? [];
  const runningOptions = thread.modelSelection.options ?? [];
  return (
    options.length === runningOptions.length &&
    options.every(
      (option, index) =>
        option.id === runningOptions[index]?.id && option.value === runningOptions[index]?.value,
    )
  );
}

export interface LiveSteerAvailabilityInput {
  liveSteerSupported: boolean;
  provider: string | null | undefined;
  activeTurnId: string | null | undefined;
  latestTurn: {
    readonly turnId: string;
    readonly state: string;
  } | null;
}

export function isLiveSteerAvailableForThread(input: LiveSteerAvailabilityInput): boolean {
  if (!input.liveSteerSupported) {
    return false;
  }

  // Upstream Codex app-server defines `turn/steer` against the active
  // in-flight turn with an `expectedTurnId`; it is not tied to whether Cafe has
  // a currently streaming assistant text row. The generated Codex schema names
  // the protocol-specific rejection cases (`review` and `compact`) as
  // `activeTurnNotSteerable`, so let upstream make that decision instead of
  // guessing from renderer projection timing.
  const activeTurnId = input.activeTurnId ?? null;
  if (activeTurnId === null) {
    return false;
  }
  return input.latestTurn?.turnId === activeTurnId && input.latestTurn.state === "running";
}

export interface QueuedFollowUpStartInput {
  queueLength: number;
  firstItemBlocked: boolean;
  isWorking: boolean;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  isDispatchInFlight: boolean;
}

export function canStartQueuedFollowUpTurn(input: QueuedFollowUpStartInput): boolean {
  return (
    input.queueLength > 0 &&
    !input.firstItemBlocked &&
    !input.isWorking &&
    !input.isConnecting &&
    !input.isEnvironmentUnavailable &&
    !input.isDispatchInFlight
  );
}

export interface RunningQueuedFollowUpDispatchInput {
  phase: SessionPhase;
  sessionRunning: boolean;
  firstItemBlocked: boolean;
  automaticSteerRetryBlocked: boolean;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  isDispatchInFlight: boolean;
}

/**
 * Serialize command admission, not provider processing of accepted steers.
 *
 * A provider can accept multiple message-correlated follow-ups for one live
 * turn. The non-cancelable "steering" rows track each accepted message until
 * that provider processes it; they do not own the next command's send lock.
 * Keep the actual attachment-upload/command request and queued-turn-start
 * barriers in isDispatchInFlight so rapid activations cannot reorder input.
 */
export function canDispatchRunningQueuedFollowUp(
  input: RunningQueuedFollowUpDispatchInput,
): boolean {
  return (
    input.phase === "running" &&
    input.sessionRunning &&
    !input.firstItemBlocked &&
    !input.automaticSteerRetryBlocked &&
    !input.isConnecting &&
    !input.isEnvironmentUnavailable &&
    !input.isDispatchInFlight
  );
}

export interface AutomaticQueuedFollowUpStartInput extends QueuedFollowUpStartInput {
  manualStopBarrierActive: boolean;
}

/**
 * A normal queued follow-up may auto-dispatch when a provider becomes idle,
 * but the main Stop button is an explicit cancellation barrier. This mirrors
 * upstream Codex TUI's distinction between ordinary interrupt (restore input)
 * and its dedicated interrupt-and-submit pending-steer path.
 */
export function canAutoStartQueuedFollowUpTurn(input: AutomaticQueuedFollowUpStartInput): boolean {
  return !input.manualStopBarrierActive && canStartQueuedFollowUpTurn(input);
}

export interface QueuedFollowUpDispatchCandidateInput<
  ThreadKey extends string,
  Item extends { readonly blockedReason: string | null },
> {
  queuesByThreadId: Record<string, readonly Item[]>;
  preferredThreadId: ThreadKey | null;
  canStart: (input: { threadId: ThreadKey; item: Item; queueLength: number }) => boolean;
}

export function selectQueuedFollowUpDispatchCandidate<
  ThreadKey extends string,
  Item extends { readonly blockedReason: string | null },
>(
  input: QueuedFollowUpDispatchCandidateInput<ThreadKey, Item>,
): {
  threadId: ThreadKey;
  item: Item;
  queueLength: number;
} | null {
  const orderedThreadIds: ThreadKey[] = [];
  const seen = new Set<string>();
  const pushThreadId = (threadId: string | null | undefined) => {
    if (!threadId || seen.has(threadId)) return;
    seen.add(threadId);
    orderedThreadIds.push(threadId as ThreadKey);
  };

  pushThreadId(input.preferredThreadId);
  for (const [threadId, items] of Object.entries(input.queuesByThreadId)) {
    if (items.length > 0) {
      pushThreadId(threadId);
    }
  }

  for (const threadId of orderedThreadIds) {
    const items = input.queuesByThreadId[threadId] ?? [];
    const item = items[0];
    if (!item) continue;
    if (input.canStart({ threadId, item, queueLength: items.length })) {
      return { threadId, item, queueLength: items.length };
    }
  }

  return null;
}

export interface QueuedFollowUpDispatchObservationInput {
  messageId: string;
  dispatchedAt: string;
  thread: {
    messages: readonly { readonly id: string }[];
    latestTurn: { readonly requestedAt: string } | null;
    session: {
      readonly activeTurnId?: string | null | undefined;
      readonly updatedAt: string;
    } | null;
  };
}

function isoAtOrAfter(value: string | null | undefined, minimum: string): boolean {
  if (!value) return false;
  const valueTime = Date.parse(value);
  const minimumTime = Date.parse(minimum);
  return Number.isFinite(valueTime) && Number.isFinite(minimumTime) && valueTime >= minimumTime;
}

export function hasQueuedFollowUpDispatchBeenObserved(
  input: QueuedFollowUpDispatchObservationInput,
): boolean {
  if (input.thread.messages.some((message) => message.id === input.messageId)) {
    return true;
  }
  if (isoAtOrAfter(input.thread.latestTurn?.requestedAt, input.dispatchedAt)) {
    return true;
  }
  return (
    input.thread.session?.activeTurnId != null &&
    isoAtOrAfter(input.thread.session.updatedAt, input.dispatchedAt)
  );
}

export function previewQueuedFollowUpText(
  text: string,
  fallback = uiText("Image-only follow-up"),
): string {
  const normalized = text.trim().replace(/\s+/g, " ");
  return normalized.length > 0 ? normalized : fallback;
}

export function canExpandQueuedFollowUpText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (/\r?\n/.test(trimmed)) {
    return true;
  }
  return previewQueuedFollowUpText(trimmed).length > 88;
}

export type QueuedFollowUpAction = "steer" | "interrupt" | "send" | "wait";

export interface QueuedFollowUpActionInput {
  phase: SessionPhase;
  liveSteerSupported: boolean;
  canDispatchNow: boolean;
}

export function decideQueuedFollowUpAction(input: QueuedFollowUpActionInput): QueuedFollowUpAction {
  if (input.phase === "running") {
    if (!input.canDispatchNow) {
      return "wait";
    }
    if (!input.liveSteerSupported) {
      return "interrupt";
    }
    return "steer";
  }

  return input.canDispatchNow ? "send" : "wait";
}

export function queuedFollowUpActionLabel(input: {
  readonly phase: SessionPhase;
  readonly liveSteerSupported: boolean;
}): string {
  if (input.phase !== "running") {
    return uiText("Send");
  }
  return uiText("Send");
}

export function queuedFollowUpActionTitle(input: {
  readonly phase: SessionPhase;
  readonly liveSteerSupported: boolean;
}): string {
  if (input.phase !== "running") {
    return uiText("Send this queued follow-up now.");
  }
  return uiText("Cafe Code will send this follow-up as soon as the active turn can accept it.");
}

export interface RekeyQueuedFollowUpsInput<
  ThreadKey extends string,
  Item extends { readonly threadId: ThreadKey; readonly blockedReason: string | null },
> {
  queuesByThreadId: Record<string, readonly Item[]>;
  activeThreadId: ThreadKey | null;
  previousActiveThreadId: ThreadKey | null;
  knownThreadIds: ReadonlySet<string>;
}

/**
 * A queued follow-up can be created while a first-turn draft is still using a
 * temporary local thread id. Once the server-backed thread id becomes active,
 * the queue must follow that handoff; otherwise the watchdog sees an empty
 * queue for the visible chat and never dispatches.
 */
export function rekeyQueuedFollowUpsForActiveThread<
  ThreadKey extends string,
  Item extends { readonly threadId: ThreadKey; readonly blockedReason: string | null },
>(input: RekeyQueuedFollowUpsInput<ThreadKey, Item>): Record<string, Item[]> {
  const { activeThreadId, knownThreadIds, previousActiveThreadId, queuesByThreadId } = input;
  if (activeThreadId === null) {
    return queuesByThreadId as Record<string, Item[]>;
  }

  const activeItems = queuesByThreadId[activeThreadId] ?? [];
  if (activeItems.length > 0) {
    return queuesByThreadId as Record<string, Item[]>;
  }

  const isOrphanQueue = (threadId: string): boolean =>
    threadId !== activeThreadId && !knownThreadIds.has(threadId);

  const previousItems =
    previousActiveThreadId && isOrphanQueue(previousActiveThreadId)
      ? (queuesByThreadId[previousActiveThreadId] ?? [])
      : [];
  let orphanQueueCount = 0;
  let firstOrphanEntry: readonly [string, readonly Item[]] | undefined;
  for (const entry of Object.entries(queuesByThreadId)) {
    const [threadId, items] = entry;
    if (!isOrphanQueue(threadId) || items.length === 0) {
      continue;
    }
    orphanQueueCount += 1;
    firstOrphanEntry ??= entry;
  }

  const sourceEntry =
    previousActiveThreadId && previousItems.length > 0
      ? ([previousActiveThreadId, previousItems] as const)
      : firstOrphanEntry;

  if (!sourceEntry) {
    return queuesByThreadId as Record<string, Item[]>;
  }

  if (sourceEntry[0] !== previousActiveThreadId && orphanQueueCount !== 1) {
    return queuesByThreadId as Record<string, Item[]>;
  }

  const [sourceThreadId, sourceItems] = sourceEntry;
  const next: Record<string, Item[]> = { ...(queuesByThreadId as Record<string, Item[]>) };
  delete next[sourceThreadId];
  next[activeThreadId] = sourceItems.map(
    (item) =>
      Object.assign({}, item, {
        threadId: activeThreadId,
        blockedReason: null,
      }) as Item,
  );
  return next;
}
