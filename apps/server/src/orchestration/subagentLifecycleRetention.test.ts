import { createHash } from "node:crypto";

import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@cafecode/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as TestSqliteClient from "../persistence/TestSqliteClient.ts";
import {
  hydrateSubagentLifecyclePage,
  isSubagentLifecycleHydrationComplete,
  SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE,
} from "./subagentLifecycleRetention.ts";

const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface CountRow {
  readonly count: number;
}

interface CursorRow {
  readonly createdAt: string;
  readonly activityId: string;
}

interface QueryPlanRow {
  readonly detail: string;
}

it.layer(TestSqliteClient.layerMemory())("subagentLifecycleRetention", (it) => {
  it.effect("hydrates one exact thread in stable bounded pages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-lifecycle-hydration");
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`
        INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
        VALUES (${threadId}, NULL, 'Hydration', '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z')
      `;

      // Migration 082 must not visit these rows. The requested thread hydrator
      // later reads only a 64-row exact-kind page at a time.
      yield* Effect.forEach(
        Array.from({ length: SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE + 1 }, (_, index) => index),
        (index) => {
          const activityId = `legacy-start-${index.toString().padStart(3, "0")}`;
          const createdAt = DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-10-04T00:00:00.000Z") + index * 1_000),
          );
          const payload =
            index === 10
              ? "{malformed"
              : index === 11
                ? encodeJsonString({ subagent: { threadId: "😀".repeat(300) } })
                : index === 12
                  ? encodeJsonString({ subagent: { threadId: "😀".repeat(256) } })
                  : index === 64
                    ? encodeJsonString({
                        visibility: "ambient",
                        taskId: "ambient-task",
                        subagent: { threadId: "ambient-presentation" },
                      })
                    : encodeJsonString({ subagent: { threadId: `child-${index}` } });
          return sql`
            INSERT INTO projection_thread_activities(
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence
            ) VALUES (
              ${activityId}, ${threadId}, 'turn-old', 'info', 'task.started', 'legacy',
              ${payload}, ${createdAt}, ${index}
            )
          `;
        },
        { discard: true },
      );
      // A large newer NULL-turn prefix is intentionally ineligible for roster
      // identity, but it must still advance the same bounded cursor instead of
      // forcing SQLite to scan past it in one synchronous index probe.
      yield* Effect.forEach(
        Array.from({ length: SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE + 1 }, (_, index) => index),
        (index) => sql`
          INSERT INTO projection_thread_activities(
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence
          ) VALUES (
            ${`legacy-null-turn-${index.toString().padStart(3, "0")}`},
            ${threadId}, NULL, 'info', 'task.started', 'no visible turn',
            '{"subagent":{"threadId":"null-turn-child"}}',
            ${DateTime.formatIso(DateTime.makeUnsafe(Date.parse("2026-10-04T00:02:00.000Z") + index * 1_000))},
            ${200 + index}
          )
        `,
        { discard: true },
      );
      yield* runMigrations({ toMigrationInclusive: 82 });

      const firstPage = yield* hydrateSubagentLifecyclePage(sql, threadId);
      assert.isFalse(firstPage.complete);
      assert.isFalse(firstPage.retired);
      assert.isTrue(firstPage.advanced);
      assert.isFalse(yield* isSubagentLifecycleHydrationComplete(sql, threadId));
      assert.deepStrictEqual(
        yield* sql<CountRow>`
          SELECT COUNT(*) AS count
          FROM projection_subagent_lifecycle_sources
          WHERE thread_id = ${threadId}
        `,
        [{ count: 0 }],
      );

      const [cursor] = yield* sql<CursorRow>`
        SELECT
          cursor_created_at AS "createdAt",
          cursor_activity_id AS "activityId"
        FROM projection_subagent_lifecycle_hydration
        WHERE thread_id = ${threadId} AND kind = 'task.started'
      `;
      assert.isDefined(cursor);
      const resumedPagePlan = yield* sql<QueryPlanRow>`
        EXPLAIN QUERY PLAN
        SELECT activity_id
        FROM projection_thread_activities
          INDEXED BY idx_projection_thread_activities_thread_kind_created_id
        WHERE thread_id = ${threadId}
          AND kind = 'task.started'
          AND (created_at, activity_id) < (${cursor!.createdAt}, ${cursor!.activityId})
        ORDER BY created_at DESC, activity_id DESC
        LIMIT ${SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE}
      `;
      const resumedPlanText = resumedPagePlan.map((row) => row.detail).join("\n");
      assert.match(resumedPlanText, /idx_projection_thread_activities_thread_kind_created_id/);
      assert.match(resumedPlanText, /\(created_at,activity_id\)<\(\?,\?\)/);

      const secondPage = yield* hydrateSubagentLifecyclePage(sql, threadId);
      assert.isFalse(secondPage.complete);
      assert.isFalse(secondPage.retired);
      assert.isTrue(secondPage.advanced);
      assert.isFalse(yield* isSubagentLifecycleHydrationComplete(sql, threadId));
      assert.deepStrictEqual(
        yield* sql<CountRow>`
          SELECT COUNT(*) AS count
          FROM projection_subagent_lifecycle_sources
          WHERE thread_id = ${threadId}
        `,
        [{ count: SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE - 2 }],
      );

      const thirdPage = yield* hydrateSubagentLifecyclePage(sql, threadId);
      assert.isTrue(thirdPage.complete);
      assert.isTrue(yield* isSubagentLifecycleHydrationComplete(sql, threadId));
      assert.deepStrictEqual(
        yield* sql<CountRow>`
          SELECT COUNT(*) AS count
          FROM projection_subagent_lifecycle_sources
          WHERE thread_id = ${threadId}
        `,
        [{ count: SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE }],
      );
      assert.deepStrictEqual(
        yield* sql<CountRow>`
          SELECT COUNT(*) AS count
          FROM projection_subagent_lifecycle_sources
          WHERE activity_id LIKE 'legacy-null-turn-%' OR activity_id = 'legacy-start-010'
        `,
        [{ count: 0 }],
      );
      assert.deepStrictEqual(
        yield* sql<CountRow>`
          SELECT COUNT(*) AS count
          FROM projection_subagent_lifecycle_hydration
          WHERE thread_id = ${threadId} AND completed = 1
        `,
        [{ count: 3 }],
      );
    }),
  );

  it.effect("lets a permanent thread tombstone retire resumable hydration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-lifecycle-retired");
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`
        INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
        VALUES (${threadId}, NULL, 'Retired', '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z')
      `;
      yield* Effect.forEach(
        Array.from({ length: SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE + 1 }, (_, index) => index),
        (index) => sql`
          INSERT INTO projection_thread_activities(
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence
          ) VALUES (
            ${`retired-${index}`}, ${threadId}, 'turn-old', 'info', 'task.started', 'legacy',
            ${encodeJsonString({ subagent: { threadId: `retired-child-${index}` } })},
            ${DateTime.formatIso(DateTime.makeUnsafe(Date.parse("2026-10-04T00:00:00.000Z") + index * 1_000))},
            ${index}
          )
        `,
        { discard: true },
      );
      yield* runMigrations({ toMigrationInclusive: 82 });
      // The shared test layer may already have migration 082 installed from a
      // prior case, in which case the post-migration thread trigger correctly
      // initialized complete rows. Remove only this fixture's watermark to
      // model an existing pre-082 thread with resumable work remaining.
      yield* sql`
        DELETE FROM projection_subagent_lifecycle_hydration
        WHERE thread_id = ${threadId}
      `;
      assert.isFalse((yield* hydrateSubagentLifecyclePage(sql, threadId)).complete);

      yield* sql`
        INSERT INTO hard_deleted_threads(thread_id, deleted_at)
        VALUES (${threadId}, '2026-10-04T00:05:00.000Z')
      `;
      const afterRetirement = yield* hydrateSubagentLifecyclePage(sql, threadId);
      assert.isTrue(afterRetirement.retired);
      assert.isFalse(afterRetirement.complete);
      assert.isFalse(afterRetirement.advanced);
      assert.deepStrictEqual(
        yield* sql<CountRow>`
          SELECT COUNT(*) AS count
          FROM projection_subagent_lifecycle_sources
          WHERE thread_id = ${threadId}
        `,
        [{ count: 0 }],
      );
    }),
  );
});

it.layer(TestSqliteClient.layerMemory())("workflowLifecycleRetention", (it) => {
  const workflowTurnId = "workflow-hydration-turn";
  const taskId = "native-root";
  const account = "claude-account-a";
  const runtimeId = "10000000-0000-4000-8000-000000000001";
  const workflowIdentity = (runtime: string) =>
    `sha256:workflow:${createHash("sha256")
      .update(encodeJsonString([workflowTurnId, taskId, account, runtime]), "utf8")
      .digest("hex")}`;
  const workflowPayload = (runtime = runtimeId) => ({
    taskId,
    workflow: { runtimeId: runtime, providerInstanceId: account },
    workflowRetentionId: workflowIdentity(runtime),
  });

  it.effect("hydrates only requested-thread legacy workflow identities through bounded pages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("workflow-legacy-hydration");
      const otherThreadId = ThreadId.make("workflow-legacy-not-requested");
      yield* runMigrations({ toMigrationInclusive: 81 });
      for (const id of [threadId, otherThreadId]) {
        yield* sql`
          INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
          VALUES (${id}, NULL, 'Legacy workflow fixture', '2026-10-09T00:00:00.000Z', '2026-10-09T00:00:00.000Z')
        `;
      }

      const validCount = SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE + 1;
      const valid = workflowPayload();
      const malformed = [
        { ...valid, workflowRetentionId: `sha256:workflow:${"A".repeat(64)}` },
        { ...valid, workflowRetentionId: `sha256:workflow:${"g".repeat(64)}` },
        { ...valid, workflowRetentionId: `${workflowIdentity(runtimeId)}suffix` },
        { ...valid, workflowRetentionId: `${workflowIdentity(runtimeId)}\u0000suffix` },
        { ...valid, workflowRetentionId: `sha256:workflow:${"a".repeat(63)}` },
        { ...valid, workflowRetentionId: `sha256:other:${"a".repeat(64)}` },
        { ...valid, workflow: { runtimeId: "a".repeat(129), providerInstanceId: account } },
        { ...valid, workflow: { runtimeId, providerInstanceId: "a".repeat(129) } },
        ...[
          "owner\u0000",
          "owner\n",
          "owner\u202e",
          "owner\u2066",
          "owner space",
          "所有者",
          "owner/slash",
        ].flatMap((owner) => [
          { ...valid, workflow: { runtimeId: owner, providerInstanceId: account } },
          { ...valid, workflow: { runtimeId, providerInstanceId: owner } },
        ]),
      ];
      const validRuntimes = Array.from(
        { length: validCount },
        (_, index) => `10000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
      );
      for (let index = 0; index < validCount + malformed.length; index++) {
        const value =
          index < validCount
            ? workflowPayload(validRuntimes[index]!)
            : malformed[index - validCount];
        // The oldest row carries ordinary and ambient keys as well. These
        // remain separate opaque identities rather than being replaced by the
        // workflow digest during legacy hydration.
        const withOrdinaryIdentities =
          index === 0
            ? {
                ...value,
                visibility: "ambient",
                subagent: { threadId: "ordinary-child" },
              }
            : value;
        const createdAt = DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse("2026-10-09T00:00:00.000Z") + index * 1_000),
        );
        yield* sql`
          INSERT INTO projection_thread_activities(
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence
          ) VALUES (
            ${`legacy-workflow-${index.toString().padStart(3, "0")}`}, ${threadId}, ${workflowTurnId},
            'info', 'task.started', 'Legacy workflow', ${encodeJsonString(withOrdinaryIdentities)},
            ${createdAt}, ${index}
          )
        `;
      }
      yield* sql`
        INSERT INTO projection_thread_activities(
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence
        ) VALUES (
          'other-thread-legacy-workflow', ${otherThreadId}, ${workflowTurnId}, 'info', 'task.started',
          'Unrequested workflow', ${encodeJsonString(valid)}, '2026-10-09T00:00:00.000Z', 1
        )
      `;
      yield* runMigrations({ toMigrationInclusive: 90 });
      assert.deepStrictEqual(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM projection_subagent_lifecycle_sources
        `,
        [{ count: 0 }],
      );

      const firstPage = yield* hydrateSubagentLifecyclePage(sql, threadId);
      assert.isTrue(firstPage.advanced);
      assert.isFalse(firstPage.complete);
      assert.isFalse(firstPage.retired);
      assert.isFalse(yield* isSubagentLifecycleHydrationComplete(sql, threadId));
      assert.deepStrictEqual(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM projection_subagent_lifecycle_sources WHERE thread_id = ${threadId}
        `,
        [{ count: SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE - malformed.length }],
      );
      assert.deepStrictEqual(
        yield* sql<{ readonly activityId: string }>`
          SELECT cursor_activity_id AS "activityId" FROM projection_subagent_lifecycle_hydration
          WHERE thread_id = ${threadId} AND kind = 'task.started'
        `,
        [
          {
            activityId: `legacy-workflow-${(validCount + malformed.length - SUBAGENT_LIFECYCLE_HYDRATION_PAGE_SIZE).toString().padStart(3, "0")}`,
          },
        ],
      );
      assert.deepStrictEqual(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM projection_subagent_lifecycle_hydration WHERE thread_id = ${otherThreadId}
        `,
        [{ count: 0 }],
      );

      const secondPage = yield* hydrateSubagentLifecyclePage(sql, threadId);
      assert.isTrue(secondPage.advanced);
      assert.isTrue(secondPage.complete);
      assert.isTrue(yield* isSubagentLifecycleHydrationComplete(sql, threadId));
      const identities = yield* sql<{ readonly childId: string }>`
        SELECT child_id AS "childId" FROM projection_subagent_lifecycle_sources
        WHERE thread_id = ${threadId} ORDER BY child_id
      `;
      assert.deepStrictEqual(
        identities.map((row) => row.childId),
        [taskId, "ordinary-child", ...validRuntimes.map(workflowIdentity)].sort(),
      );
      assert.deepStrictEqual(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM projection_subagent_lifecycle_sources WHERE thread_id = ${otherThreadId}
        `,
        [{ count: 0 }],
      );
      const afterComplete = yield* hydrateSubagentLifecyclePage(sql, threadId);
      assert.isTrue(afterComplete.complete);
      assert.isFalse(afterComplete.advanced);
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
    }),
  );
});
