import {
  CheckpointRef,
  CommandId,
  CorrelationId,
  EventId,
  FollowUpQueueItemId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  OrchestrationProposedPlanId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import {
  ORCHESTRATION_PROJECTOR_NAMES,
  OrchestrationProjectionPipelineLive,
} from "./ProjectionPipeline.ts";

type NewOrchestrationEvent = Omit<OrchestrationEvent, "sequence">;

const makeReplayTestLayer = (prefix: string) =>
  OrchestrationProjectionPipelineLive.pipe(
    Layer.provideMerge(OrchestrationEventStoreLive),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(SqlitePersistenceTest),
    Layer.provideMerge(NodeServices.layer),
  );

const exists = (filePath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const fileInfo = yield* Effect.result(fileSystem.stat(filePath));
    return fileInfo._tag === "Success";
  });

const readAllProjectionTables = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const projects = yield* sql<{
      readonly projectId: string;
      readonly title: string;
      readonly workspaceRoot: string;
      readonly updatedAt: string;
      readonly deletedAt: string | null;
    }>`
      SELECT
        project_id AS "projectId",
        title,
        workspace_root AS "workspaceRoot",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM projection_projects
      ORDER BY project_id ASC
    `;
    const threads = yield* sql<{
      readonly threadId: string;
      readonly projectId: string | null;
      readonly title: string;
      readonly latestTurnId: string | null;
      readonly latestUserMessageAt: string | null;
      readonly pendingApprovalCount: number;
      readonly pendingUserInputCount: number;
      readonly hasActionableProposedPlan: number;
      readonly updatedAt: string;
      readonly deletedAt: string | null;
    }>`
      SELECT
        thread_id AS "threadId",
        project_id AS "projectId",
        title,
        latest_turn_id AS "latestTurnId",
        latest_user_message_at AS "latestUserMessageAt",
        pending_approval_count AS "pendingApprovalCount",
        pending_user_input_count AS "pendingUserInputCount",
        has_actionable_proposed_plan AS "hasActionableProposedPlan",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM projection_threads
      ORDER BY thread_id ASC
    `;
    const messages = yield* sql<{
      readonly threadId: string;
      readonly messageId: string;
      readonly turnId: string | null;
      readonly role: string;
      readonly text: string;
      readonly attachmentsJson: string | null;
      readonly isStreaming: number;
      readonly createdAt: string;
      readonly updatedAt: string;
    }>`
      SELECT
        thread_id AS "threadId",
        message_id AS "messageId",
        turn_id AS "turnId",
        role,
        text,
        attachments_json AS "attachmentsJson",
        is_streaming AS "isStreaming",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM projection_thread_messages
      ORDER BY thread_id ASC, created_at ASC, message_id ASC
    `;
    const turns = yield* sql<{
      readonly threadId: string;
      readonly turnId: string | null;
      readonly pendingMessageId: string | null;
      readonly assistantMessageId: string | null;
      readonly state: string;
      readonly requestedAt: string;
      readonly startedAt: string | null;
      readonly completedAt: string | null;
      readonly checkpointTurnCount: number | null;
      readonly checkpointRef: string | null;
      readonly checkpointStatus: string | null;
    }>`
      SELECT
        thread_id AS "threadId",
        turn_id AS "turnId",
        pending_message_id AS "pendingMessageId",
        assistant_message_id AS "assistantMessageId",
        state,
        requested_at AS "requestedAt",
        started_at AS "startedAt",
        completed_at AS "completedAt",
        checkpoint_turn_count AS "checkpointTurnCount",
        checkpoint_ref AS "checkpointRef",
        checkpoint_status AS "checkpointStatus"
      FROM projection_turns
      ORDER BY thread_id ASC, COALESCE(turn_id, '') ASC, requested_at ASC
    `;
    const proposedPlans = yield* sql<{
      readonly planId: string;
      readonly threadId: string;
      readonly turnId: string | null;
      readonly planMarkdown: string;
      readonly implementedAt: string | null;
      readonly implementationThreadId: string | null;
    }>`
      SELECT
        plan_id AS "planId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        plan_markdown AS "planMarkdown",
        implemented_at AS "implementedAt",
        implementation_thread_id AS "implementationThreadId"
      FROM projection_thread_proposed_plans
      ORDER BY thread_id ASC, plan_id ASC
    `;
    const activities = yield* sql<{
      readonly activityId: string;
      readonly threadId: string;
      readonly turnId: string | null;
      readonly tone: string;
      readonly kind: string;
      readonly summary: string;
      readonly payloadJson: string;
      readonly sequence: number | null;
      readonly createdAt: string;
    }>`
      SELECT
        activity_id AS "activityId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        tone,
        kind,
        summary,
        payload_json AS "payloadJson",
        sequence,
        created_at AS "createdAt"
      FROM projection_thread_activities
      ORDER BY thread_id ASC, sequence ASC, activity_id ASC
    `;
    const sessions = yield* sql<{
      readonly threadId: string;
      readonly status: string;
      readonly providerName: string | null;
      readonly activeTurnId: string | null;
      readonly lastError: string | null;
      readonly updatedAt: string;
    }>`
      SELECT
        thread_id AS "threadId",
        status,
        provider_name AS "providerName",
        active_turn_id AS "activeTurnId",
        last_error AS "lastError",
        updated_at AS "updatedAt"
      FROM projection_thread_sessions
      ORDER BY thread_id ASC
    `;
    const goals = yield* sql<{
      readonly threadId: string;
      readonly objective: string;
      readonly status: string;
      readonly tokenBudget: number | null;
      readonly tokensUsed: number;
      readonly timeUsedSeconds: number;
      readonly createdAt: string;
      readonly updatedAt: string;
    }>`
      SELECT
        thread_id AS "threadId",
        objective,
        status,
        token_budget AS "tokenBudget",
        tokens_used AS "tokensUsed",
        time_used_seconds AS "timeUsedSeconds",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM projection_thread_goals
      ORDER BY thread_id ASC
    `;
    const pendingApprovals = yield* sql<{
      readonly requestId: string;
      readonly threadId: string;
      readonly turnId: string | null;
      readonly status: string;
      readonly decision: string | null;
      readonly createdAt: string;
      readonly resolvedAt: string | null;
    }>`
      SELECT
        request_id AS "requestId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        status,
        decision,
        created_at AS "createdAt",
        resolved_at AS "resolvedAt"
      FROM projection_pending_approvals
      ORDER BY request_id ASC
    `;
    const contextBootstraps = yield* sql<{
      readonly threadId: string;
      readonly pending: number;
    }>`
      SELECT
        thread_id AS "threadId",
        pending
      FROM projection_thread_context_bootstraps
      ORDER BY thread_id ASC
    `;
    const checkpointWorkspaceFences = yield* sql<{
      readonly threadId: string;
      readonly invalidThroughTurnCount: number;
      readonly associationSequence: number;
      readonly changedAt: string;
    }>`
      SELECT
        thread_id AS "threadId",
        invalid_through_turn_count AS "invalidThroughTurnCount",
        association_sequence AS "associationSequence",
        changed_at AS "changedAt"
      FROM thread_checkpoint_workspace_fences
      ORDER BY thread_id ASC
    `;
    const checkpointRetiredTurns = yield* sql<{
      readonly threadId: string;
      readonly turnId: string;
    }>`
      SELECT
        thread_id AS "threadId",
        turn_id AS "turnId"
      FROM thread_checkpoint_retired_turns
      ORDER BY thread_id ASC, turn_id ASC
    `;
    const checkpointRequestEpochs = yield* sql<{
      readonly threadId: string;
      readonly messageId: string;
      readonly associationSequence: number;
    }>`
      SELECT
        thread_id AS "threadId",
        message_id AS "messageId",
        association_sequence AS "associationSequence"
      FROM thread_checkpoint_request_epochs
      ORDER BY thread_id ASC, message_id ASC
    `;
    const projectionState = yield* sql<{
      readonly projector: string;
      readonly lastAppliedSequence: number;
      readonly updatedAt: string;
    }>`
      SELECT
        projector,
        last_applied_sequence AS "lastAppliedSequence",
        updated_at AS "updatedAt"
      FROM projection_state
      ORDER BY projector ASC
    `;

    return {
      projects,
      threads,
      messages,
      turns,
      proposedPlans,
      activities,
      sessions,
      goals,
      pendingApprovals,
      contextBootstraps,
      checkpointWorkspaceFences,
      checkpointRetiredTurns,
      checkpointRequestEpochs,
      projectionState,
    };
  });

const runLiveAndCleanBootstrap = (prefix: string, events: ReadonlyArray<NewOrchestrationEvent>) =>
  Effect.gen(function* () {
    const live = yield* Effect.gen(function* () {
      const pipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      for (const event of events) {
        const saved = yield* eventStore.append(event);
        yield* pipeline.projectEvent(saved);
      }
      return yield* readAllProjectionTables(sql);
    }).pipe(Effect.provide(Layer.fresh(makeReplayTestLayer(`${prefix}-live-`))));

    const bootstrapped = yield* Effect.gen(function* () {
      const pipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      for (const event of events) {
        yield* eventStore.append(event);
      }
      yield* pipeline.bootstrap;
      return yield* readAllProjectionTables(sql);
    }).pipe(Effect.provide(Layer.fresh(makeReplayTestLayer(`${prefix}-bootstrap-`))));

    return { live, bootstrapped };
  });

const makeRealEightRevertEvents = (): ReadonlyArray<NewOrchestrationEvent> => [
  {
    type: "project.created",
    eventId: EventId.make("evt-revert-1"),
    aggregateKind: "project",
    aggregateId: ProjectId.make("project-revert"),
    occurredAt: "2026-02-26T12:00:00.000Z",
    commandId: CommandId.make("cmd-revert-1"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-1"),
    metadata: {},
    payload: {
      projectId: ProjectId.make("project-revert"),
      title: "Project Revert",
      workspaceRoot: "/tmp/project-revert",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-02-26T12:00:00.000Z",
      updatedAt: "2026-02-26T12:00:00.000Z",
    },
  },
  {
    type: "thread.created",
    eventId: EventId.make("evt-revert-2"),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-revert"),
    occurredAt: "2026-02-26T12:00:01.000Z",
    commandId: CommandId.make("cmd-revert-2"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-2"),
    metadata: {},
    payload: {
      threadId: ThreadId.make("thread-revert"),
      projectId: ProjectId.make("project-revert"),
      title: "Thread Revert",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      createdAt: "2026-02-26T12:00:01.000Z",
      updatedAt: "2026-02-26T12:00:01.000Z",
    },
  },
  {
    type: "thread.turn-diff-completed",
    eventId: EventId.make("evt-revert-3"),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-revert"),
    occurredAt: "2026-02-26T12:00:02.000Z",
    commandId: CommandId.make("cmd-revert-3"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-3"),
    metadata: {},
    payload: {
      threadId: ThreadId.make("thread-revert"),
      turnId: TurnId.make("turn-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-revert/turn/1"),
      status: "ready",
      files: [],
      assistantMessageId: MessageId.make("assistant-keep"),
      completedAt: "2026-02-26T12:00:02.000Z",
    },
  },
  {
    type: "thread.message-sent",
    eventId: EventId.make("evt-revert-4"),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-revert"),
    occurredAt: "2026-02-26T12:00:02.100Z",
    commandId: CommandId.make("cmd-revert-4"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-4"),
    metadata: {},
    payload: {
      threadId: ThreadId.make("thread-revert"),
      messageId: MessageId.make("assistant-keep"),
      role: "assistant",
      text: "kept",
      turnId: TurnId.make("turn-1"),
      streaming: false,
      createdAt: "2026-02-26T12:00:02.100Z",
      updatedAt: "2026-02-26T12:00:02.100Z",
    },
  },
  {
    type: "thread.turn-diff-completed",
    eventId: EventId.make("evt-revert-5"),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-revert"),
    occurredAt: "2026-02-26T12:00:03.000Z",
    commandId: CommandId.make("cmd-revert-5"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-5"),
    metadata: {},
    payload: {
      threadId: ThreadId.make("thread-revert"),
      turnId: TurnId.make("turn-2"),
      checkpointTurnCount: 2,
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-revert/turn/2"),
      status: "ready",
      files: [],
      assistantMessageId: MessageId.make("assistant-remove"),
      completedAt: "2026-02-26T12:00:03.000Z",
    },
  },
  {
    type: "thread.message-sent",
    eventId: EventId.make("evt-revert-6"),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-revert"),
    occurredAt: "2026-02-26T12:00:03.050Z",
    commandId: CommandId.make("cmd-revert-6"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-6"),
    metadata: {},
    payload: {
      threadId: ThreadId.make("thread-revert"),
      messageId: MessageId.make("user-remove"),
      role: "user",
      text: "removed",
      turnId: TurnId.make("turn-2"),
      streaming: false,
      createdAt: "2026-02-26T12:00:03.050Z",
      updatedAt: "2026-02-26T12:00:03.050Z",
    },
  },
  {
    type: "thread.message-sent",
    eventId: EventId.make("evt-revert-7"),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-revert"),
    occurredAt: "2026-02-26T12:00:03.100Z",
    commandId: CommandId.make("cmd-revert-7"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-7"),
    metadata: {},
    payload: {
      threadId: ThreadId.make("thread-revert"),
      messageId: MessageId.make("assistant-remove"),
      role: "assistant",
      text: "removed",
      turnId: TurnId.make("turn-2"),
      streaming: false,
      createdAt: "2026-02-26T12:00:03.100Z",
      updatedAt: "2026-02-26T12:00:03.100Z",
    },
  },
  {
    type: "thread.reverted",
    eventId: EventId.make("evt-revert-8"),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-revert"),
    occurredAt: "2026-02-26T12:00:04.000Z",
    commandId: CommandId.make("cmd-revert-8"),
    causationEventId: null,
    correlationId: CorrelationId.make("cmd-revert-8"),
    metadata: {},
    payload: {
      threadId: ThreadId.make("thread-revert"),
      turnCount: 1,
    },
  },
];

it.effect(
  "keeps assistant-keep and matches live projection on clean bootstrap for the 8-event revert fixture",
  () =>
    Effect.gen(function* () {
      const { live, bootstrapped } = yield* runLiveAndCleanBootstrap(
        "replay-parity-8-events",
        makeRealEightRevertEvents(),
      );

      assert.deepEqual(
        live.messages.map((row) => ({
          messageId: row.messageId,
          turnId: row.turnId,
          role: row.role,
        })),
        [{ messageId: "assistant-keep", turnId: "turn-1", role: "assistant" }],
      );
      assert.deepEqual(bootstrapped, live);
    }),
);

it.effect(
  "matches live projection on clean bootstrap for revert followed by later turns, plans, activities, and a second revert",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-revert");
      const baseEvents = makeRealEightRevertEvents();
      const events: Array<NewOrchestrationEvent> = [
        ...baseEvents.slice(0, 4),
        {
          type: "thread.proposed-plan-upserted",
          eventId: EventId.make("evt-revert-plan-1"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:02.200Z",
          commandId: CommandId.make("cmd-revert-plan-1"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-plan-1"),
          metadata: {},
          payload: {
            threadId,
            proposedPlan: {
              id: OrchestrationProposedPlanId.make("plan-keep"),
              turnId: TurnId.make("turn-1"),
              planMarkdown: "# Plan Keep",
              implementedAt: null,
              implementationThreadId: null,
              createdAt: "2026-02-26T12:00:02.200Z",
              updatedAt: "2026-02-26T12:00:02.200Z",
            },
          },
        },
        {
          type: "thread.activity-appended",
          eventId: EventId.make("evt-revert-act-1"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:02.300Z",
          commandId: CommandId.make("cmd-revert-act-1"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-act-1"),
          metadata: {},
          payload: {
            threadId,
            activity: {
              id: EventId.make("act-keep"),
              turnId: TurnId.make("turn-1"),
              tone: "info",
              kind: "tool.completed",
              summary: "Kept activity",
              payload: {},
              createdAt: "2026-02-26T12:00:02.300Z",
            },
          },
        },
        ...baseEvents.slice(4, 7),
        {
          type: "thread.proposed-plan-upserted",
          eventId: EventId.make("evt-revert-plan-2"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:03.200Z",
          commandId: CommandId.make("cmd-revert-plan-2"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-plan-2"),
          metadata: {},
          payload: {
            threadId,
            proposedPlan: {
              id: OrchestrationProposedPlanId.make("plan-remove"),
              turnId: TurnId.make("turn-2"),
              planMarkdown: "# Plan Remove",
              implementedAt: null,
              implementationThreadId: null,
              createdAt: "2026-02-26T12:00:03.200Z",
              updatedAt: "2026-02-26T12:00:03.200Z",
            },
          },
        },
        {
          type: "thread.activity-appended",
          eventId: EventId.make("evt-revert-act-2"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:03.300Z",
          commandId: CommandId.make("cmd-revert-act-2"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-act-2"),
          metadata: {},
          payload: {
            threadId,
            activity: {
              id: EventId.make("act-remove"),
              turnId: TurnId.make("turn-2"),
              tone: "info",
              kind: "tool.completed",
              summary: "Removed activity",
              payload: {},
              createdAt: "2026-02-26T12:00:03.300Z",
            },
          },
        },
        ...baseEvents.slice(7, 8),
        {
          type: "thread.message-sent",
          eventId: EventId.make("evt-revert-9"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:04.500Z",
          commandId: CommandId.make("cmd-revert-9"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-9"),
          metadata: {},
          payload: {
            threadId,
            messageId: MessageId.make("user-after"),
            role: "user",
            text: "after revert",
            turnId: TurnId.make("turn-3"),
            streaming: false,
            createdAt: "2026-02-26T12:00:04.500Z",
            updatedAt: "2026-02-26T12:00:04.500Z",
          },
        },
        {
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-revert-10"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:05.000Z",
          commandId: CommandId.make("cmd-revert-10"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-10"),
          metadata: {},
          payload: {
            threadId,
            turnId: TurnId.make("turn-3"),
            checkpointTurnCount: 2,
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-revert/turn/2-new"),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("assistant-after"),
            completedAt: "2026-02-26T12:00:05.000Z",
          },
        },
        {
          type: "thread.message-sent",
          eventId: EventId.make("evt-revert-11"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:05.100Z",
          commandId: CommandId.make("cmd-revert-11"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-11"),
          metadata: {},
          payload: {
            threadId,
            messageId: MessageId.make("assistant-after"),
            role: "assistant",
            text: "new turn response",
            turnId: TurnId.make("turn-3"),
            streaming: false,
            createdAt: "2026-02-26T12:00:05.100Z",
            updatedAt: "2026-02-26T12:00:05.100Z",
          },
        },
        {
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-revert-12"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:06.000Z",
          commandId: CommandId.make("cmd-revert-12"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-12"),
          metadata: {},
          payload: {
            threadId,
            turnId: TurnId.make("turn-4"),
            checkpointTurnCount: 3,
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-revert/turn/3"),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("assistant-drop-2"),
            completedAt: "2026-02-26T12:00:06.000Z",
          },
        },
        {
          type: "thread.message-sent",
          eventId: EventId.make("evt-revert-13"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:06.100Z",
          commandId: CommandId.make("cmd-revert-13"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-13"),
          metadata: {},
          payload: {
            threadId,
            messageId: MessageId.make("assistant-drop-2"),
            role: "assistant",
            text: "dropped by second revert",
            turnId: TurnId.make("turn-4"),
            streaming: false,
            createdAt: "2026-02-26T12:00:06.100Z",
            updatedAt: "2026-02-26T12:00:06.100Z",
          },
        },
        {
          type: "thread.reverted",
          eventId: EventId.make("evt-revert-14"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T12:00:07.000Z",
          commandId: CommandId.make("cmd-revert-14"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-revert-14"),
          metadata: {},
          payload: {
            threadId,
            turnCount: 2,
          },
        },
      ];

      const { live, bootstrapped } = yield* runLiveAndCleanBootstrap(
        "replay-parity-later-turns",
        events,
      );

      assert.deepEqual(
        bootstrapped.messages.map((row) => row.messageId),
        ["assistant-keep", "user-after", "assistant-after"],
      );
      assert.deepEqual(
        bootstrapped.proposedPlans.map((row) => row.planId),
        ["plan-keep"],
      );
      assert.deepEqual(
        bootstrapped.activities.map((row) => row.activityId),
        ["act-keep"],
      );
      assert.deepEqual(
        bootstrapped.turns.map((row) => row.turnId),
        ["turn-1", "turn-3"],
      );
      assert.deepEqual(bootstrapped, live);
    }),
);

it.effect(
  "preserves historical cross-projector dependencies across streaming completion, duplication, and project moves",
  () =>
    Effect.gen(function* () {
      const projectA = ProjectId.make("project-hist-a");
      const projectB = ProjectId.make("project-hist-b");
      const sourceThreadId = ThreadId.make("thread-hist-source");
      const copyThreadId = ThreadId.make("thread-hist-copy");
      const streamTurnId = TurnId.make("turn-hist-stream");
      const postCopyTurnId = TurnId.make("turn-hist-post-copy");
      const postMoveTurnId = TurnId.make("turn-hist-post-move");

      const events: ReadonlyArray<NewOrchestrationEvent> = [
        {
          type: "project.created",
          eventId: EventId.make("evt-hist-1"),
          aggregateKind: "project",
          aggregateId: projectA,
          occurredAt: "2026-03-01T10:00:00.000Z",
          commandId: CommandId.make("cmd-hist-1"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-1"),
          metadata: {},
          payload: {
            projectId: projectA,
            title: "Project A",
            workspaceRoot: "/tmp/project-hist-a",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-03-01T10:00:00.000Z",
            updatedAt: "2026-03-01T10:00:00.000Z",
          },
        },
        {
          type: "project.created",
          eventId: EventId.make("evt-hist-2"),
          aggregateKind: "project",
          aggregateId: projectB,
          occurredAt: "2026-03-01T10:00:00.100Z",
          commandId: CommandId.make("cmd-hist-2"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-2"),
          metadata: {},
          payload: {
            projectId: projectB,
            title: "Project B",
            workspaceRoot: "/tmp/project-hist-b",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-03-01T10:00:00.100Z",
            updatedAt: "2026-03-01T10:00:00.100Z",
          },
        },
        {
          type: "thread.created",
          eventId: EventId.make("evt-hist-3"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:01.000Z",
          commandId: CommandId.make("cmd-hist-3"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-3"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            projectId: projectA,
            title: "Source Thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: "2026-03-01T10:00:01.000Z",
            updatedAt: "2026-03-01T10:00:01.000Z",
          },
        },
        {
          type: "thread.created",
          eventId: EventId.make("evt-hist-4"),
          aggregateKind: "thread",
          aggregateId: copyThreadId,
          occurredAt: "2026-03-01T10:00:01.100Z",
          commandId: CommandId.make("cmd-hist-4"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-4"),
          metadata: {},
          payload: {
            threadId: copyThreadId,
            projectId: projectA,
            title: "Copy Thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: "2026-03-01T10:00:01.100Z",
            updatedAt: "2026-03-01T10:00:01.100Z",
          },
        },
        // Running session + multi-chunk streaming deltas BEFORE turn completion.
        // Moving threadTurns ahead of threadMessages in projector-by-projector replay
        // would see streamTurnId as already terminal on delta 1 and drop delta 2.
        {
          type: "thread.session-set",
          eventId: EventId.make("evt-hist-5"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:02.000Z",
          commandId: CommandId.make("cmd-hist-5"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-5"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            session: {
              threadId: sourceThreadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: streamTurnId,
              lastError: null,
              updatedAt: "2026-03-01T10:00:02.000Z",
            },
          },
        },
        {
          type: "thread.message-sent",
          eventId: EventId.make("evt-hist-6"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:02.100Z",
          commandId: CommandId.make("cmd-hist-6"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-6"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            messageId: MessageId.make("msg-stream"),
            role: "assistant",
            text: "Hello",
            turnId: streamTurnId,
            streaming: true,
            createdAt: "2026-03-01T10:00:02.100Z",
            updatedAt: "2026-03-01T10:00:02.100Z",
          },
        },
        {
          type: "thread.message-sent",
          eventId: EventId.make("evt-hist-7"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:02.200Z",
          commandId: CommandId.make("cmd-hist-7"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-7"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            messageId: MessageId.make("msg-stream"),
            role: "assistant",
            text: " world",
            turnId: streamTurnId,
            streaming: true,
            createdAt: "2026-03-01T10:00:02.200Z",
            updatedAt: "2026-03-01T10:00:02.200Z",
          },
        },
        // Session completion closes streaming using existingSession.activeTurnId
        // before threadSessions clears activeTurnId.
        {
          type: "thread.session-set",
          eventId: EventId.make("evt-hist-8"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:03.000Z",
          commandId: CommandId.make("cmd-hist-8"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-8"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            session: {
              threadId: sourceThreadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: "2026-03-01T10:00:03.000Z",
            },
          },
        },
        // Late replayed streaming delta after terminal turn must not append or reopen streaming.
        {
          type: "thread.message-sent",
          eventId: EventId.make("evt-hist-9"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:04.000Z",
          commandId: CommandId.make("cmd-hist-9"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-9"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            messageId: MessageId.make("msg-stream"),
            role: "assistant",
            text: " stale-tail",
            turnId: streamTurnId,
            streaming: true,
            createdAt: "2026-03-01T10:00:04.000Z",
            updatedAt: "2026-03-01T10:00:04.000Z",
          },
        },
        {
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-hist-10"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:04.500Z",
          commandId: CommandId.make("cmd-hist-10"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-10"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            turnId: streamTurnId,
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-hist-source/turn/1"),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("msg-stream"),
            completedAt: "2026-03-01T10:00:04.500Z",
          },
        },
        // Duplicate source BEFORE later turns arrive on source.
        {
          type: "thread.duplicated",
          eventId: EventId.make("evt-hist-11"),
          aggregateKind: "thread",
          aggregateId: copyThreadId,
          occurredAt: "2026-03-01T10:00:05.000Z",
          commandId: CommandId.make("cmd-hist-11"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-11"),
          metadata: {},
          payload: {
            sourceThreadId,
            targetThreadId: copyThreadId,
            duplicatedAt: "2026-03-01T10:00:05.000Z",
          },
        },
        // Accepted context bootstrap on copyThreadId must clear pending=1 created at evt-hist-11.
        {
          type: "thread.activity-appended",
          eventId: EventId.make("evt-hist-12"),
          aggregateKind: "thread",
          aggregateId: copyThreadId,
          occurredAt: "2026-03-01T10:00:05.500Z",
          commandId: CommandId.make("server:context-bootstrap-accepted"),
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId: copyThreadId,
            activity: {
              id: EventId.make("act-copy-bootstrap-accepted"),
              turnId: TurnId.make("turn-copy-first"),
              tone: "info",
              kind: "provider.context.bootstrap.accepted",
              summary: "Context bootstrap accepted",
              payload: { version: 1 },
              createdAt: "2026-03-01T10:00:05.500Z",
            },
          },
        },
        // Post-duplicate turn on source must NOT leak into copyThreadId.
        {
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-hist-13"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:06.000Z",
          commandId: CommandId.make("cmd-hist-13"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-13"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            turnId: postCopyTurnId,
            checkpointTurnCount: 2,
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-hist-source/turn/2"),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("msg-post-copy"),
            completedAt: "2026-03-01T10:00:06.000Z",
          },
        },
        {
          type: "thread.message-sent",
          eventId: EventId.make("evt-hist-14"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:06.100Z",
          commandId: CommandId.make("cmd-hist-14"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-14"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            messageId: MessageId.make("msg-post-copy"),
            role: "assistant",
            text: "only on source",
            turnId: postCopyTurnId,
            streaming: false,
            createdAt: "2026-03-01T10:00:06.100Z",
            updatedAt: "2026-03-01T10:00:06.100Z",
          },
        },
        // Move sourceThreadId to projectB: must retire only prior turns and fence before next turn.
        {
          type: "thread.meta-updated",
          eventId: EventId.make("evt-hist-15"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:07.000Z",
          commandId: CommandId.make("cmd-hist-15"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-15"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            projectId: projectB,
            updatedAt: "2026-03-01T10:00:07.000Z",
          },
        },
        {
          type: "thread.turn-start-requested",
          eventId: EventId.make("evt-hist-16"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:08.000Z",
          commandId: CommandId.make("cmd-hist-16"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-16"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            messageId: MessageId.make("msg-post-move-user"),
            runtimeMode: "full-access",
            createdAt: "2026-03-01T10:00:08.000Z",
          },
        },
        {
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-hist-17"),
          aggregateKind: "thread",
          aggregateId: sourceThreadId,
          occurredAt: "2026-03-01T10:00:09.000Z",
          commandId: CommandId.make("cmd-hist-17"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-hist-17"),
          metadata: {},
          payload: {
            threadId: sourceThreadId,
            turnId: postMoveTurnId,
            checkpointTurnCount: 3,
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-hist-source/turn/3"),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("msg-post-move-assistant"),
            completedAt: "2026-03-01T10:00:09.000Z",
          },
        },
      ];

      const { live, bootstrapped } = yield* runLiveAndCleanBootstrap(
        "replay-parity-historical-deps",
        events,
      );

      const streamMessage = bootstrapped.messages.find(
        (row) => row.threadId === sourceThreadId && row.messageId === "msg-stream",
      );
      assert.deepEqual(streamMessage, {
        threadId: sourceThreadId,
        messageId: "msg-stream",
        turnId: streamTurnId,
        role: "assistant",
        text: "Hello world",
        attachmentsJson: null,
        isStreaming: 0,
        createdAt: "2026-03-01T10:00:02.100Z",
        updatedAt: "2026-03-01T10:00:03.000Z",
      });

      assert.deepEqual(
        bootstrapped.messages
          .filter((row) => row.threadId === copyThreadId)
          .map((row) => row.messageId),
        [`copy:${copyThreadId}:msg-stream`],
      );
      assert.deepEqual(bootstrapped.contextBootstraps, [{ threadId: copyThreadId, pending: 0 }]);
      assert.deepEqual(
        bootstrapped.checkpointRetiredTurns.map((row) => row.turnId),
        [postCopyTurnId, streamTurnId],
      );
      assert.deepEqual(bootstrapped.checkpointRequestEpochs, [
        {
          threadId: sourceThreadId,
          messageId: "msg-post-move-user",
          associationSequence: 15,
        },
      ]);
      assert.deepEqual(bootstrapped, live);
    }),
);

it.effect(
  "preserves incremental and skewed projector cursors without replaying applied events or touching foreign cursors",
  () =>
    Effect.gen(function* () {
      const pipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project-skew");
      const threadId = ThreadId.make("thread-skew");
      const now = "2026-03-02T10:00:00.000Z";

      yield* eventStore.append({
        type: "project.created",
        eventId: EventId.make("evt-skew-1"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: now,
        commandId: CommandId.make("cmd-skew-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-skew-1"),
        metadata: {},
        payload: {
          projectId,
          title: "Skew Project",
          workspaceRoot: "/tmp/project-skew",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.created",
        eventId: EventId.make("evt-skew-2"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-skew-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-skew-2"),
        metadata: {},
        payload: {
          threadId,
          projectId,
          title: "Skew Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-skew-3"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-skew-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-skew-3"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-skew"),
          role: "assistant",
          text: "chunk-1",
          turnId: null,
          streaming: true,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.goal-synced",
        eventId: EventId.make("evt-skew-4"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: "2026-03-02T10:00:01.000Z",
        commandId: CommandId.make("cmd-skew-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-skew-4"),
        metadata: {},
        payload: {
          threadId,
          goal: {
            threadId,
            objective: "Catch up lagging projector",
            status: "active",
            tokenBudget: 1000,
            tokensUsed: 50,
            timeUsedSeconds: 10,
            createdAt: "2026-03-02T10:00:01.000Z",
            updatedAt: "2026-03-02T10:00:01.000Z",
          },
        },
      });

      yield* pipeline.bootstrap;

      // Simulate a newly introduced/lagging projector (`projection.thread-goals`)
      // plus an unrelated foreign cursor row owned by another subsystem.
      yield* sql`DELETE FROM projection_thread_goals WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM projection_state WHERE projector = ${ORCHESTRATION_PROJECTOR_NAMES.threadGoals}`;
      yield* sql`
      INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
      VALUES ('provider-daemon:foreign-cursor', 1, ${now})
    `;

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-skew-5"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: "2026-03-02T10:00:02.000Z",
        commandId: CommandId.make("cmd-skew-5"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-skew-5"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-skew"),
          role: "assistant",
          text: "-chunk-2",
          turnId: null,
          streaming: true,
          createdAt: "2026-03-02T10:00:02.000Z",
          updatedAt: "2026-03-02T10:00:02.000Z",
        },
      });

      yield* pipeline.bootstrap;
      yield* pipeline.bootstrap;

      // If `projection.thread-messages` replayed evt-skew-3, text would be "chunk-1chunk-1-chunk-2".
      const messageRows = yield* sql<{ readonly text: string }>`
      SELECT text FROM projection_thread_messages WHERE message_id = 'msg-skew'
    `;
      assert.deepEqual(messageRows, [{ text: "chunk-1-chunk-2" }]);

      // Lagging `projection.thread-goals` must have caught up through evt-skew-4 and evt-skew-5.
      const goalRows = yield* sql<{ readonly objective: string }>`
      SELECT objective FROM projection_thread_goals WHERE thread_id = ${threadId}
    `;
      assert.deepEqual(goalRows, [{ objective: "Catch up lagging projector" }]);

      const stateRows = yield* sql<{
        readonly projector: string;
        readonly lastAppliedSequence: number;
      }>`
      SELECT projector, last_applied_sequence AS "lastAppliedSequence"
      FROM projection_state
      ORDER BY projector ASC
    `;
      const foreignRow = stateRows.find(
        (row) => row.projector === "provider-daemon:foreign-cursor",
      );
      assert.deepEqual(foreignRow, {
        projector: "provider-daemon:foreign-cursor",
        lastAppliedSequence: 1,
      });
      for (const name of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
        const row = stateRows.find((candidate) => candidate.projector === name);
        assert.deepEqual(row, { projector: name, lastAppliedSequence: 5 });
      }
    }).pipe(Effect.provide(Layer.fresh(makeReplayTestLayer("replay-skew-cursors-")))),
);

it.effect(
  "drains more than 1000 events across bounded readFromSequence pages without calling readAll",
  () =>
    Effect.gen(function* () {
      const readCalls: Array<{
        readonly sequenceExclusive: number;
        readonly limit: number | undefined;
      }> = [];

      const spyingEventStoreLayer = Layer.effect(
        OrchestrationEventStore,
        Effect.gen(function* () {
          const inner = yield* OrchestrationEventStore;
          return {
            append: inner.append,
            readFromSequence: (sequenceExclusive, limit) => {
              readCalls.push({ sequenceExclusive, limit });
              return inner.readFromSequence(sequenceExclusive, limit);
            },
            readAll: () =>
              Stream.fail(
                new PersistenceSqlError({
                  operation: "test.readAll",
                  detail: "bootstrap must use bounded readFromSequence pages instead of readAll",
                }),
              ),
          } satisfies OrchestrationEventStoreShape;
        }),
      ).pipe(Layer.provide(OrchestrationEventStoreLive));

      const testLayer = OrchestrationProjectionPipelineLive.pipe(
        Layer.provideMerge(spyingEventStoreLayer),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "replay-bounded-pages-" }),
        ),
        Layer.provideMerge(SqlitePersistenceTest),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const pipeline = yield* OrchestrationProjectionPipeline;
        const eventStore = yield* OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project-bounded");
        const threadId = ThreadId.make("thread-bounded");
        const now = "2026-03-03T10:00:00.000Z";

        yield* eventStore.append({
          type: "project.created",
          eventId: EventId.make("evt-bounded-project"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: now,
          commandId: CommandId.make("cmd-bounded-project"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-bounded-project"),
          metadata: {},
          payload: {
            projectId,
            title: "Bounded Project",
            workspaceRoot: "/tmp/project-bounded",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* eventStore.append({
          type: "thread.created",
          eventId: EventId.make("evt-bounded-thread"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: now,
          commandId: CommandId.make("cmd-bounded-thread"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-bounded-thread"),
          metadata: {},
          payload: {
            threadId,
            projectId,
            title: "Bounded Thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        });

        // Emit 1005 streaming deltas so total events exceed the 1000 default readFromSequence limit.
        const deltaCount = 1005;
        for (let index = 0; index < deltaCount; index += 1) {
          yield* eventStore.append({
            type: "thread.message-sent",
            eventId: EventId.make(`evt-bounded-delta-${index}`),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: now,
            commandId: CommandId.make(`cmd-bounded-delta-${index}`),
            causationEventId: null,
            correlationId: CorrelationId.make(`cmd-bounded-delta-${index}`),
            metadata: {},
            payload: {
              threadId,
              messageId: MessageId.make("msg-bounded-stream"),
              role: "assistant",
              text: "x",
              turnId: TurnId.make("turn-bounded-1"),
              streaming: true,
              createdAt: now,
              updatedAt: now,
            },
          });
        }

        // Add a turn completion + second turn + revert AFTER sequence 1000.
        yield* eventStore.append({
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-bounded-turn-1"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-03-03T10:01:00.000Z",
          commandId: CommandId.make("cmd-bounded-turn-1"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-bounded-turn-1"),
          metadata: {},
          payload: {
            threadId,
            turnId: TurnId.make("turn-bounded-1"),
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-bounded/turn/1"),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("msg-bounded-stream"),
            completedAt: "2026-03-03T10:01:00.000Z",
          },
        });
        yield* eventStore.append({
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-bounded-turn-2"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-03-03T10:02:00.000Z",
          commandId: CommandId.make("cmd-bounded-turn-2"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-bounded-turn-2"),
          metadata: {},
          payload: {
            threadId,
            turnId: TurnId.make("turn-bounded-2"),
            checkpointTurnCount: 2,
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-bounded/turn/2"),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("msg-bounded-drop"),
            completedAt: "2026-03-03T10:02:00.000Z",
          },
        });
        yield* eventStore.append({
          type: "thread.message-sent",
          eventId: EventId.make("evt-bounded-drop"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-03-03T10:02:01.000Z",
          commandId: CommandId.make("cmd-bounded-drop"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-bounded-drop"),
          metadata: {},
          payload: {
            threadId,
            messageId: MessageId.make("msg-bounded-drop"),
            role: "assistant",
            text: "drop-me",
            turnId: TurnId.make("turn-bounded-2"),
            streaming: false,
            createdAt: "2026-03-03T10:02:01.000Z",
            updatedAt: "2026-03-03T10:02:01.000Z",
          },
        });
        const lastEvent = yield* eventStore.append({
          type: "thread.reverted",
          eventId: EventId.make("evt-bounded-revert"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-03-03T10:03:00.000Z",
          commandId: CommandId.make("cmd-bounded-revert"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-bounded-revert"),
          metadata: {},
          payload: {
            threadId,
            turnCount: 1,
          },
        });

        yield* pipeline.bootstrap;

        assert.isTrue(lastEvent.sequence > 1000);
        assert.isTrue(readCalls.length >= 3);
        for (const call of readCalls) {
          assert.isTrue(typeof call.limit === "number" && call.limit > 0 && call.limit <= 500);
        }

        const messages = yield* sql<{
          readonly messageId: string;
          readonly textLength: number;
          readonly isStreaming: number;
        }>`
        SELECT
          message_id AS "messageId",
          LENGTH(text) AS "textLength",
          is_streaming AS "isStreaming"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY message_id ASC
      `;
        assert.deepEqual(messages, [
          { messageId: "msg-bounded-stream", textLength: deltaCount, isStreaming: 0 },
        ]);

        const stateRows = yield* sql<{ readonly lastAppliedSequence: number }>`
        SELECT last_applied_sequence AS "lastAppliedSequence"
        FROM projection_state
      `;
        assert.equal(stateRows.length, Object.keys(ORCHESTRATION_PROJECTOR_NAMES).length);
        for (const row of stateRows) {
          assert.equal(row.lastAppliedSequence, lastEvent.sequence);
        }
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect(
  "rolls back failed bootstrap events atomically without running attachment side effects and resumes cleanly",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const { attachmentsDir } = yield* ServerConfig;
      const now = "2026-03-04T10:00:00.000Z";
      const projectId = ProjectId.make("project-tx-safety");
      const threadId = ThreadId.make("Thread Tx.Safety");
      const keepAttachmentId = "thread-tx-safety-00000000-0000-4000-8000-000000000001";
      const removeAttachmentId = "thread-tx-safety-00000000-0000-4000-8000-000000000002";

      yield* eventStore.append({
        type: "project.created",
        eventId: EventId.make("evt-tx-1"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: now,
        commandId: CommandId.make("cmd-tx-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-tx-1"),
        metadata: {},
        payload: {
          projectId,
          title: "Tx Project",
          workspaceRoot: "/tmp/project-tx-safety",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.created",
        eventId: EventId.make("evt-tx-2"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-tx-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-tx-2"),
        metadata: {},
        payload: {
          threadId,
          projectId,
          title: "Tx Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-tx-3"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-tx-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-tx-3"),
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("turn-tx-1"),
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-tx/turn/1"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("msg-tx-keep"),
          completedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-tx-4"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-tx-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-tx-4"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-tx-keep"),
          role: "assistant",
          text: "keep",
          attachments: [
            {
              type: "image",
              id: keepAttachmentId,
              name: "keep.png",
              mimeType: "image/png",
              sizeBytes: 4,
            },
          ],
          turnId: TurnId.make("turn-tx-1"),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-tx-5"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-tx-5"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-tx-5"),
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("turn-tx-2"),
          checkpointTurnCount: 2,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-tx/turn/2"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("msg-tx-remove"),
          completedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-tx-6"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-tx-6"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-tx-6"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-tx-remove"),
          role: "assistant",
          text: "remove",
          attachments: [
            {
              type: "image",
              id: removeAttachmentId,
              name: "remove.png",
              mimeType: "image/png",
              sizeBytes: 6,
            },
          ],
          turnId: TurnId.make("turn-tx-2"),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.reverted",
        eventId: EventId.make("evt-tx-7"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-tx-7"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-tx-7"),
        metadata: {},
        payload: {
          threadId,
          turnCount: 1,
        },
      });

      const keepPath = path.join(attachmentsDir, `${keepAttachmentId}.png`);
      const removePath = path.join(attachmentsDir, `${removeAttachmentId}.png`);
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(keepPath, "keep");
      yield* fileSystem.writeFileString(removePath, "remove");

      yield* sql`
      CREATE TRIGGER fail_bootstrap_revert_cursor_update
      BEFORE UPDATE ON projection_state
      WHEN NEW.projector = 'projection.threads' AND NEW.last_applied_sequence = 7
      BEGIN
        SELECT RAISE(ABORT, 'forced-bootstrap-revert-failure');
      END;
    `;

      const failedResult = yield* Effect.result(pipeline.bootstrap);
      assert.equal(failedResult._tag, "Failure");

      // Events 1..6 committed atomically; event 7 rolled back completely across all projectors.
      const stateAfterFailure = yield* sql<{ readonly lastAppliedSequence: number }>`
      SELECT last_applied_sequence AS "lastAppliedSequence"
      FROM projection_state
    `;
      assert.equal(stateAfterFailure.length, Object.keys(ORCHESTRATION_PROJECTOR_NAMES).length);
      for (const row of stateAfterFailure) {
        assert.equal(row.lastAppliedSequence, 6);
      }

      const messagesAfterFailure = yield* sql<{ readonly messageId: string }>`
      SELECT message_id AS "messageId"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
      ORDER BY message_id ASC
    `;
      assert.deepEqual(messagesAfterFailure, [
        { messageId: "msg-tx-keep" },
        { messageId: "msg-tx-remove" },
      ]);
      assert.isTrue(yield* exists(keepPath));
      assert.isTrue(yield* exists(removePath));

      yield* sql`DROP TRIGGER IF EXISTS fail_bootstrap_revert_cursor_update`;
      yield* pipeline.bootstrap;

      const messagesAfterRetry = yield* sql<{ readonly messageId: string }>`
      SELECT message_id AS "messageId"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
      ORDER BY message_id ASC
    `;
      assert.deepEqual(messagesAfterRetry, [{ messageId: "msg-tx-keep" }]);
      assert.isTrue(yield* exists(keepPath));
      assert.isFalse(yield* exists(removePath));
    }).pipe(Effect.provide(Layer.fresh(makeReplayTestLayer("replay-tx-side-effects-")))),
);

it.effect(
  "preserves later attachments across a historical revert and queue removal during clean bootstrap",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const { attachmentsDir } = yield* ServerConfig;
      const now = "2026-03-05T10:00:00.000Z";
      const projectId = ProjectId.make("project-later-att");
      const threadId = ThreadId.make("Thread Later.Attachments");
      const keepAttachmentId = "thread-later-attachments-00000000-0000-4000-8000-000000000001";
      const removeAttachmentId = "thread-later-attachments-00000000-0000-4000-8000-000000000002";
      const laterAttachmentId = "thread-later-attachments-00000000-0000-4000-8000-000000000003";

      yield* eventStore.append({
        type: "project.created",
        eventId: EventId.make("evt-later-att-1"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: now,
        commandId: CommandId.make("cmd-later-att-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-1"),
        metadata: {},
        payload: {
          projectId,
          title: "Later Attachments Project",
          workspaceRoot: "/tmp/project-later-att",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.created",
        eventId: EventId.make("evt-later-att-2"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-later-att-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-2"),
        metadata: {},
        payload: {
          threadId,
          projectId,
          title: "Later Attachments Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-later-att-3"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-later-att-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-3"),
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("turn-att-1"),
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-later-att/turn/1"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("msg-att-keep"),
          completedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-later-att-4"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-later-att-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-4"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-att-keep"),
          role: "assistant",
          text: "keep",
          attachments: [
            {
              type: "image",
              id: keepAttachmentId,
              name: "keep.png",
              mimeType: "image/png",
              sizeBytes: 4,
            },
          ],
          turnId: TurnId.make("turn-att-1"),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-later-att-5"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-later-att-5"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-5"),
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("turn-att-2"),
          checkpointTurnCount: 2,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-later-att/turn/2"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("msg-att-remove"),
          completedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-later-att-6"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-later-att-6"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-6"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-att-remove"),
          role: "assistant",
          text: "remove",
          attachments: [
            {
              type: "image",
              id: removeAttachmentId,
              name: "remove.png",
              mimeType: "image/png",
              sizeBytes: 6,
            },
          ],
          turnId: TurnId.make("turn-att-2"),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* eventStore.append({
        type: "thread.reverted",
        eventId: EventId.make("evt-later-att-7"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: "2026-03-05T10:01:00.000Z",
        commandId: CommandId.make("cmd-later-att-7"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-7"),
        metadata: {},
        payload: {
          threadId,
          turnCount: 1,
        },
      });
      // Queue removal also produces cleanup candidates before the later
      // transcript has been projected. Both checks must see the final state.
      const itemId = FollowUpQueueItemId.make("queue-later-att");
      const queuedAt = "2026-03-05T10:01:58.000Z";
      const queueEvent = {
        aggregateKind: "thread" as const,
        aggregateId: threadId,
        occurredAt: queuedAt,
        commandId: CommandId.make("cmd-later-att-queue"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
      };
      yield* eventStore.append({
        ...queueEvent,
        type: "thread.follow-up-enqueued",
        eventId: EventId.make("evt-later-enqueue"),
        payload: {
          threadId,
          item: {
            id: itemId,
            sortOrder: 0,
            revision: 1,
            promptText: "Later",
            attachments: [
              {
                type: "image",
                id: laterAttachmentId,
                name: "later.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            queuedAt,
            updatedAt: queuedAt,
            blockedCode: null,
            blockedReason: null,
          },
        },
      });
      yield* eventStore.append({
        ...queueEvent,
        type: "thread.follow-up-removed",
        eventId: EventId.make("evt-later-remove"),
        payload: { threadId, itemId, removedAt: queuedAt },
      });
      yield* eventStore.append({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-later-att-8"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: "2026-03-05T10:02:00.000Z",
        commandId: CommandId.make("cmd-later-att-8"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-8"),
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("turn-att-3"),
          checkpointTurnCount: 2,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-later-att/turn/2-later"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("msg-att-later"),
          completedAt: "2026-03-05T10:02:00.000Z",
        },
      });
      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-later-att-9"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: "2026-03-05T10:02:01.000Z",
        commandId: CommandId.make("cmd-later-att-9"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-later-att-9"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-att-later"),
          role: "assistant",
          text: "later",
          attachments: [
            {
              type: "image",
              id: laterAttachmentId,
              name: "later.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
          turnId: TurnId.make("turn-att-3"),
          streaming: false,
          createdAt: "2026-03-05T10:02:01.000Z",
          updatedAt: "2026-03-05T10:02:01.000Z",
        },
      });

      const keepPath = path.join(attachmentsDir, `${keepAttachmentId}.png`);
      const removePath = path.join(attachmentsDir, `${removeAttachmentId}.png`);
      const laterPath = path.join(attachmentsDir, `${laterAttachmentId}.png`);
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(keepPath, "keep");
      yield* fileSystem.writeFileString(removePath, "remove");
      yield* fileSystem.writeFileString(laterPath, "later");

      yield* pipeline.bootstrap;

      const messages = yield* sql<{ readonly messageId: string }>`
      SELECT message_id AS "messageId"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
      ORDER BY message_id ASC
    `;
      assert.deepEqual(messages, [{ messageId: "msg-att-keep" }, { messageId: "msg-att-later" }]);
      assert.isTrue(yield* exists(keepPath));
      assert.isFalse(yield* exists(removePath));
      assert.isTrue(yield* exists(laterPath));
    }).pipe(Effect.provide(Layer.fresh(makeReplayTestLayer("replay-later-attachments-")))),
);
