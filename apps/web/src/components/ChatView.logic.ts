import { uiText } from "@cafecode/shared/i18n";
import {
  type EnvironmentId,
  type ChatFileAttachment,
  type MessageId,
  type OrchestrationThreadActivity,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ModelSelection,
  ProviderInstanceId,
  AxiomCommand,
  type ScopedThreadRef,
  type ThreadId,
  type TurnId,
} from "@cafecode/contracts";
import { type ChatMessage, type SessionPhase, type Thread, type ThreadSession } from "../types";
import { type ComposerImageAttachment, type DraftThreadState } from "../composerDraftStore";
import * as Schema from "effect/Schema";
import {
  CLAUDE_STEER_PROCESSING_TASK_PREFIX,
  GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND,
  GEMINI_STEER_SUBMISSION_ACTIVITY_KIND,
  MUSE_STEER_RECEIPT_ACTIVITY_KIND,
  readCodexRoutineWarningStatus,
} from "@cafecode/shared/providerWorkLog";

const INLINE_CONTEXT_PLACEHOLDER = "\uFFFC";
const AxiomWebConsent = Schema.Struct({ instanceId: ProviderInstanceId, enabled: Schema.Boolean });
const AxiomCommandSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  command: AxiomCommand,
});
const isAxiomCommandSelection = Schema.is(AxiomCommandSelection);
const AxiomMcpSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  revision: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
});
const isAxiomMcpSelection = Schema.is(AxiomMcpSelection);
const isAxiomWebConsent = Schema.is(AxiomWebConsent);

export function buildLocalDraftThread(
  threadId: ThreadId,
  draftThread: DraftThreadState,
  fallbackModelSelection: ModelSelection,
  error: string | null,
): Thread {
  return {
    id: threadId,
    environmentId: draftThread.environmentId,
    codexThreadId: null,
    projectId: draftThread.projectId,
    title: uiText("New chat"),
    modelSelection: fallbackModelSelection,
    runtimeMode: draftThread.runtimeMode,
    interactionMode: draftThread.interactionMode,
    session: null,
    messages: [],
    error,
    errorOrigin: error === null ? undefined : "local",
    createdAt: draftThread.createdAt,
    archivedAt: null,
    latestTurn: null,
    branch: draftThread.branch,
    worktreePath: draftThread.worktreePath,
    turnDiffSummaries: [],
    activities: [],
    proposedPlans: [],
  };
}

export function shouldWriteThreadErrorToCurrentServerThread(input: {
  serverThread:
    | {
        environmentId: EnvironmentId;
        id: ThreadId;
      }
    | null
    | undefined;
  routeThreadRef: ScopedThreadRef;
  targetThreadId: ThreadId;
}): boolean {
  return Boolean(
    input.serverThread &&
    input.targetThreadId === input.routeThreadRef.threadId &&
    input.serverThread.environmentId === input.routeThreadRef.environmentId &&
    input.serverThread.id === input.targetThreadId,
  );
}

export function revokeBlobPreviewUrl(previewUrl: string | undefined): void {
  if (!previewUrl || typeof URL === "undefined" || !previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

export function revokeUserMessagePreviewUrls(message: ChatMessage): void {
  if (message.role !== "user" || !message.attachments) {
    return;
  }
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") {
      continue;
    }
    revokeBlobPreviewUrl(attachment.previewUrl);
  }
}

export function collectUserMessageBlobPreviewUrls(message: ChatMessage): string[] {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const previewUrls: string[] = [];
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") continue;
    if (!attachment.previewUrl || !attachment.previewUrl.startsWith("blob:")) continue;
    previewUrls.push(attachment.previewUrl);
  }
  return previewUrls;
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error(uiText("Could not read image data.")));
    });
    reader.addEventListener("error", () => {
      reject(reader.error ?? new Error(uiText("Failed to read image.")));
    });
    reader.readAsDataURL(file);
  });
}

export function cloneComposerImageForRetry(
  image: ComposerImageAttachment,
): ComposerImageAttachment {
  if (typeof URL === "undefined" || !image.previewUrl.startsWith("blob:")) {
    return image;
  }
  try {
    return {
      ...image,
      previewUrl: URL.createObjectURL(image.file),
    };
  } catch {
    return image;
  }
}

export function mergePendingSteerSnapshotsForInterruptedTurn(
  snapshots: readonly {
    readonly promptText: string;
    readonly images: readonly ComposerImageAttachment[];
    readonly files?: readonly ChatFileAttachment[];
  }[],
): {
  readonly promptText: string;
  readonly images: ComposerImageAttachment[];
  readonly files: ChatFileAttachment[];
} | null {
  if (snapshots.length === 0) {
    return null;
  }

  return {
    // Codex TUI drains pending steers after an interrupt and submits them as a
    // single merged user turn. Empty text snapshots can still carry images, so
    // omit blank text from the newline join while preserving every attachment.
    promptText: snapshots
      .map((snapshot) => snapshot.promptText)
      .filter((promptText) => promptText.length > 0)
      .join("\n"),
    images: snapshots.flatMap((snapshot) =>
      snapshot.images.map((image) => cloneComposerImageForRetry(image)),
    ),
    files: snapshots.flatMap((snapshot) => snapshot.files ?? []),
  };
}

export function shouldResolvePendingSteerDispatch(input: {
  readonly provider: string | null | undefined;
  readonly terminalTurnAfterSteer: boolean;
  readonly steerProcessingStarted: boolean;
  readonly steerFailureRecorded: boolean;
  readonly steerRecoveryRecorded: boolean;
  readonly assistantResponseAfterSteer: boolean;
}): boolean {
  // Muse only settles via its exact native receipt (checked separately)
  // or an explicit failure. Other providers' processing markers and
  // next-turn recovery cannot speak for the original Muse process.
  if (input.provider === "muse") return input.steerFailureRecorded;

  if (input.steerFailureRecorded || input.steerRecoveryRecorded) {
    return true;
  }

  // Legacy Gemini servers report only grouped settlement. Keep this fallback
  // for those versions, but never infer follow-up delivery from reply prose.
  if (input.provider === "gemini") return input.terminalTurnAfterSteer;

  if (input.provider === "codex" || input.provider === "claudeAgent") {
    // Upstream Codex owns the active-turn race inside one UserTurn command:
    // `turn/steer` falls through to exactly one `turn/start` only after
    // app-server reports that the cached active turn is gone. A terminal
    // projection by itself is therefore not permission for the renderer to
    // replay the same input. Wait for provider processing or the backend's
    // explicit recovery/failure activity instead. Claude's primary native
    // UUID lifecycle supplies its own exact processing receipt; unrelated
    // assistant output or root completion cannot acknowledge a queued input.
    return input.steerProcessingStarted;
  }

  return (
    input.steerProcessingStarted ||
    input.assistantResponseAfterSteer ||
    input.terminalTurnAfterSteer
  );
}

function readUnknownRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Read the exact message identity from the backend-authored terminal recovery
 * receipt. The caller must first require the allowlisted activity kind; unlike
 * a generic runtime warning, this durable receipt is written only after the
 * recovered provider request succeeds. Keeping the kind check outside the
 * payload prevents an arbitrary provider payload with a `messageId` field from
 * settling the renderer's pending steer state.
 */
export function readRecoveredSteerMessageId(input: {
  readonly activityKind: string;
  readonly payload: unknown;
}): string | null {
  if (input.activityKind !== "provider.turn.steer.recovered") {
    return null;
  }
  const payload = readUnknownRecord(input.payload);
  if (payload === null || payload.provider !== "codex") {
    return null;
  }
  const messageId = readNonEmptyString(payload.messageId);
  const acceptedTurnId = readNonEmptyString(payload.acceptedTurnId);
  const recoveredTurnId = readNonEmptyString(payload.recoveredTurnId);
  return messageId !== null && acceptedTurnId !== null && recoveredTurnId !== null
    ? messageId
    : null;
}

/**
 * Read the exact identity from the successful server-authored next-turn
 * receipt. Provider warnings are deliberately excluded: a pre-I/O warning can
 * describe a retry without proving that the user's input reached Codex.
 */
export function readDeliveredSteerMessageId(input: {
  readonly activityKind: string;
  readonly payload: unknown;
}): string | null {
  if (input.activityKind !== "provider.turn.steer.delivered") {
    return null;
  }
  const payload = readUnknownRecord(input.payload);
  if (payload === null || payload.provider !== "codex" || payload.delivery !== "next-turn") {
    return null;
  }
  const messageId = readNonEmptyString(payload.messageId);
  const deliveredTurnId = readNonEmptyString(payload.deliveredTurnId);
  return messageId !== null && deliveredTurnId !== null ? messageId : null;
}

export type RetryableCodexSteerTurnKind = "review" | "compact";

export interface RetryableSteerFailure {
  readonly axiomCommandSelection?: typeof AxiomCommandSelection.Type;
  readonly axiomMcpSelection?: typeof AxiomMcpSelection.Type;
  readonly axiomWebConsent?: typeof AxiomWebConsent.Type;
  readonly messageId: MessageId;
  readonly intentSequence: number | null;
  readonly turnKind: RetryableCodexSteerTurnKind | null;
  readonly legacyRootCompletionRetry?: LegacyRootCompletionRetry;
  readonly rootIdleRecheckBlocked?: true;
}

/** Eligibility to recheck an old queue entry, never authority to submit provider work. */
export interface LegacyRootCompletionRetry {
  readonly turnId: TurnId;
  readonly failedAt: string;
}

/**
 * Older Cafe builds mistook a completed root's live descendants for another
 * active root and persisted `newer-turn-active`. Give only that exact saved
 * input one opportunity to reach the corrected server guard. This historical
 * activity is a UI eligibility hint: the server must independently read fresh
 * native-root ownership before starting anything, and its distinct rejection
 * marker prevents a failed recheck from becoming another automatic loop.
 */
export function canRetryLegacyCodexRootCompletion(input: {
  readonly thread: Pick<Thread, "session" | "latestTurn" | "activities">;
  readonly retry: LegacyRootCompletionRetry | undefined;
}): boolean {
  const { thread, retry } = input;
  if (
    retry === undefined ||
    thread.session?.provider !== "codex" ||
    thread.session.status !== "running" ||
    thread.session.activeTurnId !== retry.turnId ||
    thread.latestTurn?.turnId !== retry.turnId ||
    thread.latestTurn.state !== "running"
  ) {
    return false;
  }

  let rootCompleted = false;
  for (const activity of thread.activities) {
    // A persisted Stop wins even if a lagging descendant snapshot still shows
    // this aggregate as running. The backend also checks durable user controls.
    if (
      activity.kind === "provider.turn.interrupt.completed" &&
      activity.createdAt >= retry.failedAt
    ) {
      return false;
    }
    if (activity.kind !== "runtime.warning" || activity.turnId !== retry.turnId) continue;
    const payload = readUnknownRecord(activity.payload);
    const detail = readUnknownRecord(payload?.detail);
    const rootCompletedAt = readNonEmptyString(detail?.rootCompletedAt);
    const childThreadCount = detail?.childThreadCount;
    if (
      rootCompletedAt === null ||
      !Number.isFinite(Date.parse(rootCompletedAt)) ||
      rootCompletedAt > retry.failedAt ||
      activity.createdAt > retry.failedAt ||
      typeof childThreadCount !== "number" ||
      !Number.isSafeInteger(childThreadCount) ||
      childThreadCount <= 0
    ) {
      continue;
    }
    // Legacy warning projections did not retain raw.method. Their fixed Cafe
    // message and structured completion metadata identify the narrow case;
    // unrelated provider warnings cannot enable a generic retry.
    const expectedMessage = `Codex root turn completed; waiting for ${childThreadCount} routed subagent thread${childThreadCount === 1 ? "" : "s"}.`;
    if (payload?.message === expectedMessage) rootCompleted = true;
  }
  return rootCompleted;
}

function readIntentSequence(payload: Readonly<Record<string, unknown>> | null): number | null {
  const value = payload?.intentSequence;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

interface SteerWitness {
  readonly pendingMessageId: MessageId;
  readonly pendingTurnId: TurnId | null;
  readonly pendingProviderInstanceId: string | null;
  readonly pendingSubagentRuntimeId: string | null;
  readonly pendingIntentSequence: number | null;
  readonly requiresIntentSequence: boolean;
}

function readNativeSteerOwner(activity: OrchestrationThreadActivity) {
  const payload = readUnknownRecord(activity.payload);
  const intentSequence = readIntentSequence(payload);
  const messageId = readNonEmptyString(payload?.messageId);
  const providerInstanceId = readNonEmptyString(payload?.providerInstanceId);
  const subagentRuntimeId = readNonEmptyString(payload?.subagentRuntimeId);
  if (
    !activity.turnId ||
    !payload ||
    !messageId ||
    !providerInstanceId ||
    !subagentRuntimeId ||
    intentSequence === null ||
    activity.sequence === undefined ||
    !Number.isSafeInteger(activity.sequence) ||
    activity.sequence <= intentSequence
  )
    return null;
  return {
    payload,
    turnId: activity.turnId,
    messageId,
    providerInstanceId,
    subagentRuntimeId,
    intentSequence,
  };
}

function readMuseSteerResult(activity: OrchestrationThreadActivity) {
  if (activity.kind !== MUSE_STEER_RECEIPT_ACTIVITY_KIND) return null;
  const owner = readNativeSteerOwner(activity);
  if (!owner) return null;
  const { provider, outcome, nextTurn } = owner.payload;
  if (
    provider !== "muse" ||
    (outcome !== "submitted" && outcome !== "unconfirmed" && outcome !== "cancelled") ||
    typeof nextTurn !== "boolean" ||
    (nextTurn && outcome !== "submitted")
  )
    return null;
  return { owner, outcome, nextTurn } as const;
}

function matchesNativeSteerOwner(
  owner: NonNullable<ReturnType<typeof readNativeSteerOwner>>,
  input: SteerWitness,
): boolean {
  if (
    owner.turnId !== input.pendingTurnId ||
    owner.messageId !== input.pendingMessageId ||
    owner.providerInstanceId !== input.pendingProviderInstanceId ||
    owner.subagentRuntimeId !== input.pendingSubagentRuntimeId
  )
    return false;
  // Unique messages can receive a receipt before the command ACK.
  // Reused IDs wait for that ACK so a previous attempt cannot clear the row.
  return input.pendingIntentSequence === null
    ? !input.requiresIntentSequence
    : input.pendingIntentSequence === owner.intentSequence;
}

/** Match the prompt's submission or terminal receipt independently of the group. */
export function doesGeminiSteerReceiptMatchPending(
  input: SteerWitness & { readonly activity: OrchestrationThreadActivity },
): boolean {
  const { activity } = input;
  const isSettlement = activity.kind === GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND;
  if (!isSettlement && activity.kind !== GEMINI_STEER_SUBMISSION_ACTIVITY_KIND) return false;
  const owner = readNativeSteerOwner(activity);
  if (!owner) return false;
  const { payload } = owner;
  return (
    payload.provider === "gemini" &&
    (!isSettlement ||
      payload.outcome === "completed" ||
      payload.outcome === "cancelled" ||
      payload.outcome === "unconfirmed") &&
    matchesNativeSteerOwner(owner, input)
  );
}

/**
 * MessageId is reused by automatic steer retries. A same-message notification
 * alone therefore cannot retire the newer attempt while its command ACK is
 * missing. Explicit intent proof wins; canonical activity ordering is only the
 * legacy fallback after the durable intent is known. Never borrow a malformed
 * or older sequence, and never replace these ordering witnesses with clocks.
 */
export function doesSteerActivityMatchPendingAttempt(input: {
  readonly activity: Pick<OrchestrationThreadActivity, "payload" | "sequence">;
  readonly pendingIntentSequence: number | null;
  readonly requiresIntentSequence?: boolean;
}): boolean {
  const payload = readUnknownRecord(input.activity.payload);
  const explicitSequence = readIntentSequence(payload);
  if (payload?.intentSequence !== undefined && explicitSequence === null) return false;
  const activitySequence = input.activity.sequence;
  if (
    activitySequence !== undefined &&
    (typeof activitySequence !== "number" ||
      !Number.isSafeInteger(activitySequence) ||
      activitySequence < 0)
  ) {
    return false;
  }
  if (input.pendingIntentSequence === null) return input.requiresIntentSequence !== true;
  if (explicitSequence !== null) return explicitSequence === input.pendingIntentSequence;
  if (activitySequence !== undefined) return activitySequence > input.pendingIntentSequence;
  // Brand-new unique message IDs retain legacy exact-message/clock-skew
  // compatibility. Reused IDs never fall back to an unversioned observation.
  return input.requiresIntentSequence !== true;
}

/** Parsed retry candidates must pass the same attempt fence before ownership
 * moves out of a live pending row. A legacy root-idle recheck may bypass ordinary
 * shelf deduplication, but cannot bypass this exact current-generation check. */
export function doesRetryableSteerFailureMatchPendingAttempt(input: {
  readonly failureIntentSequence: number | null;
  readonly pendingIntentSequence: number | null;
  readonly requiresIntentSequence: boolean;
}): boolean {
  if (input.pendingIntentSequence === null) return !input.requiresIntentSequence;
  if (input.failureIntentSequence !== null) {
    return input.failureIntentSequence === input.pendingIntentSequence;
  }
  return !input.requiresIntentSequence;
}

export type SteeringDeliveryStatus =
  | "sending"
  | "received"
  | "waiting"
  | "waiting-for-compaction"
  | "steering";

/** Presentation only: neither an ACK nor a timed observation settles a steer. */
export function deriveSteeringDeliveryStatus(input: {
  readonly provider: string | null | undefined;
  readonly activities: readonly OrchestrationThreadActivity[];
  readonly pendingMessageId: string;
  readonly pendingIntentSequence: number | null;
  readonly dispatchedAt: string;
  readonly previousStatus?: SteeringDeliveryStatus | undefined;
  /** Exact pending-turn observation, never a different current/child turn. */
  readonly contextCompactionActive?: boolean;
  readonly requiresIntentSequence?: boolean;
}): SteeringDeliveryStatus {
  if (input.provider !== "codex") return "steering";
  // A reversible presentation overlay: compaction may block a native steer
  // before its ACK. It does not prove receipt and must not become a sticky
  // observed receipt phase when the compaction item completes.
  if (input.contextCompactionActive === true) return "waiting-for-compaction";
  const previousStatus =
    input.previousStatus === "received" || input.previousStatus === "waiting"
      ? input.previousStatus
      : "sending";
  let accepted: OrchestrationThreadActivity | undefined;
  for (const activity of input.activities) {
    if (activity.kind !== "provider.turn.steer.accepted") continue;
    const payload = readUnknownRecord(activity.payload);
    if (
      payload?.provider !== "codex" ||
      payload.messageId !== input.pendingMessageId ||
      readNonEmptyString(payload.acceptedTurnId) === null
    ) {
      continue;
    }
    if (
      !doesSteerActivityMatchPendingAttempt({
        activity,
        pendingIntentSequence: input.pendingIntentSequence,
        requiresIntentSequence: input.requiresIntentSequence === true,
      })
    )
      continue;
    const intentSequence = readIntentSequence(payload);
    if (input.pendingIntentSequence !== null && intentSequence !== null) {
      if (input.pendingIntentSequence !== intentSequence) continue;
    } else if (activity.createdAt < input.dispatchedAt) {
      continue;
    }
    accepted = activity;
  }
  // The orchestration command receipt is not the provider's acceptance receipt.
  if (!accepted) return previousStatus;
  const acceptedPayload = readUnknownRecord(accepted.payload);
  const correlationId = readNonEmptyString(acceptedPayload?.clientCorrelationId);
  if (correlationId === null) return previousStatus === "waiting" ? "waiting" : "received";
  const waiting = input.activities.some((activity) => {
    if (
      activity.kind !== "runtime.warning" ||
      activity.createdAt < accepted.createdAt ||
      activity.turnId !== acceptedPayload?.acceptedTurnId
    ) {
      return false;
    }
    const payload = readUnknownRecord(activity.payload);
    return (
      readCodexRoutineWarningStatus(payload?.message) === "steer-wait" &&
      readUnknownRecord(payload?.detail)?.clientCorrelationId === correlationId
    );
  });
  return waiting || previousStatus === "waiting" ? "waiting" : "received";
}

export function doesSteerFailureActivityMatchPending(input: {
  readonly activity: OrchestrationThreadActivity;
  readonly pendingMessageId: MessageId;
  readonly pendingIntentSequence: number | null;
  readonly dispatchedAt: string;
  readonly requireExplicitIntent?: boolean;
}): boolean {
  if (input.activity.kind !== "provider.turn.steer.failed") {
    return false;
  }
  const payload = readUnknownRecord(input.activity.payload);
  if (readNonEmptyString(payload?.messageId) !== String(input.pendingMessageId)) {
    return false;
  }
  const failureIntentSequence = readIntentSequence(payload);
  if (input.requireExplicitIntent && failureIntentSequence === null) return false;
  if (input.pendingIntentSequence !== null && failureIntentSequence !== null) {
    return input.pendingIntentSequence === failureIntentSequence;
  }
  // Legacy failures and the narrow interval before dispatchCommand returns do
  // not have both durable sequences available. Time still keeps an older
  // same-message generation from settling the newly submitted retry.
  return input.activity.createdAt >= input.dispatchedAt;
}

export function readRetryableSteerFailure(
  activity: OrchestrationThreadActivity,
): RetryableSteerFailure | null {
  if (activity.kind !== "provider.turn.steer.failed") {
    return null;
  }
  const payload = readUnknownRecord(activity.payload);
  if (payload?.retryableFollowUp !== true) {
    return null;
  }
  const messageId = readNonEmptyString(payload.messageId);
  const turnKind = readNonEmptyString(payload.codexNonSteerableTurnKind);
  if (messageId === null) {
    return null;
  }
  return {
    messageId: messageId as MessageId,
    ...(isAxiomCommandSelection(payload.axiomCommandSelection)
      ? { axiomCommandSelection: payload.axiomCommandSelection }
      : {}),
    ...(isAxiomMcpSelection(payload.axiomMcpSelection)
      ? { axiomMcpSelection: payload.axiomMcpSelection }
      : {}),
    ...(isAxiomWebConsent(payload.axiomWebConsent)
      ? { axiomWebConsent: payload.axiomWebConsent }
      : {}),
    intentSequence: readIntentSequence(payload),
    turnKind: turnKind === "review" || turnKind === "compact" ? turnKind : null,
    ...(payload.recoveryBarrier === "active-turn-not-idle"
      ? { rootIdleRecheckBlocked: true as const }
      : {}),
    ...(turnKind === null &&
    payload.recoveryBarrier === "newer-turn-active" &&
    activity.turnId !== null
      ? {
          legacyRootCompletionRetry: {
            turnId: activity.turnId,
            failedAt: activity.createdAt,
          },
        }
      : {}),
  };
}

function readTrustedSteerDeliveryMessageId(activity: OrchestrationThreadActivity): string | null {
  const recovered = readRecoveredSteerMessageId({
    activityKind: activity.kind,
    payload: activity.payload,
  });
  if (recovered !== null) {
    return recovered;
  }
  const delivered = readDeliveredSteerMessageId({
    activityKind: activity.kind,
    payload: activity.payload,
  });
  if (delivered !== null) {
    return delivered;
  }
  if (activity.kind !== "provider.turn.steer.accepted") {
    return null;
  }
  const payload = readUnknownRecord(activity.payload);
  if (payload?.provider !== "codex") {
    return null;
  }
  const messageId = readNonEmptyString(payload.messageId);
  const acceptedTurnId = readNonEmptyString(payload.acceptedTurnId);
  return messageId !== null && acceptedTurnId !== null ? messageId : null;
}

export interface RetryableSteerReplayCandidate {
  readonly failure: RetryableSteerFailure;
  readonly failedAt: string;
  readonly message: ChatMessage & { readonly role: "user" };
}

/**
 * Rebuild the volatile retry shelf from durable, same-thread facts. The
 * failure activity supplies retry authority; the canonical user message is
 * the sole source of prompt/attachment metadata. A later trusted delivery
 * receipt, or the message being retargeted onto a different turn, proves that
 * the old failure has already been handled and suppresses reconstruction.
 */
export function deriveRetryableSteerReplayCandidates(input: {
  readonly thread: Pick<Thread, "messages" | "activities">;
  readonly existingSourceMessageIds?: ReadonlySet<string>;
}): RetryableSteerReplayCandidate[] {
  const excluded = input.existingSourceMessageIds ?? new Set<string>();
  const messagesById = new Map(
    input.thread.messages.map((message) => [String(message.id), message]),
  );
  const candidatesByMessageId = new Map<string, RetryableSteerReplayCandidate>();
  const deliveredMessageIds = new Set<string>();
  const museResults = new Map<string, number>();

  // Scan backward once rather than searching the tail for every failure. A
  // long-running provider can accumulate many thousands of activities, so an
  // O(n²) reconnect path would turn durable recovery itself into UI lag.
  for (let index = input.thread.activities.length - 1; index >= 0; index -= 1) {
    const activity = input.thread.activities[index];
    if (activity === undefined) {
      continue;
    }
    // Even an unconfirmed native insertion bars replay of an older
    // pre-submission failure. A late result cannot suppress a newer retry.
    const result = readMuseSteerResult(activity);
    if (result) {
      const { messageId, intentSequence } = result.owner;
      museResults.set(messageId, Math.max(museResults.get(messageId) ?? -1, intentSequence));
      continue;
    }
    const deliveredMessageId = readTrustedSteerDeliveryMessageId(activity);
    if (deliveredMessageId !== null) {
      deliveredMessageIds.add(deliveredMessageId);
      continue;
    }
    const failure = readRetryableSteerFailure(activity);
    const failureMessageId = failure === null ? null : String(failure.messageId);
    if (
      failure === null ||
      failureMessageId === null ||
      excluded.has(failureMessageId) ||
      deliveredMessageIds.has(failureMessageId) ||
      (failure.intentSequence !== null &&
        (museResults.get(failureMessageId) ?? -1) >= failure.intentSequence) ||
      candidatesByMessageId.has(failureMessageId)
    ) {
      continue;
    }
    const message = messagesById.get(failureMessageId);
    if (message?.role !== "user") {
      continue;
    }

    // A same-id retry updates the canonical message row. An older failure is
    // therefore evidence for the previous generation, not authority to
    // recreate or immediately settle the newer retry after reload.
    const canonicalGenerationAt = message.completedAt ?? message.createdAt;
    if (activity.createdAt < canonicalGenerationAt) {
      continue;
    }

    // Retrying the same durable message id intentionally retargets the
    // canonical row. A different turn association therefore acts as a durable
    // consumed marker even if the app restarted before the provider receipt.
    if (
      activity.turnId !== null &&
      message.turnId !== null &&
      message.turnId !== undefined &&
      message.turnId !== activity.turnId
    ) {
      continue;
    }

    candidatesByMessageId.set(failureMessageId, {
      failure,
      failedAt: activity.createdAt,
      message: message as ChatMessage & { readonly role: "user" },
    });
  }

  // The reverse scan inserts newest rows first. Restore chronological shelf
  // order so automatic retries retain the provider's original queue order.
  return [...candidatesByMessageId.values()].toReversed();
}

export const MAX_PENDING_STEER_DISPATCHES = 64;

export function shouldBackpressurePendingSteerDispatch(
  pendingCount: number,
  capacity = MAX_PENDING_STEER_DISPATCHES,
): boolean {
  return pendingCount >= capacity;
}

export interface RestoredCanonicalRetryImages {
  readonly images: ComposerImageAttachment[];
  readonly files: ChatFileAttachment[];
  readonly unavailableCount: number;
}

/**
 * Best-effort reconstruction for reload recovery. Canonical messages retain
 * immutable attachment metadata and an authenticated preview URL, but not a
 * renderer File object. Fetch each available preview back into a File so an
 * automatic retry can preserve images; fail individual entries closed rather
 * than silently sending a materially different prompt.
 */
export async function restoreCanonicalRetryImages(
  attachments: ChatMessage["attachments"],
  fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<RestoredCanonicalRetryImages> {
  if (!attachments || attachments.length === 0) {
    return { images: [], files: [], unavailableCount: 0 };
  }
  const files = attachments.filter((attachment) => attachment.type === "file");
  const imageAttachments = attachments.filter((attachment) => attachment.type === "image");
  if (typeof fetcher !== "function" || typeof File === "undefined") {
    return { images: [], files, unavailableCount: imageAttachments.length };
  }

  const results = await Promise.all(
    imageAttachments.map(async (attachment): Promise<ComposerImageAttachment | null> => {
      if (
        attachment.type !== "image" ||
        !attachment.previewUrl ||
        !attachment.mimeType.startsWith("image/")
      ) {
        return null;
      }
      try {
        const response = await fetcher(attachment.previewUrl, { credentials: "same-origin" });
        if (!response.ok) {
          return null;
        }
        const blob = await response.blob();
        if (blob.size === 0 || blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
          return null;
        }
        return {
          type: "image",
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: blob.size,
          previewUrl: attachment.previewUrl,
          file: new File([blob], attachment.name, { type: attachment.mimeType }),
        };
      } catch {
        return null;
      }
    }),
  );
  return {
    images: results.filter((image): image is ComposerImageAttachment => image !== null),
    files,
    unavailableCount: results.filter((image) => image === null).length,
  };
}

export function readSteerProcessingMessageId(payloadValue: unknown): string | null {
  const payload = readUnknownRecord(payloadValue);
  if (payload === null) {
    return null;
  }

  const directMessageId = readNonEmptyString(payload.messageId);
  if (directMessageId !== null) {
    return directMessageId;
  }

  // Runtime task activities historically preserve provider-specific metadata
  // under `usage`. Accept that transport shape during the protocol migration,
  // while preferring the explicit top-level correlation used by new events.
  return readNonEmptyString(readUnknownRecord(payload.usage)?.messageId);
}

/**
 * Only Cafe's primary Claude UUID-lifecycle receipt acknowledges consumption.
 * Generic native task progress, a command ACK and assistant prose are not
 * evidence that this particular follow-up reached the active query. Bind the
 * receipt to both the captured account and the still-current native owner.
 * Live steers retain their exact captured runtime/turn. A steer admitted as a
 * normal start may instead carry its own explicitly typed native consumption
 * witness for the actual new turn/query, bound to the same ACKed durable input.
 * The current active turn may already have advanced during hydration; it is
 * never a substitute for the receipt's own input/turn/attempt identity.
 */
export function doesClaudeSteerProcessingActivityMatchPending(input: {
  readonly activity: OrchestrationThreadActivity;
  readonly session: ThreadSession | null;
  readonly pendingMessageId: string;
  readonly pendingIntentSequence: number | null;
  readonly requiresIntentSequence: boolean;
  readonly pendingTurnId: TurnId | null;
  readonly pendingProviderInstanceId: string | null;
  readonly pendingSubagentRuntimeId: string | null;
}): boolean {
  const { activity, session } = input;
  if (
    session?.provider !== "claudeAgent" ||
    typeof input.pendingTurnId !== "string" ||
    input.pendingTurnId.length === 0 ||
    typeof input.pendingProviderInstanceId !== "string" ||
    input.pendingProviderInstanceId.length === 0 ||
    typeof input.pendingSubagentRuntimeId !== "string" ||
    input.pendingSubagentRuntimeId.length === 0 ||
    input.pendingMessageId.length === 0 ||
    session.providerInstanceId !== input.pendingProviderInstanceId ||
    activity.kind !== "task.progress"
  ) {
    return false;
  }

  // New receipt fields are metadata, not display text. Read own data fields
  // only so malformed/accessor-backed records cannot invoke code or gain the
  // legacy sequence fallback. Store projections are ordinary data, but this
  // boundary also fails closed on malformed cached or received records.
  try {
    const ownValue = (value: unknown, key: string): unknown => {
      if (value === null || typeof value !== "object") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const payload = ownValue(activity, "payload");
    const taskId = ownValue(payload, "taskId");
    const usage = ownValue(payload, "usage");
    if (
      payload === null ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      usage === null ||
      typeof usage !== "object" ||
      Array.isArray(usage) ||
      typeof taskId !== "string" ||
      !taskId.startsWith(CLAUDE_STEER_PROCESSING_TASK_PREFIX) ||
      !/^[a-f0-9]{64}$/u.test(taskId.slice(CLAUDE_STEER_PROCESSING_TASK_PREFIX.length)) ||
      ownValue(usage, "provider") !== "claudeAgent" ||
      ownValue(usage, "messageId") !== input.pendingMessageId ||
      ownValue(usage, "providerInstanceId") !== input.pendingProviderInstanceId
    ) {
      return false;
    }
    // Absence preserves the existing exact live-steer contract. Received
    // malformed or inherited kind metadata must not silently earn that legacy
    // fallback, even when the old turn happens to match. No getter is invoked.
    const deliveryDescriptor = Object.getOwnPropertyDescriptor(usage, "deliveryKind");
    if (!deliveryDescriptor && Reflect.has(usage, "deliveryKind")) return false;
    if (
      deliveryDescriptor &&
      (!("value" in deliveryDescriptor) || deliveryDescriptor.value !== "turn-start")
    )
      return false;
    const isConsumedTurnStart = deliveryDescriptor !== undefined;
    const receiptRuntimeId = ownValue(usage, "subagentRuntimeId");
    const nativeWorkRuntimeId = ownValue(payload, "nativeWorkRuntimeId");
    if (isConsumedTurnStart) {
      const actualTurnId = ownValue(activity, "turnId");
      const currentRuntimeId = ownValue(session, "subagentRuntimeId");
      if (
        typeof actualTurnId !== "string" ||
        actualTurnId.length === 0 ||
        typeof currentRuntimeId !== "string" ||
        currentRuntimeId.length === 0 ||
        receiptRuntimeId !== currentRuntimeId ||
        nativeWorkRuntimeId !== currentRuntimeId
      )
        return false;
    } else if (
      session.subagentRuntimeId !== input.pendingSubagentRuntimeId ||
      activity.turnId !== input.pendingTurnId ||
      receiptRuntimeId !== input.pendingSubagentRuntimeId ||
      nativeWorkRuntimeId !== input.pendingSubagentRuntimeId
    ) {
      return false;
    }
    const sequenceDescriptor = Object.getOwnPropertyDescriptor(usage, "intentSequence");
    // Omission is a narrow legacy shape, not permission to ignore a received
    // inherited field. Presence checks do not invoke an inherited getter.
    if (!sequenceDescriptor && Reflect.has(usage, "intentSequence")) return false;
    if (sequenceDescriptor) {
      if (
        !("value" in sequenceDescriptor) ||
        typeof sequenceDescriptor.value !== "number" ||
        !Number.isSafeInteger(sequenceDescriptor.value) ||
        sequenceDescriptor.value < 0
      )
        return false;
    } else if (input.requiresIntentSequence) {
      return false;
    }
    if (isConsumedTurnStart) {
      // The adapter publishes this kind only after the exact primary native
      // first input is consumed. That durable witness identifies the actual
      // new turn/query; a send ACK, current turn or mere admission does not.
      // Unlike the unique-message legacy path, a retarget always requires the
      // explicit ACK-bound attempt, including when the native event arrives
      // first and must remain pending until that acknowledgement catches up.
      return (
        input.pendingIntentSequence !== null &&
        sequenceDescriptor !== undefined &&
        "value" in sequenceDescriptor &&
        sequenceDescriptor.value === input.pendingIntentSequence
      );
    }
    // Feed the explicit native attempt through the existing shared fence.
    // Reused MessageIds cannot settle before their command ACK, nor from a
    // missing, malformed or earlier attempt. Unique legacy input can retain
    // the established sequence-order fallback without inventing consumption.
    return doesSteerActivityMatchPendingAttempt({
      activity: {
        payload: sequenceDescriptor ? { intentSequence: sequenceDescriptor.value } : {},
        ...(activity.sequence !== undefined ? { sequence: activity.sequence } : {}),
      },
      pendingIntentSequence: input.pendingIntentSequence,
      requiresIntentSequence: input.requiresIntentSequence,
    });
  } catch {
    return false;
  }
}

export function doesSteerProcessingActivityMatchPending(input: {
  readonly pendingMessageId: string;
  readonly processingMessageId: string | null;
  readonly legacyTurnMatches: boolean;
}): boolean {
  // New provider activities carry the durable Cafe message id. Once that
  // correlation exists it is authoritative, including when multiple steers
  // target the same active turn. Falling back to the turn-wide marker in that
  // case would allow one steer to clear every sibling pending row.
  if (input.processingMessageId !== null) {
    return input.processingMessageId === input.pendingMessageId;
  }

  // Older persisted activities predate message correlation. Preserve their
  // established turn-based settlement behavior so historical threads remain
  // readable while all new events use the exact message identity above.
  return input.legacyTurnMatches;
}

/**
 * Exact server-correlated processing is identity proof and must not depend on
 * browser/provider wall-clock agreement. Keep the timestamp guard only for
 * legacy rows that lack a MessageId and therefore still need an ordering hint.
 */
export function isSteerProcessingActivityTimely(input: {
  readonly processingMessageId: string | null;
  readonly activityCreatedAt: string;
  readonly dispatchedAt: string;
}): boolean {
  return input.processingMessageId !== null || input.activityCreatedAt >= input.dispatchedAt;
}

/** A small, content-free receipt for a locally admitted steer. A confirmed
 * submission can be weaker than provider consumption. Neither state permits
 * a replay or changes the shelf's independent delivery policy. */
export interface SteerMessageReceipt {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly provider: "codex" | "claudeAgent" | "gemini" | "muse";
  readonly phase:
    | "submitted"
    | "picked-up"
    | "cancelled"
    | "unconfirmed"
    | "declined"
    | "completed";
  readonly turnStartedAt: string | null;
  readonly nextTurn: boolean;
  readonly observedAt: string;
  readonly geminiWitness?: SteerWitness;
}

/** A Gemini prompt can end long after ACP handed it off. Only that exact
 * prompt's terminal result supersedes its submission. Never infer pickup
 * from the grouped turn ending, a sibling's result or arbitrary prose. */
export function settleGeminiMessageReceipt(
  receipt: SteerMessageReceipt,
  activity: OrchestrationThreadActivity,
): SteerMessageReceipt {
  if (
    activity.kind !== GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND ||
    !receipt.geminiWitness ||
    !doesGeminiSteerReceiptMatchPending({ ...receipt.geminiWitness, activity })
  )
    return receipt;
  const payload = readUnknownRecord(activity.payload);
  const phase =
    payload?.outcome === "cancelled" || payload?.outcome === "unconfirmed"
      ? payload.outcome
      : payload?.stopReason === "refusal"
        ? "declined"
        : "completed";
  return {
    threadId: receipt.threadId,
    messageId: receipt.messageId,
    provider: "gemini",
    turnStartedAt: receipt.turnStartedAt,
    nextTurn: false,
    observedAt: activity.createdAt,
    phase,
  };
}

/** Called once as the live shelf retires an attempt. The shelf also closes
 * for stops, failures and legacy turn-wide events. Only the exact native
 * message evidence below merits an affirmative line under a user message. */
export function readSettledSteerReceipt(
  thread: Pick<Thread, "id" | "environmentId" | "session" | "latestTurn" | "activities">,
  pending: {
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly messageId: MessageId;
    readonly turnId: TurnId | null;
    readonly turnStartedAt: string | null;
    readonly providerInstanceId: string | null;
    readonly subagentRuntimeId: string | null;
    readonly intentSequence: number | null;
    readonly requiresIntentSequence: boolean;
    readonly snapshot: { readonly provider: string };
  },
): SteerMessageReceipt | null {
  if (thread.id !== pending.threadId || thread.environmentId !== pending.environmentId) return null;
  const { provider } = pending.snapshot;
  if (
    provider === "codex" &&
    (thread.session?.provider !== "codex" ||
      (pending.providerInstanceId !== null &&
        pending.providerInstanceId !== thread.session.providerInstanceId) ||
      (pending.subagentRuntimeId !== null &&
        pending.subagentRuntimeId !== thread.session.subagentRuntimeId))
  )
    return null;
  let acceptedTokens: Set<string> | undefined;
  const witness: SteerWitness = {
    pendingMessageId: pending.messageId,
    pendingTurnId: pending.turnId,
    pendingProviderInstanceId: pending.providerInstanceId,
    pendingSubagentRuntimeId: pending.subagentRuntimeId,
    pendingIntentSequence: pending.intentSequence,
    requiresIntentSequence: pending.requiresIntentSequence,
  };
  for (let i = thread.activities.length - 1; i >= 0; i--) {
    const activity = thread.activities[i];
    if (
      !activity?.turnId ||
      (activity.kind !== "task.progress" &&
        activity.kind !== GEMINI_STEER_SUBMISSION_ACTIVITY_KIND &&
        activity.kind !== GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND &&
        activity.kind !== MUSE_STEER_RECEIPT_ACTIVITY_KIND &&
        activity.kind !== "provider.turn.steer.recovered" &&
        activity.kind !== "provider.turn.steer.delivered")
    )
      continue;
    const base = {
      threadId: thread.id,
      messageId: pending.messageId,
      observedAt: activity.createdAt,
      turnStartedAt:
        activity.turnId === thread.latestTurn?.turnId
          ? thread.latestTurn.startedAt
          : activity.turnId === pending.turnId
            ? pending.turnStartedAt
            : null,
      nextTurn: false,
    };
    if (provider === "claudeAgent") {
      if (
        !doesClaudeSteerProcessingActivityMatchPending({
          ...witness,
          activity,
          session: thread.session,
        })
      )
        continue;
      return {
        ...base,
        provider,
        phase: "picked-up",
        nextTurn: activity.turnId !== pending.turnId,
      };
    }
    if (provider === "muse") {
      const result = readMuseSteerResult(activity);
      if (!result || !matchesNativeSteerOwner(result.owner, witness)) continue;
      // Native rollover remains on the original Cafe turn. Its start time
      // cannot date the new native turn or establish an uncertain insertion.
      const nextTurn = result.outcome === "submitted" && result.nextTurn;
      return {
        ...base,
        provider,
        phase: result.outcome,
        nextTurn,
        turnStartedAt: nextTurn ? null : base.turnStartedAt,
      };
    }
    if (provider === "gemini") {
      if (!doesGeminiSteerReceiptMatchPending({ ...witness, activity })) continue;
      // A unique request can be submitted before its command ACK. Bind any
      // later settlement to the verified sequence on the submission itself.
      const pendingIntentSequence = readIntentSequence(readUnknownRecord(activity.payload));
      return settleGeminiMessageReceipt(
        {
          ...base,
          provider,
          phase: "submitted",
          geminiWitness: { ...witness, pendingIntentSequence },
        },
        activity,
      );
    }
    if (provider !== "codex" || !doesSteerActivityMatchPendingAttempt({ ...witness, activity }))
      continue;
    const payload = readUnknownRecord(activity.payload);
    const delivered = readDeliveredSteerMessageId({ activityKind: activity.kind, payload });
    const recovered = readRecoveredSteerMessageId({ activityKind: activity.kind, payload });
    if (
      (delivered === pending.messageId && payload?.deliveredTurnId === activity.turnId) ||
      (recovered === pending.messageId && payload?.recoveredTurnId === activity.turnId)
    ) {
      if (pending.requiresIntentSequence && readIntentSequence(payload) !== pending.intentSequence)
        continue;
      return { ...base, provider, phase: "submitted", nextTurn: true };
    }

    // A legacy uncorrelated marker may settle the shelf. It cannot prove
    // which message was processed. Do not accept a description text match.
    // Canonical ingestion restores the message identity under usage and
    // mirrors it on the activity. Conflicting aliases or a mismatched native
    // token cannot substantiate pickup, even for unique first attempts.
    const usage = readUnknownRecord(payload?.usage);
    const token = readNonEmptyString(usage?.clientCorrelationId);
    if (
      activity.kind !== "task.progress" ||
      !token ||
      payload?.taskId !== `codex-turn-steer-processing:${token}` ||
      usage?.messageId !== pending.messageId ||
      (payload.messageId !== undefined && payload.messageId !== pending.messageId)
    )
      continue;
    if (pending.requiresIntentSequence || activity.turnId !== pending.turnId) {
      // A retry reuses its MessageId. A repaired provisional turn can also
      // differ from the target. Bind either case to the exact acceptance
      // and opaque processing token instead of activity order alone.
      if (pending.intentSequence === null) continue;
      // Index once even when a reconnect retained multiple processing rows.
      if (!acceptedTokens) {
        acceptedTokens = new Set();
        for (const accepted of thread.activities) {
          if (accepted.kind !== "provider.turn.steer.accepted" || !accepted.turnId) continue;
          const evidence = readUnknownRecord(accepted.payload);
          if (
            evidence?.provider === "codex" &&
            evidence.messageId === pending.messageId &&
            evidence.acceptedTurnId === accepted.turnId &&
            typeof evidence.clientCorrelationId === "string" &&
            readIntentSequence(evidence) === pending.intentSequence
          ) {
            acceptedTokens.add(JSON.stringify([accepted.turnId, evidence.clientCorrelationId]));
          }
        }
      }
      if (!acceptedTokens.has(JSON.stringify([activity.turnId, token]))) continue;
    }
    return { ...base, provider, phase: "picked-up" };
  }
  return null;
}

export function deriveComposerSendState(options: {
  prompt: string;
  imageCount: number;
  fileCount?: number;
}): {
  trimmedPrompt: string;
  hasSendableContent: boolean;
} {
  const trimmedPrompt = options.prompt.replaceAll(INLINE_CONTEXT_PLACEHOLDER, "").trim();
  return {
    trimmedPrompt,
    hasSendableContent:
      trimmedPrompt.length > 0 || options.imageCount > 0 || (options.fileCount ?? 0) > 0,
  };
}

export function threadHasStarted(thread: Thread | null | undefined): boolean {
  return Boolean(
    thread && (thread.latestTurn !== null || thread.messages.length > 0 || thread.session !== null),
  );
}

export interface LocalDispatchSnapshot {
  startedAt: string;
  latestTurnTurnId: TurnId | null;
  latestTurnRequestedAt: string | null;
  latestTurnStartedAt: string | null;
  latestTurnCompletedAt: string | null;
  sessionOrchestrationStatus: ThreadSession["orchestrationStatus"] | null;
  sessionUpdatedAt: string | null;
}

export function createLocalDispatchSnapshot(
  activeThread: Thread | undefined,
): LocalDispatchSnapshot {
  const latestTurn = activeThread?.latestTurn ?? null;
  const session = activeThread?.session ?? null;
  return {
    startedAt: new Date().toISOString(),
    latestTurnTurnId: latestTurn?.turnId ?? null,
    latestTurnRequestedAt: latestTurn?.requestedAt ?? null,
    latestTurnStartedAt: latestTurn?.startedAt ?? null,
    latestTurnCompletedAt: latestTurn?.completedAt ?? null,
    sessionOrchestrationStatus: session?.orchestrationStatus ?? null,
    sessionUpdatedAt: session?.updatedAt ?? null,
  };
}

function completedTurnAcknowledgesLocalDispatch(
  localDispatch: LocalDispatchSnapshot,
  latestTurn: Thread["latestTurn"] | null,
): boolean {
  if (!latestTurn?.completedAt) {
    return false;
  }

  const dispatchStartedAt = Date.parse(localDispatch.startedAt);
  const turnCompletedAt = Date.parse(latestTurn.completedAt);
  if (!Number.isFinite(dispatchStartedAt) || !Number.isFinite(turnCompletedAt)) {
    return false;
  }

  return turnCompletedAt >= dispatchStartedAt;
}

export function resolveFollowUpQueuePhase(input: {
  phase: SessionPhase;
  latestTurn: Thread["latestTurn"] | null;
  activeTurnId: TurnId | null | undefined;
  sessionUpdatedAt?: string | null | undefined;
}): SessionPhase {
  if (input.phase !== "running") {
    return input.phase;
  }
  if (!input.latestTurn?.completedAt) {
    return input.phase;
  }
  // Claude can report a fresh `running` session snapshot with no active turn id
  // while the next SDK prompt is being queued. If that snapshot is newer than
  // the last completed turn, starting another turn immediately would race the
  // backend's one-active-turn invariant; keep the follow-up in the queue until
  // the provider reports either a real active turn id or a settled session.
  if (
    input.activeTurnId == null &&
    input.sessionUpdatedAt !== undefined &&
    input.sessionUpdatedAt !== null
  ) {
    const sessionUpdatedAtMs = Date.parse(input.sessionUpdatedAt);
    const latestTurnCompletedAtMs = Date.parse(input.latestTurn.completedAt);
    if (
      Number.isFinite(sessionUpdatedAtMs) &&
      Number.isFinite(latestTurnCompletedAtMs) &&
      sessionUpdatedAtMs > latestTurnCompletedAtMs
    ) {
      return input.phase;
    }
  }
  return "ready";
}

export function hasServerAcknowledgedLocalDispatch(input: {
  localDispatch: LocalDispatchSnapshot | null;
  phase: SessionPhase;
  latestTurn: Thread["latestTurn"] | null;
  session: Thread["session"] | null;
  hasPendingApproval: boolean;
  hasPendingUserInput: boolean;
  threadError: string | null | undefined;
}): boolean {
  if (!input.localDispatch) {
    return false;
  }
  if (input.hasPendingApproval || input.hasPendingUserInput || Boolean(input.threadError)) {
    return true;
  }

  if (completedTurnAcknowledgesLocalDispatch(input.localDispatch, input.latestTurn)) {
    return true;
  }

  const latestTurn = input.latestTurn ?? null;
  const session = input.session ?? null;
  const latestTurnChanged =
    input.localDispatch.latestTurnTurnId !== (latestTurn?.turnId ?? null) ||
    input.localDispatch.latestTurnRequestedAt !== (latestTurn?.requestedAt ?? null) ||
    input.localDispatch.latestTurnStartedAt !== (latestTurn?.startedAt ?? null) ||
    input.localDispatch.latestTurnCompletedAt !== (latestTurn?.completedAt ?? null);

  if (input.phase === "running") {
    if (!latestTurnChanged) {
      return false;
    }
    if (latestTurn?.startedAt === null || latestTurn === null) {
      return false;
    }
    if (
      session?.activeTurnId !== undefined &&
      session.activeTurnId !== null &&
      latestTurn?.turnId !== session.activeTurnId
    ) {
      return false;
    }
    return true;
  }

  return (
    latestTurnChanged ||
    input.localDispatch.sessionOrchestrationStatus !== (session?.orchestrationStatus ?? null) ||
    input.localDispatch.sessionUpdatedAt !== (session?.updatedAt ?? null)
  );
}
