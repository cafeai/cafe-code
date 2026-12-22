import {
  IsoDateTime,
  NotificationError,
  ThreadId,
  type OrchestrationMarkThreadReadInput,
  type OrchestrationMarkThreadReadResult,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { withWriteTransaction } from "../persistence/sqliteTransaction.ts";

export interface ThreadReadStateChange {
  readonly threadId: ThreadId;
  readonly lastReadAt: IsoDateTime;
}

export interface ThreadReadStateShape {
  readonly markThreadRead: (
    input: OrchestrationMarkThreadReadInput,
  ) => Effect.Effect<OrchestrationMarkThreadReadResult, NotificationError>;
  readonly getThreadLastReadAt: (
    threadId: ThreadId,
  ) => Effect.Effect<IsoDateTime | null, NotificationError>;
  readonly streamChanges: Stream.Stream<ThreadReadStateChange>;
}

export class ThreadReadStateService extends Context.Service<
  ThreadReadStateService,
  ThreadReadStateShape
>()("cafecode/notifications/ThreadReadStateService") {}

function parseIsoMs(iso: string): number | null {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function maxReadAtIso(left: string | null, right: string): IsoDateTime {
  if (left === null) return IsoDateTime.make(right);
  const leftMs = parseIsoMs(left);
  const rightMs = parseIsoMs(right);
  if (leftMs !== null && rightMs !== null) {
    return IsoDateTime.make(rightMs >= leftMs ? right : left);
  }
  return IsoDateTime.make(right >= left ? right : left);
}

export const makeThreadReadStateService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.unbounded<ThreadReadStateChange>();

  const getThreadLastReadAt: ThreadReadStateShape["getThreadLastReadAt"] = (threadId) =>
    sql<{ readonly lastReadAt: string }>`
      SELECT last_read_at AS "lastReadAt"
      FROM projection_thread_read_state
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => {
        const value = rows[0]?.lastReadAt;
        return value !== undefined ? IsoDateTime.make(value) : null;
      }),
      Effect.mapError(
        (cause) =>
          new NotificationError({
            message: "Failed to read thread read state.",
            cause,
          }),
      ),
    );

  const markThreadRead: ThreadReadStateShape["markThreadRead"] = Effect.fn(
    "notifications.markThreadRead",
  )(function* (input) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = IsoDateTime.make(DateTime.formatIso(now));
    const requestedMs = parseIsoMs(input.readAt);
    // Clamp future client timestamps to server wall clock so a skewed client
    // clock can never permanently hide future unread turns on that thread.
    const clampedIso = requestedMs !== null && requestedMs <= nowMs ? input.readAt : nowIso;

    const result = yield* withWriteTransaction(
      sql,
      Effect.gen(function* () {
        const existsRows = yield* sql<{ readonly present: number }>`
            SELECT 1 AS "present"
            FROM projection_threads
            WHERE thread_id = ${input.threadId}
              AND NOT EXISTS (
                SELECT 1 FROM hard_deleted_threads WHERE thread_id = ${input.threadId}
              )
            LIMIT 1
          `;
        if (existsRows.length === 0) {
          return {
            found: false as const,
            lastReadAt: clampedIso,
            changed: false,
          };
        }

        const existingRows = yield* sql<{ readonly lastReadAt: string }>`
            SELECT last_read_at AS "lastReadAt"
            FROM projection_thread_read_state
            WHERE thread_id = ${input.threadId}
            LIMIT 1
          `;
        const previous = existingRows[0]?.lastReadAt ?? null;
        const nextLastReadAt = maxReadAtIso(previous, clampedIso);
        const changed = previous === null || nextLastReadAt !== previous;

        if (changed) {
          yield* sql`
              INSERT INTO projection_thread_read_state (thread_id, last_read_at, updated_at)
              VALUES (${input.threadId}, ${nextLastReadAt}, ${nowIso})
              ON CONFLICT (thread_id) DO UPDATE SET
                last_read_at = excluded.last_read_at,
                updated_at = excluded.updated_at
            `;
        }

        return {
          found: true as const,
          lastReadAt: nextLastReadAt,
          changed,
        };
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new NotificationError({
            message: "Failed to persist thread read state.",
            cause,
          }),
      ),
    );

    if (!result.found) {
      return yield* new NotificationError({
        message: "Thread does not exist.",
      });
    }

    // Publish even if monotonic clamp kept the same timestamp when callers
    // re-confirm reading an already-read thread (still safe and idempotent for
    // notification dismissal).
    yield* PubSub.publish(changes, {
      threadId: input.threadId,
      lastReadAt: result.lastReadAt,
    });

    return {
      threadId: input.threadId,
      lastReadAt: result.lastReadAt,
    } satisfies OrchestrationMarkThreadReadResult;
  });

  return ThreadReadStateService.of({
    markThreadRead,
    getThreadLastReadAt,
    streamChanges: Stream.fromPubSub(changes),
  });
});

export const ThreadReadStateLive = Layer.effect(ThreadReadStateService, makeThreadReadStateService);
