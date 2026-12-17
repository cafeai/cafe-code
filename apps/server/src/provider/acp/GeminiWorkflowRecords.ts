// Native filesystem identities and directory checks are required at the Gemini record boundary.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { realpath } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { basename, dirname, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  byteFields,
  decodeUtf8Field,
  directoryStat,
  lengthDelimitedFields,
  readToolCallId,
  sameFile,
  single,
  uuid,
  withDatabase,
} from "./GeminiNativeRecordSupport.ts";

export type GeminiWorkflowRunStatus = "running" | "completed" | "failed" | "stopped" | "unknown";
export type GeminiWorkflowAgentStatus = "pending" | "running" | "completed" | "failed";

export interface GeminiWorkflowPhaseRecord {
  readonly index: number;
  readonly title?: string;
}

export interface GeminiWorkflowAgentRecord {
  readonly index: number;
  readonly phaseIndex?: number;
  readonly label?: string;
  readonly model?: string;
  readonly status?: GeminiWorkflowAgentStatus;
}

export interface GeminiWorkflowRecord {
  readonly callId: string;
  readonly stepIndex: number;
  readonly name?: string;
  readonly status: GeminiWorkflowRunStatus;
  readonly phases: readonly GeminiWorkflowPhaseRecord[];
  readonly agents: readonly GeminiWorkflowAgentRecord[];
  readonly truncated: boolean;
}

export interface WorkflowRecordRequest {
  readonly geminiDir: string;
  readonly sessionId: string;
  readonly pendingCallIds: readonly string[];
  readonly knownWorkflows: readonly { readonly callId: string; readonly stepIndex: number }[];
}

const maxWorkflows = 32;
const maxMetadataBytes = 64 * 1024;
const maxStepBytes = 2 * 1024 * 1024;
const scanWidth = 256;
const byteBudget = 8 * 1024 * 1024;
const maxSnapshotRows = 128;
const maxRenderFields = 4_096;

interface ParsedAgentDraft {
  readonly index: number;
  readonly phaseIndex?: number;
  readonly childId?: string;
  readonly label?: string;
  readonly typeName?: string;
  readonly cardHint?: GeminiWorkflowAgentStatus;
}

interface ParsedWorkflowStep {
  readonly callId: string;
  readonly stepIndex: number;
  readonly name?: string;
  readonly status: GeminiWorkflowRunStatus;
  readonly phases: readonly GeminiWorkflowPhaseRecord[];
  readonly agents: readonly ParsedAgentDraft[];
  readonly truncated: boolean;
}

interface ChildSummaryRow {
  readonly run: "running" | "idle" | "unknown";
  readonly killed: 0 | 1;
  readonly notFullyIdle: 0 | 1;
  readonly agentName?: string;
}

/** Match `WorkflowLabel` in `@cafecode/contracts`: canonical single-line safe display text. */
export function geminiWorkflowLabel(value: unknown, limit: number): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 8_192 ||
    /[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
    /(?:https?:\/\/|file:\/\/|(?:\/[^\s/]+){2,}|[A-Za-z]:[\\/]|(?:api[_ -]?key|token|secret|password)\s*[:=]|Bearer\s+|sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{16,}\.)/i.test(
      value,
    )
  ) {
    return undefined;
  }
  const normalized = value.trim().replace(/\s+/gu, " ").slice(0, limit);
  const wellFormed = (normalized.isWellFormed() ? normalized : normalized.slice(0, -1)).trim();
  return wellFormed.length > 0 && wellFormed.length <= limit ? wellFormed : undefined;
}

function mapCardStatusToken(token: string): GeminiWorkflowAgentStatus | undefined {
  switch (token.trim().toLowerCase()) {
    case "running":
      return "running";
    case "pending":
    case "waiting":
      return "pending";
    case "failed":
    case "error":
    case "cancelled":
    case "canceled":
    case "stopped":
      return "failed";
    case "done":
    case "completed":
      return "completed";
    default:
      return undefined;
  }
}

function parseAgentSubtitle(raw: string): {
  readonly cardHint?: GeminiWorkflowAgentStatus;
  readonly typeName?: string;
} {
  const separator = raw.indexOf(" · ");
  if (separator >= 0) {
    const prefix = raw.slice(0, separator);
    const rest = raw.slice(separator + 3);
    const cardHint = mapCardStatusToken(prefix);
    if (cardHint !== undefined) {
      const typeName = geminiWorkflowLabel(rest, 120);
      return { cardHint, ...(typeName ? { typeName } : {}) };
    }
    const typeName = geminiWorkflowLabel(raw, 120);
    return typeName ? { typeName } : {};
  }
  const cardHint = mapCardStatusToken(raw);
  if (cardHint !== undefined) return { cardHint };
  const typeName = geminiWorkflowLabel(raw, 120);
  return typeName ? { typeName } : {};
}

function resolveWorkflowRunStatus(
  stepStatus: number,
  badgeText: string | undefined,
): GeminiWorkflowRunStatus {
  if (stepStatus === 1 || stepStatus === 2) return "running";
  if (stepStatus === 4) return "failed";
  if (stepStatus === 5) return "stopped";
  if (stepStatus === 3) {
    const badge = badgeText?.trim().toLowerCase();
    if (badge === "failed" || badge === "error") return "failed";
    if (badge === "stopped" || badge === "cancelled" || badge === "canceled") return "stopped";
    return "completed";
  }
  return "unknown";
}

function parseWorkflowStep(
  callId: string,
  stepIndex: number,
  stepStatus: number,
  stepBytes: Uint8Array,
  metadata: Uint8Array,
): ParsedWorkflowStep | undefined {
  try {
    if (!Buffer.from(single(stepBytes, 5)).equals(metadata)) return undefined;
    const f140 = single(stepBytes, 140);

    const nameCandidates: string[] = [];
    for (const details of byteFields(stepBytes, 148)) {
      for (const field of [4, 7] as const) {
        for (const raw of byteFields(details, field)) {
          nameCandidates.push(decodeUtf8Field(raw, 8_192));
        }
      }
    }
    for (const argPair of byteFields(f140, 1)) {
      const keys = byteFields(argPair, 1);
      const vals = byteFields(argPair, 2);
      if (keys.length === 1 && vals.length === 1 && keys[0] && vals[0]) {
        if (decodeUtf8Field(keys[0], 128) === "Description") {
          nameCandidates.push(decodeUtf8Field(vals[0], 8_192));
        }
      }
    }

    const phases: GeminiWorkflowPhaseRecord[] = [];
    const agents: ParsedAgentDraft[] = [];
    let truncated = false;
    let badgeText: string | undefined;

    const f140Two = byteFields(f140, 2);
    if (f140Two.length > 1) return undefined;
    const renderContainer = f140Two[0] ? byteFields(f140Two[0], 3) : [];
    if (renderContainer.length > 1) return undefined;
    const renderCard = renderContainer[0];

    if (renderCard) {
      const renderFields = lengthDelimitedFields(renderCard, maxRenderFields);
      let currentPhaseIndex = 0;
      for (const { field, bytes } of renderFields) {
        if (field === 5) {
          badgeText = decodeUtf8Field(bytes, 128);
          continue;
        }
        if (field === 9) {
          for (const headerLine of byteFields(bytes, 1)) {
            const rawHeader = decodeUtf8Field(headerLine, 8_192);
            nameCandidates.push(rawHeader.replace(/\s+workflow$/u, ""));
          }
          continue;
        }
        if (field !== 10) continue;
        const blockFields = lengthDelimitedFields(bytes);
        let markdownBytes: Uint8Array | undefined;
        let agentBytes: Uint8Array | undefined;
        for (const sub of blockFields) {
          if (sub.field === 1 && !markdownBytes) markdownBytes = sub.bytes;
          else if (sub.field === 4 && !agentBytes) agentBytes = sub.bytes;
        }
        if (markdownBytes) {
          const isHeading =
            markdownBytes.length >= 4 &&
            markdownBytes[0] === 0x23 &&
            markdownBytes[1] === 0x23 &&
            markdownBytes[2] === 0x23 &&
            markdownBytes[3] === 0x20;
          if (!isHeading) continue;
          const newline = markdownBytes.indexOf(0x0a);
          const rawEnd = newline >= 0 ? newline : markdownBytes.length;
          const end = rawEnd > 0 && markdownBytes[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd;
          const headingSlice = markdownBytes.subarray(0, end);
          const text = decodeUtf8Field(headingSlice, 8_192);
          if (phases.length + agents.length < maxSnapshotRows) {
            currentPhaseIndex += 1;
            const title = geminiWorkflowLabel(text.slice(4), 240);
            phases.push({ index: currentPhaseIndex, ...(title ? { title } : {}) });
          } else {
            truncated = true;
          }
          continue;
        }
        if (agentBytes) {
          const idFields = byteFields(agentBytes, 1);
          const roleFields = byteFields(agentBytes, 2);
          const subtitleFields = byteFields(agentBytes, 3);
          if (idFields.length > 1 || roleFields.length > 1 || subtitleFields.length > 1) {
            return undefined;
          }
          const rawChildId = idFields[0] ? decodeUtf8Field(idFields[0], 64) : undefined;
          const childId = rawChildId && uuid.test(rawChildId) ? rawChildId : undefined;
          const label = roleFields[0]
            ? geminiWorkflowLabel(decodeUtf8Field(roleFields[0], 8_192), 240)
            : undefined;
          const parsedSubtitle = subtitleFields[0]
            ? parseAgentSubtitle(decodeUtf8Field(subtitleFields[0], 8_192))
            : {};
          if (phases.length + agents.length < maxSnapshotRows) {
            agents.push({
              index: agents.length + 1,
              ...(currentPhaseIndex > 0 ? { phaseIndex: currentPhaseIndex } : {}),
              ...(childId ? { childId } : {}),
              ...(label ? { label } : {}),
              ...(parsedSubtitle.typeName ? { typeName: parsedSubtitle.typeName } : {}),
              ...(parsedSubtitle.cardHint ? { cardHint: parsedSubtitle.cardHint } : {}),
            });
          } else {
            truncated = true;
          }
        }
      }
    }

    let name: string | undefined;
    for (const candidate of nameCandidates) {
      name = geminiWorkflowLabel(candidate, 240);
      if (name) break;
    }

    return {
      callId,
      stepIndex,
      ...(name ? { name } : {}),
      status: resolveWorkflowRunStatus(stepStatus, badgeText),
      phases,
      agents,
      truncated,
    };
  } catch {
    return undefined;
  }
}

function readTrajectoryWorkflows(
  db: DatabaseSync,
  sessionId: string,
  known: ReadonlyMap<string, number>,
  pending: ReadonlySet<string>,
): ParsedWorkflowStep[] {
  const roots = db
    .prepare("SELECT cascade_id = ? AS matches FROM trajectory_meta LIMIT 2")
    .all(sessionId);
  if (roots.length !== 1 || roots[0]?.matches !== 1) return [];

  const readKnown = db.prepare(`
    SELECT rowid AS idx, status, length(metadata) AS bytes FROM steps
    WHERE rowid = ? AND idx = rowid AND step_type = 132 AND step_format = 0 AND typeof(metadata) = 'blob'`);
  const readMetadata = db.prepare(
    "SELECT metadata FROM steps WHERE rowid = ? AND typeof(metadata) = 'blob' AND length(metadata) = ?",
  );
  const readStep = db.prepare(
    "SELECT CASE WHEN typeof(step_payload) = 'blob' AND length(step_payload) <= ? THEN step_payload END AS body FROM steps WHERE rowid = ?",
  );

  let bytesLeft = byteBudget;
  const parsed = new Map<string, ParsedWorkflowStep | undefined>();

  for (const [callId, stepIndex] of known) {
    const row = readKnown.get(stepIndex);
    if (
      !row ||
      typeof row.idx !== "number" ||
      typeof row.status !== "number" ||
      typeof row.bytes !== "number" ||
      row.bytes <= 0 ||
      row.bytes > maxMetadataBytes ||
      row.bytes > bytesLeft
    )
      continue;
    bytesLeft -= row.bytes;
    const meta = readMetadata.get(row.idx, row.bytes)?.metadata;
    if (!(meta instanceof Uint8Array)) continue;
    if (readToolCallId(meta, "run_workflow") !== callId) continue;
    const step = readStep.get(Math.min(maxStepBytes, bytesLeft), row.idx)?.body;
    if (!(step instanceof Uint8Array)) continue;
    bytesLeft -= step.length;
    const result = parseWorkflowStep(callId, row.idx, row.status, step, meta);
    if (result) parsed.set(callId, result);
  }

  if (pending.size > 0) {
    const head = db
      .prepare("SELECT rowid AS latest FROM steps ORDER BY rowid DESC LIMIT 1")
      .get()?.latest;
    if (typeof head === "number" && Number.isSafeInteger(head) && head >= 0) {
      const lower = Math.max(0, head - scanWidth + 1);
      const scanCandidates = db.prepare(`
        SELECT rowid AS idx, status, length(metadata) AS bytes FROM steps NOT INDEXED
        WHERE rowid BETWEEN ? AND ? AND idx = rowid AND step_type = 132 AND step_format = 0 AND typeof(metadata) = 'blob'
        ORDER BY rowid DESC`);
      for (const row of scanCandidates.all(lower, head)) {
        if (
          typeof row.idx !== "number" ||
          typeof row.status !== "number" ||
          typeof row.bytes !== "number" ||
          row.bytes <= 0 ||
          row.bytes > maxMetadataBytes ||
          row.bytes > bytesLeft
        )
          continue;
        bytesLeft -= row.bytes;
        const meta = readMetadata.get(row.idx, row.bytes)?.metadata;
        if (!(meta instanceof Uint8Array)) continue;
        const callId = readToolCallId(meta, "run_workflow");
        if (!callId || !pending.has(callId)) continue;
        if (parsed.has(callId)) {
          // Reject duplicate call IDs across multiple steps (fail closed).
          parsed.set(callId, undefined);
          continue;
        }
        const step = readStep.get(Math.min(maxStepBytes, bytesLeft), row.idx)?.body;
        if (!(step instanceof Uint8Array)) {
          parsed.set(callId, undefined);
          continue;
        }
        bytesLeft -= step.length;
        parsed.set(callId, parseWorkflowStep(callId, row.idx, row.status, step, meta));
      }
    }
  }

  const results: ParsedWorkflowStep[] = [];
  for (const item of parsed.values()) {
    if (item) results.push(item);
  }
  return results;
}

function readChildSummaries(
  db: DatabaseSync,
  childIds: ReadonlySet<string>,
): Map<string, ChildSummaryRow> {
  const summaries = new Map<string, ChildSummaryRow>();
  const lookup = db.prepare(`
    SELECT killed, not_fully_idle,
      CASE WHEN typeof(agent_name) = 'text' AND octet_length(agent_name) <= 512 THEN agent_name ELSE NULL END AS agent_name,
      CASE status WHEN 'CASCADE_RUN_STATUS_RUNNING' THEN 'running' WHEN 'CASCADE_RUN_STATUS_IDLE' THEN 'idle' ELSE 'unknown' END AS run
    FROM conversation_summaries INDEXED BY sqlite_autoindex_conversation_summaries_1
    WHERE conversation_id = ? AND octet_length(status) <= 64
      AND typeof(killed) = 'integer' AND typeof(not_fully_idle) = 'integer'`);
  for (const childId of childIds) {
    const row = lookup.get(childId);
    if (
      !row ||
      (row.killed !== 0 && row.killed !== 1) ||
      (row.not_fully_idle !== 0 && row.not_fully_idle !== 1) ||
      (row.run !== "running" && row.run !== "idle" && row.run !== "unknown")
    )
      continue;
    summaries.set(childId, {
      run: row.run,
      killed: row.killed,
      notFullyIdle: row.not_fully_idle,
      ...(typeof row.agent_name === "string" ? { agentName: row.agent_name } : {}),
    });
  }
  return summaries;
}

function resolveAgentStatus(
  cardHint: GeminiWorkflowAgentStatus | undefined,
  summary: ChildSummaryRow | undefined,
): GeminiWorkflowAgentStatus | undefined {
  if (cardHint === "failed") return "failed";
  if (summary?.killed === 1) return undefined;
  if (summary?.run === "running") return "running";
  if (summary?.run === "idle" && summary.notFullyIdle === 1) return "pending";
  if (summary?.run === "idle" && summary.notFullyIdle === 0) {
    if (cardHint === "running") return "running";
    if (cardHint === "completed" || cardHint === undefined) return "completed";
    return undefined;
  }
  if (cardHint !== undefined) return cardHint;
  return undefined;
}

/** Observe one configured native home for active or recently settled Gemini `run_workflow` steps. */
export async function readGeminiWorkflowRecords(
  input: WorkflowRecordRequest,
): Promise<readonly GeminiWorkflowRecord[]> {
  const { sessionId, geminiDir } = input;
  if (
    !uuid.test(sessionId) ||
    !isAbsolute(geminiDir) ||
    input.pendingCallIds.length > maxWorkflows ||
    input.knownWorkflows.length > maxWorkflows
  )
    return [];

  const known = new Map<string, number>();
  for (const item of input.knownWorkflows) {
    if (
      item.callId.length > 0 &&
      Buffer.byteLength(item.callId) <= 512 &&
      Number.isSafeInteger(item.stepIndex) &&
      item.stepIndex >= 0
    ) {
      known.set(item.callId, item.stepIndex);
    }
  }
  const pending = new Set(
    input.pendingCallIds.filter(
      (id) => id.length > 0 && Buffer.byteLength(id) <= 512 && !known.has(id),
    ),
  );
  if (!known.size && !pending.size) return [];

  try {
    const home = join(await realpath(dirname(geminiDir)), basename(geminiDir));
    const root = join(home, "antigravity-cli");
    const conversations = join(root, "conversations");
    const directories = [home, root, conversations];
    const before = await Promise.all(directories.map(directoryStat));

    const steps = await withDatabase(
      join(conversations, sessionId + ".db"),
      ["trajectory_meta", "steps"],
      (db) => readTrajectoryWorkflows(db, sessionId, known, pending),
      maxStepBytes + maxMetadataBytes,
    );
    if (!steps.length) {
      const after = await Promise.all(directories.map(directoryStat));
      if (
        (await realpath(geminiDir)) !== home ||
        before.some((dir, i) => !after[i] || !sameFile(dir, after[i]))
      )
        return [];
      return [];
    }

    const childIds = new Set<string>();
    for (const step of steps) {
      for (const agent of step.agents) {
        if (agent.childId && agent.childId !== sessionId) childIds.add(agent.childId);
      }
    }

    const summaries =
      childIds.size > 0
        ? await withDatabase(
            join(root, "conversation_summaries.db"),
            ["conversation_summaries"],
            (db) => readChildSummaries(db, childIds),
          ).catch(() => new Map<string, ChildSummaryRow>())
        : new Map<string, ChildSummaryRow>();

    const after = await Promise.all(directories.map(directoryStat));
    if (
      (await realpath(geminiDir)) !== home ||
      before.some((dir, i) => !after[i] || !sameFile(dir, after[i]))
    )
      return [];

    const workflows: GeminiWorkflowRecord[] = [];
    for (const step of steps) {
      const mappedAgents: GeminiWorkflowAgentRecord[] = [];
      for (const agent of step.agents) {
        const summary = agent.childId ? summaries.get(agent.childId) : undefined;
        const status = resolveAgentStatus(agent.cardHint, summary);
        const model =
          agent.typeName ??
          (summary?.agentName ? geminiWorkflowLabel(summary.agentName, 120) : undefined);
        const entry: GeminiWorkflowAgentRecord = {
          index: agent.index,
          ...(agent.phaseIndex !== undefined ? { phaseIndex: agent.phaseIndex } : {}),
          ...(agent.label ? { label: agent.label } : {}),
          ...(model ? { model } : {}),
          ...(status ? { status } : {}),
        };
        mappedAgents.push(entry);
      }
      workflows.push({
        callId: step.callId,
        stepIndex: step.stepIndex,
        ...(step.name ? { name: step.name } : {}),
        status: step.status,
        phases: step.phases,
        agents: mappedAgents,
        truncated: step.truncated,
      });
    }
    return workflows;
  } catch {
    return [];
  }
}
