import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  collectAttachmentReferences,
  collectAttachmentProtection,
} from "../persistence/attachmentReferences.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { ThreadId } from "@cafecode/contracts";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  parseAttachmentIdFromRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { readFileAttachmentOwner } from "../fileAttachmentStore.ts";
import { getThreadSecretsStore } from "../secrets/store.ts";
import { OrchestrationThreadHardDeleteError } from "./Errors.ts";
import { purgeProviderDaemonThreadPersistence } from "../providerDaemon/ProviderDaemonThreadPurge.ts";
import {
  OrchestrationEngineService,
  type ThreadHardDeleteFence,
} from "./Services/OrchestrationEngine.ts";
import { purgeOwnedThreadGroups } from "../persistence/threadOrganization.ts";

const GENERIC_FILE_ATTACHMENT_ARTIFACT_PATTERN = /\.(?:bin$|metadata\.|provider[.-])/u;

/**
 * A timestamp alone can repeat across a restore and re-delete. Check the
 * actual Trash command when supplied, including for local-only purges. The
 * transport preflight, FIFO reservation and final tombstone use this same
 * predicate so an earlier successful read never authorizes a later deletion.
 */
export const matchesThreadDeletion = (sql: SqlClient.SqlClient, input: ThreadHardDeleteFence) =>
  Effect.gen(function* () {
    if (input.expectedDeletedAt === undefined && input.expectedDeletionId === undefined)
      return true;
    const [row] = yield* sql<{
      readonly deletedAt: string | null;
      readonly deletionId: string | null;
    }>`
      SELECT t.deleted_at AS "deletedAt", m.deletion_id AS "deletionId"
      FROM projection_threads t
      LEFT JOIN projection_thread_metadata m ON m.thread_id = t.thread_id
      WHERE t.thread_id = ${input.threadId}
      LIMIT 1
    `;
    return (
      row?.deletedAt != null &&
      (input.expectedDeletedAt === undefined || input.expectedDeletedAt === row.deletedAt) &&
      (input.expectedDeletionId === undefined || input.expectedDeletionId === row.deletionId)
    );
  });

export const deleteThreadAttachments = Effect.fn("deleteThreadAttachments")(function* (
  threadId: ThreadId,
) {
  const config = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    yield* Effect.logWarning("skipping hard-delete attachment cleanup for unsafe thread id", {
      threadId,
    });
    return;
  }

  const readAttachmentRootEntries = fileSystem
    .readDirectory(config.attachmentsDir, { recursive: false })
    .pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as Array<string>),
      ),
    );

  const entries = yield* readAttachmentRootEntries;
  if (entries.length === 0) {
    return;
  }

  const protection = yield* collectAttachmentProtection(
    sql,
    threadId,
    threadSegment,
    entries,
    "hard-delete",
  );
  const otherOwnedAttachmentIds = new Set<string>(protection.otherOwnedAttachmentIds);

  const ownCommitmentRows = yield* sql<{ readonly attachmentId: string }>`
    SELECT attachment_id AS "attachmentId"
    FROM attachment_content_commitments
    WHERE thread_id = ${threadId}
  `;
  const ownCommittedIds = new Set<string>(ownCommitmentRows.map((row) => row.attachmentId));

  const ownUploadRows = yield* sql<{ readonly attachmentId: string; readonly state: string }>`
    SELECT attachment_id AS "attachmentId", state
    FROM file_attachment_uploads
    WHERE thread_id = ${threadId}
  `;
  const ownRetiredUploadIds = new Set<string>();
  const ownActiveWritingUploadIds = new Set<string>();
  for (const row of ownUploadRows) {
    if (row.state === "writing") {
      ownActiveWritingUploadIds.add(row.attachmentId);
    } else {
      ownRetiredUploadIds.add(row.attachmentId);
    }
  }

  const ownReferences = yield* collectAttachmentReferences(sql, entries, { only: threadId });
  const ownReferencedImageIds = new Set<string>();
  const ownReferencedFileIds = new Set<string>();
  for (const [id, kind] of ownReferences.attachmentIds) {
    (kind === "image" ? ownReferencedImageIds : ownReferencedFileIds).add(id);
  }

  // Thread segments are display-safe filename prefixes, not ownership
  // identities: two exact thread ids can sanitize to the same prefix. Read
  // generic upload ownership once, before deleting any metadata or sidecar.
  const allMetadataIds = new Set<string>();
  const ownedFileIds = new Set<string>();
  yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.gen(function* () {
        const normalizedEntry = entry.replace(/^[/\\]+/, "").replace(/\\/g, "/");
        if (
          normalizedEntry.length === 0 ||
          normalizedEntry.includes("/") ||
          !normalizedEntry.endsWith(".metadata.json")
        ) {
          return;
        }
        const id = parseAttachmentIdFromRelativePath(normalizedEntry);
        if (!id) {
          return;
        }
        allMetadataIds.add(id);
        if (parseThreadSegmentFromAttachmentId(id) !== threadSegment) {
          return;
        }
        const owner = yield* Effect.tryPromise(() =>
          readFileAttachmentOwner(config.attachmentsDir, id),
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (owner !== threadId) {
          otherOwnedAttachmentIds.add(id);
        } else {
          ownedFileIds.add(id);
        }
      }),
    { concurrency: 1 },
  );

  // Crash-and-retry recovery: if an earlier hard-delete attempt already unlinked
  // `${id}.metadata.json` before crashing, SQL still proves exact ownership
  // until `purgeHardDeletedThreadPersistence` commits. Never claim active
  // `'writing'` uploads or ids whose metadata is present and unverified.
  for (const id of [...ownCommittedIds, ...ownRetiredUploadIds, ...ownReferencedFileIds]) {
    if (
      !allMetadataIds.has(id) &&
      !otherOwnedAttachmentIds.has(id) &&
      !ownActiveWritingUploadIds.has(id) &&
      parseThreadSegmentFromAttachmentId(id) === threadSegment
    ) {
      ownedFileIds.add(id);
    }
  }

  // Invalidate generic handles before the final directory inventory. Provider
  // publishers revalidate the source after publishing and compensate on
  // failure; this ordering closes the late PDF/text-sidecar publication race.
  const removableOwnedFileIds = Array.from(ownedFileIds).filter(
    (id) => !otherOwnedAttachmentIds.has(id),
  );
  yield* Effect.forEach(
    removableOwnedFileIds,
    (id) => {
      const targetPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${id}.metadata.json`,
      });
      return targetPath ? fileSystem.remove(targetPath, { force: true }) : Effect.void;
    },
    { concurrency: 1 },
  );

  if (protection.unreadableReferences) {
    yield* Effect.logWarning(
      "skipping hard-delete image attachment removal while another thread has unreadable attachments",
      { threadId },
    );
  }

  const currentEntries = yield* readAttachmentRootEntries;
  yield* Effect.forEach(
    currentEntries,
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

        const isGenericArtifact = GENERIC_FILE_ATTACHMENT_ARTIFACT_PATTERN.test(relativePath);
        if (isGenericArtifact) {
          // An upload can be between its data and metadata writes. Never infer
          // generic file ownership from its lossy filename prefix alone.
          if (!ownedFileIds.has(attachmentId) || otherOwnedAttachmentIds.has(attachmentId)) {
            return;
          }
        } else {
          if (
            protection.unreadableReferences ||
            otherOwnedAttachmentIds.has(attachmentId) ||
            protection.referencedAttachmentIds.has(attachmentId) ||
            allMetadataIds.has(attachmentId)
          ) {
            return;
          }
          const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachmentId);
          if (!attachmentThreadSegment) {
            return;
          }
          const isEligibleImage =
            attachmentThreadSegment === threadSegment
              ? !protection.hasCollidingSegmentThread ||
                ownCommittedIds.has(attachmentId) ||
                ownReferencedImageIds.has(attachmentId)
              : ownReferencedImageIds.has(attachmentId);
          if (!isEligibleImage) {
            return;
          }
        }

        const targetPath = resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath,
        });
        if (!targetPath) {
          return;
        }
        yield* fileSystem.remove(targetPath, { force: true });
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
        DELETE FROM attachment_content_commitments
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
export const hardDeleteThreadLocalData = Effect.fn("hardDeleteThreadLocalData")(function* (
  input: ThreadHardDeleteFence,
) {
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
  // A conversation purge grants no authority over working files. Standalone
  // directories can contain the only copy of a deliverable, including files
  // created after the user reviewed the chat or by another native fork. Keep
  // the ownership rows and paths intact even for the final owner and on retry.
  // The tombstone above bars further session access through this thread while
  // the host's Storage view can still identify the retained directory.
  return yield* orchestrationEngine.purgeHardDeletedThread(input);
});
