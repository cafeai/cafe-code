import type { StorageActionResult, StorageMaintenance } from "@cafecode/contracts";
import { createHash } from "node:crypto";
// SQLite admission needs native no-follow file identities.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstatSync, realpathSync, statfsSync } from "node:fs";
// Native profile path, never supplied by the renderer.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync, constants as sql } from "node:sqlite";
import type { StorageOwner } from "./files.ts";

type Kind = StorageMaintenance["kind"];
export const emptyResult = (status: StorageActionResult["status"]): StorageActionResult => ({
  status,
  count: 0,
  bytes: 0,
});

// SQLite opens by name. Reject redirects, linked files and replaced owners,
// including the sidecars that would be written in journal or WAL mode.
export function databaseIdentity(base: string) {
  const state = join(base, "userdata");
  const path = join(state, "state.sqlite");
  if (realpathSync.native(state) !== state) throw new Error("Untrusted profile");
  const identities: string[] = [];
  for (const entry of [base, state, path, path + "-wal", path + "-shm", path + "-journal"]) {
    const stat = lstatSync(entry, { bigint: true, throwIfNoEntry: false });
    if (!stat && entry !== base && entry !== state && entry !== path) continue;
    if (
      !stat ||
      stat.ino === 0n ||
      (process.getuid && stat.uid !== BigInt(process.getuid())) ||
      (entry === base || entry === state
        ? !stat.isDirectory()
        : !stat.isFile() || stat.nlink !== 1n)
    )
      throw new Error("Untrusted profile file");
    if (entry === base || entry === state || entry === path)
      identities.push(String(stat.dev) + ":" + String(stat.ino));
  }
  return identities.join("/");
}

export function withStorageDb<T>(
  base: string,
  identity: string,
  write: boolean,
  fn: (db: DatabaseSync) => T,
): T {
  if (databaseIdentity(base) !== identity) throw new Error("Changed profile");
  const db = new DatabaseSync(join(base, "userdata", "state.sqlite"), {
    readOnly: !write,
    allowExtension: false,
    enableDoubleQuotedStringLiterals: false,
  });
  try {
    if (databaseIdentity(base) !== identity) throw new Error("Changed database");
    // Do not wait on application writers or force checkpoints.
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-4096",
    );
    if (!write) db.exec("PRAGMA query_only=ON");
    return fn(db);
  } finally {
    db.close();
  }
}

// This evidence comes from the native root observation, never the database.
// The persistent volume UUID is distinct from the current macOS mount number.
export interface WorkspaceRootIdentity {
  readonly nativeDevice: bigint;
  readonly directoryDevice: string;
  readonly inode: bigint;
  readonly birthtimeNs: bigint;
}

// Shared forks, missing directories, pending cleanup and active sessions do
// not grant cleanup authority. Repeat this lookup immediately before moving.
export function workspaceOwners(
  db: DatabaseSync,
  base: string,
  observed: WorkspaceRootIdentity | null,
  one?: string,
) {
  const result = new Map<string, StorageOwner>();
  const root = lstatSync(join(base, "standalone-workspaces"), {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (
    !observed ||
    !root?.isDirectory() ||
    root.dev !== observed.nativeDevice ||
    root.ino !== observed.inode ||
    root.birthtimeNs !== observed.birthtimeNs
  )
    return result;
  const recorded = db
    .prepare(
      "SELECT directory_device, directory_inode FROM standalone_workspace_root_identity WHERE singleton=1",
    )
    .get();
  if (
    recorded?.directory_inode !== String(root.ino) ||
    recorded.directory_device !== observed.directoryDevice
  )
    return result;
  const rows = db
    .prepare(`SELECT w.workspace_id,w.directory_inode,w.directory_device,w.cleanup_name,
 substr(t.title,1,120) AS title,t.thread_id,t.deleted_at,t.archived_at,h.thread_id AS retired,
 s.active_turn_id,s.status, t.pending_approval_count,t.pending_user_input_count
 FROM standalone_thread_workspaces w LEFT JOIN projection_threads t ON t.thread_id=w.thread_id
 LEFT JOIN hard_deleted_threads h ON h.thread_id=w.thread_id
 LEFT JOIN projection_thread_sessions s ON s.thread_id=w.thread_id
 ${one === undefined ? "" : "WHERE w.workspace_id=?"} ORDER BY w.workspace_id,w.thread_id LIMIT 5001`)
    .all(...(one === undefined ? [] : [one]));
  if (rows.length > 5000) throw new Error("Workspace inventory exceeded");
  for (const r of rows) {
    const id = String(r.workspace_id);
    const status: StorageOwner["status"] =
      result.has(id) || r.cleanup_name !== null || r.directory_device !== recorded.directory_device
        ? "unknown"
        : r.retired !== null
          ? "retained"
          : !r.thread_id
            ? "unknown"
            : r.active_turn_id !== null ||
                (r.status !== null &&
                  !["idle", "ready", "stopped", "interrupted"].includes(String(r.status))) ||
                r.pending_approval_count ||
                r.pending_user_input_count
              ? "busy"
              : r.deleted_at
                ? "trash"
                : r.archived_at
                  ? "archived"
                  : "current";
    result.set(id, {
      inode: String(r.directory_inode),
      title: typeof r.title === "string" ? r.title : id,
      status,
    });
  }
  return result;
}

interface Chunk {
  readonly start: number;
  readonly end: number;
  readonly count: number;
  readonly bytes: number;
  readonly digest: string;
}
export interface DatabasePlan extends StorageMaintenance {
  readonly cutoff: string;
  readonly chunks: readonly Chunk[];
  readonly owner?: string;
  readonly retired?: string;
  readonly lastCursor?: number;
}
const numberOf = (n: unknown) => {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
    throw new Error("Invalid storage metric");
  return n;
};
function indexPlan(db: DatabaseSync): DatabasePlan | undefined {
  const rows = db
    .prepare(`SELECT name, sql, rootpage FROM sqlite_schema
 WHERE type='index' AND tbl_name='orchestration_events'
 AND name IN ('idx_orch_events_correlation_id','idx_orch_events_command_id') ORDER BY name`)
    .all();
  if (
    rows.length !== 2 ||
    !["command_id", "correlation_id"].every(
      (name, i) =>
        String(rows[i]?.sql).replace(/\s+/gu, " ").trim() ===
        `CREATE INDEX idx_orch_events_${name} ON orchestration_events(${name})`,
    )
  )
    return undefined;
  return {
    kind: "index",
    count: 1,
    bytes: 0,
    cutoff: "",
    chunks: [{ start: 0, end: 0, bytes: 0, count: 1, digest: JSON.stringify(rows) }],
  };
}
function progress(db: DatabaseSync) {
  return numberOf(
    db.prepare("SELECT through_sequence FROM storage_event_compaction WHERE singleton=1").get()
      ?.through_sequence ?? 0,
  );
}

// Bind the ordered records across review and approval. The manifest stays
// native. It contains digests, never chat text or credentials.
function chunk(start: number, end: number, rows: Record<string, unknown>[]): Chunk {
  const hash = createHash("sha256");
  let bytes = 0;
  for (const row of rows) {
    hash.update(JSON.stringify(row));
    bytes += numberOf(row.bytes);
  }
  return { start, end, count: rows.length, bytes, digest: hash.digest("hex") };
}
function events(db: DatabaseSync, start: number, end: number, cutoff: string, encoded = false) {
  const rows = db
    .prepare(`SELECT sequence,event_id,command_id,occurred_at,length(CAST(command_id AS BLOB)) AS bytes
 FROM orchestration_events WHERE sequence>? AND sequence<=? AND occurred_at<? AND julianday(occurred_at)<julianday(?)
 AND typeof(command_id)='text' AND length(CAST(command_id AS BLOB)) BETWEEN 1 AND 4096
 AND ${encoded ? "correlation_id=X''" : "typeof(correlation_id)='text' AND correlation_id=command_id"}
 ORDER BY sequence`)
    .all(start, end, cutoff, cutoff);
  return chunk(start, end, rows);
}
function summarize(kind: Kind, chunks: Chunk[], cutoff: string): DatabasePlan {
  return {
    kind,
    cutoff,
    chunks,
    count: chunks.reduce((n, c) => n + c.count, 0),
    bytes: chunks.reduce((n, c) => n + c.bytes, 0),
  };
}
function compactPlan(db: DatabaseSync, cutoff: string) {
  const chunks: Chunk[] = [];
  let start = progress(db);
  // Stop at recent records. Each write lock covers at most 500 events.
  for (let i = 0; i < 100; i++) {
    const range = db
      .prepare(`SELECT sequence, julianday(occurred_at)>=julianday(?) AS recent
    FROM orchestration_events WHERE sequence>? ORDER BY sequence LIMIT 500`)
      .all(cutoff, start);
    const stop = range.findIndex((r) => r.recent === 1);
    const last = stop < 0 ? range.at(-1) : range[stop - 1];
    if (!last) break;
    const end = numberOf(last.sequence);
    chunks.push(events(db, start, end, cutoff));
    start = end;
    if (stop >= 0 || range.length < 500) break;
  }
  return summarize("compact", chunks, cutoff);
}

// Keep the final cursor as the receipt's high-water witness. Only transient,
// typed progress from a cleanly retired owner is eligible. Never touch private
// envelopes, completion sources, commands, approvals or quarantine records.
function journalRows(db: DatabaseSync, owner: string, start: number, end: number, cutoff: string) {
  return db
    .prepare(`SELECT e.cursor, e.emitted_at, e.event_json, length(CAST(e.event_json AS BLOB)) AS bytes
 FROM provider_daemon_events e
 WHERE e.owner_key=? AND e.cursor>? AND e.cursor<=?
 AND julianday(e.emitted_at)<julianday(?)
 AND CASE WHEN length(CAST(e.event_json AS BLOB))<=65536 AND json_valid(e.event_json)
 THEN json_extract(e.event_json,'$.type') IN ('content.delta','item.updated','tool.progress','task.progress')
 AND json_extract(e.event_json,'$.provider') NOT IN ('axiom','astrea')
 AND EXISTS (SELECT 1 FROM provider_daemon_event_threads a WHERE a.cursor=e.cursor AND a.thread_id=json_extract(e.event_json,'$.threadId'))
 ELSE 0 END
 ORDER BY e.cursor LIMIT 100`)
    .all(owner, start, end, cutoff);
}
// A clean stop alone is insufficient. The matching backend projector must
// also have acknowledged this exact owner's tail. An unconsumed handoff
// retains all rows, including when a daemon shut down without a client.
function consumed(db: DatabaseSync, owner: string, lastCursor: number) {
  const projector = "provider-daemon-runtime-ingestion:" + owner.slice("provider-daemon:".length);
  return !!db
    .prepare("SELECT 1 FROM projection_state WHERE projector=? AND last_applied_sequence>=?")
    .get(projector, lastCursor);
}

function trustedCleanup(db: DatabaseSync) {
  const sqlText = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='trg_provider_daemon_events_identity_cleanup'",
    )
    .get()?.sql;
  return (
    typeof sqlText === "string" &&
    sqlText
      .replace(/\s+/gu, " ")
      .replace(/\s*=\s*/gu, "=")
      .trim() ===
      "CREATE TRIGGER trg_provider_daemon_events_identity_cleanup AFTER DELETE ON provider_daemon_events BEGIN DELETE FROM provider_daemon_event_threads WHERE cursor=OLD.cursor; END"
  );
}
function journalPlan(db: DatabaseSync, cutoff: string): DatabasePlan | undefined {
  if (!trustedCleanup(db)) return undefined;
  const receipts = db
    .prepare(`SELECT owner_key,last_cursor,retired_at FROM storage_journal_retirements
 WHERE last_cursor>0 AND julianday(retired_at)<julianday(?) ORDER BY retired_at DESC LIMIT 1024`)
    .all(cutoff);
  let pages = 1000;
  for (const receipt of receipts) {
    if (pages <= 0) break;
    const owner = String(receipt.owner_key);
    const lastCursor = numberOf(receipt.last_cursor);
    if (
      !/^provider-daemon:[a-f0-9]{16}$/u.test(owner) ||
      !consumed(db, owner, lastCursor) ||
      db
        .prepare("SELECT MAX(cursor) AS last FROM provider_daemon_events WHERE owner_key=?")
        .get(owner)?.last !== lastCursor
    )
      continue;
    const chunks: Chunk[] = [];
    let start = 0;
    let bytes = 0;
    // Bound examined rows even if no progress records match. Only the
    // private review worker scans gaps. A write lock sees at most 100 rows.
    const page = db.prepare(
      "SELECT cursor FROM provider_daemon_events WHERE owner_key=? AND cursor>? AND cursor<? ORDER BY cursor LIMIT 100",
    );
    while (chunks.length < 50 && bytes < 64 * 1024 * 1024 && --pages >= 0) {
      const range = page.all(owner, start, lastCursor);
      if (!range.length) break;
      const end = numberOf(range.at(-1)?.cursor);
      const rows = journalRows(db, owner, start, end, cutoff);
      const group = chunk(start, end, rows);
      if (group.count) chunks.push(group);
      start = end;
      bytes += group.bytes;
      if (range.length < 100) break;
    }
    if (chunks.length)
      return {
        ...summarize("journal", chunks, cutoff),
        owner,
        lastCursor,
        retired: String(receipt.retired_at),
      };
  }
  return undefined;
}

export function databasePlans(db: DatabaseSync, now?: number) {
  // Pin the database's UTC clock once for review and approval. Supplying
  // an epoch here gives the isolated fixtures the same date arithmetic.
  const cutoff = db
    .prepare(
      "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(? / 1000.0, unixepoch()),'unixepoch','-7 days') AS cutoff",
    )
    .get(now ?? null)?.cutoff;
  if (typeof cutoff !== "string") return [];
  // Earlier servers do not understand the compact encoding. Do not infer
  // support from an existing events table or initialize the profile here.
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='storage_event_compaction'")
      .get()
  )
    return [];
  return [indexPlan(db), compactPlan(db, cutoff), journalPlan(db, cutoff)].filter(
    (p): p is DatabasePlan => !!p?.count,
  );
}

function writeChunk(db: DatabaseSync, plan: DatabasePlan, group: Chunk) {
  const { start, end, digest, count } = group;
  switch (plan.kind) {
    case "index": {
      if (indexPlan(db)?.chunks[0]?.digest !== digest) return false;
      db.exec("DROP INDEX idx_orch_events_correlation_id");
      return true;
    }
    case "compact": {
      if (progress(db) !== start || events(db, start, end, plan.cutoff).digest !== digest)
        return false;
      const changes = db
        .prepare(`UPDATE orchestration_events SET correlation_id=X''
   WHERE sequence>? AND sequence<=? AND occurred_at<? AND julianday(occurred_at)<julianday(?)
   AND typeof(command_id)='text' AND length(CAST(command_id AS BLOB)) BETWEEN 1 AND 4096
   AND typeof(correlation_id)='text' AND correlation_id=command_id`)
        .run(start, end, plan.cutoff, plan.cutoff).changes;
      if (changes !== count || events(db, start, end, plan.cutoff, true).digest !== digest)
        return false;
      db.prepare(
        "INSERT INTO storage_event_compaction(singleton,through_sequence) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET through_sequence=excluded.through_sequence",
      ).run(end);
      return progress(db) === end;
    }
    case "journal": {
      const { owner, retired, lastCursor } = plan;
      if (
        !owner ||
        !retired ||
        !lastCursor ||
        end >= lastCursor ||
        !consumed(db, owner, lastCursor) ||
        !trustedCleanup(db)
      )
        return false;
      const retiredOwner = db.prepare(`SELECT 1 FROM storage_journal_retirements
    WHERE owner_key=? AND retired_at=? AND last_cursor=? AND last_cursor=(SELECT MAX(cursor) FROM provider_daemon_events WHERE owner_key=?)`);
      if (!retiredOwner.get(owner, retired, lastCursor, owner)) return false;
      const rows = journalRows(db, owner, start, end, plan.cutoff);
      if (chunk(start, end, rows).digest !== digest) return false;
      const remove = db.prepare(
        "DELETE FROM provider_daemon_events WHERE owner_key=? AND cursor=?",
      );
      const sidecar = db.prepare("SELECT 1 FROM provider_daemon_event_threads WHERE cursor=?");
      for (const row of rows) {
        const cursor = numberOf(row.cursor);
        if (remove.run(owner, cursor).changes !== 1 || sidecar.get(cursor)) return false;
      }
      return !!retiredOwner.get(owner, retired, lastCursor, owner);
    }
  }
}

// An unexpected trigger or foreign-key cascade must not turn a reviewed
// statement into unrelated writes. Restrict even the worker's own connection.
function restrictWrites(db: DatabaseSync, kind: Kind) {
  db.setAuthorizer((action, table, column, _name, trigger) => {
    if (action === sql.SQLITE_DROP_INDEX)
      return kind === "index" && table === "idx_orch_events_correlation_id"
        ? sql.SQLITE_OK
        : sql.SQLITE_DENY;
    if (
      action !== sql.SQLITE_INSERT &&
      action !== sql.SQLITE_UPDATE &&
      action !== sql.SQLITE_DELETE
    )
      return sql.SQLITE_OK;
    if (
      kind === "compact" &&
      !trigger &&
      ((table === "orchestration_events" &&
        column === "correlation_id" &&
        action === sql.SQLITE_UPDATE) ||
        (table === "storage_event_compaction" && action !== sql.SQLITE_DELETE))
    )
      return sql.SQLITE_OK;
    if (
      kind === "journal" &&
      action === sql.SQLITE_DELETE &&
      ((!trigger && table === "provider_daemon_events") ||
        (trigger === "trg_provider_daemon_events_identity_cleanup" &&
          table === "provider_daemon_event_threads"))
    )
      return sql.SQLITE_OK;
    if (
      kind === "index" &&
      !trigger &&
      (table === "sqlite_master" || table === "sqlite_stat1" || table === "sqlite_stat4")
    )
      return sql.SQLITE_OK;
    return sql.SQLITE_DENY;
  });
}

// Each reviewed chunk either commits completely or rolls back. No automatic
// resume after interruption. Report already committed work on partial failure.
export function applyDatabasePlan(
  db: DatabaseSync,
  plan: DatabasePlan,
  current: () => boolean,
): StorageActionResult {
  let count = 0;
  let bytes = 0;
  const stop = (status: StorageActionResult["status"]): StorageActionResult => ({
    status: count ? "partial" : status,
    bytes,
    count,
  });
  try {
    restrictWrites(db, plan.kind);
    for (const group of plan.chunks) {
      if (!current()) return stop("stale");
      db.exec("BEGIN IMMEDIATE");
      if (
        db
          .prepare(
            "SELECT 1 FROM projection_thread_sessions WHERE active_turn_id IS NOT NULL OR status IN ('running','starting') LIMIT 1",
          )
          .get()
      )
        return stop("busy");
      if (!writeChunk(db, plan, group) || !current()) return stop("stale");
      db.exec("COMMIT");
      bytes += group.bytes;
      count += group.count;
    }
    return { status: "done", bytes, count };
  } catch (error) {
    const code = error instanceof Error && "errcode" in error ? error.errcode : undefined;
    return stop(code === 5 || code === 6 ? "busy" : "failed");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.setAuthorizer(null);
  }
}

export interface DatabaseJob {
  base: string;
  identity: string;
  plan?: DatabasePlan;
  revoked: Int32Array;
}

export function runDatabaseJob({ base, identity, plan, revoked }: DatabaseJob) {
  const current = () => Atomics.load(revoked, 0) === 0 && databaseIdentity(base) === identity;
  if (!current()) return emptyResult("stale");
  if (!plan) return withStorageDb(base, identity, false, (db) => databasePlans(db));
  // Avoid starting maintenance on a nearly full volume. The index drop
  // returns pages to SQLite. It never requests a rewrite of the database.
  const disk = statfsSync(base, { bigint: true });
  if (disk.bavail * disk.bsize < (plan.kind === "index" ? 16n : 2n) * 1024n ** 3n)
    return emptyResult("busy");
  return withStorageDb(base, identity, true, (db) => applyDatabasePlan(db, plan, current));
}
