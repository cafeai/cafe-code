import { CheckpointRef, EventId, MessageId, ThreadId, TurnId } from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "./Sqlite.ts";
import { ProjectionCheckpointRepositoryLive } from "./ProjectionCheckpoints.ts";
import { ProjectionThreadActivityRepositoryLive } from "./ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepositoryLive } from "./ProjectionThreadMessages.ts";
import { ProjectionCheckpointRepository } from "../Services/ProjectionCheckpoints.ts";
import { ProjectionThreadActivityRepository } from "../Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepository } from "../Services/ProjectionThreadMessages.ts";

const projectionRepositoriesLayer = it.layer(
  Layer.mergeAll(
    ProjectionCheckpointRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
    ProjectionThreadActivityRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
    ProjectionThreadMessageRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
    SqlitePersistenceMemory,
  ),
);

projectionRepositoriesLayer("Projection repositories", (it) => {
  it.effect("counts pending user-input callbacks without loading activity rows", () =>
    Effect.gen(function* () {
      const activities = yield* ProjectionThreadActivityRepository;
      const threadId = ThreadId.make("thread-user-input-count");
      const now = "2026-03-24T00:00:00.000Z";

      yield* activities.upsert({
        activityId: EventId.make("activity-user-input-requested-open"),
        threadId,
        turnId: null,
        tone: "info",
        kind: "user-input.requested",
        summary: "Input requested",
        payload: { requestId: "request-open" },
        createdAt: now,
      });
      yield* activities.upsert({
        activityId: EventId.make("activity-user-input-requested-resolved"),
        threadId,
        turnId: null,
        tone: "info",
        kind: "user-input.requested",
        summary: "Input requested",
        payload: { requestId: "request-resolved" },
        createdAt: "2026-03-24T00:00:01.000Z",
      });
      yield* activities.upsert({
        activityId: EventId.make("activity-user-input-resolved"),
        threadId,
        turnId: null,
        tone: "info",
        kind: "user-input.resolved",
        summary: "Input resolved",
        payload: { requestId: "request-resolved" },
        createdAt: "2026-03-24T00:00:02.000Z",
      });
      yield* activities.upsert({
        activityId: EventId.make("activity-user-input-requested-stale"),
        threadId,
        turnId: null,
        tone: "info",
        kind: "user-input.requested",
        summary: "Input requested",
        payload: { requestId: "request-stale" },
        createdAt: "2026-03-24T00:00:03.000Z",
      });
      yield* activities.upsert({
        activityId: EventId.make("activity-user-input-stale-failure"),
        threadId,
        turnId: null,
        tone: "error",
        kind: "provider.user-input.respond.failed",
        summary: "Input response failed",
        payload: {
          requestId: "request-stale",
          detail: "stale pending user-input request",
        },
        createdAt: "2026-03-24T00:00:04.000Z",
      });

      // Persist malformed identities through the same public boundary. They
      // cannot name a callback and must not add invisible pending attention.
      for (const [index, requestId] of [0, "", null, { id: "not-an-opaque-string" }].entries()) {
        yield* activities.upsert({
          activityId: EventId.make(`activity-user-input-malformed-${index}`),
          threadId,
          turnId: null,
          tone: "info",
          kind: "user-input.requested",
          summary: "Malformed input request",
          payload: { requestId },
          createdAt: "2026-03-24T00:00:05.000Z",
        });
      }

      const count = yield* activities.countPendingUserInputByThreadId({ threadId });

      assert.strictEqual(count, 1);
    }),
  );

  it.effect(
    "orders pending questions by their canonical lifecycle rather than wall clocks or opaque ids",
    () =>
      Effect.gen(function* () {
        const activities = yield* ProjectionThreadActivityRepository;
        const cases: ReadonlyArray<{
          name: string;
          requestSequence?: number;
          terminalSequence?: number;
          requestTime: string;
          terminalTime: string;
          terminalKind: "user-input.resolved" | "provider.user-input.respond.failed";
          detail?: unknown;
          expected: number;
        }> = [
          {
            name: "resolution-at-same-clock",
            requestSequence: 10,
            terminalSequence: 11,
            requestTime: "2026-03-24T00:00:01.000Z",
            terminalTime: "2026-03-24T00:00:01.000Z",
            terminalKind: "user-input.resolved",
            expected: 0,
          },
          {
            name: "resolution-with-earlier-clock",
            requestSequence: 20,
            terminalSequence: 21,
            requestTime: "2026-03-24T00:00:03.000Z",
            terminalTime: "2026-03-24T00:00:02.000Z",
            terminalKind: "user-input.resolved",
            expected: 0,
          },
          {
            name: "old-resolution-with-later-clock",
            requestSequence: 31,
            terminalSequence: 30,
            requestTime: "2026-03-24T00:00:09.000Z",
            terminalTime: "2026-03-24T00:00:10.000Z",
            terminalKind: "user-input.resolved",
            expected: 1,
          },
          {
            name: "legacy-request-before-known-resolution",
            terminalSequence: 1,
            requestTime: "2026-03-24T00:00:30.000Z",
            terminalTime: "2026-03-24T00:00:20.000Z",
            terminalKind: "user-input.resolved",
            expected: 0,
          },
          {
            name: "legacy-resolution-before-known-request",
            requestSequence: 50,
            requestTime: "2026-03-24T00:00:10.000Z",
            terminalTime: "2026-03-24T00:00:20.000Z",
            terminalKind: "user-input.resolved",
            expected: 1,
          },
          {
            name: "legacy-resolution-at-same-clock",
            requestTime: "2026-03-24T00:00:40.000Z",
            terminalTime: "2026-03-24T00:00:40.000Z",
            terminalKind: "user-input.resolved",
            expected: 0,
          },
          ...["stale pending user-input request", "unknown pending user-input request"].map(
            (detail) => ({
              name: detail.startsWith("stale") ? "stale-failure" : "unknown-failure",
              requestSequence: 60,
              terminalSequence: 61,
              requestTime: "2026-03-24T00:00:50.000Z",
              terminalTime: "2026-03-24T00:00:49.000Z",
              terminalKind: "provider.user-input.respond.failed" as const,
              detail,
              expected: 0,
            }),
          ),
          {
            name: "old-stale-failure-cannot-retire-newer-question",
            requestSequence: 63,
            terminalSequence: 62,
            requestTime: "2026-03-24T00:00:51.000Z",
            terminalTime: "2026-03-24T00:00:52.000Z",
            terminalKind: "provider.user-input.respond.failed",
            detail: "stale pending user-input request",
            expected: 1,
          },
          {
            name: "malformed-stale-detail-keeps-question",
            requestSequence: 65,
            terminalSequence: 66,
            requestTime: "2026-03-24T00:00:55.000Z",
            terminalTime: "2026-03-24T00:00:56.000Z",
            terminalKind: "provider.user-input.respond.failed",
            detail: { message: "unknown pending user-input request" },
            expected: 1,
          },
          {
            name: "ordinary-response-failure-keeps-question",
            requestSequence: 70,
            terminalSequence: 71,
            requestTime: "2026-03-24T00:01:00.000Z",
            terminalTime: "2026-03-24T00:01:01.000Z",
            terminalKind: "provider.user-input.respond.failed",
            detail: "Temporary provider transport failure",
            expected: 1,
          },
        ];

        for (const scenario of cases) {
          const threadId = ThreadId.make(`thread-question-order-${scenario.name}`);
          const requestId = `request-${scenario.name}`;
          // The later resolution deliberately has the lexically smaller id.
          // Persist through the public repository so this exercises SQL ordering
          // and aggregate accounting, rather than a test-only copy of the fold.
          yield* activities.upsert({
            activityId: EventId.make(`z-question-${scenario.name}`),
            threadId,
            turnId: null,
            tone: "info",
            kind: "user-input.requested",
            summary: "Input requested",
            payload: { requestId },
            ...(scenario.requestSequence !== undefined
              ? { sequence: scenario.requestSequence }
              : {}),
            createdAt: scenario.requestTime,
          });
          yield* activities.upsert({
            activityId: EventId.make(`a-terminal-${scenario.name}`),
            threadId,
            turnId: null,
            tone: "info",
            kind: scenario.terminalKind,
            summary: "Input response",
            payload: {
              requestId,
              ...(scenario.detail !== undefined ? { detail: scenario.detail } : {}),
            },
            ...(scenario.terminalSequence !== undefined
              ? { sequence: scenario.terminalSequence }
              : {}),
            createdAt: scenario.terminalTime,
          });

          const count = yield* activities.countPendingUserInputByThreadId({ threadId });
          assert.strictEqual(count, scenario.expected, scenario.name);
        }
      }),
  );

  it.effect("creates an orphan missing provider diff as non-terminal checkpoint metadata", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionCheckpointRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-orphan-provider-diff");
      const turnId = TurnId.make("turn-orphan-provider-diff");

      yield* repository.upsert({
        threadId,
        turnId,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("provider-diff:event-orphan"),
        status: "missing",
        files: [],
        assistantMessageId: null,
        completedAt: "2026-07-14T00:00:01.000Z",
      });

      const rows = yield* sql<{
        readonly state: string;
        readonly completedAt: string | null;
        readonly checkpointCompletedAt: string | null;
      }>`
        SELECT
          state,
          completed_at AS "completedAt",
          checkpoint_completed_at AS "checkpointCompletedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
      `;
      assert.deepEqual(rows, [
        {
          state: "running",
          completedAt: null,
          checkpointCompletedAt: "2026-07-14T00:00:01.000Z",
        },
      ]);
    }),
  );

  it.effect("does not terminalize an existing running turn for a missing provider diff", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionCheckpointRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-running-provider-diff");
      const turnId = TurnId.make("turn-running-provider-diff");

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES (
          ${threadId},
          ${turnId},
          NULL,
          NULL,
          NULL,
          'assistant-live',
          'running',
          '2026-07-14T00:00:00.000Z',
          '2026-07-14T00:00:00.000Z',
          NULL,
          NULL,
          NULL,
          NULL,
          '[]'
        )
      `;

      yield* repository.upsert({
        threadId,
        turnId,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("provider-diff:event-running"),
        status: "missing",
        files: [],
        assistantMessageId: null,
        completedAt: "2026-07-14T00:00:01.000Z",
      });

      const rows = yield* sql<{
        readonly state: string;
        readonly completedAt: string | null;
        readonly assistantMessageId: string | null;
        readonly checkpointStatus: string | null;
      }>`
        SELECT
          state,
          completed_at AS "completedAt",
          assistant_message_id AS "assistantMessageId",
          checkpoint_status AS "checkpointStatus"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
      `;
      assert.deepEqual(rows, [
        {
          state: "running",
          completedAt: null,
          assistantMessageId: "assistant-live",
          checkpointStatus: "missing",
        },
      ]);
    }),
  );

  it.effect("ignores incomplete checkpoint projection rows", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionCheckpointRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-incomplete-checkpoint");

      yield* repository.upsert({
        threadId,
        turnId: TurnId.make("turn-complete"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("checkpoint-complete"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: "2026-03-18T00:00:01.000Z",
      });

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES (
          ${threadId},
          'turn-incomplete',
          NULL,
          NULL,
          NULL,
          NULL,
          'running',
          '2026-03-18T00:00:02.000Z',
          '2026-03-18T00:00:02.000Z',
          NULL,
          2,
          'checkpoint-incomplete',
          'ready',
          '[]'
        )
      `;

      const rows = yield* repository.listByThreadId({ threadId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.checkpointTurnCount, 1);

      const complete = yield* repository.getByThreadAndTurnCount({
        threadId,
        checkpointTurnCount: 1,
      });
      assert.equal(complete._tag, "Some");

      const incomplete = yield* repository.getByThreadAndTurnCount({
        threadId,
        checkpointTurnCount: 2,
      });
      assert.equal(incomplete._tag, "None");
    }),
  );

  it.effect("preserves existing attachments when upsert omits attachments", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const threadId = ThreadId.make("thread-preserve-attachments");
      const messageId = MessageId.make("message-preserve-attachments");
      const createdAt = "2026-02-28T19:00:00.000Z";
      const updatedAt = "2026-02-28T19:00:01.000Z";
      const persistedAttachments = [
        {
          type: "image" as const,
          id: "thread-preserve-attachments-att-1",
          name: "example.png",
          mimeType: "image/png",
          sizeBytes: 5,
        },
      ];

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "user",
        text: "initial",
        attachments: persistedAttachments,
        isStreaming: false,
        createdAt,
        updatedAt,
      });

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "user",
        text: "updated",
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T19:00:02.000Z",
      });

      const rows = yield* repository.listByThreadId({ threadId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.text, "updated");
      assert.deepEqual(rows[0]?.attachments, persistedAttachments);

      const rowById = yield* repository.getByMessageId({ messageId });
      assert.equal(rowById._tag, "Some");
      if (rowById._tag === "Some") {
        assert.equal(rowById.value.text, "updated");
        assert.deepEqual(rowById.value.attachments, persistedAttachments);
      }
    }),
  );

  it.effect("allows explicit attachment clearing with an empty array", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const threadId = ThreadId.make("thread-clear-attachments");
      const messageId = MessageId.make("message-clear-attachments");
      const createdAt = "2026-02-28T19:10:00.000Z";

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "with attachment",
        attachments: [
          {
            type: "image",
            id: "thread-clear-attachments-att-1",
            name: "example.png",
            mimeType: "image/png",
            sizeBytes: 5,
          },
        ],
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T19:10:01.000Z",
      });

      yield* repository.upsert({
        messageId,
        threadId,
        turnId: null,
        role: "assistant",
        text: "cleared",
        attachments: [],
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T19:10:02.000Z",
      });

      const rows = yield* repository.listByThreadId({ threadId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.text, "cleared");
      assert.deepEqual(rows[0]?.attachments, []);
    }),
  );

  it.effect("keeps messages with the same provider id isolated by thread", () =>
    Effect.gen(function* () {
      const repository = yield* ProjectionThreadMessageRepository;
      const firstThreadId = ThreadId.make("thread-shared-message-id-a");
      const secondThreadId = ThreadId.make("thread-shared-message-id-b");
      const messageId = MessageId.make("message-shared-provider-id");
      const createdAt = "2026-02-28T20:00:00.000Z";

      yield* repository.upsert({
        messageId,
        threadId: firstThreadId,
        turnId: null,
        role: "assistant",
        text: "first thread",
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T20:00:01.000Z",
      });

      yield* repository.upsert({
        messageId,
        threadId: secondThreadId,
        turnId: null,
        role: "assistant",
        text: "second thread",
        isStreaming: false,
        createdAt,
        updatedAt: "2026-02-28T20:00:02.000Z",
      });

      const firstRows = yield* repository.listByThreadId({ threadId: firstThreadId });
      const secondRows = yield* repository.listByThreadId({ threadId: secondThreadId });

      assert.equal(firstRows.length, 1);
      assert.equal(firstRows[0]?.text, "first thread");
      assert.equal(secondRows.length, 1);
      assert.equal(secondRows[0]?.text, "second thread");
    }),
  );
});
