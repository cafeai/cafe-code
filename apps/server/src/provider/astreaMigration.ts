import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AstreaMigrationInput,
  type AstreaMigrationResult,
  type ChatAttachment,
  OrchestrationEvent,
  ProviderRuntimeEvent,
  type ThreadId,
} from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { astreaContent, AstreaContentError, astreaContentScope } from "./astreaContent.ts";
import { astreaProjection, linkAstreaEvent, saveAstreaEvent } from "./astreaEvents.ts";
import {
  cleanupLegacyAttachments,
  readPendingCleanup,
  stageLegacyAttachments,
} from "./astreaLegacyAttachments.ts";
import { readAstreaOwner, recordAstreaOwner } from "./astreaPrivacy.ts";
import type { NativeHistory } from "./nativeHistory.ts";
import { persistAstreaJournal } from "../providerDaemon/EventJournal.ts";

type Sql = SqlClient.SqlClient;
const unavailable = () => new AstreaContentError();
const decodeEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
const decodeRuntime = Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderRuntimeEvent));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const blocked = { state: "blocked", eventCount: 0, attachmentCount: 0, messageCount: 0 } as const;

// Legacy projections can outlive compacted event data. Only retire a visible
// body when exactly that value can be reconstructed from the encrypted events.
const readVisibleBodies = (sql: Sql, threadId: ThreadId) =>
  sql<{ id: string; text: string; body: string }>`
    SELECT 'message:'||message_id AS id,text,COALESCE(attachments_json,'[]') AS body
      FROM projection_thread_messages WHERE thread_id=${threadId}
    UNION ALL SELECT 'activity:'||activity_id,summary,payload_json
      FROM projection_thread_activities WHERE thread_id=${threadId}
    UNION ALL SELECT 'queue:'||item_id,prompt_text,attachments_json
      FROM projection_thread_follow_ups WHERE thread_id=${threadId}
    UNION ALL SELECT 'revision:'||item_id,cast(revision AS TEXT),'null'
      FROM projection_thread_follow_ups WHERE thread_id=${threadId}
    UNION ALL SELECT 'block:'||item_id,blocked_reason,'null'
      FROM projection_thread_follow_ups WHERE thread_id=${threadId} AND blocked_reason IS NOT NULL
    UNION ALL SELECT 'plan:'||plan_id,plan_markdown,'null'
      FROM projection_thread_proposed_plans WHERE thread_id=${threadId}
    UNION ALL SELECT 'description',description,'null'
      FROM projection_thread_metadata WHERE thread_id=${threadId} AND description IS NOT NULL
    UNION ALL SELECT 'diff:'||turn_id,'',checkpoint_files_json
      FROM projection_turns WHERE thread_id=${threadId} AND checkpoint_files_json<>'[]'
    ORDER BY 1`;

const inventory = (sql: Sql, threadId: ThreadId) =>
  Effect.gen(function* () {
    const [info] = yield* sql<{
      instanceId: string;
      title: string;
      messageCount: number;
      eventCount: number;
      lastSequence: number;
      totalBytes: number;
      unsupported: number;
      native: number;
    }>`SELECT COALESCE(json_extract(t.model_selection_json,'$.instanceId'),json_extract(t.model_selection_json,'$.provider')) AS instanceId,t.title,
    (SELECT count(*) FROM projection_thread_messages WHERE thread_id=t.thread_id) AS messageCount,
    (SELECT count(*) FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=t.thread_id) AS eventCount,
    (SELECT max(sequence) FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=t.thread_id) AS lastSequence,
    COALESCE((SELECT sum(length(cast(payload_json AS BLOB))) FROM orchestration_events WHERE aggregate_kind='thread' AND stream_id=t.thread_id),0)
      + COALESCE((SELECT sum(length(cast(event_json AS BLOB))) FROM provider_daemon_events e JOIN provider_daemon_event_threads a ON e.cursor=a.cursor WHERE a.thread_id=t.thread_id),0) AS totalBytes,
    EXISTS(SELECT 1 FROM astrea_content_references r WHERE r.thread_id=t.thread_id AND r.kind='title') AS native,
    (t.deleted_at IS NOT NULL OR
      EXISTS(SELECT 1 FROM projection_thread_sessions WHERE thread_id=t.thread_id AND
        (active_turn_id IS NOT NULL OR status IN ('running','starting','ready'))) OR
      EXISTS(SELECT 1 FROM provider_session_runtime WHERE thread_id=t.thread_id AND status IN ('connecting','running','ready','starting')) OR
      EXISTS(SELECT 1 FROM provider_daemon_command_threads a JOIN provider_daemon_commands c USING(command_id)
        WHERE a.thread_id=t.thread_id AND (c.status='running' OR EXISTS(SELECT 1 FROM provider_daemon_command_threads other
          WHERE other.command_id=a.command_id AND other.thread_id<>a.thread_id))) OR
      EXISTS(SELECT 1 FROM chat_message_images WHERE thread_id=t.thread_id) OR
      EXISTS(SELECT 1 FROM checkpoint_diff_blobs WHERE thread_id=t.thread_id) OR
      EXISTS(SELECT 1 FROM projection_thread_goals WHERE thread_id=t.thread_id) OR
      EXISTS(SELECT 1 FROM scheduled_followups WHERE thread_id=t.thread_id) OR
      EXISTS(SELECT 1 FROM projection_thread_messages WHERE thread_id=t.thread_id AND is_streaming=1) OR
      EXISTS(SELECT 1 FROM projection_thread_context_bootstraps WHERE thread_id=t.thread_id) OR
      EXISTS(SELECT 1 FROM visualization_history WHERE thread_id=t.thread_id)) AS unsupported
    FROM projection_threads t WHERE thread_id=${threadId}`;
    return info;
  });

function replaceAttachments(
  event: OrchestrationEvent,
  mapped: ReadonlyMap<string, ChatAttachment>,
): OrchestrationEvent {
  const replace = (a: ChatAttachment) => mapped.get(a.id) ?? a;
  if (event.type === "thread.message-sent" && event.payload.attachments)
    return {
      ...event,
      payload: { ...event.payload, attachments: event.payload.attachments.map(replace) },
    };
  if (event.type === "thread.follow-up-enqueued" || event.type === "thread.follow-up-updated") {
    const item = event.payload.item;
    return {
      ...event,
      payload: { ...event.payload, item: { ...item, attachments: item.attachments.map(replace) } },
    };
  }
  return event;
}

// A ticket is valid only on the same authenticated connection, for this
// account, inventory and time window. No import or deletion occurs in preview.
export const makeAstreaMigration = () => {
  const key = randomBytes(32);
  return (
    sql: Sql,
    input: AstreaMigrationInput,
    attachmentsDir: string,
    history: NativeHistory | undefined,
    authorize: Effect.Effect<void, AstreaContentError>,
  ): Effect.Effect<AstreaMigrationResult, AstreaContentError> =>
    Effect.gen(function* () {
      yield* authorize;
      const { threadId, instanceId } = input;
      const owner = yield* readAstreaOwner(sql, threadId);
      if (owner && owner.instanceId !== instanceId) return yield* unavailable();
      const content = yield* astreaContent(sql, instanceId, owner?.accountKey, owner?.profileId);
      if (!input.contentScope || astreaContentScope(content) !== input.contentScope)
        return yield* unavailable();
      const info = yield* inventory(sql, threadId);
      if (!info || info.instanceId !== instanceId) return blocked;
      const { messageCount, eventCount } = info;
      const counts = { messageCount, eventCount, attachmentCount: 0 };
      const now = yield* Clock.currentTimeMillis;
      const issued = input.action === "preview" ? now : Number(input.confirmation?.split(".")[0]);
      const valid = (confirmation: string) =>
        Number.isSafeInteger(issued) &&
        issued <= now &&
        now - issued <= 300000 &&
        confirmation === input.confirmation;
      if (info.native && owner) {
        const pending = yield* readPendingCleanup(sql, threadId);
        if (!pending) return { ...counts, state: "native" } as const;
        // A prior migration can commit immediately before a crash or a file
        // becoming unavailable. The old import ticket never grants a retry.
        counts.attachmentCount = pending.attachmentCount;
        const confirmation =
          String(issued) +
          "." +
          createHmac("sha256", key)
            .update(
              encodeJson(["cleanup", issued, threadId, instanceId, input.contentScope, pending]),
            )
            .digest("hex");
        if (input.action === "preview") return { ...counts, state: "ready", confirmation } as const;
        if (!valid(confirmation)) return yield* unavailable();
        yield* cleanupLegacyAttachments(
          sql,
          threadId,
          content,
          attachmentsDir,
          pending.recordId,
          authorize,
        );
        return { ...counts, state: "migrated" } as const;
      }
      // Keep the comparison and its writer transaction bounded. A mixed or
      // incomplete history is never guessed from a display label or prompt.
      if (
        info.unsupported ||
        !eventCount ||
        info.totalBytes > 64 * 1024 * 1024 ||
        eventCount > 50000
      )
        return { ...counts, state: "blocked" } as const;
      const receipts = yield* sql<{
        nativeId: string;
        scope: string;
        cwd: string;
        account: string;
        eligible: number;
      }>`
        SELECT native_id AS nativeId,scope,cwd,account,
          (driver='axiom' AND instance_id=${instanceId} AND account=${content.accountKey} AND owned=1 AND claimed=0
            AND NOT EXISTS (SELECT 1 FROM provider_native_history h2 WHERE h2.thread_id<>h.thread_id AND h2.driver=h.driver AND h2.native_id=h.native_id))
            AS eligible FROM provider_native_history h WHERE thread_id=${threadId} LIMIT 2`;
      const receipt = receipts[0];
      const readRuntime = sql<{
        sessionId: string | null;
        accountKey: string | null;
        version: number | null;
      }>`
        SELECT json_extract(resume_cursor_json,'$.sessionId') AS sessionId,
          json_extract(resume_cursor_json,'$.accountKey') AS accountKey,
          json_extract(resume_cursor_json,'$.schemaVersion') AS version
        FROM provider_session_runtime WHERE thread_id=${threadId} AND resume_cursor_json IS NOT NULL`;
      const runtime = yield* readRuntime;
      if (
        receipts.length > 1 ||
        runtime.some(
          (cursor) =>
            !receipt ||
            cursor.sessionId !== receipt.nativeId ||
            cursor.accountKey !== content.accountKey ||
            (cursor.version !== 2 && cursor.version !== 3),
        ) ||
        (messageCount > 0 && !receipt) ||
        (receipt && (!receipt.eligible || !history || !(yield* history.matches(receipt))))
      )
        return { ...counts, state: "blocked" } as const;
      const readEvents = sql<{
        sequence: number;
        eventId: string;
        type: string;
        aggregateKind: string;
        aggregateId: string;
        occurredAt: string;
        commandId: string | null;
        causationEventId: string | null;
        correlationId: string | null;
        metadata: string;
        payload: string;
      }>`SELECT sequence,event_id AS eventId,event_type AS type,aggregate_kind AS aggregateKind,stream_id AS aggregateId,
        occurred_at AS occurredAt,command_id AS commandId,causation_event_id AS causationEventId,
        -- The opt-in storage pass encodes a repeated command ID as an
          -- empty BLOB. Text (including empty text) and NULL remain literal.
          CASE WHEN correlation_id = X'' THEN command_id ELSE correlation_id END AS correlationId,metadata_json AS metadata,payload_json AS payload FROM orchestration_events
        WHERE aggregate_kind='thread' AND stream_id=${threadId} ORDER BY sequence`;
      const readJournal = sql<{
        ownerKey: string;
        cursor: number;
        json: string;
      }>`SELECT owner_key AS ownerKey,e.cursor,event_json AS json
        FROM provider_daemon_events e LEFT JOIN provider_daemon_event_threads a ON a.cursor=e.cursor
        WHERE a.thread_id=${threadId} OR (a.thread_id IS NULL AND CASE WHEN json_valid(event_json) THEN json_extract(event_json,'$.threadId') END=${threadId})
        ORDER BY e.cursor`;
      const readCommands = sql<{
        id: string;
        updated: string;
        status: string;
      }>`SELECT c.command_id AS id,updated_at AS updated,status
        FROM provider_daemon_commands c WHERE EXISTS(SELECT 1 FROM provider_daemon_command_threads a WHERE a.command_id=c.command_id AND a.thread_id=${threadId})
          OR CASE WHEN json_valid(request_json) THEN json_extract(request_json,'$.payload.threadId') END=${threadId} ORDER BY c.command_id`;
      const raw = yield* readEvents;
      const journal = yield* readJournal;
      const commands = yield* readCommands;
      if (commands.some((row) => row.status === "running"))
        return { ...counts, state: "blocked" } as const;
      const events: OrchestrationEvent[] = [];
      const attachments = new Map<string, ChatAttachment>();
      const expected = new Map<string, { text: string; body: unknown }>();
      const remember = (id: string, text: string, body: unknown = null) =>
        expected.set(id, { text, body });
      let title: string | undefined;
      for (const row of raw) {
        const event = yield* decodeEvent({
          ...row,
          payload: yield* decodeJson(row.payload),
          metadata: yield* decodeJson(row.metadata),
        });
        if (
          event.type === "thread.forked" ||
          event.type === "thread.duplicated" ||
          (event.type === "thread.session-set" &&
            ((event.payload.session.providerName !== null &&
              event.payload.session.providerName !== "axiom" &&
              event.payload.session.providerName !== instanceId) ||
              (event.payload.session.providerInstanceId !== undefined &&
                event.payload.session.providerInstanceId !== instanceId))) ||
          ("threadId" in event.payload && event.payload.threadId !== threadId) ||
          ("modelSelection" in event.payload &&
            event.payload.modelSelection &&
            event.payload.modelSelection.instanceId !== instanceId)
        )
          return { ...counts, state: "blocked" } as const;
        if (event.type === "thread.created" || event.type === "thread.meta-updated")
          title = event.payload.title ?? title;
        if (event.type === "thread.created" || event.type === "thread.metadata-updated") {
          if (event.payload.description != null) remember("description", event.payload.description);
          else expected.delete("description");
        } else if (event.type === "thread.message-sent") {
          const { messageId, text, streaming } = event.payload;
          const id = "message:" + messageId;
          const previous = expected.get(id);
          const prior = previous?.text ?? "";
          remember(
            id,
            streaming ? prior + text : text || prior,
            event.payload.attachments ?? previous?.body ?? [],
          );
        } else if (event.type === "thread.message.assistant-repair-applied") {
          const { messageId, suffix } = event.payload;
          const id = "message:" + messageId;
          const previous = expected.get(id);
          if (!previous) return { ...counts, state: "blocked" } as const;
          remember(id, previous.text + suffix, previous.body);
        } else if (event.type === "thread.activity-appended") {
          const { id, summary, payload } = event.payload.activity;
          remember("activity:" + id, summary, payload);
        } else if (event.type === "thread.proposed-plan-upserted") {
          const { id, planMarkdown } = event.payload.proposedPlan;
          remember("plan:" + id, planMarkdown);
        } else if (event.type === "thread.turn-diff-completed") {
          remember("diff:" + event.payload.turnId, "", event.payload.files);
        } else if (
          event.type === "thread.follow-up-enqueued" ||
          event.type === "thread.follow-up-updated"
        ) {
          const item = event.payload.item;
          if (item.modelSelection.instanceId !== instanceId)
            return { ...counts, state: "blocked" } as const;
          remember("queue:" + item.id, item.promptText, item.attachments);
          remember("revision:" + item.id, String(item.revision));
          if (item.blockedReason !== null) remember("block:" + item.id, item.blockedReason);
          else expected.delete("block:" + item.id);
        } else if (event.type === "thread.follow-up-blocked") {
          remember("revision:" + event.payload.itemId, String(event.payload.revision));
          remember("block:" + event.payload.itemId, event.payload.blockedReason);
        }
        const included =
          event.type === "thread.message-sent"
            ? event.payload.attachments
            : event.type === "thread.follow-up-enqueued" ||
                event.type === "thread.follow-up-updated"
              ? event.payload.item.attachments
              : undefined;
        for (const attachment of included ?? []) {
          const prior = attachments.get(attachment.id);
          if (prior && encodeJson(prior) !== encodeJson(attachment))
            return { ...counts, state: "blocked" } as const;
          attachments.set(attachment.id, attachment);
        }
        if (astreaProjection(event)) events.push(event);
      }
      counts.attachmentCount = attachments.size;
      const visible = yield* readVisibleBodies(sql, threadId);
      for (const row of visible) {
        const value = expected.get(row.id);
        if (
          !value ||
          value.text !== row.text ||
          !isDeepStrictEqual(value.body, yield* decodeJson(row.body))
        )
          return { ...counts, state: "blocked" } as const;
      }
      if (!events.some((event) => event.type === "thread.created") || title !== info.title)
        return { ...counts, state: "blocked" } as const;
      const sign = (rows: typeof raw, logs: typeof journal, requests: typeof commands) =>
        String(issued) +
        "." +
        createHmac("sha256", key)
          .update(
            encodeJson([
              issued,
              threadId,
              instanceId,
              input.contentScope,
              receipts,
              runtime,
              visible,
              rows,
              logs,
              requests,
            ]),
          )
          .digest("hex");
      const confirmation = sign(raw, journal, commands);
      if (input.action === "preview") return { ...counts, state: "ready", confirmation } as const;
      if (!valid(confirmation)) return yield* unavailable();
      yield* authorize;
      yield* recordAstreaOwner(sql, threadId, instanceId, content);
      const staged = yield* stageLegacyAttachments(
        sql,
        threadId,
        content,
        attachmentsDir,
        [...attachments.values()],
        authorize,
      );
      const changes: Array<{
        sequence: number;
        payload: string;
        ref: Parameters<typeof linkAstreaEvent>[1];
      }> = [];
      for (const event of events) {
        const saved = yield* saveAstreaEvent(
          content,
          threadId,
          replaceAttachments(event, staged.mapped),
          true,
        );
        if (!saved) return yield* unavailable();
        changes.push({
          sequence: event.sequence,
          payload: encodeJson(saved.redacted.payload),
          ref: saved.ref,
        });
      }
      const pointers: Array<{ cursor: number; json: string }> = [];
      for (const row of journal) {
        const event = yield* decodeRuntime(row.json);
        if (event.threadId !== threadId || event.provider !== "axiom") return yield* unavailable();
        const json = yield* persistAstreaJournal(sql, row.ownerKey, event, row.json, true);
        pointers.push({ cursor: row.cursor, json });
      }
      yield* authorize;
      const current = yield* astreaContent(sql, instanceId, content.accountKey, content.profileId);
      if (astreaContentScope(current) !== input.contentScope) return yield* unavailable();
      // Reserve the adoption nonce independently of the live binding. A
      // crash after native adoption can only repeat this exact ID, and an
      // ordinary open can never race it by minting a replacement conversation.
      let creationId: string | undefined;
      if (receipt) {
        yield* sql`INSERT INTO astrea_migration_reservations (thread_id,creation_id,native_id)
          SELECT ${threadId},COALESCE((SELECT creation_id FROM astrea_thread_bindings WHERE thread_id=${threadId}),${randomUUID()}),${receipt.nativeId}
          WHERE EXISTS (SELECT 1 FROM astrea_content_owners WHERE thread_id=${threadId})
          ON CONFLICT(thread_id) DO NOTHING`;
        const [reservation] = yield* sql<{
          id: string;
        }>`SELECT creation_id AS id FROM astrea_migration_reservations
          WHERE thread_id=${threadId} AND native_id=${receipt.nativeId}`;
        if (!reservation) return yield* unavailable();
        creationId = reservation.id;
        yield* current.adopt(reservation.id, receipt.nativeId);
      }
      yield* authorize;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const latest = yield* inventory(sql, threadId);
          if (
            !latest ||
            latest.unsupported ||
            latest.native ||
            !isDeepStrictEqual(visible, yield* readVisibleBodies(sql, threadId)) ||
            encodeJson(runtime) !== encodeJson(yield* readRuntime) ||
            encodeJson(latest) !== encodeJson(info) ||
            sign(yield* readEvents, yield* readJournal, yield* readCommands) !== confirmation
          )
            return yield* unavailable();
          if (receipt && creationId) {
            const [qualified] = yield* sql`SELECT 1 FROM provider_native_history h
              WHERE h.thread_id=${threadId} AND h.account=${content.accountKey} AND h.instance_id=${instanceId}
              AND h.native_id=${receipt.nativeId} AND h.scope=${receipt.scope} AND h.driver='axiom'
              AND h.owned=1 AND h.claimed=0 AND NOT EXISTS (SELECT 1 FROM provider_native_history other
                WHERE other.driver=h.driver AND other.native_id=h.native_id AND other.thread_id<>h.thread_id)`;
            if (!qualified) return yield* unavailable();
            yield* sql`INSERT INTO astrea_thread_bindings(thread_id,instance_id,profile_id,account_key,creation_id)
              VALUES (${threadId},${instanceId},${content.profileId},${content.accountKey},${creationId}) ON CONFLICT(thread_id) DO NOTHING`;
            yield* sql`UPDATE astrea_thread_bindings SET native_id=${receipt.nativeId}
              WHERE thread_id=${threadId} AND creation_id=${creationId} AND native_id IS NULL`;
            const [bound] =
              yield* sql`SELECT 1 FROM astrea_thread_bindings WHERE thread_id=${threadId}
              AND creation_id=${creationId} AND native_id=${receipt.nativeId}`;
            if (!bound) return yield* unavailable();
            yield* sql`UPDATE provider_session_runtime SET resume_cursor_json=json_set(resume_cursor_json,'$.schemaVersion',3)
              WHERE thread_id=${threadId} AND resume_cursor_json IS NOT NULL`;
            yield* sql`DELETE FROM astrea_migration_reservations WHERE thread_id=${threadId}`;
          }
          for (const change of changes) {
            yield* sql`UPDATE orchestration_events SET payload_json=${change.payload} WHERE sequence=${change.sequence} AND stream_id=${threadId}`;
            yield* linkAstreaEvent(sql, change.ref, change.sequence);
          }
          for (const row of pointers)
            yield* sql`UPDATE provider_daemon_events SET event_json=${row.json} WHERE cursor=${row.cursor}`;
          // Keep consumed identities so no historical paid operation can replay.
          for (const row of commands)
            yield* sql`UPDATE provider_daemon_commands SET request_json='private-recovery-v1:'||lower(hex(randomblob(32))),
            error_json=NULL,response_json=NULL WHERE command_id=${row.id}`;
          yield* sql`UPDATE projection_threads SET title='AstreaAI' WHERE thread_id=${threadId}`;
          yield* sql`UPDATE projection_thread_metadata SET description=NULL WHERE thread_id=${threadId}`;
          yield* sql`UPDATE projection_thread_messages SET text='',attachments_json=NULL WHERE thread_id=${threadId}`;
          yield* sql`UPDATE projection_thread_activities SET summary='AstreaAI',payload_json='{}' WHERE thread_id=${threadId}`;
          yield* sql`UPDATE projection_thread_proposed_plans SET plan_markdown='AstreaAI' WHERE thread_id=${threadId}`;
          yield* sql`UPDATE projection_thread_sessions SET last_error=NULL WHERE thread_id=${threadId}`;
          yield* sql`UPDATE projection_thread_follow_ups SET prompt_text='',attachments_json='[]',blocked_reason=NULL WHERE thread_id=${threadId}`;
          yield* sql`UPDATE projection_turns SET checkpoint_files_json='[]' WHERE thread_id=${threadId}`;
          yield* sql`UPDATE provider_session_runtime SET runtime_payload_json=json_remove(runtime_payload_json,'$.lastError') WHERE thread_id=${threadId}`;
          yield* sql`UPDATE orchestration_command_receipts SET error=NULL WHERE aggregate_kind='thread' AND aggregate_id=${threadId}`;
          yield* sql`DELETE FROM pending_notifications WHERE thread_id=${threadId}`;
          yield* sql`DELETE FROM provider_activity_diagnostics WHERE thread_id=${threadId}`;
          yield* staged.checkpoint;
        }),
      );
      yield* staged.cleanup;
      return { ...counts, state: "migrated" } as const;
    }).pipe(Effect.mapError(unavailable));
};
