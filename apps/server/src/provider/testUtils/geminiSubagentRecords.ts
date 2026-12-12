// Test-only native fixtures exercise the same SQLite and protobuf boundaries as agy.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, writeFileSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { GeminiSubagentStatus } from "../acp/GeminiSubagentRecords.ts";

const varint = (input: number) => {
  let value = input;
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value % 128) + 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
};

function bytes(field: number, value: Buffer | string): Buffer {
  const buffer = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(buffer.byteLength), buffer]);
}

interface FixtureChild {
  readonly childId: string;
  readonly spawnCallId: string;
  readonly role: string;
  readonly status: GeminiSubagentStatus;
}

const statusColumns = (status: GeminiSubagentStatus) =>
  [
    status === "active"
      ? "CASCADE_RUN_STATUS_RUNNING"
      : status === "unknown"
        ? "CASCADE_RUN_STATUS_BUSY"
        : "CASCADE_RUN_STATUS_IDLE",
    status === "waiting" ? 1 : 0,
    status === "stopped" ? 1 : 0,
  ] as const;

export function updateGeminiSubagentFixtureStatus(input: {
  readonly geminiDir: string;
  readonly childId: string;
  readonly status: GeminiSubagentStatus;
}): void {
  const db = new DatabaseSync(
    join(input.geminiDir, "antigravity-cli", "conversation_summaries.db"),
  );
  try {
    db.prepare(
      "UPDATE conversation_summaries SET status=?, not_fully_idle=?, killed=? WHERE conversation_id=?",
    ).run(...statusColumns(input.status), input.childId);
  } finally {
    db.close();
  }
}

export function writeGeminiSubagentFixture(input: {
  readonly geminiDir: string;
  readonly sessionId: string;
  readonly children: readonly FixtureChild[];
}): void {
  const root = join(input.geminiDir, "antigravity-cli");
  const conversations = join(root, "conversations");
  const registry = join(root, "brain", input.sessionId, ".system_generated", "subagents");
  for (const dir of [registry, conversations]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const steps = new DatabaseSync(join(conversations, input.sessionId + ".db"));
  const summary = new DatabaseSync(join(root, "conversation_summaries.db"));
  try {
    steps.exec(`
      CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, step_format INTEGER)`);
    steps
      .prepare("INSERT INTO trajectory_meta VALUES ('native-trajectory-id',?)")
      .run(input.sessionId);
    summary.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, nesting_depth INTEGER, status TEXT, not_fully_idle INTEGER, killed INTEGER)`);
    const insertSummary = summary.prepare(
      "INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?)",
    );
    insertSummary.run(input.sessionId, "", 0, "CASCADE_RUN_STATUS_RUNNING", 0, 0);
    const grouped = Map.groupBy(input.children, (child) => child.spawnCallId);
    let index = 0;
    for (const [callId, group] of grouped) {
      const metadata = bytes(4, Buffer.concat([bytes(1, callId), bytes(2, "invoke_subagent")]));
      const output = Buffer.concat(group.map(({ childId }) => bytes(2, bytes(1, childId))));
      const any = Buffer.concat([
        bytes(1, "type.googleapis.com/exa.cortex.core.tools.InvokeSubagent"),
        bytes(2, output),
      ]);
      const step = Buffer.concat([bytes(5, metadata), bytes(140, bytes(2, bytes(6, any)))]);
      steps.prepare("INSERT INTO steps VALUES (?,132,3,?,?,0)").run(index++, metadata, step);
      for (const child of group) {
        insertSummary.run(child.childId, input.sessionId, 1, ...statusColumns(child.status));
        writeFileSync(
          join(registry, child.childId + ".json"),
          JSON.stringify({
            conversationId: child.childId,
            subagentDescriptor: { role: child.role, typeName: "test-agent" },
            state: "SUBAGENT_STATE_ALIVE",
            spawnStepIndex: grouped.size - 1,
          }),
          { mode: 0o600 },
        );
      }
    }
  } finally {
    summary.close();
    steps.close();
  }
}
