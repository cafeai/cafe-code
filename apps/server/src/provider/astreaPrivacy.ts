import {
  AstreaDraftContent,
  type AstreaDraftInput,
  type AstreaDraftResult,
  type ProviderInstanceId,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  astreaContent,
  AstreaContentError,
  astreaContentScope,
  isAstreaInstance,
  type AstreaContent,
} from "./astreaContent.ts";

type Sql = SqlClient.SqlClient;
export interface AstreaOwner {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly accountKey: string;
  readonly profileId: string;
}
const unavailable = () => new AstreaContentError();
export const isAstreaSelection = (sql: Sql, instanceId?: ProviderInstanceId) =>
  !!instanceId && (instanceId === "axiom" || isAstreaInstance(sql, instanceId));

export const readAstreaOwner = (sql: Sql, threadId: ThreadId) =>
  sql<AstreaOwner>`SELECT thread_id AS threadId,instance_id AS instanceId,
    account_key AS accountKey,profile_id AS profileId FROM astrea_content_owners WHERE thread_id=${threadId}`.pipe(
    Effect.map((rows) => rows.at(0)),
    Effect.mapError(unavailable),
  );

export const openAstreaOwner = (sql: Sql, owner: AstreaOwner) =>
  astreaContent(sql, owner.instanceId, owner.accountKey, owner.profileId);

// A native history removed in another client must not reappear through the
// surviving presentation records. Draft-only namespaces have no native ID.
export const verifyAstreaView = (sql: Sql, threadId: ThreadId, content: AstreaContent) =>
  Effect.gen(function* () {
    const [binding] = yield* sql<{ id: string; nativeId: string; available: number }>`
      SELECT b.creation_id AS id,b.native_id AS nativeId,
        EXISTS(SELECT 1 FROM provider_native_history h WHERE h.thread_id=b.thread_id
          AND h.native_id=b.native_id AND h.driver='axiom' AND h.instance_id=b.instance_id
          AND h.account=b.account_key AND h.owned=1 AND h.claimed=0) AS available
      FROM astrea_thread_bindings b WHERE b.thread_id=${threadId} AND b.native_id IS NOT NULL`.pipe(
      Effect.mapError(unavailable),
    );
    if (!binding) return;
    if (binding.available !== 1) return yield* unavailable();
    yield* content.verify(binding.id, binding.nativeId);
  });

// Presentation records live independently of the conversation. Every
// independent read surface must check that the bound conversation survives.
// The deletion workflow still needs raw owner access after it has removed it.
export const openAstreaView = (sql: Sql, owner: AstreaOwner) =>
  Effect.gen(function* () {
    const content = yield* openAstreaOwner(sql, owner);
    yield* verifyAstreaView(sql, owner.threadId, content);
    return content;
  });

export const recordAstreaOwner = (
  sql: Sql,
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  content: AstreaContent,
) =>
  Effect.gen(function* () {
    // An account change between discovery and acquisition cannot retarget a
    // thread. SQLite also checks retired IDs, old receipts and native bindings.
    yield* sql`INSERT INTO astrea_content_owners (thread_id,instance_id,account_key,profile_id)
      VALUES (${threadId},${instanceId},${content.accountKey},${content.profileId})
      ON CONFLICT(thread_id) DO NOTHING`.pipe(Effect.mapError(unavailable));
    const winner = yield* readAstreaOwner(sql, threadId);
    if (
      !winner ||
      winner.accountKey !== content.accountKey ||
      winner.profileId !== content.profileId ||
      winner.instanceId !== instanceId
    )
      return yield* unavailable();
    return content;
  });

// Never mix a partially imported history with live submissions. A pending
// import is resumable, including after a native write succeeded.
const legacyHistory = (sql: Sql, threadId: ThreadId) =>
  sql`SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM astrea_content_references
         WHERE thread_id=${threadId} AND kind='title')
        AND EXISTS (SELECT 1 FROM orchestration_events e
          WHERE e.stream_id=${threadId} AND e.aggregate_kind='thread' AND e.event_type='thread.created')`.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.mapError(unavailable),
  );

export const ownAstreaThread = (
  sql: Sql,
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  expectedScope?: string,
) =>
  Effect.gen(function* () {
    if (yield* legacyHistory(sql, threadId)) return yield* unavailable();
    const owner = yield* readAstreaOwner(sql, threadId);
    if (owner && owner.instanceId !== instanceId) return yield* unavailable();
    const content = yield* astreaContent(sql, instanceId, owner?.accountKey, owner?.profileId);
    if (expectedScope !== undefined && astreaContentScope(content) !== expectedScope)
      return yield* unavailable();
    if (expectedScope !== undefined) yield* verifyAstreaView(sql, threadId, content);
    return owner ? content : yield* recordAstreaOwner(sql, threadId, instanceId, content);
  });

const draftSchema = Schema.fromJsonString(AstreaDraftContent);
export const astreaDraft = (
  sql: Sql,
  input: AstreaDraftInput,
): Effect.Effect<AstreaDraftResult, AstreaContentError> =>
  Effect.gen(function* () {
    const { threadId, instanceId, contentScope } = input;
    if (!contentScope) return yield* unavailable();
    const id = "composer." + input.slot;
    const owner = yield* readAstreaOwner(sql, threadId);
    if (owner && owner.instanceId !== instanceId) return yield* unavailable();
    const content = yield* astreaContent(sql, instanceId, owner?.accountKey, owner?.profileId);
    if (astreaContentScope(content) !== contentScope) return yield* unavailable();
    if (yield* legacyHistory(sql, threadId)) {
      if (input.action !== "load") return yield* unavailable();
      return { revision: 0, draft: null, legacy: true as const };
    }
    // Merely opening an empty composer must not bind a new thread to a provider.
    if (input.action === "load" && !owner) return { revision: 0, draft: null };
    if (!owner) yield* recordAstreaOwner(sql, threadId, instanceId, content);
    yield* verifyAstreaView(sql, threadId, content);
    if (input.action === "load") {
      const [row] = yield* content.get(threadId, [id]);
      if (!row || (row.value && row.value.kind !== "json")) return yield* unavailable();
      const draft = row.value
        ? yield* Schema.decodeUnknownEffect(draftSchema)(row.value.data).pipe(
            Effect.mapError(unavailable),
          )
        : null;
      return { revision: row.revision, draft };
    }
    const expectedRevision = input.revision;
    if (input.action === "save")
      for (const attachment of input.draft.attachments) {
        if (!("id" in attachment)) continue;
        const [owned] = yield* sql`SELECT 1 FROM astrea_media_handles WHERE id=${attachment.id}
        AND thread_id=${threadId} AND state IN ('provisional','retained')`.pipe(
          Effect.mapError(unavailable),
        );
        if (!owned) return yield* unavailable();
      }
    if (
      input.action === "save" &&
      input.draft.modelSelection &&
      input.draft.modelSelection.instanceId !== instanceId
    )
      return yield* unavailable();
    const [record] =
      input.action === "delete"
        ? yield* content.remove(threadId, [{ id, expectedRevision }])
        : yield* content.put(threadId, [
            {
              id,
              expectedRevision,
              value: {
                kind: "json",
                data: yield* Schema.encodeEffect(draftSchema)(input.draft).pipe(
                  Effect.mapError(unavailable),
                ),
              },
            },
          ]);
    if (!record || record.revision !== expectedRevision + 1) return yield* unavailable();
    return { revision: record.revision, draft: input.action === "save" ? input.draft : null };
  });
