import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import {
  EventId,
  THREAD_TURN_WORK_LOG_PRESENCE_MAX_TURNS,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivityCursor,
  type WorkLogOperationIdentity,
} from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";

import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

const encodeJsonString = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

const threadId = ThreadId.make("cursor-thread");
const turnId = TurnId.make("cursor-current-turn");
const timestamp = (index: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 9, 11, 0, 0, index)));
const cursor = (sequence: number | null, activityId: string, createdAt = timestamp(0)) =>
  ({
    sequence,
    activityId: EventId.make(activityId),
    createdAt,
  }) satisfies OrchestrationThreadActivityCursor;

const fixtureLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
  Layer.provideMerge(RepositoryIdentityResolverLive),
  Layer.provideMerge(SqlitePersistenceTest),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(fixtureLayer)("historical work-log presence", (it) => {
  it.effect("matches individual turns in first-request order and preserves cursor exclusions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      const first = TurnId.make("z-'quoted'-作業");
      const second = TurnId.make("a-second");
      const hidden = TurnId.make("hidden");
      const foreign = TurnId.make("foreign-only");
      const missing = TurnId.make("missing");
      const at = timestamp(1);
      // Insert in a different order from the request. A second matching row
      // and a repeated candidate must each still produce just one disclosure.
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES
          ('second-work',${threadId},${second},'tool','tool.completed','Work','{}',1,${at}),
          ('first-work',${threadId},${first},'tool','tool.completed','Work','{"itemId":"inline"}',2,${at}),
          ('later-work',${threadId},${first},'tool','tool.completed','Work','{}',5,${at}),
          ('hidden-work',${threadId},${hidden},'tool','tool.completed','Hidden','{"detail":"ExitPlanMode: done"}',3,${at}),
          ('foreign-work','other-chat',${foreign},'tool','tool.completed','Work','{}',4,${at})`;
      const turnIds = [first, hidden, foreign, second, missing, first];
      const batch = yield* query.getThreadTurnWorkLogPresence({ threadId, turnIds });
      assert.deepStrictEqual(batch, { threadId, turnIdsWithWorkLog: [first, second] });
      const individual = yield* Effect.forEach([...new Set(turnIds)], (id) =>
        query.getThreadTurnWorkLogPresence({ threadId, turnIds: [id] }),
      );
      assert.deepStrictEqual(
        batch.turnIdsWithWorkLog,
        individual.flatMap((result) => result.turnIdsWithWorkLog),
      );

      // The public cursor is a singleton. Direct projection readers can also
      // pass multiple turns. Neither may bypass the immutable upper bound or
      // resurrect the only earlier operation after its exact exclusion.
      const before = cursor(4, "cut");
      const excludeOperations: WorkLogOperationIdentity[] = [{ kind: "tool", id: "inline" }];
      const earlier = yield* query.getThreadTurnWorkLogPresence({
        threadId,
        turnIds: [first],
        before,
        excludeOperations,
      });
      assert.deepStrictEqual(earlier.turnIdsWithWorkLog, []);
      const filtered = yield* query.getThreadTurnWorkLogPresence({
        threadId,
        turnIds,
        before,
        excludeOperations,
      });
      assert.deepStrictEqual(filtered.turnIdsWithWorkLog, [second]);
    }),
  );

  it.effect("uses one indexed statement at the batch ceiling and refuses a larger lookup", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Capture the actual statement and its parameters so the plan assertion
      // covers the deployed visibility predicate and maximum candidate count.
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const observed = new Proxy(sql, {
        apply(target, thisArg, args) {
          const statement = Reflect.apply(target, thisArg, args) as Statement.Statement<unknown>;
          const compiled = statement.compile();
          if (compiled[0].includes("FROM projection_thread_activities")) statements.push(compiled);
          return statement;
        },
      });
      const query = yield* Effect.service(ProjectionSnapshotQuery).pipe(
        Effect.provide(
          Layer.fresh(OrchestrationProjectionSnapshotQueryLive).pipe(
            Layer.provide(Layer.succeed(SqlClient.SqlClient, observed)),
          ),
        ),
      );
      const turnIds = Array.from({ length: THREAD_TURN_WORK_LOG_PRESENCE_MAX_TURNS }, (_, index) =>
        TurnId.make(`bounded-${index}`),
      );
      const last = turnIds.at(-1)!;
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES ('boundary-work',${threadId},${last},'tool','tool.completed','Work','{}',1,${timestamp(1)})`;
      const batch = yield* query.getThreadTurnWorkLogPresence({ threadId, turnIds });
      assert.deepStrictEqual(batch.turnIdsWithWorkLog, [last]);
      assert.equal(statements.length, 1);
      const [statement, parameters] = statements[0]!;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${statement}`,
        parameters,
      );
      const details = plan.map((row) => row.detail).join("\n");
      assert.isTrue(
        plan.some((row) =>
          /SEARCH projection_thread_activities USING (?:COVERING )?INDEX .+ \(thread_id=\? AND turn_id=\?/u.test(
            row.detail,
          ),
        ),
        details,
      );
      assert.isFalse(/SCAN projection_thread_activities/u.test(details), details);

      const rejected = yield* query
        .getThreadTurnWorkLogPresence({
          threadId,
          turnIds: [...turnIds, TurnId.make("one-too-many")],
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "PersistenceDecodeError");
      assert.equal(statements.length, 1);
    }),
  );
});

it.layer(fixtureLayer)("earlier current-turn work-log pages", (it) => {
  it.effect(
    "excludes already-inline operations consistently for every provider without hiding other work",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        const cases = [
          [
            "Claude task progress",
            "task.progress",
            {
              taskId: "native-task",
              workLogToolCallId: "\u3000inline-id\ufeff",
              detail: "Command progress",
            },
            "tool",
          ],
          [
            "Claude task completion",
            "task.completed",
            {
              taskId: "native-task",
              workLogToolCallId: "inline-id",
              status: "failed",
              detail: "Command failed",
            },
            "tool",
          ],
          [
            "Claude",
            "tool.started",
            {
              itemId: "inline-id",
              itemType: "command_execution",
              data: {
                toolName: "Bash",
                commandInspectionVersion: 1,
                inspectionProvider: "claudeAgent",
              },
            },
            "tool",
          ],
          [
            "Codex compaction",
            "tool.started",
            { itemId: "inline-id", itemType: "context_compaction" },
            "tool",
          ],
          [
            "Grok",
            "tool.updated",
            {
              itemId: "other-native-id",
              itemType: "command_execution",
              data: { toolCallId: "inline-id" },
            },
            "tool",
          ],
          [
            "Axiom",
            "tool.updated",
            { itemId: "inline-id", itemType: "web_search", data: { toolCallId: "inline-id" } },
            "tool",
          ],
          [
            "OpenCode",
            "tool.updated",
            { itemId: "inline-id", itemType: "command_execution", data: { tool: "bash" } },
            "tool",
          ],
          [
            "Claude summary",
            "reasoning.summary",
            {
              itemId: "inline-id",
              provider: "claudeAgent",
              summaryVersion: 1,
              streamKind: "reasoning_summary_text",
              detail: "Public summary",
              truncated: false,
              status: "inProgress",
            },
            "summary",
          ],
        ] as const;
        for (const [provider, kind, payload, operationKind] of cases) {
          yield* sql`DELETE FROM projection_thread_activities`;
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES ('older-receipt',${threadId},${turnId},'tool',${kind},'Saved work',${encodeJsonString(payload)},1,${timestamp(1)})`;
          const before = cursor(500, "inline-floor");
          const excludeOperations: WorkLogOperationIdentity[] = [
            { kind: operationKind, id: "inline-id" },
          ];
          const presence = () =>
            query.getThreadTurnWorkLogPresence({
              threadId,
              turnIds: [turnId],
              before,
              excludeOperations,
            });
          const page = () =>
            query.getThreadTurnActivityPage({
              threadId,
              turnId,
              before,
              excludeOperations,
              offset: 0,
              limit: 6,
            });
          assert.deepStrictEqual((yield* presence()).turnIdsWithWorkLog, [], provider);
          const empty = yield* page();
          assert.equal(empty.totalCount, 0, provider);
          assert.deepStrictEqual(empty.activities, [], provider);
          assert.deepStrictEqual(empty.excludeOperations, excludeOperations);
          // Offset history still exposes the saved row. Operation exclusions
          // only narrow the explicit cursor reader, not durable history.
          assert.equal(
            (yield* query.getThreadTurnActivityPage({ threadId, turnId, offset: 0, limit: 6 }))
              .totalCount,
            1,
            provider,
          );

          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES ('independent-work',${threadId},${turnId},'tool','tool.completed','Saved work',${encodeJsonString({ itemId: "other-operation", itemType: "command_execution" })},2,${timestamp(2)}),
            ('same-id-warning',${threadId},${turnId},'info','runtime.warning','Visible warning',${encodeJsonString({ itemId: "inline-id" })},3,${timestamp(3)}),
            ('unlinked-task',${threadId},${turnId},'error','task.completed','Task failed',${encodeJsonString({ taskId: "inline-id", status: "failed", detail: "Unlinked task failure" })},4,${timestamp(4)}),
            ('foreign-turn',${threadId},'other-turn','tool','tool.completed','Foreign work','{}',4,${timestamp(4)}),
            ('foreign-thread','other-thread',${turnId},'tool','tool.completed','Foreign work','{}',4,${timestamp(4)})`;
          assert.deepStrictEqual((yield* presence()).turnIdsWithWorkLog, [turnId], provider);
          const visible = yield* page();
          assert.equal(visible.totalCount, 3, provider);
          assert.deepStrictEqual(
            visible.activities.map(({ id }) => id),
            ["independent-work", "same-id-warning", "unlinked-task"],
            provider,
          );
        }
      }),
  );

  it.effect(
    "matches native/ACP identity precedence and Unicode trim without confusing summary and tool ids",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* sql`DELETE FROM projection_thread_activities`;
        const payloads = [
          ["native-trim", { itemId: "\u3000inline-id\ufeff" }],
          ["explicit-trim", { itemId: "other", data: { toolCallId: "\u00a0inline-id\u2029" } }],
          ["blank-fallback", { itemId: "inline-id", data: { toolCallId: "\t " } }],
          ["explicit-other", { itemId: "inline-id", data: { toolCallId: "other" } }],
          ["malformed-explicit", { itemId: "inline-id", data: { toolCallId: "bad\u0000id" } }],
          ["unidentified", {}],
        ] as const;
        for (const [index, [id, payload]] of payloads.entries()) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${id},${threadId},${turnId},'tool','tool.updated','Tool',${encodeJsonString(payload)},${index + 1},${timestamp(index + 1)})`;
        }
        const page = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          before: cursor(500, "floor"),
          excludeOperations: [{ kind: "tool", id: "inline-id" }],
          offset: 0,
          limit: 24,
        });
        assert.equal(page.totalCount, 3);
        assert.deepStrictEqual(
          page.activities.map(({ id }) => id),
          ["explicit-other", "malformed-explicit", "unidentified"],
        );
        const separateKinds = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          before: cursor(500, "floor"),
          excludeOperations: [{ kind: "summary", id: "inline-id" }],
          offset: 0,
          limit: 24,
        });
        assert.equal(separateKinds.totalCount, payloads.length);
      }),
  );

  it.effect(
    "does not advertise primary notices, task cards or roster activity as historical work",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* sql`DELETE FROM projection_thread_activities`;
        const hidden = [
          // Primary policy notices are not commands, including a future envelope
          // which the primary renderer deliberately declines to disclose.
          [
            "provider.subagent-limit.not-applied",
            {
              version: 1,
              reason: "support-unconfirmed",
              fallback: "current-provider-policy",
              requestedLimit: 12,
              messageId: "accepted-policy-message",
              intentSequence: 1,
            },
          ],
          ["provider.subagent-limit.not-applied", { version: 2 }],
          ["task.progress", { taskId: "ambient", visibility: "ambient" }],
          ["task.completed", { taskId: "ambient", visibility: "ambient" }],
          ["task.progress", { taskId: "workflow", workflow: { version: 1 } }],
          ["task.completed", { taskId: "workflow", workflow: null }],
          ["tool.updated", { itemType: "collab_agent_tool_call" }],
          ["tool.completed", { itemType: "collab_agent_tool_call" }],
        ] as const;
        for (const [index, [kind, payload]] of hidden.entries()) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${`hidden-${index}`},${threadId},${turnId},'info',${kind},'Task',${encodeJsonString(payload)},${index + 1},${timestamp(index + 1)})`;
        }
        const before = cursor(500, "live-floor", timestamp(500));
        for (const range of [{}, { before }]) {
          assert.deepStrictEqual(
            (yield* query.getThreadTurnWorkLogPresence({ threadId, turnIds: [turnId], ...range }))
              .turnIdsWithWorkLog,
            [],
          );
          const page = yield* query.getThreadTurnActivityPage({
            threadId,
            turnId,
            offset: 0,
            limit: 6,
            ...range,
          });
          assert.equal(page.totalCount, 0);
          assert.deepStrictEqual(page.activities, []);
        }

        // Ordinary task progress remains visible, including the same summary.
        yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES ('visible-task',${threadId},${turnId},'info','task.progress','Task',${encodeJsonString({ taskId: "visible", visibility: "visible" })},10,${timestamp(10)})`;
        assert.deepStrictEqual(
          (yield* query.getThreadTurnWorkLogPresence({ threadId, turnIds: [turnId], before }))
            .turnIdsWithWorkLog,
          [turnId],
        );
        const page = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          offset: 0,
          limit: 6,
          before,
        });
        assert.equal(page.totalCount, 1);
        assert.deepStrictEqual(
          page.activities.map((activity) => activity.id),
          ["visible-task"],
        );
      }),
  );

  it.effect(
    "omits only the configured current turn's redundant start receipt from presence/count/pages",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* sql`DELETE FROM projection_thread_activities`;
        yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES ('saved-start-ack',${threadId},${turnId},'info','task.progress','Turn accepted',${encodeJsonString({ taskId: `codex-turn-start:${turnId}` })},1,${timestamp(1)})`;
        const before = cursor(500, "live-floor", timestamp(500));
        for (const excludeTurnStartAck of [undefined, false, true]) {
          const filters = {
            before,
            ...(excludeTurnStartAck === undefined ? {} : { excludeTurnStartAck }),
          };
          const presence = yield* query.getThreadTurnWorkLogPresence({
            threadId,
            turnIds: [turnId],
            ...filters,
          });
          const page = yield* query.getThreadTurnActivityPage({
            threadId,
            turnId,
            offset: 0,
            limit: 6,
            ...filters,
          });
          assert.deepStrictEqual(presence.turnIdsWithWorkLog, excludeTurnStartAck ? [] : [turnId]);
          assert.equal(page.totalCount, excludeTurnStartAck ? 0 : 1);
          assert.deepStrictEqual(
            page.activities.map((activity) => activity.id),
            excludeTurnStartAck ? [] : ["saved-start-ack"],
          );
          assert.equal(page.excludeTurnStartAck, excludeTurnStartAck);
        }
        // A different task or an absent task id remains real historical work.
        // Neither shared wording nor a sibling native-turn suffix is a match.
        for (const [id, payload] of [
          ["ordinary-task", {}],
          ["different-turn-suffix", { taskId: "codex-turn-start:other-turn" }],
        ] as const) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${id},${threadId},${turnId},'info','task.progress','Turn accepted',${encodeJsonString(payload)},2,${timestamp(2)})`;
        }
        const visible = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          offset: 0,
          limit: 6,
          before,
          excludeTurnStartAck: true,
        });
        assert.equal(visible.totalCount, 2);
        assert.deepStrictEqual(
          new Set(visible.activities.map((activity) => activity.id)),
          new Set(["ordinary-task", "different-turn-suffix"]),
        );
        assert.deepStrictEqual(
          (yield* query.getThreadTurnWorkLogPresence({
            threadId,
            turnIds: [turnId],
            before,
            excludeTurnStartAck: true,
          })).turnIdsWithWorkLog,
          [turnId],
        );
      }),
  );

  it.effect("does not count already-inline retention exceptions as earlier work", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES ('retained-settings',${threadId},${turnId},'info','provider.turn.configuration','Turn settings','{}',1,${timestamp(1)}),
          ('retained-live-work',${threadId},${turnId},'tool','tool.updated','Live work','{}',2,${timestamp(2)})`;
      const before = cursor(600, "raw-floor", timestamp(600));
      const excludeActivityIds = [
        EventId.make("retained-settings"),
        EventId.make("retained-live-work"),
      ];
      const presence = () =>
        query.getThreadTurnWorkLogPresence({
          threadId,
          turnIds: [turnId],
          before,
          excludeActivityIds,
        });
      const page = () =>
        query.getThreadTurnActivityPage({
          threadId,
          turnId,
          before,
          excludeActivityIds,
          offset: 0,
          limit: 6,
        });
      assert.deepStrictEqual((yield* presence()).turnIdsWithWorkLog, []);
      const empty = yield* page();
      assert.equal(empty.totalCount, 0);
      assert.deepStrictEqual(empty.activities, []);
      assert.deepStrictEqual(empty.excludeActivityIds, excludeActivityIds);

      // Exclusions only narrow an already-scoped query. Genuine evicted work
      // is still discoverable, and an ordinary offset reader is unchanged.
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES ('evicted-command',${threadId},${turnId},'tool','tool.completed','Saved command','{}',3,${timestamp(3)})`;
      assert.deepStrictEqual((yield* presence()).turnIdsWithWorkLog, [turnId]);
      const saved = yield* page();
      assert.equal(saved.totalCount, 1);
      assert.deepStrictEqual(
        saved.activities.map((activity) => activity.id),
        ["evicted-command"],
      );
      const ordinary = yield* query.getThreadTurnActivityPage({
        threadId,
        turnId,
        offset: 0,
        limit: 6,
      });
      assert.equal(ordinary.totalCount, 3);
    }),
  );

  it.effect("pages beyond the 500-row live window and never crosses the exact thread/turn", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`
        WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<620)
        INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        SELECT printf('work-%04d',n),${threadId},${turnId},'tool','tool.completed','Work','{}',n,${timestamp(0)}
        FROM numbers
      `;
      for (const [foreignThread, foreignTurn] of [
        ["other-thread", turnId],
        [threadId, "other-turn"],
      ]) {
        yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${`foreign-${foreignThread}-${foreignTurn}`},${foreignThread},${foreignTurn},'tool','tool.completed','Foreign','{}',1,${timestamp(0)})`;
      }
      const before = cursor(121, "work-0121");
      const presence = yield* query.getThreadTurnWorkLogPresence({
        threadId,
        turnIds: [turnId],
        before,
      });
      assert.deepStrictEqual(presence.turnIdsWithWorkLog, [turnId]);
      const page = yield* query.getThreadTurnActivityPage({
        threadId,
        turnId,
        offset: 0,
        limit: 7,
        before,
      });
      assert.equal(page.totalCount, 120);
      assert.deepStrictEqual(page.before, before);
      assert.deepStrictEqual(
        page.activities.map((row) => row.sequence),
        [114, 115, 116, 117, 118, 119, 120],
      );
      assert.isTrue(page.activities.every((row) => row.turnId === turnId));
      const earlier = yield* query.getThreadTurnActivityPage({
        threadId,
        turnId,
        offset: 0,
        limit: 7,
        before: cursor(
          page.activities[0]!.sequence!,
          page.activities[0]!.id,
          page.activities[0]!.createdAt,
        ),
      });
      assert.equal(earlier.totalCount, 113);
      assert.deepStrictEqual(
        earlier.activities.map((row) => row.sequence),
        [107, 108, 109, 110, 111, 112, 113],
      );
      const empty = yield* query.getThreadTurnActivityPage({
        threadId: ThreadId.make("missing-thread"),
        turnId,
        offset: 0,
        limit: 7,
        before,
      });
      assert.equal(empty.totalCount, 0);
      assert.deepStrictEqual(empty.activities, []);
    }),
  );

  it.effect(
    "keeps null legacy sequences and timestamp/id ties in the same exclusive total order",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* sql`DELETE FROM projection_thread_activities`;
        for (const row of [
          { id: "legacy-a", sequence: null, time: timestamp(0) },
          { id: "legacy-b", sequence: null, time: timestamp(0) },
          { id: "legacy-c", sequence: null, time: timestamp(1) },
          { id: "modern-a", sequence: 1, time: timestamp(0) },
          { id: "modern-b", sequence: 1, time: timestamp(0) },
          { id: "modern-c", sequence: 1, time: timestamp(1) },
        ]) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${row.id},${threadId},${turnId},'tool','tool.completed','Work','{}',${row.sequence},${row.time})`;
        }
        for (const [before, expected] of [
          [cursor(null, "legacy-b"), ["legacy-a"]],
          [cursor(null, "legacy-c", timestamp(1)), ["legacy-a", "legacy-b"]],
          [cursor(1, "modern-b"), ["legacy-a", "legacy-b", "legacy-c", "modern-a"]],
          [
            cursor(1, "modern-c", timestamp(1)),
            ["legacy-a", "legacy-b", "legacy-c", "modern-a", "modern-b"],
          ],
        ] as const) {
          const page = yield* query.getThreadTurnActivityPage({
            threadId,
            turnId,
            offset: 0,
            limit: 10,
            before,
          });
          assert.equal(page.totalCount, expected.length);
          assert.deepStrictEqual(
            page.activities.map((row) => String(row.id)),
            [...expected],
          );
        }
      }),
  );

  it.effect(
    "preserves older keyset access after live appends and a Claude summary moves forward",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* sql`DELETE FROM projection_thread_activities`;
        for (let sequence = 1; sequence <= 10; sequence++) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${`work-${sequence}`},${threadId},${turnId},'tool','tool.completed','Work','{}',${sequence},${timestamp(sequence)})`;
        }
        const summaryPayload = encodeJsonString({
          summaryVersion: 1,
          provider: "claudeAgent",
          streamKind: "reasoning_summary_text",
          itemId: "summary-item",
          detail: "Disclosed summary",
          truncated: false,
          status: "inProgress",
        });
        yield* sql`UPDATE projection_thread_activities SET kind='reasoning.summary',payload_json=${summaryPayload} WHERE activity_id='work-2'`;
        const before = cursor(11, "unpersisted-read-filter", timestamp(11));
        const first = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          offset: 0,
          limit: 3,
          before,
        });
        assert.deepStrictEqual(
          first.activities.map((row) => row.sequence),
          [8, 9, 10],
        );
        // Real summary upsert semantics remove a prior prefix row. An offset
        // page would shift; the captured ordering cursor must not skip work 7.
        yield* sql`UPDATE projection_thread_activities SET sequence=20,created_at=${timestamp(20)} WHERE activity_id='work-2'`;
        // Even the original cursor's activity can move. Its captured tuple is
        // a read filter, not a request to resolve this mutable row again.
        yield* sql`UPDATE projection_thread_activities SET sequence=22,created_at=${timestamp(22)} WHERE activity_id='work-8'`;
        yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES ('live-new',${threadId},${turnId},'tool','tool.completed','New','{}',21,${timestamp(21)})`;
        const older = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          offset: 0,
          limit: 3,
          before: cursor(8, "work-8", timestamp(8)),
        });
        assert.equal(older.totalCount, 6);
        assert.deepStrictEqual(
          older.activities.map((row) => row.sequence),
          [5, 6, 7],
        );
        const final = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          offset: 0,
          limit: 10,
          before: cursor(5, "work-5", timestamp(5)),
        });
        assert.deepStrictEqual(
          final.activities.map((row) => row.sequence),
          [1, 3, 4],
        );
        const frozen = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          offset: 0,
          limit: 10,
          before,
        });
        assert.isFalse(
          frozen.activities.some(
            (row) => row.id === "work-2" || row.id === "work-8" || row.id === "live-new",
          ),
        );
      }),
  );

  it.effect(
    "uses predicate parity for cursor presence/count/page without reading hidden work",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        yield* sql`DELETE FROM projection_thread_activities`;
        const hidden = [
          { kind: "context-window.updated", payload: {} },
          { kind: "checkpoint.captured", payload: {} },
          { kind: "tool.started", payload: {} },
          { kind: "task.progress", payload: { subagent: { threadId: "child" } } },
          { kind: "provider.turn.steer.failed", payload: { retryableFollowUp: true } },
          { kind: "tool.completed", payload: { detail: "ExitPlanMode: done" } },
        ];
        for (const [index, row] of hidden.entries()) {
          yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${`hidden-${index}`},${threadId},${turnId},'info',${row.kind},'Hidden',${encodeJsonString(row.payload)},${index + 1},${timestamp(0)})`;
        }
        yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES ('visible-after',${threadId},${turnId},'tool','tool.completed','Work','{}',20,${timestamp(0)})`;
        const hiddenBefore = cursor(10, "read-filter");
        const presence = yield* query.getThreadTurnWorkLogPresence({
          threadId,
          turnIds: [turnId],
          before: hiddenBefore,
        });
        const page = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          offset: 0,
          limit: 10,
          before: hiddenBefore,
        });
        assert.deepStrictEqual(presence.turnIdsWithWorkLog, []);
        assert.equal(page.totalCount, 0);
        assert.deepStrictEqual(page.activities, []);
        const visibleBefore = cursor(21, "read-filter");
        assert.deepStrictEqual(
          (yield* query.getThreadTurnWorkLogPresence({
            threadId,
            turnIds: [turnId],
            before: visibleBefore,
          })).turnIdsWithWorkLog,
          [turnId],
        );
        assert.deepStrictEqual(
          (yield* query.getThreadTurnActivityPage({
            threadId,
            turnId,
            offset: 0,
            limit: 10,
            before: visibleBefore,
          })).activities.map((row) => row.id),
          ["visible-after"],
        );
      }),
  );

  it.effect("executes the count and page under one short read transaction", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let inTransaction = false;
      const reads: boolean[] = [];
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const observed = new Proxy(sql, {
        apply(target, thisArg, args) {
          const statement = Reflect.apply(target, thisArg, args) as Statement.Statement<unknown>;
          const compiled = statement.compile();
          if (compiled[0].includes("FROM projection_thread_activities")) {
            reads.push(inTransaction);
            statements.push(compiled);
          }
          return statement;
        },
        get(target, property, receiver) {
          if (property !== "withTransaction") return Reflect.get(target, property, receiver);
          return <A, E, R>(work: Effect.Effect<A, E, R>) =>
            target.withTransaction(
              Effect.sync(() => {
                inTransaction = true;
              }).pipe(
                Effect.flatMap(() => work),
                Effect.ensuring(
                  Effect.sync(() => {
                    inTransaction = false;
                  }),
                ),
              ),
            );
        },
      });
      const query = yield* Effect.service(ProjectionSnapshotQuery).pipe(
        Effect.provide(
          Layer.fresh(OrchestrationProjectionSnapshotQueryLive).pipe(
            Layer.provide(Layer.succeed(SqlClient.SqlClient, observed)),
          ),
        ),
      );
      yield* query.getThreadTurnActivityPage({
        threadId,
        turnId,
        offset: 0,
        limit: 1,
        before: cursor(100, "filter"),
      });
      assert.deepStrictEqual(reads, [true, true]);
      assert.isFalse(inTransaction);
      for (const [statement, parameters] of statements) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
          parameters,
        );
        const details = plan.map((row) => row.detail).join("\n");
        assert.isTrue(
          plan.some((row) =>
            /SEARCH projection_thread_activities USING (?:COVERING )?INDEX .+ \(thread_id=\? AND turn_id=\?/u.test(
              row.detail,
            ),
          ),
          `cursor lookup did not bind the indexed exact turn:\n${details}`,
        );
        assert.isFalse(
          plan.some((row) => /SCAN projection_thread_activities/u.test(row.detail)),
          details,
        );
        assert.isFalse(
          plan.some((row) => /USE TEMP B-TREE FOR ORDER BY/u.test(row.detail)),
          details,
        );
      }
    }),
  );
});
