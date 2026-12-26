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

const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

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

const claudeCommandPayload = (input: Record<string, string>) => ({
  itemId: "toolu_1",
  itemType: "command_execution",
  // An older row can keep text here which its inspector never shows.
  detail: "private-legacy-detail",
  data: { toolName: "Bash", inspectionProvider: "claudeAgent", input, output: "private" },
});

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
      assert.deepStrictEqual(batch, {
        threadId,
        workRangeVersion: 1,
        turnIdsWithWorkLog: [first, second],
      });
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
      assert.equal(earlier.workRangeVersion, 1);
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

it.layer(fixtureLayer)("chronological work log blocks", (it) => {
  it.effect("counts the same exact logical operations on previews and newest-first pages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      const turnId = TurnId.make("range-turn");
      const missing = TurnId.make("empty-range-turn");
      const workRange = { startAt: timestamp(1), endAt: timestamp(9) };
      const first = { startAt: null, endAt: timestamp(1) };
      const next = { startAt: timestamp(9), endAt: null };
      const summary = (status: string) =>
        encodeJsonString({
          provider: "claudeAgent",
          summaryVersion: 1,
          itemId: "shared",
          detail: "Comparing\nboth paths",
          streamKind: "reasoning_summary_text",
          truncated: false,
          status,
        });
      // Deliberately invert sequence and time. Only the latest lifecycle row
      // in this interval wins. A matching id in the next interval cannot erase
      // this one, and a public summary never borrows a tool's identity.
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES
          ('range-before',${threadId},${turnId},'info','task.completed','Before','{}',1,${timestamp(0)}),
          ('range-start',${threadId},${turnId},'tool','tool.completed','Boundary','{}',99,${timestamp(1)}),
          ('range-tool-old',${threadId},${turnId},'error','tool.updated','Old','{"itemId":"other","data":{"toolCallId":" shared "}}',98,${timestamp(1)}),
          ('range-summary-old',${threadId},${turnId},'error','reasoning.summary','Thinking',${summary("failed")},90,${timestamp(2)}),
          ('range-plain-a',${threadId},${turnId},'info','tool.updated','Unidentified','{}',NULL,${timestamp(3)}),
          ('range-plain-b',${threadId},${turnId},'info','tool.updated','Unidentified','{}',3,${timestamp(3)}),
          ('range-tool',${threadId},${turnId},'tool','task.completed','Tool','{"workLogToolCallId":"shared","status":"failed"}',4,${timestamp(4)}),
          ('range-summary',${threadId},${turnId},'info','reasoning.summary','Thinking',${summary("completed")},5,${timestamp(5)}),
          ('range-command',${threadId},${turnId},'tool','tool.completed','Command','{"itemType":"command_execution","data":{"exitCode":1,"command":"git status","rawOutput":"private-output"}}',6,${timestamp(6)}),
          ('range-error',${threadId},${turnId},'error','runtime.error','private-diagnostic','{"detail":"private-diagnostic"}',7,${timestamp(7)}),
          ('range-final',${threadId},${turnId},'info','task.completed',${"Final\n\u202e" + "🫖".repeat(160)},'{"taskId":"shared"}',8,${timestamp(8)}),
          ('range-hidden',${threadId},${turnId},'info','task.completed','Subagent','{"subagent":{}}',8,${timestamp(8)}),
          ('range-foreign',${threadId},'other','tool','tool.completed','Other','{}',8,${timestamp(8)}),
          ('range-foreign-thread','other',${turnId},'tool','tool.completed','Other','{}',8,${timestamp(8)}),
          ('range-end',${threadId},${turnId},'tool','tool.completed','Next','{"itemId":"shared"}',9,${timestamp(9)})`;
      const result = yield* query.getThreadTurnWorkLogPresence({
        threadId,
        turnIds: [missing, turnId],
        workRanges: [
          { turnId, workRange },
          { turnId: missing, workRange },
          { turnId, workRange: first },
          { turnId, workRange: next },
        ],
      });
      assert.equal(result.workRangeVersion, 1);
      assert.deepStrictEqual(result.turnIdsWithWorkLog, [turnId]);
      assert.deepStrictEqual(
        result.workSummaries?.map(({ totalCount, failedCount }) => [totalCount, failedCount]),
        [
          [8, 3],
          [0, 0],
          [1, 0],
          [1, 0],
        ],
      );
      const preview = result.workSummaries![0]!.preview;
      assert.deepStrictEqual(
        preview.map((entry) => entry.id),
        [
          "range-plain-b",
          "range-tool",
          "range-summary",
          "range-command",
          "range-error",
          "range-final",
        ],
      );
      assert.deepStrictEqual(
        preview.map((entry) => entry.failed),
        [false, true, false, true, true, false],
      );
      assert.deepStrictEqual(
        preview.flatMap((entry) => entry.operationId ?? []),
        ["shared"],
      );
      assert.deepStrictEqual(
        preview.map((entry) => entry.toolCallId),
        [undefined, "shared", undefined, undefined, undefined, undefined],
      );
      assert.deepStrictEqual(
        preview.map((entry) => entry.detail),
        [undefined, undefined, "Comparing both paths", "git status", undefined, undefined],
      );
      assert.isFalse(encodeJsonString(result).includes("private-"));
      assert.isAtMost(preview[5]!.label.length, 160);
      assert.isFalse(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/u.test(preview[5]!.label));

      const load = (offset: number) =>
        query.getThreadTurnActivityPage({
          threadId,
          turnId,
          workRange,
          offset,
          limit: 3,
        });
      for (const [offset, expected] of [
        [0, ["range-command", "range-error", "range-final"]],
        [3, ["range-plain-b", "range-tool", "range-summary"]],
        [6, ["range-start", "range-plain-a"]],
        [9, []],
      ] as const) {
        const page = yield* load(offset);
        assert.deepStrictEqual(page.workRange, workRange);
        assert.equal(page.failedCount, 3);
        assert.equal(page.totalCount, 8);
        assert.deepStrictEqual(
          page.activities.map((row) => row.id),
          expected.map((id) => EventId.make(id)),
        );
      }

      const failedFirst = yield* query.getThreadTurnActivityPage({
        threadId,
        turnId,
        workRange,
        offset: 0,
        limit: 2,
        failedOnly: true,
      });
      assert.equal(failedFirst.failedOnly, true);
      assert.equal(failedFirst.totalCount, 8);
      assert.equal(failedFirst.failedCount, 3);
      assert.deepStrictEqual(
        failedFirst.activities.map((row) => row.id),
        [EventId.make("range-command"), EventId.make("range-error")],
      );

      const failedSecond = yield* query.getThreadTurnActivityPage({
        threadId,
        turnId,
        workRange,
        offset: 2,
        limit: 2,
        failedOnly: true,
      });
      assert.equal(failedSecond.failedOnly, true);
      assert.equal(failedSecond.totalCount, 8);
      assert.equal(failedSecond.failedCount, 3);
      assert.deepStrictEqual(
        failedSecond.activities.map((row) => row.id),
        [EventId.make("range-tool")],
      );
    }),
  );

  it.effect(
    "counts and pages failed Codex command, file-change, and MCP rows in work-log ranges",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        const turnId = TurnId.make("range-codex-failures");
        const workRange = { startAt: null, endAt: null };
        const rows = [
          [
            "ok-cmd",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: { item: { type: "commandExecution", exitCode: 0, status: "completed" } },
            }),
            1,
          ],
          [
            "fail-cmd-exit",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: {
                item: {
                  type: "commandExecution",
                  exitCode: 1,
                  status: "completed",
                  aggregatedOutput: "exit 1",
                },
              },
            }),
            2,
          ],
          [
            "fail-cmd-status",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: { item: { type: "commandExecution", status: "failed" } },
            }),
            3,
          ],
          [
            "fail-file-change",
            "tool.completed",
            "File change",
            encodeJsonString({
              itemType: "file_change",
              status: "completed",
              data: { item: { type: "fileChange", status: "failed" } },
            }),
            4,
          ],
          [
            "fail-mcp-error",
            "tool.completed",
            "MCP tool call",
            encodeJsonString({
              itemType: "mcp_tool_call",
              status: "completed",
              data: { item: { type: "mcpToolCall", server: "custom", error: { message: "boom" } } },
            }),
            5,
          ],
          [
            "fail-mcp-is-error",
            "tool.completed",
            "MCP tool call",
            encodeJsonString({
              itemType: "mcp_tool_call",
              status: "completed",
              data: { item: { type: "mcpToolCall", server: "custom", result: { isError: true } } },
            }),
            6,
          ],
          [
            "fail-codex-apps-nested",
            "tool.completed",
            "MCP tool call",
            encodeJsonString({
              itemType: "mcp_tool_call",
              status: "completed",
              data: {
                item: {
                  type: "mcpToolCall",
                  server: "codex_apps",
                  tool: "video_understanding.get_metadata",
                  result: {
                    structuredContent: {
                      isError: true,
                      content: [{ type: "text", text: "expired" }],
                    },
                  },
                },
              },
            }),
            7,
          ],
          [
            "ok-other-server-nested",
            "tool.completed",
            "MCP tool call",
            encodeJsonString({
              itemType: "mcp_tool_call",
              status: "completed",
              data: {
                item: {
                  type: "mcpToolCall",
                  server: "other_server",
                  result: {
                    structuredContent: {
                      isError: true,
                      content: [{ type: "text", text: "ignored unless codex_apps" }],
                    },
                  },
                },
              },
            }),
            8,
          ],
          [
            "fail-gemini-snake-exit",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: {
                kind: "execute",
                command: "rg foo src",
                rawOutput: {
                  output: "Command exited with code 127.",
                  outputTruncated: false,
                  exit_code: 127,
                },
              },
            }),
            9,
          ],
          [
            "fail-gemini-neg-exit",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: {
                kind: "execute",
                rawOutput: { output: "Command was terminated.", exit_code: -1 },
              },
            }),
            10,
          ],
          [
            "ok-gemini-zero-exit",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: {
                kind: "execute",
                rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
              },
            }),
            11,
          ],
          [
            "ok-gemini-non-integer-exit",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: {
                kind: "execute",
                rawOutput: { output: "malformed", exit_code: 1.5 },
              },
            }),
            12,
          ],
          [
            "ok-gemini-unsafe-integer-exit",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: {
                kind: "execute",
                rawOutput: { output: "malformed", exit_code: 9007199254740992 },
              },
            }),
            13,
          ],
          [
            "ok-gemini-zero-precedence",
            "tool.completed",
            "Ran command",
            encodeJsonString({
              itemType: "command_execution",
              status: "completed",
              data: {
                exitCode: 0,
                rawOutput: { output: "ignored", exit_code: 1 },
              },
            }),
            14,
          ],
        ] as const;

        for (const [id, kind, summary, payloadJson, sequence] of rows) {
          yield* sql`INSERT INTO projection_thread_activities
            (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
            VALUES (${id},${threadId},${turnId},'tool',${kind},${summary},${payloadJson},${sequence},${timestamp(sequence)})`;
        }

        const presence = yield* query.getThreadTurnWorkLogPresence({
          threadId,
          turnIds: [turnId],
          workRanges: [{ turnId, workRange }],
        });
        assert.equal(presence.workSummaries?.[0]?.totalCount, 14);
        assert.equal(presence.workSummaries?.[0]?.failedCount, 8);

        const failedPage = yield* query.getThreadTurnActivityPage({
          threadId,
          turnId,
          workRange,
          offset: 0,
          limit: 10,
          failedOnly: true,
        });
        assert.equal(failedPage.failedOnly, true);
        assert.equal(failedPage.totalCount, 14);
        assert.equal(failedPage.failedCount, 8);
        assert.deepStrictEqual(
          failedPage.activities.map((row) => row.id),
          [
            "fail-cmd-exit",
            "fail-cmd-status",
            "fail-file-change",
            "fail-mcp-error",
            "fail-mcp-is-error",
            "fail-codex-apps-nested",
            "fail-gemini-snake-exit",
            "fail-gemini-neg-exit",
          ].map((id) => EventId.make(id)),
        );
      }),
  );

  it.effect("names each preview row by what it was asked to do, never by its output", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      const turnId = TurnId.make("range-invocations");
      const command = { itemType: "command_execution", toolName: "Bash", toolCallId: "toolu_1" };
      // Payloads copied from the shapes each provider saves.
      const cases: ReadonlyArray<readonly [payload: object, expected: object]> = [
        [
          claudeCommandPayload({ command: "git status", description: "Check the tree" }),
          { ...command, detail: "Check the tree" },
        ],
        [
          claudeCommandPayload({ command: "git status\n--short" }),
          { ...command, detail: "git status --short" },
        ],
        [claudeCommandPayload({}), command],
        [
          {
            itemType: "command_execution",
            data: {
              item: { command: `/bin/zsh -lc "rg 'x'"`, aggregatedOutput: "private-output" },
            },
          },
          { itemType: "command_execution", detail: "rg 'x'" },
        ],
        [
          {
            itemType: "file_change",
            data: {
              item: {
                changes: [
                  { path: "/repo/a.ts", diff: "private-diff" },
                  { path: "/repo/b.ts", diff: "private-diff" },
                  { path: "/repo/c.ts", diff: "private-diff" },
                ],
              },
            },
          },
          { itemType: "file_change", detail: "/repo/a.ts +2" },
        ],
        [
          {
            itemType: "file_change",
            data: { item: { changes: [{ path: "/repo/a.ts", diff: "private-diff" }] } },
          },
          { itemType: "file_change", detail: "/repo/a.ts" },
        ],
        [
          {
            itemType: "mcp_tool_call",
            detail: 'cafe-code.get_thread: {"threadId":"a"}',
            data: { item: { server: "cafe-code", tool: "get_thread", result: "private-result" } },
          },
          {
            itemType: "mcp_tool_call",
            toolName: "cafe-code.get_thread",
            detail: 'cafe-code.get_thread: {"threadId":"a"}',
          },
        ],
        // ACP repeats a command's output in its detail.
        [
          {
            itemType: "dynamic_tool_call",
            detail: "private-output",
            data: { command: "yarn test", rawOutput: "private-output" },
          },
          { itemType: "dynamic_tool_call", detail: "yarn test" },
        ],
        [
          {
            itemType: "web_search",
            detail: "'1G+1U'",
            data: {
              item: {
                type: "webSearch",
                query: "'1G+1U'",
                action: { type: "findInPage", pattern: "1G+1U", url: null },
                results: [{ snippet: "private-result" }],
              },
            },
          },
          { itemType: "web_search", webAction: "findInPage", detail: "1G+1U" },
        ],
        [
          {
            itemType: "web_search",
            detail: "https://example.org/guide?token=private",
            data: {
              item: {
                type: "webSearch",
                action: { type: "openPage", url: "https://example.org/guide?token=private" },
              },
            },
          },
          { itemType: "web_search", webAction: "openPage", detail: "https://example.org/guide" },
        ],
        // A literal find pattern must not pass through shell exit-code stripping.
        [
          {
            itemType: "web_search",
            data: {
              item: {
                type: "webSearch",
                action: { type: "findInPage", pattern: "build <exited with exit code 1>" },
              },
            },
          },
          {
            itemType: "web_search",
            webAction: "findInPage",
            detail: "build <exited with exit code 1>",
          },
        ],
        [
          {
            itemType: "web_search",
            detail: "first ...",
            data: {
              item: {
                type: "webSearch",
                action: { type: "search", query: null, queries: ["first", "second", "third"] },
              },
            },
          },
          { itemType: "web_search", webAction: "search", detail: "first · second · third" },
        ],
        [
          {
            itemType: "web_search",
            data: { item: { type: "webSearch", query: "", action: { type: "other" } } },
          },
          { itemType: "web_search", webAction: "browse" },
        ],
        // A last ACP update with only a result saves that result as the detail.
        [
          {
            itemType: "web_search",
            detail: "private-output\nprivate-line",
            data: {
              rawInput: { pattern: "needle", path: "/repo" },
              content: [
                { type: "content", content: { type: "text", text: "\n private-output" } },
                { type: "content", content: { type: "text", text: "private-line" } },
              ],
            },
          },
          { itemType: "web_search", detail: "needle" },
        ],
        [
          {
            itemType: "dynamic_tool_call",
            detail: "/repo/a.ts",
            data: {
              content: [
                { type: "diff", path: "/repo/a.ts", newText: "private-diff" },
                { type: "content", content: { type: "text", text: "private-output" } },
              ],
            },
          },
          { itemType: "dynamic_tool_call", detail: "/repo/a.ts" },
        ],
        [
          {
            itemType: "dynamic_tool_call",
            detail: "Look up a page",
            data: { content: "private-output" },
          },
          { itemType: "dynamic_tool_call", detail: "Look up a page" },
        ],
        // OpenCode saves every finished tool's output or error as its detail.
        [
          {
            itemType: "command_execution",
            detail: "private-output",
            data: {
              tool: "bash",
              state: {
                status: "completed",
                title: "List files",
                input: { command: "ls -la" },
                output: "private-output",
              },
            },
          },
          { itemType: "command_execution", toolName: "bash", detail: "ls -la" },
        ],
        [
          {
            itemType: "dynamic_tool_call",
            detail: "private-output",
            data: {
              tool: "read",
              state: {
                status: "completed",
                title: "src/app.ts",
                input: { filePath: "/repo/src/app.ts" },
                output: "private-output",
              },
            },
          },
          { itemType: "dynamic_tool_call", toolName: "read", detail: "src/app.ts" },
        ],
        [
          {
            itemType: "dynamic_tool_call",
            detail: "private-error",
            data: { tool: "read", state: { status: "error", input: {}, error: "private-error" } },
          },
          { itemType: "dynamic_tool_call", toolName: "read" },
        ],
        [{ itemType: "added_later", data: { toolName: "not a name" } }, {}],
      ];
      for (const [index, [payload]] of cases.entries()) {
        const id = `invocation-${index}`;
        yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${id},${threadId},${turnId},'tool','tool.completed','Work',${encodeJsonString(payload)},${index},${timestamp(index)})`;
      }
      const result = yield* query.getThreadTurnWorkLogPresence({
        threadId,
        turnIds: [turnId],
        // One row for each range, so every shape is in its own preview.
        workRanges: cases.map((_, index) => ({
          turnId,
          workRange: { startAt: timestamp(index), endAt: timestamp(index + 1) },
        })),
      });
      const rows = result.workSummaries?.flatMap((summary) => summary.preview);
      assert.lengthOf(rows ?? [], cases.length);
      for (const [index, [, expected]] of cases.entries()) {
        assert.deepStrictEqual<object | undefined>(rows?.[index], {
          id: EventId.make(`invocation-${index}`),
          createdAt: timestamp(index),
          kind: "tool.completed",
          failed: false,
          label: "Work",
          ...expected,
        });
      }
      assert.isFalse(encodeJsonString(result).includes("private"));
    }),
  );

  it.effect("keeps invalid native ids separate even when a matching legacy item id exists", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const query = yield* ProjectionSnapshotQuery;
      const turnId = TurnId.make("range-identity");
      // An invalid nonblank explicit id must not silently borrow itemId.
      // The final pair is exactly at the UTF-16 limit and therefore folds.
      for (const [index, toolCallId] of [
        "bad\u0000id",
        "bad\u202eid",
        "🫖".repeat(2049),
        "🫖".repeat(2048),
      ].entries()) {
        const payload = encodeJsonString({ itemId: "legacy", data: { toolCallId } });
        yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES
            (${"range-id-start-" + index},${threadId},${turnId},'tool','tool.updated','Tool',${payload},1,${timestamp(1)}),
            (${"range-id-end-" + index},${threadId},${turnId},'tool','tool.completed','Tool',${payload},2,${timestamp(2)})`;
      }
      const page = yield* query.getThreadTurnActivityPage({
        threadId,
        turnId,
        workRange: { startAt: null, endAt: null },
        offset: 0,
        limit: 8,
      });
      assert.equal(page.totalCount, 7);
      assert.deepStrictEqual(
        page.activities.map(({ id }) => id),
        [
          "range-id-start-0",
          "range-id-start-1",
          "range-id-start-2",
          "range-id-end-0",
          "range-id-end-1",
          "range-id-end-2",
          "range-id-end-3",
        ],
      );
    }),
  );

  it.effect(
    "suppresses only an exact Codex start receipt with validated settings across blocks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        const turnId = TurnId.make("range-ack");
        const workRange = { startAt: timestamp(2), endAt: null };
        const page = () =>
          query.getThreadTurnActivityPage({ threadId, turnId, workRange, offset: 0, limit: 6 });
        yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
        VALUES
          ('range-config',${threadId},${turnId},'info','provider.turn.configuration','Settings','{"turnConfiguration":{"provider":"codex"}}',1,${timestamp(1)}),
          ('range-ack',${threadId},${turnId},'info','task.progress','ACK','{"taskId":"codex-turn-start:range-ack"}',2,${timestamp(2)}),
          ('range-other-ack',${threadId},${turnId},'info','task.progress','Other','{"taskId":"codex-turn-start:other"}',3,${timestamp(3)})`;
        assert.equal((yield* page()).totalCount, 2);
        yield* sql`UPDATE projection_thread_activities SET payload_json = ${encodeJsonString({
          turnConfiguration: {
            version: 1,
            provider: "codex",
            providerInstanceId: "codex",
            providerDisplayName: "Codex",
            runtimeMode: "full-access",
            settingsSource: "submitted",
          },
        })} WHERE activity_id = 'range-config'`;
        assert.deepStrictEqual(
          (yield* page()).activities.map(({ id }) => id),
          ["range-other-ack"],
        );
      }),
  );

  it.effect(
    "recovers Antigravity/ACP call_mcp_tool labels, tool names, and redacted previews in saved work-log summaries",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const query = yield* ProjectionSnapshotQuery;
        const turnId = TurnId.make("range-acp-mcp");
        const rows: ReadonlyArray<[string, string, string, Record<string, unknown>]> = [
          [
            "acp-mcp-legacy-args",
            "tool.completed",
            "Ran command",
            {
              itemId: "call_1",
              itemType: "command_execution",
              status: "failed",
              title: "Ran command",
              data: {
                toolCallId: "call_1",
                kind: "execute",
                rawInput: {
                  ServerName: "colaboratory",
                  ToolName: "create_runtime",
                  Arguments: {
                    runtime: { accelerator: "L4" },
                    apiKey: "sk-example-secret-value-1234567890",
                  },
                },
                rawOutput: "private-bad-gateway-output",
              },
            },
          ],
          [
            "acp-mcp-legacy-empty",
            "tool.completed",
            "Ran command",
            {
              itemId: "call_2",
              itemType: "command_execution",
              status: "completed",
              title: "Ran command",
              data: {
                toolCallId: "call_2",
                kind: "execute",
                rawInput: {
                  ServerName: "colaboratory",
                  ToolName: "list_runtimes",
                  Arguments: {},
                },
              },
            },
          ],
          [
            "acp-mcp-legacy-cafe",
            "tool.completed",
            "Ran command",
            {
              itemId: "call_3",
              itemType: "command_execution",
              status: "completed",
              title: "Ran command",
              data: {
                toolCallId: "call_3",
                kind: "execute",
                rawInput: {
                  ServerName: "cafe-code-7c4fe63770524b23",
                  ToolName: "get_thread",
                  Arguments: { messageLimit: 20 },
                },
              },
            },
          ],
          [
            "acp-mcp-new",
            "tool.completed",
            "MCP tool call",
            {
              itemId: "call_4",
              itemType: "mcp_tool_call",
              status: "completed",
              title: "MCP tool call",
              detail: "cafe-code-7c4fe63770524b23.get_cafe_context",
              data: {
                toolCallId: "call_4",
                kind: "execute",
                rawInput: {
                  ServerName: "cafe-code-7c4fe63770524b23",
                  ToolName: "get_cafe_context",
                  Arguments: {},
                },
              },
            },
          ],
          [
            "acp-shell-with-extra-keys",
            "tool.completed",
            "Ran command",
            {
              itemId: "call_5",
              itemType: "command_execution",
              status: "completed",
              title: "Ran command",
              detail: "colab usage",
              data: {
                toolCallId: "call_5",
                kind: "execute",
                command: "colab usage",
                rawInput: {
                  CommandLine: "colab usage",
                  ServerName: "colaboratory",
                  ToolName: "list_runtimes",
                },
              },
            },
          ],
        ];
        for (const [index, [id, kind, summary, payload]] of rows.entries()) {
          yield* sql`INSERT INTO projection_thread_activities
            (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
            VALUES (${id},${threadId},${turnId},'tool',${kind},${summary},${encodeJsonString(payload)},${index},${timestamp(index)})`;
        }
        const result = yield* query.getThreadTurnWorkLogPresence({
          threadId,
          turnIds: [turnId],
          workRanges: [{ turnId, workRange: { startAt: null, endAt: null } }],
        });
        const summary = result.workSummaries?.[0];
        assert.equal(summary?.totalCount, 5);
        assert.equal(summary?.failedCount, 1);
        assert.deepStrictEqual(summary?.preview, [
          {
            id: EventId.make("acp-mcp-legacy-args"),
            kind: "tool.completed",
            createdAt: timestamp(0),
            failed: true,
            label: "MCP tool call",
            toolCallId: "call_1",
            itemType: "mcp_tool_call",
            toolName: "colaboratory.create_runtime",
            detail:
              'colaboratory.create_runtime: {"runtime":{"accelerator":"L4"},"apiKey":"[redacted]"}',
          },
          {
            id: EventId.make("acp-mcp-legacy-empty"),
            kind: "tool.completed",
            createdAt: timestamp(1),
            failed: false,
            label: "MCP tool call",
            toolCallId: "call_2",
            itemType: "mcp_tool_call",
            toolName: "colaboratory.list_runtimes",
            detail: "colaboratory.list_runtimes",
          },
          {
            id: EventId.make("acp-mcp-legacy-cafe"),
            kind: "tool.completed",
            createdAt: timestamp(2),
            failed: false,
            label: "MCP tool call",
            toolCallId: "call_3",
            itemType: "mcp_tool_call",
            toolName: "cafe-code-7c4fe63770524b23.get_thread",
            detail: 'cafe-code-7c4fe63770524b23.get_thread: {"messageLimit":20}',
          },
          {
            id: EventId.make("acp-mcp-new"),
            kind: "tool.completed",
            createdAt: timestamp(3),
            failed: false,
            label: "MCP tool call",
            toolCallId: "call_4",
            itemType: "mcp_tool_call",
            toolName: "cafe-code-7c4fe63770524b23.get_cafe_context",
            detail: "cafe-code-7c4fe63770524b23.get_cafe_context",
          },
          {
            id: EventId.make("acp-shell-with-extra-keys"),
            kind: "tool.completed",
            createdAt: timestamp(4),
            failed: false,
            label: "Ran command",
            toolCallId: "call_5",
            itemType: "command_execution",
            detail: "colab usage",
          },
        ]);
        assert.isFalse(encodeJsonString(summary).includes("sk-example-secret"));
        assert.isFalse(encodeJsonString(summary).includes("private-bad-gateway-output"));
      }),
  );
});
