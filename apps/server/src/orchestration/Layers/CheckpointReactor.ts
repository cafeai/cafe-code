import {
  CheckpointRef,
  CommandId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  providerSupportsConversationRollback,
  type OrchestrationEvent,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeDrainableWorker } from "@cafecode/shared/DrainableWorker";

import { makeConversationRewindStore } from "../../persistence/Layers/ConversationRewinds.ts";
import { CHECKPOINT_REVERT_SETTLED_PREFIX } from "../../persistence/threadFollowUpQueue.ts";
import {
  isProviderRewindOutcomeUnknown,
  ProviderAdapterRewindOutcomeUnknownError,
} from "../../provider/Errors.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import type { OrchestrationDispatchError } from "../Errors.ts";
import { CheckpointInvariantError } from "../rewindErrors.ts";
import { CheckpointReactor, type CheckpointReactorShape } from "../Services/CheckpointReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";

// Each request owns its own evidence. An unconfirmed mutation must never
// inherit an earlier or later revert's ability to release queued prompts.
interface RevertAttempt {
  readonly request: Extract<OrchestrationEvent, { type: "thread.checkpoint-revert-requested" }>;
  safeFailure: "unchanged" | "compensated" | undefined;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const PROVIDER_TURN_INGESTION_QUIESCENCE_TIMEOUT = "30 seconds";
const isProviderDriverKind = Schema.is(ProviderDriverKind);

export function turnBoundaryCheckpointRef(threadId: ThreadId, turnCount: number): CheckpointRef {
  return CheckpointRef.make(`turn:${threadId}:${turnCount}`);
}

type ReactorInput =
  | {
      readonly source: "runtime";
      readonly event: ProviderRuntimeEvent;
    }
  | {
      readonly source: "domain";
      readonly event: OrchestrationEvent;
    };

function toTurnId(value: string | undefined): TurnId | null {
  return value === undefined ? null : TurnId.make(String(value));
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function checkpointStatusFromRuntime(status: string | undefined): "ready" | "missing" | "error" {
  switch (status) {
    case "failed":
      return "error";
    case "cancelled":
    case "interrupted":
      return "missing";
    case "completed":
    default:
      return "ready";
  }
}

function readCursorTurnCount(resumeCursor: unknown): number | undefined {
  if (!resumeCursor || typeof resumeCursor !== "object" || Array.isArray(resumeCursor)) {
    return undefined;
  }
  const value = (resumeCursor as { readonly turnCount?: unknown }).turnCount;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const serverCommandId = (tag: string): CommandId =>
  CommandId.make(`server:${tag}:${crypto.randomUUID()}`);

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
  const sql = yield* SqlClient.SqlClient;
  const conversationRewinds = makeConversationRewindStore(sql);
  const receiptBus = yield* RuntimeReceiptBus;

  const appendRevertFailureActivity = (
    { request, safeFailure }: RevertAttempt,
    detail: string,
    createdAt: string,
  ) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      // One journal commit both records the outcome and wakes the queue. A
      // server-only activity for this exact request is the receipt. Legacy
      // failures, retained recovery refs and unknown ACKs carry no release.
      commandId: safeFailure
        ? CommandId.make(
            `${CHECKPOINT_REVERT_SETTLED_PREFIX}${request.sequence}:${request.eventId}`,
          )
        : serverCommandId("checkpoint-revert-failure"),
      threadId: request.payload.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: "error",
        kind: "checkpoint.revert.failed",
        summary: "Checkpoint revert failed",
        payload: {
          turnCount: request.payload.turnCount,
          detail,
          ...(safeFailure ? { requestSequence: request.sequence, outcome: safeFailure } : {}),
        },
        turnId: null,
        createdAt,
      },
      createdAt,
    });

  const appendCaptureFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId | null;
    readonly detail: string;
    readonly createdAt: string;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("checkpoint-capture-failure"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: "error",
        kind: "checkpoint.capture.failed",
        summary: "Checkpoint capture failed",
        payload: {
          detail: input.detail,
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });

  const resolveThreadDetail = Effect.fn("resolveThreadDetail")(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveClaudeNativeTurnCount = Effect.fn("resolveClaudeNativeTurnCount")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<number | undefined> {
    const sessions = yield* providerService.listSessions();
    const live = sessions.find((entry) => entry.threadId === threadId);
    const liveTurnCount = readCursorTurnCount(live?.resumeCursor);
    if (liveTurnCount !== undefined) {
      return liveTurnCount;
    }
    const rows = yield* sql<{ readonly turnCount: number | null }>`
      SELECT json_extract(resume_cursor_json, '$.turnCount') AS "turnCount"
      FROM provider_session_runtime
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.catch(() => Effect.succeed([])));
    const persisted = rows[0]?.turnCount;
    return typeof persisted === "number" && Number.isSafeInteger(persisted) && persisted >= 0
      ? persisted
      : undefined;
  });

  const resolveThreadProviderForRevert = Effect.fn("resolveThreadProviderForRevert")(function* (
    threadId: ThreadId,
    fallbackProvider: ProviderDriverKind | undefined,
  ): Effect.fn.Return<ProviderDriverKind | undefined> {
    const sessions = yield* providerService.listSessions();
    const live = sessions.find((entry) => entry.threadId === threadId);
    if (live) {
      return live.provider;
    }
    const rows = yield* sql<{ readonly provider: string | null }>`
      SELECT provider_name AS provider
      FROM provider_session_runtime
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.catch(() => Effect.succeed([])));
    const persisted = rows[0]?.provider;
    if (persisted && isProviderDriverKind(persisted)) {
      return persisted;
    }
    return fallbackProvider;
  });

  const captureTurnBoundaryFromCompletion = Effect.fn("captureTurnBoundaryFromCompletion")(
    function* (event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }>) {
      const turnId = toTurnId(event.turnId);
      if (!turnId) {
        return;
      }

      const thread = yield* resolveThreadDetail(event.threadId);
      if (!thread) {
        return;
      }

      // When a primary turn is active, only that turn may produce completion boundaries.
      if (thread.session?.activeTurnId && !sameId(thread.session.activeTurnId, turnId)) {
        return;
      }

      if (
        thread.checkpoints.some(
          (checkpoint) => checkpoint.turnId === turnId && checkpoint.status !== "missing",
        )
      ) {
        return;
      }

      const context = yield* projectionSnapshotQuery.getThreadCheckpointContext(thread.id, turnId);
      if (Option.isNone(context)) {
        return;
      }

      const existingPlaceholder = thread.checkpoints.find(
        (checkpoint) => checkpoint.turnId === turnId && checkpoint.status === "missing",
      );
      const currentTurnCount = thread.checkpoints.reduce(
        (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
        0,
      );
      const nextTurnCount = existingPlaceholder
        ? existingPlaceholder.checkpointTurnCount
        : currentTurnCount + 1;

      const workspaceFence = context.value.workspaceFence;
      if (
        workspaceFence &&
        (nextTurnCount <= workspaceFence.invalidThroughTurnCount ||
          workspaceFence.retiredTurn === true ||
          workspaceFence.eligibleTurn === false)
      ) {
        return;
      }

      // Zero-turn Claude execution failures do not append to Claude's native
      // turn array. Keep Cafe's checkpointTurnCount aligned with native turnCount.
      if (event.provider === "claudeAgent") {
        const nativeTurnCount = yield* resolveClaudeNativeTurnCount(thread.id);
        if (nativeTurnCount !== undefined && nextTurnCount > nativeTurnCount) {
          return;
        }
      }

      const latestContext = yield* projectionSnapshotQuery.getThreadCheckpointContext(
        thread.id,
        turnId,
      );
      if (
        Option.isNone(latestContext) ||
        latestContext.value.projectId !== context.value.projectId ||
        latestContext.value.workspaceRoot !== context.value.workspaceRoot ||
        latestContext.value.worktreePath !== context.value.worktreePath ||
        latestContext.value.workspaceFence?.associationSequence !==
          workspaceFence?.associationSequence ||
        latestContext.value.workspaceFence?.retiredTurn === true ||
        latestContext.value.workspaceFence?.eligibleTurn === false
      ) {
        return;
      }

      const checkpointRef = turnBoundaryCheckpointRef(thread.id, nextTurnCount);
      const status = checkpointStatusFromRuntime(event.payload.state);
      const assistantMessageId =
        thread.messages
          .toReversed()
          .find((entry) => entry.role === "assistant" && entry.turnId === turnId)?.id ??
        MessageId.make(`assistant:${turnId}`);

      yield* orchestrationEngine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: serverCommandId("checkpoint-turn-diff-complete"),
        threadId: thread.id,
        turnId,
        completedAt: event.createdAt,
        checkpointRef,
        status,
        files: [],
        assistantMessageId,
        checkpointTurnCount: nextTurnCount,
        createdAt: event.createdAt,
      });
      yield* receiptBus.publish({
        type: "checkpoint.diff.finalized",
        threadId: thread.id,
        turnId,
        checkpointTurnCount: nextTurnCount,
        checkpointRef,
        status,
        createdAt: event.createdAt,
      });
      yield* receiptBus.publish({
        type: "turn.processing.quiesced",
        threadId: thread.id,
        turnId,
        checkpointTurnCount: nextTurnCount,
        createdAt: event.createdAt,
      });
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: serverCommandId("checkpoint-captured-activity"),
        threadId: thread.id,
        activity: {
          id: EventId.make(crypto.randomUUID()),
          tone: "info",
          kind: "checkpoint.captured",
          summary: "Checkpoint captured",
          payload: {
            turnCount: nextTurnCount,
            status,
          },
          turnId,
          createdAt: event.createdAt,
        },
        createdAt: event.createdAt,
      });
    },
  );

  const handleRevertRequested = Effect.fn("handleRevertRequested")(function* (
    attempt: RevertAttempt,
  ) {
    const event = attempt.request;
    const now = DateTime.formatIso(yield* DateTime.now);
    const refuse = (detail: string) =>
      appendRevertFailureActivity(attempt, detail, now).pipe(Effect.ignore);

    const thread = yield* resolveThreadDetail(event.payload.threadId);
    if (!thread) {
      return yield* refuse("Thread was not found in read model.");
    }

    if (
      thread.session?.status === "running" ||
      (thread.session?.activeTurnId !== null && thread.session?.activeTurnId !== undefined)
    ) {
      return yield* refuse("Interrupt the current turn before reverting messages.");
    }

    const currentTurnCount = thread.checkpoints.reduce(
      (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
      0,
    );
    if (event.payload.turnCount > currentTurnCount) {
      return yield* refuse(
        `Checkpoint turn count ${event.payload.turnCount} exceeds current turn count ${currentTurnCount}.`,
      );
    }

    const fallbackProvider =
      thread.session?.providerName && isProviderDriverKind(thread.session.providerName)
        ? thread.session.providerName
        : undefined;
    const provider = yield* resolveThreadProviderForRevert(thread.id, fallbackProvider);
    if (!provider) {
      return yield* refuse("No provider session is bound to this thread.");
    }

    if (!providerSupportsConversationRollback(provider)) {
      return yield* refuse("This provider does not support reverting messages.");
    }

    const rolledBackTurns = Math.max(0, currentTurnCount - event.payload.turnCount);
    if (rolledBackTurns === 0) {
      return yield* refuse("There is no conversation history to remove.");
    }

    if (provider === "claudeAgent") {
      const prepareRollback = providerService.prepareConversationRollback;
      const commitRollback = providerService.commitConversationRollback;
      const finishRollback = providerService.finishConversationRollback;
      const firstRemovedCheckpoints = thread.checkpoints.filter(
        (checkpoint) => checkpoint.checkpointTurnCount === event.payload.turnCount + 1,
      );
      const firstRemoved = firstRemovedCheckpoints[0];
      if (firstRemovedCheckpoints.length !== 1 || !firstRemoved) {
        return yield* Effect.fail(
          new CheckpointInvariantError({
            operation: "prepare conversation rewind",
            detail:
              "The first removed turn has no unambiguous checkpoint identity. Provider history was not changed.",
          }),
        );
      }
      if (!prepareRollback || !commitRollback || !finishRollback) {
        return yield* Effect.fail(
          new CheckpointInvariantError({
            operation: "prepare conversation rewind",
            detail:
              "This provider runtime does not support safe prepared conversation rewind. Provider history was not changed.",
          }),
        );
      }

      const operation = { threadId: thread.id, operationId: crypto.randomUUID() };
      let prepared = false;
      let committed = false;

      yield* Effect.gen(function* () {
        yield* prepareRollback({
          ...operation,
          numTurns: rolledBackTurns,
          firstRemovedTurnId: firstRemoved.turnId,
          retainedTurnCount: event.payload.turnCount,
          expectedControlSequence: event.sequence,
        }).pipe(
          Effect.mapError((error) =>
            isProviderRewindOutcomeUnknown(error)
              ? new ProviderAdapterRewindOutcomeUnknownError({})
              : error,
          ),
        );
        prepared = true;
        // Prepared reservations own durable state until explicitly aborted.
        attempt.safeFailure = undefined;

        yield* providerRuntimeIngestion.drain.pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () => Effect.fail(new ProviderAdapterRewindOutcomeUnknownError({})),
          }),
        );

        yield* commitRollback(operation).pipe(
          Effect.mapError((error) =>
            isProviderRewindOutcomeUnknown(error)
              ? new ProviderAdapterRewindOutcomeUnknownError({})
              : error,
          ),
        );
        committed = true;
      }).pipe(
        Effect.tapError((error) =>
          Effect.gen(function* () {
            if (isProviderRewindOutcomeUnknown(error) || !prepared || committed) {
              return;
            }
            yield* finishRollback({ ...operation, outcome: "aborted" });
            attempt.safeFailure = "unchanged";
          }),
        ),
        Effect.mapError((error) =>
          isProviderRewindOutcomeUnknown(error)
            ? new ProviderAdapterRewindOutcomeUnknownError({})
            : error,
        ),
      );

      const completionCommandId = serverCommandId("checkpoint-revert-complete");
      yield* orchestrationEngine.dispatch({
        type: "thread.revert.complete",
        commandId: completionCommandId,
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        createdAt: now,
        expectedControlSequence: event.sequence,
      });
      yield* finishRollback({ ...operation, outcome: "committed", completionCommandId }).pipe(
        Effect.mapError((error) =>
          isProviderRewindOutcomeUnknown(error)
            ? new ProviderAdapterRewindOutcomeUnknownError({})
            : error,
        ),
      );
      return;
    }

    attempt.safeFailure = undefined;
    yield* providerService
      .rollbackConversation({
        threadId: thread.id,
        numTurns: rolledBackTurns,
      })
      .pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (!isProviderRewindOutcomeUnknown(error)) {
              attempt.safeFailure = "unchanged";
            }
          }),
        ),
      );
    yield* orchestrationEngine.dispatch({
      type: "thread.revert.complete",
      commandId: serverCommandId("checkpoint-revert-complete"),
      threadId: event.payload.threadId,
      turnCount: event.payload.turnCount,
      createdAt: now,
    });
  });

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (event: OrchestrationEvent) {
    if (event.type === "thread.checkpoint-revert-requested") {
      const attempt: RevertAttempt = { request: event, safeFailure: "unchanged" };
      yield* handleRevertRequested(attempt).pipe(
        Effect.catch((error) => {
          // An ambiguous preparation may already have reserved the provider,
          // even though Cafe has not begun restoring the workspace.
          if (isProviderRewindOutcomeUnknown(error)) attempt.safeFailure = undefined;
          return Effect.flatMap(nowIso, (createdAt) =>
            appendRevertFailureActivity(attempt, error.message, createdAt),
          );
        }),
      );
    }
  });

  const processRuntimeEvent = Effect.fn("processRuntimeEvent")(function* (
    event: ProviderRuntimeEvent,
  ) {
    const accepted = yield* conversationRewinds.acceptsEvent(event).pipe(
      Effect.catch(() =>
        Effect.logWarning("checkpoint runtime event admission could not verify the rewind fence", {
          threadId: event.threadId,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!accepted) return;

    if (event.type === "turn.completed") {
      const turnId = toTurnId(event.turnId);
      if (turnId) {
        const ingestionReceipt = yield* receiptBus
          .awaitTurnIngestionQuiesced({
            threadId: event.threadId,
            turnId,
            provider: event.provider,
            ...(event.providerInstanceId ? { providerInstanceId: event.providerInstanceId } : {}),
          })
          .pipe(Effect.timeoutOption(PROVIDER_TURN_INGESTION_QUIESCENCE_TIMEOUT));

        if (Option.isNone(ingestionReceipt)) {
          yield* Effect.logWarning(
            "checkpoint reactor skipped terminal checkpoint capture because provider ingestion did not quiesce",
            {
              threadId: event.threadId,
              turnId,
              provider: event.provider,
              providerInstanceId: event.providerInstanceId,
              eventId: event.eventId,
            },
          );
          return;
        }
      }

      yield* captureTurnBoundaryFromCompletion(event).pipe(
        Effect.catch((error) =>
          Effect.flatMap(nowIso, (createdAt) =>
            appendCaptureFailureActivity({
              threadId: event.threadId,
              turnId,
              detail: error.message,
              createdAt,
            }).pipe(Effect.catch(() => Effect.void)),
          ),
        ),
      );
    }
  });

  const processInput = (
    input: ReactorInput,
  ): Effect.Effect<void, OrchestrationDispatchError, never> =>
    input.source === "domain" ? processDomainEvent(input.event) : processRuntimeEvent(input.event);

  const processInputSafely = (input: ReactorInput) =>
    processInput(input).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("checkpoint reactor failed to process input", {
          source: input.source,
          eventType: input.event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker = yield* makeDrainableWorker(processInputSafely);

  const start: CheckpointReactorShape["start"] = Effect.fn("start")(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
        if (event.type !== "thread.checkpoint-revert-requested") {
          return Effect.void;
        }
        return worker.enqueue({ source: "domain", event });
      }),
      { startImmediately: true },
    );

    yield* Effect.forkScoped(
      Stream.runForEach(providerService.streamEvents, (event) => {
        if (event.type !== "turn.completed") {
          return Effect.void;
        }
        return worker.enqueue({ source: "runtime", event });
      }),
      { startImmediately: true },
    );
  });

  return {
    start,
    drain: worker.drain,
  } satisfies CheckpointReactorShape;
});

export const CheckpointReactorLive = Layer.effect(CheckpointReactor, make);
