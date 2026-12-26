import * as Crypto from "node:crypto";

import {
  EventId,
  ProviderDriverKind,
  ProviderRuntimeEvent,
  ThreadId,
  type ProviderDaemonEventRecord,
  type ProviderRuntimeEvent as ProviderRuntimeEventValue,
} from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY, utf8ByteLength } from "@cafecode/shared/providerPipelinePolicy";
import { compactProviderRuntimeEvent } from "@cafecode/shared/providerRuntimeEventCompaction";
import {
  recordProviderCompaction,
  recordProviderQuarantinedRow,
} from "@cafecode/shared/providerPipelineDiagnostics";
import * as DateTime from "effect/DateTime";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { openAstreaOwner, openAstreaView, readAstreaOwner } from "../provider/astreaPrivacy.ts";
import { AstreaContentError } from "../provider/astreaContent.ts";
import { historyDigest } from "../provider/nativeHistory.ts";

const encodeProviderRuntimeEventJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderRuntimeEvent),
);
const decodeProviderRuntimeEventJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderRuntimeEvent),
);
const decodePrivateEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderRuntimeEvent));
const PrivatePointer = Schema.fromJsonString(
  Schema.Struct({
    astreaRecord: Schema.String,
    threadId: ThreadId,
    eventId: EventId,
  }),
);
const encodePointer = Schema.encodeSync(PrivatePointer);
const decodePointer = Schema.decodeUnknownEffect(PrivatePointer);
export const persistAstreaJournal = (
  sql: SqlClient.SqlClient,
  ownerKey: string,
  event: ProviderRuntimeEventValue,
  json: string,
  verify = false,
) =>
  Effect.gen(function* () {
    const { threadId, eventId } = event;
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner || (event.providerInstanceId && event.providerInstanceId !== owner.instanceId))
      return yield* new AstreaContentError();
    const content = yield* openAstreaOwner(sql, owner);
    const astreaRecord = "journal." + historyDigest([ownerKey, threadId, eventId]);
    yield* content
      .put(threadId, [
        { id: astreaRecord, expectedRevision: 0, value: { kind: "json", data: json } },
      ])
      .pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error.code !== "conflict") return yield* error;
            const [prior] = yield* content.get(threadId, [astreaRecord]);
            if (prior?.value?.data !== json || prior.revision !== 1) return yield* error;
          }),
        ),
      );
    if (verify) {
      const [copy] = yield* content.get(threadId, [astreaRecord]);
      if (copy?.value?.data !== json || copy.revision !== 1) return yield* new AstreaContentError();
    }
    return encodePointer({ astreaRecord, threadId, eventId });
  });

class ProviderDaemonEventDecodeError extends Data.TaggedError("ProviderDaemonEventDecodeError")<{
  readonly cause: unknown;
}> {}

/** Content-free poison-input marker, distinct from failures of durable storage. */
export class InvalidProviderDaemonJournalEvent extends Data.TaggedError(
  "InvalidProviderDaemonJournalEvent",
)<{}> {}

export interface ProviderDaemonEventJournalSnapshot {
  readonly eventCursor: number;
  readonly retainedEventCount: number;
  readonly oldestCursor: number | null;
  readonly newestCursor: number | null;
}

export interface ProviderDaemonPersistentEventJournal {
  readonly publish: (event: ProviderRuntimeEventValue) => Effect.Effect<ProviderDaemonEventRecord>;
  readonly replayAfter: (cursor: number) => Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>>;
  readonly replayPageAfter: (
    cursor: number,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>>;
  /**
   * Reads one bounded replay page without crossing a previously captured
   * journal high-water cursor.
   *
   * The upper bound is part of the correctness contract for HTTP event-stream
   * handoff: records at or below the boundary belong to replay, while records
   * above it belong to the live queue. Keeping that distinction in the SQL
   * query prevents an active provider from extending replay indefinitely.
   */
  readonly replayPageThrough: (
    cursor: number,
    throughCursor: number,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>>;
  readonly subscribe: (listener: (record: ProviderDaemonEventRecord) => void) => () => void;
  /**
   * Installs the listener before reading the durable high-water cursor.
   * Callers must replay only through `replayBoundaryCursor` and discard queued
   * listener records at or below it. This closes the subscribe/query race
   * without charging replay duplicates against a finite live queue.
   */
  readonly subscribeWithReplayBoundary: (
    listener: (record: ProviderDaemonEventRecord) => void,
  ) => Effect.Effect<{
    readonly replayBoundaryCursor: number;
    readonly unsubscribe: () => void;
  }>;
  readonly snapshot: Effect.Effect<ProviderDaemonEventJournalSnapshot>;
  /** Resolves after the bounded post-startup prune, compaction, and index work completes. */
  readonly startupMaintenance: Effect.Effect<void>;
}

function normalizeOwnerKey(ownerKey: string | undefined): string {
  const normalized = (ownerKey ?? "provider-daemon").trim();
  return normalized.length === 0 ? "provider-daemon" : normalized;
}

const PERSISTENT_JOURNAL_PRUNE_INTERVAL = 1_000;
const PERSISTENT_JOURNAL_PRUNE_BATCH_SIZE = 10_000;
const PERSISTENT_JOURNAL_PRUNE_BATCH_PAUSE_MS = 25;
const PERSISTENT_JOURNAL_STARTUP_PRUNE_DELAY_MS = 5_000;
const PROVIDER_DAEMON_EVENT_ID_INDEX_NAME = "idx_provider_daemon_events_owner_event_id";
const TURN_DIFF_JOURNAL_PREVIEW_CHARS = 4_096;
export const TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS = 256 * 1024;
const TURN_DIFF_JOURNAL_COMPACT_BATCH_SIZE = 1;

interface PersistedEventRow {
  readonly cursor: number;
  readonly emittedAt: string;
  readonly eventJson: string;
}

const PROVIDER_DAEMON_QUARANTINE_THREAD_ID = ThreadId.make("provider-daemon-quarantine");

function normalizeCursor(cursor: number): number {
  return Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
}

function normalizeSqlNumber(value: unknown, fallback: number): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function normalizeSqlNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return normalizeSqlNumber(value, 0);
}

function rowToRecord(row: PersistedEventRow): ProviderDaemonEventRecord {
  return {
    cursor: normalizeSqlNumber(row.cursor, 0),
    emittedAt: row.emittedAt,
    event: decodeProviderRuntimeEventJson(row.eventJson),
  };
}

function runtimeEventId(event: ProviderRuntimeEventValue): string {
  return String(event.eventId);
}

function hashTextSha256(text: string): string {
  return Crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function readRecordPayload(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function compactTurnDiffEventForJournal(
  event: ProviderRuntimeEventValue,
): ProviderRuntimeEventValue {
  if (event.type !== "turn.diff.updated") {
    return event;
  }

  const diff = event.payload.unifiedDiff;
  const rawPayload = readRecordPayload(event.raw?.payload);
  const rawDiff = typeof rawPayload.diff === "string" ? rawPayload.diff : undefined;
  const sourceDiff = rawDiff ?? diff;
  if (
    sourceDiff.length <= TURN_DIFF_JOURNAL_COMPACT_THRESHOLD_CHARS &&
    rawDiff === undefined &&
    diff.length <= TURN_DIFF_JOURNAL_PREVIEW_CHARS
  ) {
    return event;
  }

  const safeRawPayload = { ...rawPayload };
  delete safeRawPayload.diff;
  const diffPreview = sourceDiff.slice(0, TURN_DIFF_JOURNAL_PREVIEW_CHARS);
  return {
    ...event,
    payload: {
      unifiedDiff: diffPreview,
    },
    raw: {
      ...(event.raw ?? { source: "codex.app-server.notification" as const }),
      payload: {
        ...safeRawPayload,
        diffPreview,
        diffCharLength: sourceDiff.length,
        diffSha256: hashTextSha256(sourceDiff),
        diffTruncated: sourceDiff.length > TURN_DIFF_JOURNAL_PREVIEW_CHARS,
        compactedForProviderJournal: true,
      },
    },
  };
}

function compactEventForJournal(
  event: ProviderRuntimeEventValue,
  options?: { readonly historicalRepair?: boolean },
): ProviderRuntimeEventValue {
  // Keep the historical Codex diff metadata shape for compatibility with
  // existing diagnostics, then apply the canonical type-independent boundary
  // so command output and future provider payloads receive the same protection.
  const compacted = compactProviderRuntimeEvent(compactTurnDiffEventForJournal(event));
  recordProviderCompaction({
    originalBytes: compacted.stats.originalEncodedBytes,
    canonicalBytes: compacted.stats.compactedEncodedBytes,
    compacted: compacted.stats.compacted,
    ...(options?.historicalRepair === undefined
      ? {}
      : { historicalRepair: options.historicalRepair }),
  });
  return compacted.event;
}

export const makePersistentProviderDaemonEventJournal = (options?: {
  readonly capacity?: number;
  readonly ownerKey?: string;
  readonly startupPruneDelayMs?: number;
}): Effect.Effect<ProviderDaemonPersistentEventJournal, never, Scope.Scope | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const capacity = Math.max(1, Math.trunc(options?.capacity ?? 50_000));
    const pruneInterval =
      capacity <= PERSISTENT_JOURNAL_PRUNE_INTERVAL ? 1 : PERSISTENT_JOURNAL_PRUNE_INTERVAL;
    const startupPruneDelayMs = Math.max(
      0,
      Math.trunc(options?.startupPruneDelayMs ?? PERSISTENT_JOURNAL_STARTUP_PRUNE_DELAY_MS),
    );
    const ownerKey = normalizeOwnerKey(options?.ownerKey);
    const listeners = new Set<(record: ProviderDaemonEventRecord) => void>();
    const startupMaintenanceReady = yield* Deferred.make<void>();
    let eventsSincePrune = 0;
    let eventIdIndexReady = false;
    const readRecord = (row: PersistedEventRow) =>
      Effect.gen(function* () {
        if (!row.eventJson.startsWith('{"astreaRecord":'))
          return yield* Effect.try({
            try: () => rowToRecord(row),
            catch: (cause) => new ProviderDaemonEventDecodeError({ cause }),
          });
        const { astreaRecord, threadId, eventId } = yield* decodePointer(row.eventJson).pipe(
          Effect.mapError(() => new ProviderDaemonEventDecodeError({ cause: "invalid pointer" })),
        );
        const recovered = yield* Effect.gen(function* () {
          if (astreaRecord !== "journal." + historyDigest([ownerKey, threadId, eventId]))
            return yield* new AstreaContentError();
          const owner = yield* readAstreaOwner(sql, threadId);
          if (!owner) return yield* new AstreaContentError();
          const content = yield* openAstreaView(sql, owner);
          const [record] = yield* content.get(threadId, [astreaRecord]);
          if (record?.revision !== 1 || record.value?.kind !== "json")
            return yield* new AstreaContentError();
          const event = yield* decodePrivateEvent(record.value.data);
          if (
            event.threadId !== threadId ||
            event.eventId !== eventId ||
            event.provider !== "axiom"
          )
            return yield* new AstreaContentError();
          return event;
        }).pipe(Effect.option);
        // A temporarily locked profile isn't a malformed row. Never replace the
        // durable pointer or expose another account's data when replay advances.
        const event: ProviderRuntimeEventValue = Option.isSome(recovered)
          ? recovered.value
          : {
              eventId,
              threadId: PROVIDER_DAEMON_QUARANTINE_THREAD_ID,
              provider: ProviderDriverKind.make("provider-daemon"),
              type: "runtime.warning",
              createdAt: row.emittedAt,
              payload: { message: "AstreaAI content unavailable." },
            };
        return { cursor: normalizeSqlNumber(row.cursor, 0), emittedAt: row.emittedAt, event };
      });

    // Quarantine stores metadata only. The malformed body is replaced in place
    // by a schema-valid cursor tombstone so replay can always advance without
    // retaining prompts, command output, credentials, paths, or raw errors in a
    // second forensic table.
    yield* sql`
      CREATE TABLE IF NOT EXISTS provider_daemon_event_quarantine (
        owner_key TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        emitted_at TEXT NOT NULL,
        encoded_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        category TEXT NOT NULL,
        quarantined_at TEXT NOT NULL,
        PRIMARY KEY (owner_key, cursor)
      )
    `.pipe(Effect.orDie);

    const quarantinePersistedRow = Effect.fn(
      "ProviderDaemonPersistentEventJournal.quarantinePersistedRow",
    )(function* (row: PersistedEventRow, category: "schema-decode-failed") {
      const cursor = normalizeSqlNumber(row.cursor, 0);
      const sha256 = hashTextSha256(row.eventJson);
      const encodedBytes = utf8ByteLength(row.eventJson);
      const quarantinedAt = DateTime.formatIso(yield* DateTime.now);
      const tombstone: ProviderRuntimeEventValue = {
        eventId: EventId.make(`provider-daemon-quarantine-${cursor}-${sha256.slice(0, 16)}`),
        provider: ProviderDriverKind.make("provider-daemon"),
        threadId: PROVIDER_DAEMON_QUARANTINE_THREAD_ID,
        createdAt: row.emittedAt,
        type: "runtime.warning",
        payload: {
          message: "Provider daemon quarantined an incompatible event record",
          detail: {
            category: "provider-daemon-quarantine-gap",
            cursor,
            encodedBytes,
            sha256,
          },
        },
      };
      const tombstoneJson = encodeProviderRuntimeEventJson(tombstone);
      yield* sql`
        INSERT INTO provider_daemon_event_quarantine (
          owner_key,
          cursor,
          emitted_at,
          encoded_bytes,
          sha256,
          category,
          quarantined_at
        )
        VALUES (
          ${ownerKey},
          ${cursor},
          ${row.emittedAt},
          ${encodedBytes},
          ${sha256},
          ${category},
          ${quarantinedAt}
        )
        ON CONFLICT(owner_key, cursor) DO UPDATE SET
          encoded_bytes = excluded.encoded_bytes,
          sha256 = excluded.sha256,
          category = excluded.category,
          quarantined_at = excluded.quarantined_at
      `.pipe(Effect.orDie);
      yield* sql`
        UPDATE provider_daemon_events
        SET event_json = ${tombstoneJson}
        WHERE owner_key = ${ownerKey}
          AND cursor = ${cursor}
      `.pipe(Effect.orDie);
      recordProviderQuarantinedRow();
      return {
        cursor,
        emittedAt: row.emittedAt,
        event: tombstone,
      } satisfies ProviderDaemonEventRecord;
    });

    const refreshEventIdIndexState = Effect.gen(function* () {
      const rows = (yield* sql`
        SELECT 1 AS "exists"
        FROM sqlite_master
        WHERE type = 'index'
          AND name = ${PROVIDER_DAEMON_EVENT_ID_INDEX_NAME}
        LIMIT 1
      `.pipe(Effect.orDie)) as unknown as ReadonlyArray<{ readonly exists: number }>;
      eventIdIndexReady = rows.length > 0;
    });

    yield* refreshEventIdIndexState;

    const ensureEventIdIndex = Effect.fn("ProviderDaemonPersistentEventJournal.ensureEventIdIndex")(
      function* () {
        // Build this after startup pruning rather than as a migration. On large
        // inherited journals, expression-index creation over every historical
        // event can exceed the desktop daemon readiness deadline; after pruning,
        // the index is small and lets restart replay dedupe by canonical eventId.
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_provider_daemon_events_owner_event_id
          ON provider_daemon_events(owner_key, json_extract(event_json, '$.eventId'))
        `.pipe(Effect.orDie);
        eventIdIndexReady = true;
      },
    );

    const pruneToCapacity = Effect.fn("ProviderDaemonPersistentEventJournal.pruneToCapacity")(
      function* () {
        // The in-memory journal has always pruned itself, but the durable journal
        // originally only limited replay queries. That let SQLite accumulate
        // every provider runtime event forever, which is not how the Codex CLI
        // keeps its live session state bounded. Keep the newest `capacity`
        // events per runtime owner and delete older rows from the same owner.
        const boundaryRows = (yield* sql`
          SELECT cursor
          FROM provider_daemon_events
          WHERE owner_key = ${ownerKey}
          ORDER BY cursor DESC
          LIMIT 1 OFFSET ${capacity - 1}
        `.pipe(Effect.orDie)) as unknown as ReadonlyArray<{ readonly cursor: number }>;
        const oldestRetainedCursor = normalizeSqlNullableNumber(boundaryRows[0]?.cursor);
        if (oldestRetainedCursor === null) {
          return;
        }

        let deletedCount = PERSISTENT_JOURNAL_PRUNE_BATCH_SIZE;
        while (deletedCount >= PERSISTENT_JOURNAL_PRUNE_BATCH_SIZE) {
          const deletedRows = (yield* sql`
            DELETE FROM provider_daemon_events
            WHERE cursor IN (
              SELECT cursor
              FROM provider_daemon_events
              WHERE owner_key = ${ownerKey}
                AND cursor < ${oldestRetainedCursor}
              ORDER BY cursor ASC
              LIMIT ${PERSISTENT_JOURNAL_PRUNE_BATCH_SIZE}
            )
            RETURNING cursor
          `.pipe(Effect.orDie)) as unknown as ReadonlyArray<{ readonly cursor: number }>;
          deletedCount = deletedRows.length;
          if (deletedCount >= PERSISTENT_JOURNAL_PRUNE_BATCH_SIZE) {
            yield* Effect.sleep(Duration.millis(PERSISTENT_JOURNAL_PRUNE_BATCH_PAUSE_MS));
          }
        }
      },
    );

    const compactLargeProviderEventRows = Effect.fn(
      "ProviderDaemonPersistentEventJournal.compactLargeProviderEventRows",
    )(function* (options?: { readonly afterCursor?: number; readonly throughCursor?: number }) {
      // This is intentionally a post-readiness bounded maintenance task, not a
      // migration. Older Cafe builds persisted repeated full Codex diffs and
      // arbitrarily large provider command payloads into the daemon journal.
      // Replaying those rows puts user-message and steer-processing events
      // behind megabytes of synchronous JSON work. Keep retained records
      // cryptographically identifiable while removing full bodies from the hot
      // restart/replay path.
      //
      // The batch size is deliberately one row. The inherited bad rows can be
      // roughly 30 MB each, and selecting many of them into JS before compaction
      // can OOM the daemon before the normal post-readiness maintenance gets a
      // chance to run. A one-row repair is slower, but it makes replay memory
      // bounded and preserves the complete event stream.
      const afterCursor = normalizeCursor(options?.afterCursor ?? 0);
      const throughCursor = normalizeCursor(options?.throughCursor ?? Number.MAX_SAFE_INTEGER);
      let compactedCount = TURN_DIFF_JOURNAL_COMPACT_BATCH_SIZE;
      while (compactedCount >= TURN_DIFF_JOURNAL_COMPACT_BATCH_SIZE) {
        const rows = (yield* sql`
          SELECT
            cursor,
            emitted_at AS "emittedAt",
            event_json AS "eventJson"
          FROM provider_daemon_events
          WHERE owner_key = ${ownerKey}
            AND cursor > ${afterCursor}
            AND cursor <= ${throughCursor}
            -- SQLite length(TEXT) counts characters, not encoded bytes. The
            -- policy protects memory/wire bytes, including multibyte legacy
            -- payloads; BLOB length observes the stored UTF-8 byte boundary.
            AND length(CAST(event_json AS BLOB)) > ${PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes}
          ORDER BY cursor ASC
          LIMIT ${TURN_DIFF_JOURNAL_COMPACT_BATCH_SIZE}
        `.pipe(Effect.orDie)) as unknown as ReadonlyArray<PersistedEventRow>;

        compactedCount = 0;
        for (const row of rows) {
          const originalEvent = yield* Effect.option(
            Effect.try({
              try: () => decodeProviderRuntimeEventJson(row.eventJson),
              catch: (cause) => new ProviderDaemonEventDecodeError({ cause }),
            }),
          );
          if (Option.isNone(originalEvent)) {
            yield* quarantinePersistedRow(row, "schema-decode-failed");
            compactedCount += 1;
            continue;
          }
          const compactedEvent = compactEventForJournal(originalEvent.value, {
            historicalRepair: true,
          });
          const compactedJson = encodeProviderRuntimeEventJson(compactedEvent);
          if (compactedJson === row.eventJson) {
            continue;
          }
          yield* sql`
            UPDATE provider_daemon_events
            SET event_json = ${compactedJson}
            WHERE owner_key = ${ownerKey}
              AND cursor = ${normalizeSqlNumber(row.cursor, 0)}
          `.pipe(Effect.orDie);
          compactedCount += 1;
        }

        if (compactedCount >= TURN_DIFF_JOURNAL_COMPACT_BATCH_SIZE) {
          yield* Effect.sleep(Duration.millis(PERSISTENT_JOURNAL_PRUNE_BATCH_PAUSE_MS));
        }
      }
    });

    yield* Effect.sleep(Duration.millis(startupPruneDelayMs)).pipe(
      Effect.andThen(pruneToCapacity()),
      Effect.andThen(compactLargeProviderEventRows()),
      Effect.andThen(ensureEventIdIndex()),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(startupMaintenanceReady, undefined)),
      Effect.forkScoped,
      Effect.asVoid,
    );

    const replayPageThrough = (
      cursor: number,
      throughCursor: number,
      limit: number = PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords,
    ): Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>> =>
      Effect.gen(function* () {
        const normalizedCursor = normalizeCursor(cursor);
        const normalizedThroughCursor = normalizeCursor(throughCursor);
        if (normalizedThroughCursor <= normalizedCursor) {
          return [];
        }
        const normalizedLimit = Math.max(
          1,
          Math.min(
            capacity,
            Math.trunc(limit),
            Math.max(
              1,
              Math.floor(
                PROVIDER_PIPELINE_POLICY.daemonReplayPageBytes /
                  PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
              ),
            ),
          ),
        );
        // Probe only indexed cursor metadata before touching inherited bodies.
        // Scanning/repairing the entire remaining suffix for each eight-record
        // page makes catch-up quadratic, even when every event is already small.
        // Bind repair and decoding to this exact finite page instead: count and
        // byte limits, owner isolation and the subscription high-water mark are
        // unchanged, and future retained/live events are neither read nor repaired.
        let searchCursor = normalizedCursor;
        let rows: ReadonlyArray<PersistedEventRow>;
        while (true) {
          const pageCursors = (yield* sql`
            SELECT cursor
            FROM provider_daemon_events
            WHERE owner_key = ${ownerKey}
              AND cursor > ${searchCursor}
              AND cursor <= ${normalizedThroughCursor}
            ORDER BY cursor ASC
            LIMIT ${normalizedLimit}
          `.pipe(Effect.orDie)) as unknown as ReadonlyArray<{ readonly cursor: number }>;
          const pageEnd = normalizeSqlNullableNumber(pageCursors.at(-1)?.cursor);
          if (pageEnd === null) {
            return [];
          }
          // Giant legacy rows still receive the existing one-row compaction or
          // metadata-only quarantine before decode; no memory bound is relaxed.
          yield* compactLargeProviderEventRows({
            afterCursor: searchCursor,
            throughCursor: pageEnd,
          });
          rows = (yield* sql`
            SELECT
              cursor,
              emitted_at AS "emittedAt",
              event_json AS "eventJson"
            FROM provider_daemon_events
            WHERE owner_key = ${ownerKey}
              AND cursor > ${searchCursor}
              AND cursor <= ${pageEnd}
            ORDER BY cursor ASC
            LIMIT ${normalizedLimit}
          `.pipe(Effect.orDie)) as unknown as ReadonlyArray<PersistedEventRow>;
          if (rows.length > 0) {
            break;
          }
          // Retention maintenance can prune the probed range while a one-row
          // repair yields. An empty *page* is not proof that the bounded replay
          // is exhausted. Continue past only that now-absent range, never past
          // an unexamined retained event; the finite high-water mark bounds this.
          searchCursor = pageEnd;
        }
        const records: ProviderDaemonEventRecord[] = [];
        for (const row of rows) {
          const record = yield* Effect.option(readRecord(row));
          if (Option.isSome(record)) {
            records.push(record.value);
          } else {
            records.push(yield* quarantinePersistedRow(row, "schema-decode-failed"));
          }
        }
        return records;
      });

    const replayPageAfter = (
      cursor: number,
      limit: number = PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords,
    ): Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>> =>
      replayPageThrough(cursor, Number.MAX_SAFE_INTEGER, limit);

    const replayAfter = (cursor: number): Effect.Effect<ReadonlyArray<ProviderDaemonEventRecord>> =>
      replayPageAfter(cursor, capacity);

    const snapshot: Effect.Effect<ProviderDaemonEventJournalSnapshot> = Effect.gen(function* () {
      const rows = (yield* sql`
        SELECT
          COALESCE(MAX(cursor), 0) AS "eventCursor",
          COUNT(*) AS "retainedEventCount",
          MIN(cursor) AS "oldestCursor",
          MAX(cursor) AS "newestCursor"
        FROM provider_daemon_events
        WHERE owner_key = ${ownerKey}
      `.pipe(Effect.orDie)) as unknown as ReadonlyArray<{
        readonly eventCursor: number;
        readonly retainedEventCount: number;
        readonly oldestCursor: number | null;
        readonly newestCursor: number | null;
      }>;
      const row = rows[0];
      return {
        eventCursor: normalizeSqlNumber(row?.eventCursor, 0),
        retainedEventCount: normalizeSqlNumber(row?.retainedEventCount, 0),
        oldestCursor: normalizeSqlNullableNumber(row?.oldestCursor),
        newestCursor: normalizeSqlNullableNumber(row?.newestCursor),
      };
    });

    const publish = (event: ProviderRuntimeEventValue): Effect.Effect<ProviderDaemonEventRecord> =>
      Effect.gen(function* () {
        const { compactedEvent, eventId, eventJson } = yield* Effect.try({
          try: () => {
            const compactedEvent = compactEventForJournal(event);
            return {
              compactedEvent,
              eventId: runtimeEventId(compactedEvent),
              eventJson: encodeProviderRuntimeEventJson(compactedEvent),
            };
          },
          catch: () => new InvalidProviderDaemonJournalEvent(),
        }).pipe(Effect.orDie);
        if (eventIdIndexReady) {
          const existingRows = (yield* sql`
            SELECT
              cursor,
              emitted_at AS "emittedAt",
              event_json AS "eventJson"
            FROM provider_daemon_events
            WHERE owner_key = ${ownerKey}
              AND json_extract(event_json, '$.eventId') = ${eventId}
            ORDER BY cursor DESC
            LIMIT 1
          `.pipe(Effect.orDie)) as unknown as ReadonlyArray<PersistedEventRow>;
          const existingRow = existingRows[0];
          if (existingRow !== undefined) {
            return yield* readRecord(existingRow).pipe(Effect.orDie);
          }
        }

        const durableJson =
          compactedEvent.provider === "axiom"
            ? yield* persistAstreaJournal(sql, ownerKey, compactedEvent, eventJson).pipe(
                Effect.orDie,
              )
            : eventJson;
        const emittedAt = DateTime.formatIso(yield* DateTime.now);
        // The body and typed identity must share one SQLite writer
        // transaction. Migration 071 fences the identity insert against the
        // permanent tombstone; if hard delete wins first, the trigger aborts
        // this entire transaction and no prompt/output-bearing body survives.
        const rows = (yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const inserted = (yield* sql`
              INSERT INTO provider_daemon_events (
                owner_key,
                emitted_at,
                event_json
              )
              VALUES (
                ${ownerKey},
                ${emittedAt},
                ${durableJson}
              )
              RETURNING
                cursor,
                emitted_at AS "emittedAt",
                event_json AS "eventJson"
            `) as unknown as ReadonlyArray<PersistedEventRow>;
              const insertedRow = inserted[0];
              if (insertedRow === undefined) {
                return yield* Effect.die(
                  new Error("provider daemon event insert did not return a row"),
                );
              }
              yield* sql`
              INSERT INTO provider_daemon_event_threads (cursor, thread_id)
              VALUES (${insertedRow.cursor}, ${compactedEvent.threadId})
            `;
              return inserted;
            }),
          )
          .pipe(Effect.orDie)) as unknown as ReadonlyArray<PersistedEventRow>;
        const row = rows[0];
        if (row === undefined) {
          return yield* Effect.die(new Error("provider daemon event insert did not return a row"));
        }
        const record = rowToRecord({ ...row, eventJson });
        for (const listener of listeners) {
          // Publication is already durable. A disconnected/broken subscriber
          // must not turn success into a retried INSERT or starve other clients.
          yield* Effect.sync(() => listener(record)).pipe(
            Effect.catchCause(() =>
              Effect.logWarning("provider journal listener failed after commit"),
            ),
          );
        }
        eventsSincePrune += 1;
        if (eventsSincePrune >= pruneInterval) {
          eventsSincePrune = 0;
          yield* pruneToCapacity().pipe(
            Effect.catchCause(() =>
              Effect.logWarning("provider journal retention maintenance failed"),
            ),
          );
        }
        return record;
      });

    const subscribe = (listener: (record: ProviderDaemonEventRecord) => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };

    const subscribeWithReplayBoundary = (
      listener: (record: ProviderDaemonEventRecord) => void,
    ): Effect.Effect<{
      readonly replayBoundaryCursor: number;
      readonly unsubscribe: () => void;
    }> =>
      Effect.gen(function* () {
        // Listener installation must be synchronous and happen before the SQL
        // snapshot. A publish that races the snapshot is therefore either
        // included by the high-water cursor, captured by this listener, or
        // both; the stream-side cursor filter safely removes the overlap.
        const unsubscribe = subscribe(listener);
        const boundaryExit = yield* Effect.exit(snapshot);
        if (Exit.isFailure(boundaryExit)) {
          unsubscribe();
          return yield* Effect.failCause(boundaryExit.cause);
        }
        return {
          replayBoundaryCursor: boundaryExit.value.eventCursor,
          unsubscribe,
        };
      });

    return {
      publish,
      replayAfter,
      replayPageAfter,
      replayPageThrough,
      subscribe,
      subscribeWithReplayBoundary,
      snapshot,
      startupMaintenance: Deferred.await(startupMaintenanceReady),
    };
  }).pipe(Effect.orDie);
