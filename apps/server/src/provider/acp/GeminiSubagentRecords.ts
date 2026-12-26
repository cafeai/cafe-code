// Native filesystem identities, descriptor-relative reads and SQLite's read-only WAL view
// are required here. The Effect filesystem has no bigint inode or O_NOFOLLOW interface.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants, type BigIntStats } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { open, opendir, realpath } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { basename, dirname, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  byteFields,
  directoryStat,
  fileStat,
  readToolCallId,
  sameContents,
  sameFile,
  single,
  stringField,
  uuid,
  withDatabase,
} from "./GeminiNativeRecordSupport.ts";

export type GeminiSubagentStatus = "active" | "waiting" | "idle" | "stopped" | "unknown";

export interface GeminiSubagentRecord {
  readonly childId: string;
  readonly spawnCallId?: string;
  readonly role: string;
  readonly typeName?: string;
  readonly status: GeminiSubagentStatus;
}

interface RecordRequest {
  readonly geminiDir: string;
  readonly sessionId: string;
  readonly pendingSpawnCallIds: readonly string[];
  readonly knownChildIds: readonly string[];
}

const nativeType = "type.googleapis.com/exa.cortex.core.tools.InvokeSubagent";
const maxChildren = 256;
const maxPending = 64;
const maxRegistryBytes = 16 * 1024;
const maxMetadataBytes = 64 * 1024;
const maxStepBytes = 1024 * 1024;
const scanWidth = 64;
const maxScanRows = 512;
const byteBudget = 8 * 1024 * 1024;

interface RegistryRecord {
  readonly role: string;
  readonly typeName?: string;
  readonly state: string;
  readonly spawnIndex: number | undefined;
  readonly file: BigIntStats;
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function displayText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string" || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value))
    return undefined;
  const text = value.trim().replace(/\s+/gu, " ").slice(0, limit);
  // Cafe's public schema counts UTF-16 code units. A bound may end mid-pair.
  return (text.isWellFormed() ? text : text.slice(0, -1)) || undefined;
}

async function registryRecord(directory: string, id: string): Promise<RegistryRecord | undefined> {
  const path = join(directory, id + ".json");
  try {
    const before = await fileStat(path);
    if (!before || before.size <= 0n || before.size > BigInt(maxRegistryBytes)) return undefined;
    const handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameContents(before, opened)) return undefined;
      // One bounded descriptor read. A growing file can never enlarge the allocation.
      const bytes = Buffer.alloc(Number(opened.size) + 1);
      const result = await handle.read(bytes, 0, bytes.length, 0);
      const after = await fileStat(path);
      if (!after || !sameContents(opened, after) || result.bytesRead !== Number(opened.size))
        return undefined;
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, result.bytesRead)),
      );
      if (
        !object(value) ||
        value.conversationId !== id ||
        !object(value.subagentDescriptor) ||
        (value.spawnStepIndex !== undefined &&
          (typeof value.spawnStepIndex !== "number" ||
            !Number.isSafeInteger(value.spawnStepIndex) ||
            value.spawnStepIndex < 0)) ||
        (value.state !== "SUBAGENT_STATE_ALIVE" && value.state !== "SUBAGENT_STATE_KILLED")
      )
        return undefined;
      const typeName = displayText(value.subagentDescriptor.typeName, 80);
      const role = displayText(value.subagentDescriptor.role, 96) ?? typeName;
      if (!role) return undefined;
      return {
        role,
        ...(typeName ? { typeName } : {}),
        state: value.state,
        spawnIndex: value.spawnStepIndex,
        file: opened,
      };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function registryIds(path: string): Promise<string[]> {
  const directory = await opendir(path);
  const ids: string[] = [];
  let entries = 0;
  for await (const entry of directory) {
    if (++entries > maxChildren) return [];
    const id = entry.name.slice(0, -5);
    if (entry.isFile() && entry.name.endsWith(".json") && uuid.test(id)) ids.push(id);
  }
  return ids;
}

function childResults(step: Uint8Array, metadata: Uint8Array): string[] | undefined {
  try {
    if (!Buffer.from(single(step, 5)).equals(metadata)) return undefined;
    const typed = single(single(single(step, 140), 2), 6);
    if (stringField(typed, 1, 128) !== nativeType) return undefined;
    const results = byteFields(single(typed, 2), 2);
    if (!results.length || results.length > maxChildren) return undefined;
    const ids = results.map((result) => stringField(result, 1, 36));
    return ids.every((id) => uuid.test(id)) && new Set(ids).size === ids.length ? ids : undefined;
  } catch {
    return undefined;
  }
}

function spawnResults(
  db: DatabaseSync,
  parent: string,
  pending: ReadonlySet<string>,
  anchors: readonly number[],
) {
  const calls = new Map<string, string[] | undefined>();
  const roots = db
    .prepare("SELECT cascade_id = ? AS matches FROM trajectory_meta LIMIT 2")
    .all(parent);
  if (roots.length !== 1 || roots[0]?.matches !== 1) return calls;
  const head = db
    .prepare("SELECT rowid AS latest FROM steps ORDER BY rowid DESC LIMIT 1")
    .get()?.latest;
  if (typeof head !== "number" || !Number.isSafeInteger(head) || head < 0) return calls;
  const candidates = db.prepare(`
    SELECT rowid AS idx, length(metadata) AS bytes FROM steps NOT INDEXED
    WHERE rowid BETWEEN ? AND ? AND idx = rowid AND step_type = 132 AND step_format = 0 AND status = 3 AND typeof(metadata) = 'blob'
    ORDER BY rowid DESC`);
  const readMetadata = db.prepare(
    "SELECT metadata FROM steps WHERE rowid = ? AND typeof(metadata) = 'blob' AND length(metadata) = ?",
  );
  const readStep = db.prepare(
    "SELECT CASE WHEN typeof(step_payload) = 'blob' AND length(step_payload) <= ? THEN step_payload END AS body FROM steps WHERE rowid = ?",
  );
  let rowsLeft = maxScanRows;
  let highestUnread = head;
  let bytesLeft = byteBudget;
  // Parallel spawns can share their batch's LAST step index. Search a bounded
  // indexed neighborhood and match the native tool ID in each individual step.
  for (const anchor of new Set([head, ...anchors.toSorted((a, b) => b - a)])) {
    if (anchor > head) continue;
    const lower = Math.max(0, anchor - scanWidth + 1);
    const upper = Math.min(anchor, highestUnread);
    if (upper < lower) continue;
    if (rowsLeft < upper - lower + 1) break;
    rowsLeft -= upper - lower + 1;
    highestUnread = lower - 1;
    const rows = candidates.all(lower, upper);
    for (const row of rows) {
      if (
        typeof row.idx !== "number" ||
        typeof row.bytes !== "number" ||
        row.bytes <= 0 ||
        row.bytes > maxMetadataBytes ||
        row.bytes > bytesLeft
      )
        continue;
      bytesLeft -= row.bytes;
      const meta = readMetadata.get(row.idx, row.bytes)?.metadata;
      if (!(meta instanceof Uint8Array)) continue;
      const callId = readToolCallId(meta, "invoke_subagent");
      if (!callId || !pending.has(callId)) continue;
      const step = readStep.get(Math.min(maxStepBytes, bytesLeft), row.idx)?.body;
      if (step instanceof Uint8Array) bytesLeft -= step.length;
      const children = step instanceof Uint8Array ? childResults(step, meta) : undefined;
      calls.set(callId, calls.has(callId) ? undefined : children);
    }
  }
  return calls;
}

function summaries(
  db: DatabaseSync,
  parent: string,
  registry: ReadonlyMap<string, RegistryRecord>,
) {
  const result = new Map<string, GeminiSubagentRecord>();
  const lookup = db.prepare(`
    SELECT CASE WHEN octet_length(parent_conversation_id) = 36 THEN parent_conversation_id = ? ELSE 0 END AS direct,
      nesting_depth, killed, not_fully_idle,
      CASE status WHEN 'CASCADE_RUN_STATUS_RUNNING' THEN 'active' WHEN 'CASCADE_RUN_STATUS_IDLE' THEN 'idle' ELSE 'unknown' END AS run
    FROM conversation_summaries INDEXED BY sqlite_autoindex_conversation_summaries_1
    WHERE conversation_id = ? AND octet_length(status) <= 64 AND typeof(nesting_depth) = 'integer'
      AND typeof(killed) = 'integer' AND typeof(not_fully_idle) = 'integer'`);
  const parentRow = lookup.get(parent, parent);
  const depth = parentRow?.nesting_depth;
  if (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0) return result;
  for (const [childId, child] of registry) {
    const row = lookup.get(parent, childId);
    if (
      !row ||
      row.direct !== 1 ||
      row.nesting_depth !== depth + 1 ||
      (row.killed !== 0 && row.killed !== 1) ||
      (row.not_fully_idle !== 0 && row.not_fully_idle !== 1)
    )
      continue;
    let status: GeminiSubagentStatus = "unknown";
    if (row.killed === 1 || child.state === "SUBAGENT_STATE_KILLED") status = "stopped";
    else if (row.run === "active") status = "active";
    else if (row.run === "idle") status = row.not_fully_idle === 1 ? "waiting" : "idle";
    result.set(childId, {
      childId,
      role: child.role,
      ...(child.typeName ? { typeName: child.typeName } : {}),
      status,
    });
  }
  return result;
}

/** Observe one configured native home and ACP root. Never resolves IDs from titles or model text. */
export async function readGeminiSubagentRecords(
  input: RecordRequest,
): Promise<readonly GeminiSubagentRecord[]> {
  const { sessionId, geminiDir } = input;
  if (
    !uuid.test(sessionId) ||
    !isAbsolute(geminiDir) ||
    input.pendingSpawnCallIds.length > maxPending ||
    input.knownChildIds.length > maxChildren
  )
    return [];
  const known = new Set(input.knownChildIds.filter((id) => id !== sessionId && uuid.test(id)));
  const pending = new Set(
    input.pendingSpawnCallIds.filter((id) => id.length > 0 && Buffer.byteLength(id) <= 512),
  );
  if (!known.size && !pending.size) return [];
  try {
    const home = join(await realpath(dirname(geminiDir)), basename(geminiDir));
    const root = join(home, "antigravity-cli");
    const brain = join(root, "brain");
    const parentBrain = join(brain, sessionId);
    const system = join(parentBrain, ".system_generated");
    const registry = join(system, "subagents");
    const conversations = join(root, "conversations");
    const directories = [home, root, brain, parentBrain, system, registry, conversations];
    const before = await Promise.all(directories.map(directoryStat));
    const discovered = pending.size ? await registryIds(registry) : [];
    const ids = new Set([...known, ...discovered].slice(0, maxChildren));
    const metadata = new Map<string, RegistryRecord>();
    for (const id of ids) {
      const child = await registryRecord(registry, id);
      if (child && id !== sessionId) metadata.set(id, child);
    }
    const calls = pending.size
      ? await withDatabase(
          join(conversations, sessionId + ".db"),
          ["trajectory_meta", "steps"],
          (db) =>
            spawnResults(
              db,
              sessionId,
              pending,
              Array.from(metadata.values()).flatMap((entry) =>
                entry.spawnIndex === undefined ? [] : [entry.spawnIndex],
              ),
            ),
        ).catch(() => new Map<string, string[] | undefined>())
      : new Map<string, string[] | undefined>();
    const assigned = new Map<string, string | undefined>();
    for (const [callId, batch] of calls) {
      for (const id of batch ?? []) {
        assigned.set(id, assigned.has(id) ? undefined : callId);
        if (assigned.size > maxChildren) return [];
      }
    }
    for (const id of assigned.keys()) {
      if (!ids.has(id) && id !== sessionId) {
        const child = await registryRecord(registry, id);
        if (child) metadata.set(id, child);
      }
    }
    const candidates = new Map([...metadata].filter(([id]) => known.has(id) || assigned.has(id)));
    if (!candidates.size) return [];
    const states = await withDatabase(
      join(root, "conversation_summaries.db"),
      ["conversation_summaries"],
      (db) => summaries(db, sessionId, candidates),
    );
    for (const [id, child] of candidates) {
      const current = await fileStat(join(registry, id + ".json"));
      if (!current || !sameContents(child.file, current)) states.delete(id);
    }
    const after = await Promise.all(directories.map(directoryStat));
    if (
      (await realpath(geminiDir)) !== home ||
      before.some((dir, i) => !after[i] || !sameFile(dir, after[i]))
    )
      return [];
    const records = new Map([...states].filter(([id]) => known.has(id)));
    for (const [callId, batch] of calls) {
      if (!batch || !batch.every((id) => states.has(id) && assigned.get(id) === callId)) continue;
      for (const id of batch) {
        const state = states.get(id);
        if (state) records.set(id, { ...state, spawnCallId: callId });
      }
    }
    return [...records.values()];
  } catch {
    return [];
  }
}
