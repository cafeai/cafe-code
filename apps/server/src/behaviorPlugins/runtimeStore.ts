import { randomUUID } from "node:crypto";
import {
  BehaviorLiveView,
  type BehaviorPlugin,
  BehaviorProgramResult,
  type BehaviorTarget,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { type CollectionInput, type CollectionRow, type CollectionState } from "./collections.ts";

export interface RuntimeState {
  readonly digest: string;
  readonly version: number;
  readonly cursor: number;
  readonly pendingGap: boolean;
  readonly gaps: number;
  readonly collections: ReadonlyMap<string, CollectionState>;
  readonly programVersion: number | null;
  readonly program: BehaviorProgramResult;
  readonly salt: string;
  readonly halted: boolean;
}
interface StateRecord {
  digest: string;
  version: number;
  cursor: number;
  pending_gap: number;
  gaps: number;
  evictions: string;
  program_version: number | null;
  program_state: string;
  program_view: string;
  salt: string;
  halted: number;
}
interface StoredRow extends CollectionRow {
  readonly collectionId: string;
  readonly threadId: ThreadId;
}
interface FeedRecord {
  sequence: number;
  threadId: string;
  turnId: string;
  outcome: CollectionRow["outcome"] | null;
}
const encodeRows = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String, Schema.Int]),
    ),
  ),
);
const encodeEvictions = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Int)),
);
const encodeView = Schema.encodeSync(Schema.fromJsonString(BehaviorProgramResult.fields.view));
const counts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Int)),
);
const blocks = Schema.decodeUnknownEffect(Schema.fromJsonString(BehaviorProgramResult.fields.view));
const liveView = Schema.decodeUnknownEffect(BehaviorLiveView);

export function observesTurns(plugin: BehaviorPlugin) {
  return Boolean(plugin.collections || plugin.program?.events.length);
}

export function behaviorStore(sql: SqlClient.SqlClient, generation: () => number) {
  // sqlite_sequence outlives purges, including deletion of the newest thread.
  const head = sql<{ head: number }>`SELECT coalesce(
    (SELECT seq FROM sqlite_sequence WHERE name='behavior_plugin_feed'),0) AS head`.pipe(
    Effect.map((rows) => rows[0]?.head ?? 0),
  );
  const pending = sql<{ plugin_id: string }>`SELECT plugin_id FROM behavior_plugin_state
    WHERE observing=1 AND halted=0 AND (pending_gap=1 OR cursor < (SELECT seq FROM sqlite_sequence WHERE name='behavior_plugin_feed'))`.pipe(
    Effect.map((rows) => new Set(rows.map((row) => row.plugin_id))),
  );

  const rows = (id: string) => sql<StoredRow>`
    SELECT collection_id AS collectionId,thread_id AS threadId,turn_id AS turnId,outcome,sequence
    FROM behavior_plugin_items WHERE plugin_id=${id} ORDER BY sequence DESC LIMIT 256`;

  const visible = (id: string) => sql<StoredRow>`
    SELECT i.collection_id AS collectionId,i.thread_id AS threadId,i.turn_id AS turnId,t.state AS outcome,i.sequence
    FROM behavior_plugin_items i
    JOIN projection_threads h ON h.thread_id=i.thread_id AND h.deleted_at IS NULL AND h.archived_at IS NULL
    JOIN projection_turns t ON t.thread_id=i.thread_id AND t.turn_id=i.turn_id
    WHERE i.plugin_id=${id} AND t.state IN ('completed','interrupted','error')
    ORDER BY i.sequence DESC LIMIT 256`;

  const load = (plugin: BehaviorPlugin, active?: BehaviorTarget, forView = false) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const id = plugin.id;
        const [row] = active
          ? yield* sql<StateRecord>`
          SELECT s.* FROM behavior_plugin_state s JOIN behavior_plugin_revisions r USING(plugin_id)
          WHERE s.plugin_id=${id} AND s.digest=${active.digest} AND r.digest=s.digest
            AND r.grant_digest=s.digest AND r.quarantined=0
            AND (SELECT generation FROM behavior_plugin_registry WHERE singleton=1)=${generation()}`
          : yield* sql<StateRecord>`SELECT * FROM behavior_plugin_state WHERE plugin_id=${id}`;
        if (!row) return undefined;
        const items =
          plugin.collections && !row.pending_gap ? yield* forView ? visible(id) : rows(id) : [];
        const evicted = yield* counts(row.evictions);
        const collections = new Map<string, CollectionState>();
        for (const rule of plugin.collections ?? []) {
          const all = items.filter((item) => item.collectionId === rule.id);
          collections.set(rule.id, {
            cursor: row.cursor,
            gaps: row.gaps,
            rows: all.slice(0, rule.limit),
            evictions:
              (Object.hasOwn(evicted, rule.id) ? (evicted[rule.id] ?? 0) : 0) +
              Math.max(0, all.length - rule.limit),
          });
        }
        return {
          digest: row.digest,
          version: row.version,
          pendingGap: Boolean(row.pending_gap),
          cursor: row.cursor,
          gaps: row.gaps,
          collections,
          programVersion: row.program_version,
          program: { state: row.program_state, view: yield* blocks(row.program_view) },
          salt: row.salt,
          halted: Boolean(row.halted),
        } satisfies RuntimeState;
      }),
    );

  const view = (plugin: BehaviorPlugin, target: BehaviorTarget) =>
    Effect.gen(function* () {
      const state = yield* load(plugin, target, true);
      if (!state) return null;
      return yield* liveView({
        id: target.id,
        digest: target.digest,
        activationId: target.activationId,
        version: state.version,
        gaps: state.gaps,
        halted: state.halted,
        blocks: state.program.view,
        collections: Array.from(state.collections, ([id, { evictions, rows }]) => ({
          id,
          evictions,
          rows: rows.map(({ threadId, sequence, outcome }) => ({ threadId, sequence, outcome })),
        })),
      });
    });

  // Read a consistent high-water mark, retention boundary and page. Holes
  // inside the retained range indicate deleted threads, never lost delivery.
  const page = (cursor: number, limit: number) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const end = yield* head;
        const start = Math.max(end - 4096, 0);
        const inputs: CollectionInput[] = [];
        if (cursor < start) inputs.push({ type: "gap", sequence: start });
        if (cursor < end && inputs.length < limit) {
          const records =
            yield* sql<FeedRecord>`SELECT sequence,thread_id AS threadId,turn_id AS turnId,outcome
        FROM behavior_plugin_feed WHERE sequence>${Math.max(cursor, start)}
        ORDER BY sequence LIMIT ${limit - inputs.length}`;
          for (const { sequence, threadId, turnId, outcome } of records) {
            inputs.push(
              outcome === null
                ? { type: "turn.reopened", sequence, threadId, turnId }
                : { type: "turn.settled", sequence, threadId, turnId, outcome },
            );
          }
        }
        return { inputs, end };
      }),
    );

  // Construct the complete bounded write before taking SQLite's writer.
  // A version check protects even a purge racing an already running reducer.
  const save = (
    plugin: BehaviorPlugin,
    state: RuntimeState,
    atHead = false,
    rewriteRows = true,
    activating = false,
  ) => {
    const id = plugin.id;
    const items = encodeRows(
      Array.from(state.collections, ([collection, entry]) =>
        entry.rows.map(
          (row) => [collection, row.threadId, row.turnId, row.outcome, row.sequence] as const,
        ),
      ).flat(),
    );
    const evictions = encodeEvictions(
      Object.fromEntries(Array.from(state.collections, ([id, c]) => [id, c.evictions])),
    );
    const view = encodeView(state.program.view);
    return Effect.gen(function* () {
      const cursor = atHead ? yield* head : state.cursor;
      const observing = Number(observesTurns(plugin));
      const changed =
        state.version === 0
          ? yield* sql`
        INSERT INTO behavior_plugin_state(plugin_id,digest,version,cursor,observing,gaps,evictions,
          program_version,program_state,program_view,salt,halted)
        VALUES(${id},${state.digest},1,${cursor},${observing},${state.gaps},${evictions},
          ${state.programVersion},${state.program.state},${view},${state.salt},0)
        ON CONFLICT(plugin_id) DO NOTHING RETURNING version`
          : yield* sql`UPDATE behavior_plugin_state SET digest=${state.digest},version=version+1,
          cursor=${cursor},observing=${observing},pending_gap=${Number(state.pendingGap)},gaps=${state.gaps},evictions=${evictions},
          program_version=${state.programVersion},program_state=${state.program.state},program_view=${view},halted=${Number(state.halted)}
          WHERE plugin_id=${id} AND version=${state.version} AND EXISTS (
            SELECT 1 FROM behavior_plugin_revisions WHERE plugin_id=${id} AND digest=${state.digest}
            AND grant_digest=digest AND quarantined=0)
            AND (SELECT generation FROM behavior_plugin_registry WHERE singleton=1)=${generation() + Number(activating)}
          RETURNING version`;
      if (changed.length !== 1) return false;
      if (rewriteRows) {
        yield* sql`DELETE FROM behavior_plugin_items WHERE plugin_id=${id}`;
        if (items !== "[]")
          yield* sql`
          INSERT INTO behavior_plugin_items(plugin_id,collection_id,thread_id,turn_id,outcome,sequence)
          SELECT ${id},value->>0,value->>1,value->>2,value->>3,value->>4 FROM json_each(${items})`;
      }
      return true;
    });
  };

  // Called only by the registry writer, after the archive comparison.
  const activate = (plugin: BehaviorPlugin, state: RuntimeState | undefined, atHead: boolean) => {
    const write = state ? save(plugin, state, atHead, true, true) : undefined;
    return Effect.gen(function* () {
      if (plugin.drivers) {
        yield* sql`UPDATE behavior_plugin_revisions SET native_grant_id=coalesce(native_grant_id,${randomUUID()})
          WHERE plugin_id=${plugin.id}`;
      } else {
        yield* sql`UPDATE behavior_plugin_revisions SET native_grant_id=NULL
          WHERE plugin_id=${plugin.id} AND native_grant_id IS NOT NULL`;
      }
      if (write) {
        if (!(yield* write)) return false;
      } else {
        yield* sql`DELETE FROM behavior_plugin_items WHERE plugin_id=${plugin.id}`;
        yield* sql`DELETE FROM behavior_plugin_state WHERE plugin_id=${plugin.id}`;
      }
      if (!observesTurns(plugin))
        yield* sql`DELETE FROM behavior_plugin_feed
        WHERE NOT EXISTS (SELECT 1 FROM behavior_plugin_state WHERE observing=1)`;
      return true;
    });
  };
  return { load, view, page, save, activate, visible, head, pending };
}
