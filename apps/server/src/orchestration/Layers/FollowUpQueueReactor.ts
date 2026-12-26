import { resolveAstreaQueue } from "../../provider/astreaEvents.ts";
import {
  behaviorDenialId,
  CommandId,
  type FollowUpQueueBlockedCode,
  type FollowUpQueueItemId,
  type OrchestrationEvent,
  type OrchestrationQueuedFollowUp,
  type ThreadId,
} from "@cafecode/contracts";
import {
  findCafeSecretReferenceRanges,
  hasCafeSecretReference,
  serverProviderSupportsCafeSecrets,
  supportsCafeSecrets,
} from "@cafecode/shared/cafeSecrets";
import { makeDrainableWorker } from "@cafecode/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { fileAttachmentStoragePaths } from "../../fileAttachmentStore.ts";
import { isAstreaHandle, readAstreaAttachment } from "../../provider/astreaMedia.ts";
import {
  isThreadBusyForFollowUpDispatch,
  readThreadFollowUpState,
} from "../../persistence/threadFollowUpQueue.ts";
import { ProviderInstanceRegistry } from "../../provider/Services/ProviderInstanceRegistry.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { hasActiveSubagentSessionWork } from "../../provider/subagentConcurrencyPolicy.ts";
import { getThreadSecretsStore } from "../../secrets/store.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
} from "../Errors.ts";
import {
  FollowUpQueueReactor,
  type FollowUpQueueReactorShape,
} from "../Services/FollowUpQueueReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";

const isCommandInvariantError = Schema.is(OrchestrationCommandInvariantError);
const isCommandPreviouslyRejectedError = Schema.is(OrchestrationCommandPreviouslyRejectedError);

function safeFileAttachmentStoragePaths(
  attachmentsDir: string,
  attachmentId: string,
): { readonly data: string; readonly metadata: string } | null {
  try {
    return fileAttachmentStoragePaths(attachmentsDir, attachmentId);
  } catch {
    return null;
  }
}

const FOLLOW_UP_EDIT_HOLD_TTL_MS = 60_000;
const FOLLOW_UP_EDIT_HOLD_REAP_INTERVAL = Duration.seconds(15);

interface FollowUpEditHoldLease {
  readonly itemId: FollowUpQueueItemId;
  readonly expiresAtMs: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const providerService = yield* ProviderService;
  const providerInstanceRegistry = yield* ProviderInstanceRegistry;
  const serverConfig = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;

  // In-memory edit hold leases keyed by connectionId -> (threadId -> lease).
  // Releasing, expiring, or disconnecting a hold wakes the thread's worker.
  const editHoldsByConnection = new Map<string, Map<ThreadId, FollowUpEditHoldLease>>();
  const queuedThreadIds = new Set<ThreadId>();

  const pruneExpiredEditHolds = (nowMs: number): ReadonlyArray<ThreadId> => {
    const woken = new Set<ThreadId>();
    for (const [connectionId, threadHolds] of editHoldsByConnection) {
      for (const [threadId, lease] of threadHolds) {
        if (lease.expiresAtMs <= nowMs) {
          threadHolds.delete(threadId);
          woken.add(threadId);
        }
      }
      if (threadHolds.size === 0) {
        editHoldsByConnection.delete(connectionId);
      }
    }
    return [...woken];
  };

  // Pure read-only check: expired leases are deleted only by the reaper (which
  // enqueues every woken thread) so querying one thread never consumes another
  // thread's pending expiry wake.
  const hasActiveEditHold = (
    threadId: ThreadId,
    itemId: FollowUpQueueItemId,
    nowMs: number,
  ): boolean => {
    for (const threadHolds of editHoldsByConnection.values()) {
      const lease = threadHolds.get(threadId);
      if (lease && lease.itemId === itemId && lease.expiresAtMs > nowMs) {
        return true;
      }
    }
    return false;
  };

  const hasForeignEditHold: NonNullable<FollowUpQueueReactorShape["hasForeignEditHold"]> = (
    connectionId,
    threadId,
    itemId,
  ) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      for (const [holderConnectionId, threadHolds] of editHoldsByConnection) {
        if (holderConnectionId === connectionId) continue;
        const lease = threadHolds.get(threadId);
        if (lease && lease.itemId === itemId && lease.expiresAtMs > nowMs) {
          return true;
        }
      }
      return false;
    });

  const hasActiveEditHoldForItem: NonNullable<FollowUpQueueReactorShape["hasActiveEditHold"]> = (
    threadId,
    itemId,
  ) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      return hasActiveEditHold(threadId, itemId, nowMs);
    });

  const blockHeadItem = Effect.fn("FollowUpQueueReactor.blockHeadItem")(function* (input: {
    readonly threadId: ThreadId;
    readonly item: OrchestrationQueuedFollowUp;
    readonly blockedCode: FollowUpQueueBlockedCode;
    readonly blockedReason: string;
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const commandId = CommandId.make(
      `server:follow-up-block:${input.threadId}:${input.item.id}:r${input.item.revision}:${input.blockedCode}:${crypto.randomUUID()}`,
    );
    yield* orchestrationEngine
      .dispatch({
        type: "thread.follow-up.block",
        commandId,
        threadId: input.threadId,
        itemId: input.item.id,
        expectedRevision: input.item.revision,
        blockedCode: input.blockedCode,
        blockedReason: input.blockedReason,
        updatedAt: now,
      })
      .pipe(
        Effect.catchIf(
          (error) => isCommandInvariantError(error) || isCommandPreviouslyRejectedError(error),
          () => Effect.void,
        ),
      );
  });

  const validateHeadForDispatch = Effect.fn("FollowUpQueueReactor.validateHeadForDispatch")(
    function* (threadId: ThreadId, head: OrchestrationQueuedFollowUp) {
      const instance = yield* providerInstanceRegistry.getInstance(head.modelSelection.instanceId);
      if (!instance || !instance.enabled) {
        yield* blockHeadItem({
          threadId,
          item: head,
          blockedCode: "provider-unavailable",
          blockedReason: "The selected provider is unavailable or disabled.",
        });
        return false;
      }

      if (hasCafeSecretReference(head.promptText)) {
        let providerSupported = supportsCafeSecrets(instance.driverKind);
        if (providerSupported && instance.driverKind === "gemini") {
          providerSupported = instance.snapshot
            ? serverProviderSupportsCafeSecrets(
                yield* instance.snapshot.getCurrentSnapshot ?? instance.snapshot.getSnapshot,
              )
            : false;
        }
        if (!providerSupported) {
          yield* blockHeadItem({
            threadId,
            item: head,
            blockedCode: "secrets-unavailable",
            blockedReason: "The selected provider does not support Cafe Secrets.",
          });
          return false;
        }
        const secretValues = yield* Effect.tryPromise(() =>
          getThreadSecretsStore(serverConfig.secretsDir).snapshot(threadId),
        ).pipe(
          Effect.map((values) => ({ ok: true as const, values })),
          Effect.catch(() => Effect.succeed({ ok: false as const })),
        );
        if (!secretValues.ok) {
          yield* blockHeadItem({
            threadId,
            item: head,
            blockedCode: "secrets-unavailable",
            blockedReason: "Cafe Secrets storage is unavailable for this chat.",
          });
          return false;
        }
        const references = findCafeSecretReferenceRanges(head.promptText);
        if (references.some((reference) => !secretValues.values.has(reference.id))) {
          yield* blockHeadItem({
            threadId,
            item: head,
            blockedCode: "secrets-unavailable",
            blockedReason:
              "One or more Cafe Secrets referenced by this follow-up are no longer available.",
          });
          return false;
        }
      }

      for (const attachment of head.attachments) {
        if (instance.driverKind === "axiom" || isAstreaHandle(attachment.id)) {
          if (
            instance.driverKind === "axiom" &&
            isAstreaHandle(attachment.id) &&
            (yield* Effect.isSuccess(
              readAstreaAttachment(sql, attachment.id, threadId, attachment),
            ))
          )
            continue;
          yield* blockHeadItem({
            threadId,
            item: head,
            blockedCode: "attachments-unavailable",
            blockedReason: "One or more encrypted attachments for this follow-up are unavailable.",
          });
          return false;
        }
        const commitmentRows = yield* sql<{ readonly attachmentId: string }>`
          SELECT attachment_id AS "attachmentId"
          FROM attachment_content_commitments
          WHERE attachment_id = ${attachment.id} AND thread_id = ${threadId}
          LIMIT 1
        `.pipe(Effect.catch(() => Effect.succeed([] as Array<{ readonly attachmentId: string }>)));
        if (commitmentRows.length === 0) {
          yield* blockHeadItem({
            threadId,
            item: head,
            blockedCode: "attachments-unavailable",
            blockedReason: "One or more attachments for this follow-up are no longer available.",
          });
          return false;
        }

        if (attachment.type === "file") {
          const storagePaths = safeFileAttachmentStoragePaths(
            serverConfig.attachmentsDir,
            attachment.id,
          );
          const dataStat = storagePaths
            ? yield* fileSystem
                .stat(storagePaths.data)
                .pipe(Effect.catch(() => Effect.succeed(null)))
            : null;
          const metaStat = storagePaths
            ? yield* fileSystem
                .stat(storagePaths.metadata)
                .pipe(Effect.catch(() => Effect.succeed(null)))
            : null;
          if (!dataStat || dataStat.type !== "File" || !metaStat || metaStat.type !== "File") {
            yield* blockHeadItem({
              threadId,
              item: head,
              blockedCode: "attachments-unavailable",
              blockedReason: "One or more attachments for this follow-up are no longer available.",
            });
            return false;
          }
        } else {
          const imagePath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment,
          });
          const imageStat = imagePath
            ? yield* fileSystem.stat(imagePath).pipe(Effect.catch(() => Effect.succeed(null)))
            : null;
          if (!imageStat || imageStat.type !== "File") {
            yield* blockHeadItem({
              threadId,
              item: head,
              blockedCode: "attachments-unavailable",
              blockedReason: "One or more attachments for this follow-up are no longer available.",
            });
            return false;
          }
        }
      }

      return true;
    },
  );

  const evaluateThread = Effect.fn("FollowUpQueueReactor.evaluateThread")(function* (
    threadId: ThreadId,
  ) {
    const activeThreads = yield* sql<{ readonly threadId: string }>`
      SELECT t.thread_id AS "threadId"
      FROM projection_threads t
      WHERE t.thread_id = ${threadId}
        AND t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM hard_deleted_threads h WHERE h.thread_id = t.thread_id)
      LIMIT 1
    `;
    if (activeThreads.length === 0) {
      return;
    }

    const state = yield* readThreadFollowUpState(sql, threadId);
    if (state.paused || state.items.length === 0) {
      return;
    }

    const head = (yield* resolveAstreaQueue(sql, threadId, state.items).pipe(
      Effect.orElseSucceed(() => []),
    ))[0];
    if (!head || head.blockedCode !== null) {
      return;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    if (hasActiveEditHold(threadId, head.id, nowMs)) {
      return;
    }

    const sessions = yield* providerService.listSessions();
    const liveSession = sessions.find((session) => session.threadId === threadId);
    if (liveSession && hasActiveSubagentSessionWork(liveSession)) {
      return;
    }

    if (yield* isThreadBusyForFollowUpDispatch(sql, threadId)) {
      return;
    }

    const valid = yield* validateHeadForDispatch(threadId, head);
    if (!valid) {
      return;
    }

    const controlRows = yield* sql<{ readonly sequence: number }>`
      SELECT sequence
      FROM orchestration_runtime_recovery_controls
        INDEXED BY idx_runtime_recovery_controls_thread_sequence
      WHERE thread_id = ${threadId}
      ORDER BY sequence DESC
      LIMIT 1
    `;
    const expectedControlSequence = controlRows[0]?.sequence ?? 0;
    const now = DateTime.formatIso(yield* DateTime.now);
    const commandId = CommandId.make(
      `server:follow-up-dispatch:${threadId}:${head.id}:r${head.revision}:c${expectedControlSequence}:${crypto.randomUUID()}`,
    );

    yield* orchestrationEngine
      .dispatch({
        type: "thread.follow-up.dispatch",
        commandId,
        threadId,
        itemId: head.id,
        expectedRevision: head.revision,
        expectedControlSequence,
        createdAt: now,
      })
      .pipe(
        Effect.catchIf(
          (error) => isCommandInvariantError(error) || isCommandPreviouslyRejectedError(error),
          (error) => {
            // A policy refusal is final for this dispatch. Persist a block on
            // this exact revision so unrelated activity cannot repeatedly
            // submit it, and a concurrent edit can still trigger a fresh try.
            if (behaviorDenialId(error.detail) !== null) {
              return blockHeadItem({
                threadId,
                item: head,
                blockedCode: "policy-denied",
                blockedReason: error.detail,
              });
            }
            return Effect.logDebug("follow-up queue dispatch deferred", {
              threadId,
              itemId: head.id,
              reason: error.message,
            });
          },
        ),
      );
  });

  const evaluateThreadSafely = (threadId: ThreadId) =>
    Effect.sync(() => {
      queuedThreadIds.delete(threadId);
    }).pipe(
      Effect.andThen(evaluateThread(threadId)),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("follow-up queue reactor failed to evaluate thread", {
          threadId,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker = yield* makeDrainableWorker(evaluateThreadSafely);

  const enqueueThread = (threadId: ThreadId): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (queuedThreadIds.has(threadId)) {
        return Effect.void;
      }
      queuedThreadIds.add(threadId);
      return worker.enqueue(threadId);
    });

  const setEditHold: FollowUpQueueReactorShape["setEditHold"] = (connectionId, threadId, itemId) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      let threadHolds = editHoldsByConnection.get(connectionId);
      const previousItemId = threadHolds?.get(threadId)?.itemId ?? null;

      if (itemId === null) {
        if (threadHolds) {
          threadHolds.delete(threadId);
          if (threadHolds.size === 0) {
            editHoldsByConnection.delete(connectionId);
          }
        }
      } else {
        if (!threadHolds) {
          threadHolds = new Map();
          editHoldsByConnection.set(connectionId, threadHolds);
        }
        threadHolds.set(threadId, {
          itemId,
          expiresAtMs: nowMs + FOLLOW_UP_EDIT_HOLD_TTL_MS,
        });
      }

      if (previousItemId !== null && previousItemId !== itemId) {
        yield* enqueueThread(threadId);
      }
    });

  const releaseConnectionEditHolds: FollowUpQueueReactorShape["releaseConnectionEditHolds"] = (
    connectionId,
  ) =>
    Effect.gen(function* () {
      const threadHolds = editHoldsByConnection.get(connectionId);
      if (!threadHolds) {
        return;
      }
      editHoldsByConnection.delete(connectionId);
      for (const threadId of threadHolds.keys()) {
        yield* enqueueThread(threadId);
      }
    });

  const clearThreadEditHolds: FollowUpQueueReactorShape["clearThreadEditHolds"] = (threadId) =>
    Effect.sync(() => {
      for (const [connectionId, threadHolds] of editHoldsByConnection) {
        threadHolds.delete(threadId);
        if (threadHolds.size === 0) {
          editHoldsByConnection.delete(connectionId);
        }
      }
    });

  const shouldWakeForDomainEvent = (event: OrchestrationEvent): ThreadId | null => {
    switch (event.type) {
      case "thread.deleted":
        return null;
      case "thread.follow-up-enqueued":
        return event.payload.pauseQueue === true ? null : event.payload.threadId;
      case "thread.follow-up-updated":
      case "thread.follow-up-resumed":
      case "thread.follow-up-removed":
      case "thread.follow-up-dispatched":
      case "thread.turn-diff-completed":
      case "thread.reverted":
      case "thread.unarchived":
      case "thread.goal-synced":
      case "thread.activity-appended":
        return event.payload.threadId;
      case "thread.session-set":
        if (
          event.payload.session.status !== "running" &&
          event.payload.session.status !== "starting"
        ) {
          return event.payload.threadId;
        }
        return null;
      default:
        return null;
    }
  };

  const shouldWakeForProviderEvent = (eventType: string): boolean =>
    eventType === "turn.completed" ||
    eventType === "turn.aborted" ||
    eventType === "session.state.changed" ||
    eventType === "session.exited" ||
    eventType === "thread.state.changed" ||
    eventType === "task.completed" ||
    eventType === "request.resolved" ||
    eventType === "user-input.resolved" ||
    eventType === "runtime.error";

  const start: FollowUpQueueReactorShape["start"] = Effect.fn("start")(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
        if (event.type === "thread.deleted") {
          return clearThreadEditHolds(event.payload.threadId);
        }
        const threadId = shouldWakeForDomainEvent(event);
        return threadId !== null ? enqueueThread(threadId) : Effect.void;
      }),
      { startImmediately: true },
    );

    yield* Effect.forkScoped(
      Stream.runForEach(providerService.streamEvents, (event) => {
        if (!shouldWakeForProviderEvent(event.type)) {
          return Effect.void;
        }
        return enqueueThread(event.threadId);
      }),
      { startImmediately: true },
    );

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(FOLLOW_UP_EDIT_HOLD_REAP_INTERVAL).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const nowMs = yield* Clock.currentTimeMillis;
              const expiredThreads = pruneExpiredEditHolds(nowMs);
              for (const threadId of expiredThreads) {
                yield* enqueueThread(threadId);
              }
            }),
          ),
        ),
      ),
      { startImmediately: true },
    );

    const pendingThreads = yield* sql<{ readonly threadId: ThreadId }>`
      SELECT DISTINCT f.thread_id AS "threadId"
      FROM projection_thread_follow_ups f
      JOIN projection_threads t ON t.thread_id = f.thread_id
      LEFT JOIN projection_thread_follow_up_state s ON s.thread_id = f.thread_id
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM hard_deleted_threads h WHERE h.thread_id = t.thread_id)
        AND COALESCE(s.paused, 0) = 0
        AND f.blocked_code IS NULL
    `.pipe(Effect.catch(() => Effect.succeed([] as Array<{ readonly threadId: ThreadId }>)));

    for (const row of pendingThreads) {
      yield* enqueueThread(row.threadId);
    }
  });

  return {
    start,
    drain: worker.drain,
    requestEvaluation: enqueueThread,
    setEditHold,
    releaseConnectionEditHolds,
    clearThreadEditHolds,
    hasForeignEditHold,
    hasActiveEditHold: hasActiveEditHoldForItem,
  } satisfies FollowUpQueueReactorShape;
});

export const FollowUpQueueReactorLive = Layer.effect(FollowUpQueueReactor, make);
