import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ThreadId } from "@cafecode/contracts";

import {
  parseAttachmentIdFromRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { getThreadSecretsStore } from "../secrets/store.ts";
import { OrchestrationThreadHardDeleteError } from "./Errors.ts";
import { purgeProviderDaemonThreadPersistence } from "../providerDaemon/ProviderDaemonThreadPurge.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { purgeOwnedThreadGroups } from "../persistence/threadOrganization.ts";
import { makeStandaloneWorkspaceStore } from "./standaloneWorkspace.ts";

export const deleteThreadAttachments = Effect.fn("deleteThreadAttachments")(function* (
  threadId: ThreadId,
) {
  const config = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    yield* Effect.logWarning("skipping hard-delete attachment cleanup for unsafe thread id", {
      threadId,
    });
    return;
  }

  const entries = yield* fileSystem
    .readDirectory(config.attachmentsDir, { recursive: false })
    .pipe(Effect.catch(() => Effect.succeed([] as Array<string>)));

  yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.gen(function* () {
        const relativePath = entry.replace(/^[/\\]+/, "").replace(/\\/g, "/");
        if (relativePath.length === 0 || relativePath.includes("/")) {
          return;
        }
        const attachmentId = parseAttachmentIdFromRelativePath(relativePath);
        if (!attachmentId) {
          return;
        }
        const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachmentId);
        if (!attachmentThreadSegment || attachmentThreadSegment !== threadSegment) {
          return;
        }
        yield* fileSystem.remove(path.join(config.attachmentsDir, relativePath), {
          force: true,
        });
      }),
    { concurrency: 1 },
  );
});

/**
 * Delete every durable row owned by a thread while deliberately retaining its
 * `hard_deleted_threads` tombstone. This effect is exported for the
 * OrchestrationEngine worker; production callers must use
 * `hardDeleteThreadLocalData` so the deletion stays serialized with commands.
 */
export const purgeHardDeletedThreadPersistence = Effect.fn("purgeHardDeletedThreadPersistence")(
  function* (input: { readonly threadId: ThreadId }) {
    const sql = yield* SqlClient.SqlClient;

    // Desktop and daemon usually share a database, but remote/supervisor
    // deployments may not. The authenticated daemon RPC purges its own store;
    // this second idempotent pass covers daemon rows in the orchestration DB
    // without assuming both processes were configured with the same file.
    yield* purgeProviderDaemonThreadPersistence(input);

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        DELETE FROM provider_subagent_history_bindings
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM provider_subagent_history_roots
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM provider_session_runtime
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM provider_supervisor_sessions
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_thread_sessions
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_thread_goals
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_pending_approvals
        WHERE thread_id = ${input.threadId}
      `;
        // The materialized owner keeps an ordering watermark even when its
        // activity evidence is removed. Permanent deletion must erase that
        // thread-owned witness explicitly before deleting source activities,
        // including on legacy handles with foreign-key enforcement disabled.
        yield* sql`
        DELETE FROM projection_native_agent_bindings
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_thread_activities
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM provider_activity_diagnostics
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_thread_messages
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        UPDATE projection_thread_proposed_plans
        SET implementation_thread_id = NULL
        WHERE implementation_thread_id = ${input.threadId}
          AND thread_id <> ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_thread_proposed_plans
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_thread_read_state
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM pending_notifications
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        UPDATE projection_turns
        SET
          source_proposed_plan_thread_id = NULL,
          source_proposed_plan_id = NULL
        WHERE source_proposed_plan_thread_id = ${input.threadId}
          AND thread_id <> ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_turns
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM checkpoint_diff_blobs
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_command_receipts
        WHERE aggregate_kind = 'thread'
          AND aggregate_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_message_identity_hydration
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_message_identities
        WHERE thread_id = ${input.threadId}
      `;
        // The compact steer ledgers contain no prompt text, but their thread
        // identities and recovery authority must still be erased explicitly.
        // Candidate/barrier rows would also cascade from event deletion while
        // foreign keys are enabled; explicit cleanup keeps hard delete correct
        // for databases that were opened with FK enforcement disabled.
        yield* sql`
        DELETE FROM orchestration_unsettled_codex_steer_hydration
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_unsettled_codex_steer_intents
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_codex_steer_recovery_barriers
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_codex_steer_control_barriers
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_pending_codex_steer_acceptances
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM thread_checkpoint_retired_turns WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM thread_checkpoint_request_epochs WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM thread_checkpoint_workspace_fences WHERE thread_id = ${input.threadId}
      `;
        // Groups this thread owned and its own metadata row. Surviving members
        // (live or in the Recycle Bin) return to top level instead of being
        // orphaned beneath a group that can never be restored.
        yield* purgeOwnedThreadGroups(sql, input.threadId);
        yield* sql`
        DELETE FROM projection_thread_follow_ups
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_thread_follow_up_state
        WHERE thread_id = ${input.threadId}
      `;
        yield* sql`
        DELETE FROM projection_threads
        WHERE thread_id = ${input.threadId}
      `;
      }),
    );

    return { deleted: true as const };
  },
);

/**
 * Permanently delete one Cafe thread using a two-phase engine barrier.
 *
 * The first engine envelope installs the durable identity tombstone and drops
 * the thread from the command read model. File cleanup then runs without
 * blocking unrelated command processing. The second engine envelope purges
 * rows in FIFO order. Any command or stale provider writer arriving between
 * the two phases is rejected by the read model or migration-65 SQL guards.
 */
export const hardDeleteThreadLocalData = Effect.fn("hardDeleteThreadLocalData")(function* (input: {
  readonly threadId: ThreadId;
}) {
  const orchestrationEngine = yield* OrchestrationEngineService;

  yield* orchestrationEngine.retireThreadForHardDelete(input);
  const secretConfig = yield* ServerConfig;
  const secretStore = getThreadSecretsStore(secretConfig.secretsDir);
  yield* Effect.tryPromise({
    try: async () => {
      if ((await secretStore.list(input.threadId)).secrets.length > 0)
        await secretStore.clear(input.threadId);
    },
    catch: () =>
      new OrchestrationThreadHardDeleteError({
        operation: "purge",
        detail: "hard-delete-persistence-failed",
      }),
  });
  yield* deleteThreadAttachments(input.threadId);
  const standaloneWorkspaces = yield* makeStandaloneWorkspaceStore;
  yield* standaloneWorkspaces.remove(input.threadId);
  return yield* orchestrationEngine.purgeHardDeletedThread(input);
});
