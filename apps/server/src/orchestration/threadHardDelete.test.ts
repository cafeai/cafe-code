import * as Schema from "effect/Schema";
import {
  CheckpointRef,
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  computeAttachmentContentSha256,
  insertAttachmentContentCommitment,
} from "../attachmentContentCommitment.ts";
import { ServerConfig } from "../config.ts";
import { storeFileAttachment } from "../fileAttachmentStore.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { ProjectionThreadActivityRepositoryLive } from "../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadActivityRepository } from "../persistence/Services/ProjectionThreadActivities.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { hydrateLegacyUnsettledCodexSteerIntentsForThread } from "./codexSteerIntentLedger.ts";
import { hydrateLegacyMessageIdentitiesForThread } from "./messageIdentityLedger.ts";
import { makeStandaloneWorkspaceStore } from "./standaloneWorkspace.ts";
import {
  hardDeleteThreadLocalData,
  purgeHardDeletedThreadPersistence,
} from "./threadHardDelete.ts";

const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const testCheckpointRef = (threadId: ThreadId, turnCount: number) =>
  CheckpointRef.make(`turn:${threadId}:${turnCount}`);

const repositoryIdentityResolverLayer = Layer.succeed(RepositoryIdentityResolver, {
  resolve: () => Effect.succeed(null),
});

const hardDeleteEngineLayer = Layer.effect(
  OrchestrationEngineService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      readEvents: () => Stream.empty,
      dispatch: () => Effect.die("unused"),
      retireThreadForHardDelete: ({ threadId }) =>
        sql`
          INSERT INTO hard_deleted_threads (thread_id, deleted_at)
          VALUES (${threadId}, '2026-05-22T00:01:00.000Z')
          ON CONFLICT (thread_id) DO NOTHING
        `.pipe(Effect.orDie, Effect.asVoid),
      purgeHardDeletedThread: (input) =>
        purgeHardDeletedThreadPersistence(input).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orDie,
        ),
      diagnosticsSnapshot: Effect.die("unused"),
      streamDomainEvents: Stream.empty,
    } satisfies OrchestrationEngineShape;
  }),
);

const testLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
  Layer.provideMerge(ProjectionThreadActivityRepositoryLive),
  Layer.provideMerge(hardDeleteEngineLayer),
  Layer.provideMerge(repositoryIdentityResolverLayer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cafe-hard-delete-" })),
  Layer.provideMerge(SqlitePersistenceTest),
  Layer.provideMerge(NodeServices.layer),
);

const exists = (filePath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const fileInfo = yield* Effect.result(fileSystem.stat(filePath));
    return fileInfo._tag === "Success";
  });

it.layer(Layer.fresh(testLayer))("hardDeleteThreadLocalData", (it) => {
  it.effect("keeps standalone files and ownership after the last fork and a late rollback", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* makeStandaloneWorkspaceStore;
      const source = ThreadId.make("standalone-source");
      const fork = ThreadId.make("standalone-fork");
      const operation = CommandId.make("standalone-operation");
      const now = "2026-05-22T00:00:00.000Z";
      const create = (id: ThreadId) =>
        sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
          VALUES (${id}, NULL, 'Standalone', ${now}, ${now})`;
      yield* create(source);
      const directory = yield* store.resolve(source);
      yield* store.shareFork(source, fork, operation);
      yield* create(fork);
      const workingFile = path.join(directory, "deliverable.txt");
      yield* fileSystem.writeFileString(workingFile, "draft");
      const ownership = () =>
        sql`SELECT * FROM standalone_thread_workspaces
          WHERE thread_id IN (${source}, ${fork}) ORDER BY thread_id`;
      const before = yield* ownership();
      assert.equal(before.length, 2);

      yield* hardDeleteThreadLocalData({ threadId: source });
      assert.isNull(yield* store.readExisting(source));
      assert.equal(yield* store.readExisting(fork), directory);
      yield* fileSystem.writeFileString(workingFile, "final");
      yield* hardDeleteThreadLocalData({ threadId: fork });
      // Missing projection alone cannot authorize compensation or a retry.
      yield* store.discardFork(fork, operation);
      yield* hardDeleteThreadLocalData({ threadId: fork });
      assert.isNull(yield* store.readExisting(fork));
      assert.equal((yield* Effect.result(store.resolve(fork)))._tag, "Failure");
      assert.deepEqual(yield* ownership(), before);
      assert.equal(yield* fileSystem.readFileString(workingFile), "final");
    }),
  );

  it.effect("removes local thread data and preserves unrelated rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const activities = yield* ProjectionThreadActivityRepository;
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const config = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const targetThreadId = ThreadId.make("hard-delete-thread");
      const survivorThreadId = ThreadId.make("survivor-thread");
      const targetCheckpointRef = testCheckpointRef(targetThreadId, 1);
      const survivorCheckpointRef = testCheckpointRef(survivorThreadId, 1);
      const projectId = ProjectId.make("project-hard-delete");
      const now = "2026-05-22T00:00:00.000Z";
      const deletedAt = "2026-05-22T00:01:00.000Z";
      const modelSelectionJson = '{"instanceId":"codex","model":"gpt-5-codex"}';
      const attachmentId = "hard-delete-thread-00000000-0000-4000-8000-000000000001";
      const survivorAttachmentId = "survivor-thread-00000000-0000-4000-8000-000000000002";
      const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.png`);
      const survivorAttachmentPath = path.join(
        config.attachmentsDir,
        `${survivorAttachmentId}.png`,
      );

      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(attachmentPath, "delete me");
      yield* fileSystem.writeFileString(survivorAttachmentPath, "keep me");

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          ${projectId},
          'Project Hard Delete',
          '/tmp/project-hard-delete',
          ${modelSelectionJson},
          '[]',
          ${now},
          ${now},
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES
          (
            ${targetThreadId},
            ${projectId},
            'Target Deleted Thread',
            ${modelSelectionJson},
            'full-access',
            'default',
            NULL,
            '/tmp/project-hard-delete/worktree',
            'turn-hard-delete',
            ${now},
            1,
            0,
            0,
            ${now},
            ${now},
            ${deletedAt}
          ),
          (
            ${survivorThreadId},
            ${projectId},
            'Survivor Thread',
            ${modelSelectionJson},
            'full-access',
            'default',
            NULL,
            '/tmp/project-hard-delete/worktree',
            'turn-survivor',
            ${now},
            0,
            0,
            0,
            ${now},
            ${now},
            NULL
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES
          (
            'message-hard-delete',
            ${targetThreadId},
            'turn-hard-delete',
            'assistant',
            'erase this',
            '[{"type":"image","id":"hard-delete-thread-00000000-0000-4000-8000-000000000001","name":"delete.png","mimeType":"image/png","sizeBytes":9}]',
            0,
            ${now},
            ${now}
          ),
          (
            'message-survivor',
            ${survivorThreadId},
            'turn-survivor',
            'assistant',
            'keep this',
            '[]',
            0,
            ${now},
            ${now}
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          created_at
        )
        VALUES
          (
            'activity-hard-delete',
            ${targetThreadId},
            'turn-hard-delete',
            'info',
            'runtime.note',
            'erase this activity',
            '{"secret":"remove"}',
            ${now}
          ),
          (
            'activity-survivor',
            ${survivorThreadId},
            'turn-survivor',
            'info',
            'runtime.note',
            'keep this activity',
            '{}',
            ${now}
          )
      `;

      // Mint owner witnesses through the real repository transaction. A raw
      // sidecar row would not prove that admitted starts survive until purge.
      for (const [threadId, turnId, activityId] of [
        [targetThreadId, "turn-hard-delete", "native-agent-start-hard-delete"],
        [survivorThreadId, "turn-survivor", "native-agent-start-survivor"],
      ] as const) {
        yield* activities.upsert({
          activityId: EventId.make(activityId),
          threadId,
          turnId: TurnId.make(turnId),
          tone: "info",
          kind: "task.started",
          summary: "Native agent started",
          payload: {
            taskId: "native-hard-delete-task",
            subagent: {
              threadId: "native-hard-delete-task",
              runtimeId: "10000000-0000-4000-8000-000000000207",
              status: "active",
            },
          },
          sequence: 100,
          createdAt: now,
        });
      }
      const bindingOwnersBefore = yield* sql<{ readonly threadId: string; readonly valid: number }>`
        SELECT thread_id AS "threadId", valid FROM projection_native_agent_bindings
        ORDER BY thread_id
      `;
      assert.deepEqual(bindingOwnersBefore, [
        { threadId: targetThreadId, valid: 1 },
        { threadId: survivorThreadId, valid: 1 },
      ]);

      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_instance_id,
          provider_session_id,
          provider_thread_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            ${targetThreadId},
            'idle',
            'codex',
            'codex',
            'provider-session-hard-delete',
            'provider-thread-hard-delete',
            'full-access',
            NULL,
            NULL,
            ${now}
          ),
          (
            ${survivorThreadId},
            'idle',
            'codex',
            'codex',
            'provider-session-survivor',
            'provider-thread-survivor',
            'full-access',
            NULL,
            NULL,
            ${now}
          )
      `;

      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          provider_instance_id,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json
        )
        VALUES
          (
            ${targetThreadId},
            'codex',
            'codex',
            'codex',
            'full-access',
            'idle',
            ${now},
            '{"cursor":"erase"}',
            '{"payload":"erase"}'
          ),
          (
            ${survivorThreadId},
            'codex',
            'codex',
            'codex',
            'full-access',
            'idle',
            ${now},
            '{"cursor":"keep"}',
            '{"payload":"keep"}'
          )
      `;

      yield* sql`
        INSERT INTO provider_supervisor_sessions (
          session_id,
          supervisor_id,
          owner_id,
          owner_kind,
          thread_id,
          protocol_version,
          io_generation,
          raw_byte_cursor,
          parser_cursor,
          transfer_state,
          created_at,
          updated_at
        ) VALUES
          (
            'supervisor-session-hard-delete',
            'supervisor-hard-delete',
            'owner-hard-delete',
            'backend',
            ${targetThreadId},
            1,
            1,
            0,
            0,
            'attached',
            ${now},
            ${now}
          ),
          (
            'supervisor-session-survivor',
            'supervisor-survivor',
            'owner-survivor',
            'backend',
            ${survivorThreadId},
            1,
            1,
            0,
            0,
            'attached',
            ${now},
            ${now}
          )
      `;

      yield* sql`
        INSERT INTO provider_subagent_history_roots (
          thread_id,
          turn_id,
          provider_name,
          provider_instance_id,
          resume_cursor_json,
          cwd,
          created_at,
          updated_at
        )
        VALUES
          (
            ${targetThreadId},
            'turn-hard-delete',
            'codex',
            'codex',
            '{"threadId":"erase"}',
            '/tmp/erase',
            ${now},
            ${now}
          ),
          (
            ${survivorThreadId},
            'turn-survivor',
            'codex',
            'codex',
            '{"threadId":"keep"}',
            '/tmp/keep',
            ${now},
            ${now}
          )
      `;

      yield* sql`
        INSERT INTO provider_subagent_history_bindings (
          thread_id,
          turn_id,
          subagent_id,
          history_id,
          created_at,
          updated_at
        )
        VALUES
          (
            ${targetThreadId},
            'turn-hard-delete',
            'child-hard-delete',
            '',
            ${now},
            ${now}
          ),
          (
            ${survivorThreadId},
            'turn-survivor',
            'child-survivor',
            '',
            ${now},
            ${now}
          )
      `;

      yield* sql`
        INSERT INTO projection_pending_approvals (
          request_id,
          thread_id,
          turn_id,
          status,
          decision,
          created_at,
          resolved_at
        )
        VALUES
          (
            'approval-hard-delete',
            ${targetThreadId},
            'turn-hard-delete',
            'pending',
            NULL,
            ${now},
            NULL
          ),
          (
            'approval-survivor',
            ${survivorThreadId},
            'turn-survivor',
            'pending',
            NULL,
            ${now},
            NULL
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_proposed_plans (
          plan_id,
          thread_id,
          turn_id,
          plan_markdown,
          implemented_at,
          implementation_thread_id,
          created_at,
          updated_at
        )
        VALUES
          (
            'plan-hard-delete',
            ${targetThreadId},
            'turn-hard-delete',
            '# Erase',
            ${now},
            ${targetThreadId},
            ${now},
            ${now}
          ),
          (
            'plan-survivor',
            ${survivorThreadId},
            'turn-survivor',
            '# Keep',
            ${now},
            ${targetThreadId},
            ${now},
            ${now}
          )
      `;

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
        VALUES
          (
            ${targetThreadId},
            'turn-hard-delete',
            NULL,
            ${targetThreadId},
            'plan-hard-delete',
            'message-hard-delete',
            'completed',
            ${now},
            ${now},
            ${now},
            1,
            ${targetCheckpointRef},
            'ready',
            '[{"path":"README.md","kind":"modified","additions":1,"deletions":0}]'
          ),
          (
            ${survivorThreadId},
            'turn-survivor',
            NULL,
            ${targetThreadId},
            'plan-hard-delete',
            'message-survivor',
            'completed',
            ${now},
            ${now},
            ${now},
            1,
            ${survivorCheckpointRef},
            'ready',
            '[]'
          ),
          (
            ${targetThreadId},
            'turn-copied-source-history',
            NULL,
            NULL,
            NULL,
            NULL,
            'completed',
            ${now},
            ${now},
            ${now},
            2,
            ${survivorCheckpointRef},
            'ready',
            '[]'
          )
      `;
      // Native forks/duplicates retain readable checkpoint history, even when
      // both chats use this same repository/worktree. Its canonical source ref
      // must never gain target-thread deletion authority through that copy.

      yield* sql`
        INSERT INTO checkpoint_diff_blobs (
          thread_id,
          from_turn_count,
          to_turn_count,
          diff,
          created_at
        )
        VALUES
          (${targetThreadId}, 0, 1, 'secret diff', ${now}),
          (${survivorThreadId}, 0, 1, 'survivor diff', ${now})
      `;

      yield* sql`
        INSERT INTO orchestration_events (
          event_id,
          aggregate_kind,
          stream_id,
          stream_version,
          event_type,
          occurred_at,
          command_id,
          causation_event_id,
          correlation_id,
          actor_kind,
          payload_json,
          metadata_json
        )
        VALUES
          (
            'event-hard-delete',
            'thread',
            ${targetThreadId},
            1,
            'thread.message-sent',
            ${now},
            'command-hard-delete',
            NULL,
            'command-hard-delete',
            'system',
            '{"messageId":"message-event-hard-delete","role":"user","text":"erase","attachments":[]}',
            '{}'
          ),
          (
            'event-survivor',
            'thread',
            ${survivorThreadId},
            1,
            'thread.message-sent',
            ${now},
            'command-survivor',
            NULL,
            'command-survivor',
            'system',
            '{"messageId":"message-event-survivor","role":"user","text":"keep","attachments":[]}',
            '{}'
          )
      `;

      yield* sql`
        INSERT INTO orchestration_message_identity_hydration (
          thread_id,
          through_sequence
        )
        VALUES
          (${targetThreadId}, 0),
          (${survivorThreadId}, 0)
      `;

      // Exercise all compact steer-ledger cleanup paths. Candidate and barrier
      // rows reference event sequences, while hydration is standalone state
      // that hard delete must remove explicitly.
      yield* sql`
        INSERT INTO orchestration_events (
          event_id,
          aggregate_kind,
          stream_id,
          stream_version,
          event_type,
          occurred_at,
          command_id,
          causation_event_id,
          correlation_id,
          actor_kind,
          payload_json,
          metadata_json
        )
        VALUES
          (
            'event-hard-delete-steer',
            'thread',
            ${targetThreadId},
            2,
            'thread.turn-steer-requested',
            ${now},
            'command-hard-delete-steer',
            NULL,
            'command-hard-delete-steer',
            'client',
            ${encodeJsonString({
              threadId: targetThreadId,
              messageId: "message-hard-delete-steer",
              expectedTurnId: "turn-hard-delete",
              createdAt: now,
            })},
            '{}'
          ),
          (
            'event-hard-delete-accepted',
            'thread',
            ${targetThreadId},
            3,
            'thread.activity-appended',
            ${now},
            'command-hard-delete-accepted',
            NULL,
            'command-hard-delete-steer',
            'server',
            ${encodeJsonString({
              threadId: targetThreadId,
              activity: {
                id: "activity-hard-delete-accepted",
                kind: "provider.turn.steer.accepted",
                turnId: "turn-hard-delete",
                createdAt: now,
                payload: {
                  provider: "codex",
                  messageId: "message-hard-delete-barrier",
                  acceptedTurnId: "turn-hard-delete",
                  clientCorrelationId: null,
                },
              },
            })},
            '{}'
          ),
          (
            'event-survivor-steer',
            'thread',
            ${survivorThreadId},
            2,
            'thread.turn-steer-requested',
            ${now},
            'command-survivor-steer',
            NULL,
            'command-survivor-steer',
            'client',
            ${encodeJsonString({
              threadId: survivorThreadId,
              messageId: "message-survivor-steer",
              expectedTurnId: "turn-survivor",
              createdAt: now,
            })},
            '{}'
          ),
          (
            'event-survivor-accepted',
            'thread',
            ${survivorThreadId},
            3,
            'thread.activity-appended',
            ${now},
            'command-survivor-accepted',
            NULL,
            'command-survivor-steer',
            'server',
            ${encodeJsonString({
              threadId: survivorThreadId,
              activity: {
                id: "activity-survivor-accepted",
                kind: "provider.turn.steer.accepted",
                turnId: "turn-survivor",
                createdAt: now,
                payload: {
                  provider: "codex",
                  messageId: "message-survivor-barrier",
                  acceptedTurnId: "turn-survivor",
                  clientCorrelationId: null,
                },
              },
            })},
            '{}'
          )
      `;

      yield* sql`
        INSERT INTO orchestration_unsettled_codex_steer_hydration (
          thread_id,
          tail_floor_sequence,
          through_sequence
        )
        VALUES
          (${targetThreadId}, 0, 0),
          (${survivorThreadId}, 0, 0)
      `;

      yield* sql`
        INSERT INTO projection_thread_follow_ups (
          thread_id, item_id, sort_order, revision, prompt_text,
          attachments_json, model_selection_json, delivery_priority,
          axiom_web_enabled, axiom_command_json, axiom_mcp_revision,
          runtime_mode, interaction_mode, queued_at, updated_at,
          blocked_code, blocked_reason
        )
        VALUES
          (
            ${targetThreadId}, 'queued-hard-delete', 0, 1, 'Erase this follow-up',
            '[]', '{"instanceId":"codex","model":"gpt-5.4"}', NULL,
            NULL, NULL, NULL,
            'full-access', 'default', ${now}, ${now},
            NULL, NULL
          ),
          (
            ${survivorThreadId}, 'queued-survivor', 0, 1, 'Keep this follow-up',
            '[]', '{"instanceId":"codex","model":"gpt-5.4"}', NULL,
            NULL, NULL, NULL,
            'full-access', 'default', ${now}, ${now},
            NULL, NULL
          )
      `;
      yield* sql`
        INSERT INTO projection_thread_follow_up_state (thread_id, paused, updated_at)
        VALUES
          (${targetThreadId}, 1, ${now}),
          (${survivorThreadId}, 0, ${now})
      `;

      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id,
          aggregate_kind,
          aggregate_id,
          accepted_at,
          result_sequence,
          status,
          error
        )
        VALUES
          ('command-hard-delete', 'thread', ${targetThreadId}, ${now}, 1, 'accepted', NULL),
          ('command-survivor', 'thread', ${survivorThreadId}, ${now}, 2, 'accepted', NULL)
      `;

      yield* insertAttachmentContentCommitment({
        sql,
        attachmentId,
        threadId: targetThreadId,
        contentSha256: computeAttachmentContentSha256(new TextEncoder().encode("delete me")),
        sizeBytes: 9,
      });
      yield* insertAttachmentContentCommitment({
        sql,
        attachmentId: survivorAttachmentId,
        threadId: survivorThreadId,
        contentSha256: computeAttachmentContentSha256(new TextEncoder().encode("keep me")),
        sizeBytes: 7,
      });

      const deletedBefore = yield* snapshotQuery.getDeletedShellSnapshot();
      assert.deepEqual(
        deletedBefore.threads.map((thread) => thread.id),
        [targetThreadId],
      );
      assert.isTrue(yield* exists(attachmentPath));
      assert.isTrue(yield* exists(survivorAttachmentPath));

      // Qualify explicit purge and tombstone guards independently of SQLite's
      // optional FK enforcement. Both late writes copy a previously accepted
      // witness; only the permanently retired target identity has changed.
      yield* sql`PRAGMA foreign_keys = OFF`;
      const result = yield* Effect.gen(function* () {
        const result = yield* hardDeleteThreadLocalData({ threadId: targetThreadId });
        const lateInsert = yield* Effect.result(sql`
          INSERT INTO projection_native_agent_bindings(
            thread_id, runtime_id, work_id, turn_id, activity_id,
            sequence_known, sequence, activity_sequence, created_at, payload_json, valid
          )
          SELECT ${targetThreadId}, runtime_id, work_id, turn_id, activity_id,
            sequence_known, sequence, activity_sequence, created_at, payload_json, valid
          FROM projection_native_agent_bindings WHERE thread_id = ${survivorThreadId}
        `);
        assert.equal(lateInsert._tag, "Failure");
        const lateUpdate = yield* Effect.result(sql`
          UPDATE projection_native_agent_bindings SET thread_id = ${targetThreadId}
          WHERE thread_id = ${survivorThreadId}
        `);
        assert.equal(lateUpdate._tag, "Failure");
        const lateFollowUpInsert = yield* Effect.result(sql`
          INSERT INTO projection_thread_follow_ups (
            thread_id, item_id, sort_order, revision, prompt_text,
            attachments_json, model_selection_json, delivery_priority,
            axiom_web_enabled, axiom_command_json, axiom_mcp_revision,
            runtime_mode, interaction_mode, queued_at, updated_at,
            blocked_code, blocked_reason
          )
          SELECT ${targetThreadId}, item_id, sort_order, revision, prompt_text,
            attachments_json, model_selection_json, delivery_priority,
            axiom_web_enabled, axiom_command_json, axiom_mcp_revision,
            runtime_mode, interaction_mode, queued_at, updated_at,
            blocked_code, blocked_reason
          FROM projection_thread_follow_ups WHERE thread_id = ${survivorThreadId}
        `);
        assert.equal(lateFollowUpInsert._tag, "Failure");
        const lateFollowUpStateUpdate = yield* Effect.result(sql`
          UPDATE projection_thread_follow_up_state SET thread_id = ${targetThreadId}
          WHERE thread_id = ${survivorThreadId}
        `);
        assert.equal(lateFollowUpStateUpdate._tag, "Failure");
        return result;
      }).pipe(Effect.ensuring(sql`PRAGMA foreign_keys = ON`.pipe(Effect.orDie)));
      assert.deepEqual(result, { deleted: true });

      // Model an overlapping older backend attempting lazy hydration after
      // the permanent tombstone committed. Neither helper may recreate its
      // standalone watermark row after hard delete.
      yield* hydrateLegacyMessageIdentitiesForThread(sql, targetThreadId);
      const [steerState] = yield* sql<{ readonly cutoff: number }>`
        SELECT legacy_cutoff_sequence AS cutoff
        FROM orchestration_unsettled_codex_steer_state
        WHERE singleton_id = 1
      `;
      assert.isDefined(steerState);
      yield* hydrateLegacyUnsettledCodexSteerIntentsForThread(
        sql,
        targetThreadId,
        steerState!.cutoff,
      );

      const deletedAfter = yield* snapshotQuery.getDeletedShellSnapshot();
      assert.deepEqual(deletedAfter.threads, []);
      assert.isFalse(yield* exists(attachmentPath));
      assert.isTrue(yield* exists(survivorAttachmentPath));

      const survivorDetail = yield* snapshotQuery.getThreadDetailById(survivorThreadId);
      assert.isTrue(Option.isSome(survivorDetail));
      assert.equal(survivorDetail.pipe(Option.getOrThrow).messages[0]?.text, "keep this");

      const targetProjectionRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count"
        FROM projection_threads
        WHERE thread_id = ${targetThreadId}
      `;
      const targetDetailRows = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM projection_thread_messages WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_thread_activities WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_native_agent_bindings WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_thread_follow_ups WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_thread_follow_up_state WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM attachment_content_commitments WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_thread_sessions WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM provider_session_runtime WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM provider_supervisor_sessions WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM provider_subagent_history_roots WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM provider_subagent_history_bindings WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_pending_approvals WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_thread_proposed_plans WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM projection_turns WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM checkpoint_diff_blobs WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_message_identities WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_message_identity_hydration WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_unsettled_codex_steer_hydration WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_unsettled_codex_steer_intents WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_codex_steer_recovery_barriers WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_codex_steer_control_barriers WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_pending_codex_steer_acceptances WHERE thread_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${targetThreadId}) +
          (SELECT COUNT(*) FROM orchestration_command_receipts WHERE aggregate_kind = 'thread' AND aggregate_id = ${targetThreadId})
          AS "count"
      `;
      assert.equal(targetProjectionRows[0]?.count, 0);
      assert.equal(targetDetailRows[0]?.count, 0);

      const survivingBindings = yield* sql<{ readonly threadId: string; readonly valid: number }>`
        SELECT thread_id AS "threadId", valid FROM projection_native_agent_bindings
      `;
      assert.deepEqual(survivingBindings, [{ threadId: survivorThreadId, valid: 1 }]);
      const survivingCommitments = yield* sql<{
        readonly threadId: string;
        readonly attachmentId: string;
      }>`
        SELECT thread_id AS "threadId", attachment_id AS "attachmentId"
        FROM attachment_content_commitments
        WHERE thread_id IN (${targetThreadId}, ${survivorThreadId})
      `;
      assert.deepEqual(survivingCommitments, [
        { threadId: survivorThreadId, attachmentId: survivorAttachmentId },
      ]);

      const targetTombstones = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count"
        FROM hard_deleted_threads
        WHERE thread_id = ${targetThreadId}
      `;
      assert.equal(targetTombstones[0]?.count, 1);

      const survivorHistoryRows = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM provider_subagent_history_roots WHERE thread_id = ${survivorThreadId}) +
          (SELECT COUNT(*) FROM provider_subagent_history_bindings WHERE thread_id = ${survivorThreadId})
          AS "count"
      `;
      assert.equal(survivorHistoryRows[0]?.count, 2);

      const survivorIdentityRows = yield* sql<{
        readonly messageIdentities: number;
        readonly messageHydration: number;
        readonly steerHydration: number;
        readonly unsettledSteers: number;
        readonly recoveryBarriers: number;
        readonly controlBarriers: number;
        readonly pendingAcceptances: number;
      }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_message_identities WHERE thread_id = ${survivorThreadId}) AS "messageIdentities",
          (SELECT COUNT(*) FROM orchestration_message_identity_hydration WHERE thread_id = ${survivorThreadId}) AS "messageHydration",
          (SELECT COUNT(*) FROM orchestration_unsettled_codex_steer_hydration WHERE thread_id = ${survivorThreadId}) AS "steerHydration",
          (SELECT COUNT(*) FROM orchestration_unsettled_codex_steer_intents WHERE thread_id = ${survivorThreadId}) AS "unsettledSteers",
          (SELECT COUNT(*) FROM orchestration_codex_steer_recovery_barriers WHERE thread_id = ${survivorThreadId}) AS "recoveryBarriers",
          (SELECT COUNT(*) FROM orchestration_codex_steer_control_barriers WHERE thread_id = ${survivorThreadId}) AS "controlBarriers",
          (SELECT COUNT(*) FROM orchestration_pending_codex_steer_acceptances WHERE thread_id = ${survivorThreadId}) AS "pendingAcceptances"
      `;
      // The accepted fixture intentionally lacks an intentSequence, so the
      // strict compact ledger does not authorize a pending acceptance or
      // recovery barrier from it. The valid survivor message, hydration
      // watermarks, and still-unsettled steer must remain untouched.
      assert.deepEqual(survivorIdentityRows, [
        {
          messageIdentities: 1,
          messageHydration: 1,
          steerHydration: 1,
          unsettledSteers: 1,
          recoveryBarriers: 0,
          controlBarriers: 0,
          pendingAcceptances: 0,
        },
      ]);

      const survivorSupervisorRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count"
        FROM provider_supervisor_sessions
        WHERE thread_id = ${survivorThreadId}
      `;
      assert.equal(survivorSupervisorRows[0]?.count, 1);

      const survivorPlanRows = yield* sql<{ readonly implementationThreadId: string | null }>`
        SELECT implementation_thread_id AS "implementationThreadId"
        FROM projection_thread_proposed_plans
        WHERE plan_id = 'plan-survivor'
      `;
      const survivorTurnRows = yield* sql<{
        readonly sourceProposedPlanThreadId: string | null;
        readonly sourceProposedPlanId: string | null;
      }>`
        SELECT
          source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_turns
        WHERE thread_id = ${survivorThreadId}
      `;
      assert.equal(survivorPlanRows[0]?.implementationThreadId, null);
      assert.equal(survivorTurnRows[0]?.sourceProposedPlanThreadId, null);
      assert.equal(survivorTurnRows[0]?.sourceProposedPlanId, null);
    }),
  );
  it.effect("cleans durable history fences during hard delete", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const targetThreadId = ThreadId.make("fenced-hard-delete-thread");
      const sourceThreadId = ThreadId.make("fenced-source-thread");
      const projectId = ProjectId.make("fenced-hard-delete-project");
      const now = "2026-05-22T00:00:00.000Z";
      const refs = [
        testCheckpointRef(targetThreadId, 1),
        testCheckpointRef(targetThreadId, 2),
        testCheckpointRef(targetThreadId, 3),
        testCheckpointRef(sourceThreadId, 4),
      ];
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${projectId}, 'Current project', '/current-project', '[]', ${now}, ${now})`;
      yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
        VALUES (${targetThreadId}, ${projectId}, 'Moved chat', ${now}, ${now})`;
      yield* sql`INSERT INTO thread_checkpoint_workspace_fences VALUES (${targetThreadId}, 1, 42, ${now})`;
      for (const [index, ref] of refs.entries()) {
        yield* sql`INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json)
          VALUES (${targetThreadId}, ${`fenced-turn-${index + 1}`}, 'completed', ${now}, ${index + 1}, ${ref}, 'ready', '[]')`;
      }
      yield* hardDeleteThreadLocalData({ threadId: targetThreadId });
      assert.deepEqual(
        yield* sql`SELECT * FROM thread_checkpoint_workspace_fences WHERE thread_id = ${targetThreadId}`,
        [],
      );
    }),
  );

  it.effect(
    "checks exact metadata and protects colliding-segment generic files, mid-uploads, corrupt metadata, and images during hard delete",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectId = ProjectId.make("project-collision-hard-delete");
        const targetThreadId = ThreadId.make("Thread Collision.Files");
        const collidingThreadId = ThreadId.make("thread-collision-files");
        const now = "2026-05-22T00:00:00.000Z";
        const targetImageId = "thread-collision-files-00000000-0000-4000-8000-000000000011";
        const collidingImageId = "thread-collision-files-00000000-0000-4000-8000-000000000012";
        const inFlightUploadId = "thread-collision-files-00000000-0000-4000-8000-000000000013";
        const corruptMetadataId = "thread-collision-files-00000000-0000-4000-8000-000000000014";

        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Collision project', '/tmp/collision', '[]', ${now}, ${now})`;
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at)
          VALUES
            (${targetThreadId}, ${projectId}, 'Target', ${now}, ${now}, ${now}),
            (${collidingThreadId}, ${projectId}, 'Colliding', ${now}, ${now}, NULL)`;

        yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
        const targetImagePath = path.join(config.attachmentsDir, `${targetImageId}.png`);
        const collidingImagePath = path.join(config.attachmentsDir, `${collidingImageId}.png`);
        const inFlightBinPath = path.join(config.attachmentsDir, `${inFlightUploadId}.bin`);
        const corruptMetaPath = path.join(
          config.attachmentsDir,
          `${corruptMetadataId}.metadata.json`,
        );
        const corruptBinPath = path.join(config.attachmentsDir, `${corruptMetadataId}.bin`);
        const targetImageBytes = new TextEncoder().encode("target-img");
        yield* fileSystem.writeFile(targetImagePath, targetImageBytes);
        yield* fileSystem.writeFileString(collidingImagePath, "colliding-img");
        yield* fileSystem.writeFileString(inFlightBinPath, "mid-upload");
        yield* fileSystem.writeFileString(corruptMetaPath, "{corrupt");
        yield* fileSystem.writeFileString(corruptBinPath, "corrupt-bin");

        yield* insertAttachmentContentCommitment({
          sql,
          attachmentId: targetImageId,
          threadId: targetThreadId,
          contentSha256: computeAttachmentContentSha256(targetImageBytes),
          sizeBytes: targetImageBytes.byteLength,
        });

        const ownFileBytes = new TextEncoder().encode("own-file");
        const ownFile = yield* Effect.promise(() =>
          storeFileAttachment({
            attachmentsDir: config.attachmentsDir,
            threadId: targetThreadId,
            name: "own.tex",
            mimeType: "text/plain",
            bytes: ownFileBytes,
          }),
        );
        const ownSidecarPath = path.join(config.attachmentsDir, `${ownFile.id}.provider.tex`);
        yield* fileSystem.writeFileString(ownSidecarPath, "own-sidecar");
        yield* insertAttachmentContentCommitment({
          sql,
          attachmentId: ownFile.id,
          threadId: targetThreadId,
          contentSha256: computeAttachmentContentSha256(ownFileBytes),
          sizeBytes: ownFileBytes.byteLength,
        });

        const collidingFile = yield* Effect.promise(() =>
          storeFileAttachment({
            attachmentsDir: config.attachmentsDir,
            threadId: collidingThreadId,
            name: "colliding.tex",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("colliding-file"),
          }),
        );
        const collidingSidecarPath = path.join(
          config.attachmentsDir,
          `${collidingFile.id}.provider.tex`,
        );
        yield* fileSystem.writeFileString(collidingSidecarPath, "colliding-sidecar");

        yield* hardDeleteThreadLocalData({ threadId: targetThreadId });

        assert.isFalse(yield* exists(targetImagePath));
        assert.isFalse(yield* exists(path.join(config.attachmentsDir, `${ownFile.id}.bin`)));
        assert.isFalse(
          yield* exists(path.join(config.attachmentsDir, `${ownFile.id}.metadata.json`)),
        );
        assert.isFalse(yield* exists(ownSidecarPath));

        assert.isTrue(yield* exists(collidingImagePath));
        assert.isTrue(yield* exists(inFlightBinPath));
        assert.isTrue(yield* exists(corruptMetaPath));
        assert.isTrue(yield* exists(corruptBinPath));
        assert.isTrue(yield* exists(path.join(config.attachmentsDir, `${collidingFile.id}.bin`)));
        assert.isTrue(
          yield* exists(path.join(config.attachmentsDir, `${collidingFile.id}.metadata.json`)),
        );
        assert.isTrue(yield* exists(collidingSidecarPath));
      }),
  );

  it.effect(
    "completes generic-file cleanup on retry after mid-delete crash/IO failure and ignores unsafe thread ids",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectId = ProjectId.make("project-crash-retry-delete");
        const targetThreadId = ThreadId.make("crash-retry-thread");
        const now = "2026-05-22T00:00:00.000Z";

        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Crash Retry', '/tmp/crash-retry', '[]', ${now}, ${now})`;
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at)
          VALUES (${targetThreadId}, ${projectId}, 'Crash Retry', ${now}, ${now}, ${now})`;

        yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
        const sentinelPath = path.join(config.attachmentsDir, "sentinel.txt");
        yield* fileSystem.writeFileString(sentinelPath, "keep");

        const fileBytes = new TextEncoder().encode("retry-me");
        const ownFile = yield* Effect.promise(() =>
          storeFileAttachment({
            attachmentsDir: config.attachmentsDir,
            threadId: targetThreadId,
            name: "report.pdf",
            mimeType: "application/pdf",
            bytes: fileBytes,
          }),
        );
        yield* insertAttachmentContentCommitment({
          sql,
          attachmentId: ownFile.id,
          threadId: targetThreadId,
          contentSha256: computeAttachmentContentSha256(fileBytes),
          sizeBytes: fileBytes.byteLength,
        });
        const ownBinPath = path.join(config.attachmentsDir, `${ownFile.id}.bin`);
        const ownMetaPath = path.join(config.attachmentsDir, `${ownFile.id}.metadata.json`);
        const ownSidecarPath = path.join(config.attachmentsDir, `${ownFile.id}.provider.pdf`);
        // A directory at the sidecar path deterministically fails non-recursive
        // removal after metadata invalidation, simulating a crash mid-cleanup.
        yield* fileSystem.makeDirectory(ownSidecarPath);

        const failedAttempt = yield* Effect.result(
          hardDeleteThreadLocalData({ threadId: targetThreadId }),
        );
        assert.equal(failedAttempt._tag, "Failure");
        assert.isFalse(yield* exists(ownMetaPath));
        // DB rows must remain intact until physical cleanup succeeds so retry
        // still has exact SQL ownership evidence after metadata is gone.
        const commitmentsBeforeRetry = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count"
          FROM attachment_content_commitments
          WHERE thread_id = ${targetThreadId}
        `;
        assert.equal(commitmentsBeforeRetry[0]?.count, 1);

        yield* fileSystem.remove(ownSidecarPath, { recursive: true });
        yield* fileSystem.writeFileString(ownSidecarPath, "now-removable");
        const retryResult = yield* hardDeleteThreadLocalData({ threadId: targetThreadId });
        assert.deepEqual(retryResult, { deleted: true });
        assert.isFalse(yield* exists(ownBinPath));
        assert.isFalse(yield* exists(ownMetaPath));
        assert.isFalse(yield* exists(ownSidecarPath));
        const commitmentsAfterRetry = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count"
          FROM attachment_content_commitments
          WHERE thread_id = ${targetThreadId}
        `;
        assert.equal(commitmentsAfterRetry[0]?.count, 0);

        yield* hardDeleteThreadLocalData({ threadId: ThreadId.make("..") });
        assert.isTrue(yield* exists(sentinelPath));
      }),
  );

  it.effect(
    "preserves shared forked images until the last referencing thread is permanently deleted and fails closed on unreadable references",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectId = ProjectId.make("project-shared-hard-delete");
        const sourceThreadId = ThreadId.make("shared-source-thread");
        const forkThreadId = ThreadId.make("shared-fork-thread");
        const corruptThreadId = ThreadId.make("corrupt-ref-thread");
        const now = "2026-05-22T00:00:00.000Z";
        const sharedImageId = "shared-source-thread-00000000-0000-4000-8000-000000000021";
        const sourceOnlyImageId = "shared-source-thread-00000000-0000-4000-8000-000000000022";

        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Shared project', '/tmp/shared', '[]', ${now}, ${now})`;
        // Fork is soft-deleted (in Recycle Bin), so its shared image must still
        // survive permanent deletion of the source until the fork itself is purged.
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at)
          VALUES
            (${sourceThreadId}, ${projectId}, 'Source', ${now}, ${now}, ${now}),
            (${forkThreadId}, ${projectId}, 'Fork in Trash', ${now}, ${now}, ${now}),
            (${corruptThreadId}, ${projectId}, 'Corrupt', ${now}, ${now}, NULL)`;

        const sharedAttachmentJson = encodeJsonString([
          {
            type: "image",
            id: sharedImageId,
            name: "shared.png",
            mimeType: "image/png",
            sizeBytes: 6,
          },
        ]);
        const sourceAttachmentsJson = encodeJsonString([
          {
            type: "image",
            id: sharedImageId,
            name: "shared.png",
            mimeType: "image/png",
            sizeBytes: 6,
          },
          {
            type: "image",
            id: sourceOnlyImageId,
            name: "only.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ]);

        yield* sql`INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at, updated_at
          ) VALUES
            ('msg-source', ${sourceThreadId}, NULL, 'user', 'source', ${sourceAttachmentsJson}, 0, ${now}, ${now}),
            ('copy:shared-fork-thread:msg-source', ${forkThreadId}, NULL, 'user', 'fork', ${sharedAttachmentJson}, 0, ${now}, ${now}),
            ('msg-corrupt', ${corruptThreadId}, NULL, 'user', 'corrupt', '[', 0, ${now}, ${now})`;

        yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
        const sharedImagePath = path.join(config.attachmentsDir, `${sharedImageId}.png`);
        const sourceOnlyImagePath = path.join(config.attachmentsDir, `${sourceOnlyImageId}.png`);
        yield* fileSystem.writeFileString(sharedImagePath, "shared");
        yield* fileSystem.writeFileString(sourceOnlyImagePath, "only");

        yield* Effect.gen(function* () {
          // While another surviving thread has unreadable attachments_json, fail
          // closed and keep uncertain image files.
          yield* hardDeleteThreadLocalData({ threadId: sourceThreadId });
          assert.isTrue(yield* exists(sharedImagePath));
          assert.isTrue(yield* exists(sourceOnlyImagePath));
        }).pipe(
          Effect.ensuring(
            sql`DELETE FROM projection_thread_messages WHERE thread_id = ${corruptThreadId}`.pipe(
              Effect.orDie,
            ),
          ),
        );

        // Once the corrupt row is gone, deleting a fresh source thread removes its
        // unshared image while preserving the image still referenced by the fork.
        const sourceTwoId = ThreadId.make("shared-source-two");
        const sharedTwoId = "shared-source-two-00000000-0000-4000-8000-000000000031";
        const sourceTwoOnlyId = "shared-source-two-00000000-0000-4000-8000-000000000032";
        const sharedTwoPath = path.join(config.attachmentsDir, `${sharedTwoId}.png`);
        const sourceTwoOnlyPath = path.join(config.attachmentsDir, `${sourceTwoOnlyId}.png`);
        yield* fileSystem.writeFileString(sharedTwoPath, "shared2");
        yield* fileSystem.writeFileString(sourceTwoOnlyPath, "only2");

        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at)
          VALUES (${sourceTwoId}, ${projectId}, 'Source Two', ${now}, ${now}, ${now})`;
        const sharedTwoJson = encodeJsonString([
          {
            type: "image",
            id: sharedTwoId,
            name: "shared2.png",
            mimeType: "image/png",
            sizeBytes: 7,
          },
        ]);
        const sourceTwoJson = encodeJsonString([
          {
            type: "image",
            id: sharedTwoId,
            name: "shared2.png",
            mimeType: "image/png",
            sizeBytes: 7,
          },
          {
            type: "image",
            id: sourceTwoOnlyId,
            name: "only2.png",
            mimeType: "image/png",
            sizeBytes: 5,
          },
        ]);
        yield* sql`INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at, updated_at
          ) VALUES
            ('msg-source-two', ${sourceTwoId}, NULL, 'user', 'source2', ${sourceTwoJson}, 0, ${now}, ${now}),
            ('copy:shared-fork-thread:msg-source-two', ${forkThreadId}, NULL, 'user', 'fork2', ${sharedTwoJson}, 0, ${now}, ${now})`;

        yield* hardDeleteThreadLocalData({ threadId: sourceTwoId });
        assert.isFalse(yield* exists(sourceTwoOnlyPath));
        assert.isTrue(yield* exists(sharedTwoPath));

        // Permanently deleting the fork (last remaining reference) cleans up
        // the foreign-prefixed shared images as well.
        yield* hardDeleteThreadLocalData({ threadId: forkThreadId });
        assert.isFalse(yield* exists(sharedTwoPath));
        assert.isFalse(yield* exists(sharedImagePath));
      }),
  );
});
