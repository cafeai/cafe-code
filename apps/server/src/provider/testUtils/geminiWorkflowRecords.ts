// Test-only native fixtures exercise the same SQLite and protobuf boundaries as agy.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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

export function encodePbBytes(field: number, value: Buffer | Uint8Array | string): Buffer {
  const buffer = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(buffer.byteLength), buffer]);
}

export interface FixtureWorkflowBlock {
  readonly kind: "markdown" | "agent" | "collapsible";
  readonly text?: string;
  readonly childId?: string;
  readonly label?: string;
  readonly subtitle?: string;
  readonly payload?: Buffer;
}

export interface FixtureWorkflowStep {
  readonly stepIndex: number;
  readonly callId: string;
  readonly toolName?: string;
  readonly stepType?: number;
  readonly stepFormat?: number;
  readonly stepStatus: number;
  readonly description?: string;
  readonly detailsField?: 4 | 7;
  readonly detailsDescription?: string;
  readonly headerTitle?: string;
  readonly badgeText?: string;
  readonly includeRenderCard?: boolean;
  readonly blocks?: readonly FixtureWorkflowBlock[];
  readonly overrideStepPayloadFive?: Buffer;
}

export interface FixtureWorkflowChildSummary {
  readonly childId: string;
  readonly status:
    | "CASCADE_RUN_STATUS_RUNNING"
    | "CASCADE_RUN_STATUS_IDLE"
    | "CASCADE_RUN_STATUS_BUSY";
  readonly notFullyIdle?: 0 | 1;
  readonly killed?: 0 | 1;
  readonly agentName?: string | null;
}

export function encodeWorkflowMetadata(callId: string, toolName = "run_workflow"): Buffer {
  return encodePbBytes(4, Buffer.concat([encodePbBytes(1, callId), encodePbBytes(2, toolName)]));
}

export function encodeWorkflowStepPayload(metadata: Buffer, step: FixtureWorkflowStep): Buffer {
  const f140Parts: Buffer[] = [];
  if (step.description !== undefined) {
    f140Parts.push(
      encodePbBytes(
        1,
        Buffer.concat([encodePbBytes(1, "Description"), encodePbBytes(2, step.description)]),
      ),
    );
  }
  if (step.includeRenderCard !== false) {
    const cardParts: Buffer[] = [];
    if (step.badgeText !== undefined) cardParts.push(encodePbBytes(5, step.badgeText));
    cardParts.push(encodePbBytes(8, encodePbBytes(1, "1/2")));
    if (step.headerTitle !== undefined) {
      cardParts.push(encodePbBytes(9, encodePbBytes(1, step.headerTitle)));
    }
    for (const block of step.blocks ?? []) {
      if (block.kind === "markdown") {
        cardParts.push(encodePbBytes(10, encodePbBytes(1, block.text ?? "")));
      } else if (block.kind === "collapsible") {
        cardParts.push(
          encodePbBytes(10, encodePbBytes(5, block.payload ?? encodePbBytes(1, "Details"))),
        );
      } else {
        const agentParts: Buffer[] = [];
        if (block.childId !== undefined) agentParts.push(encodePbBytes(1, block.childId));
        if (block.label !== undefined) agentParts.push(encodePbBytes(2, block.label));
        if (block.subtitle !== undefined) agentParts.push(encodePbBytes(3, block.subtitle));
        cardParts.push(encodePbBytes(10, encodePbBytes(4, Buffer.concat(agentParts))));
      }
    }
    f140Parts.push(encodePbBytes(2, encodePbBytes(3, Buffer.concat(cardParts))));
  }

  const parts: Buffer[] = [
    encodePbBytes(5, step.overrideStepPayloadFive ?? metadata),
    encodePbBytes(140, Buffer.concat(f140Parts)),
  ];
  if (step.detailsDescription !== undefined) {
    const detailsParts: Buffer[] = [
      encodePbBytes(1, `fixture-session/task-${step.stepIndex}`),
      encodePbBytes(step.detailsField ?? 4, step.detailsDescription),
    ];
    parts.push(encodePbBytes(148, Buffer.concat(detailsParts)));
  }
  return Buffer.concat(parts);
}

export function writeGeminiWorkflowFixture(input: {
  readonly geminiDir: string;
  readonly sessionId: string;
  readonly cascadeId?: string;
  readonly steps: readonly FixtureWorkflowStep[];
  readonly summaries?: readonly FixtureWorkflowChildSummary[];
}): void {
  const root = join(input.geminiDir, "antigravity-cli");
  const conversations = join(root, "conversations");
  mkdirSync(conversations, { recursive: true, mode: 0o700 });

  const trajectory = new DatabaseSync(join(conversations, `${input.sessionId}.db`));
  const summary = new DatabaseSync(join(root, "conversation_summaries.db"));
  try {
    trajectory.exec(`
      CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, step_format INTEGER)`);
    trajectory
      .prepare("INSERT INTO trajectory_meta VALUES ('native-trajectory-id', ?)")
      .run(input.cascadeId ?? input.sessionId);

    const insertStep = trajectory.prepare("INSERT INTO steps VALUES (?,?,?,?,?,?)");
    for (const step of input.steps) {
      const metadata = encodeWorkflowMetadata(step.callId, step.toolName ?? "run_workflow");
      const payload = encodeWorkflowStepPayload(metadata, step);
      insertStep.run(
        step.stepIndex,
        step.stepType ?? 132,
        step.stepStatus,
        metadata,
        payload,
        step.stepFormat ?? 0,
      );
    }

    summary.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, nesting_depth INTEGER, status TEXT, not_fully_idle INTEGER, killed INTEGER, agent_name TEXT)`);
    const insertSummary = summary.prepare(
      "INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)",
    );
    insertSummary.run(input.sessionId, "", 0, "CASCADE_RUN_STATUS_RUNNING", 0, 0, "main");
    for (const child of input.summaries ?? []) {
      insertSummary.run(
        child.childId,
        "",
        0,
        child.status,
        child.notFullyIdle ?? 0,
        child.killed ?? 0,
        child.agentName ?? null,
      );
    }
  } finally {
    summary.close();
    trajectory.close();
  }
}

export function upsertGeminiWorkflowFixtureStep(input: {
  readonly geminiDir: string;
  readonly sessionId: string;
  readonly step: FixtureWorkflowStep;
}): void {
  const trajectory = new DatabaseSync(
    join(input.geminiDir, "antigravity-cli", "conversations", `${input.sessionId}.db`),
  );
  try {
    const metadata = encodeWorkflowMetadata(
      input.step.callId,
      input.step.toolName ?? "run_workflow",
    );
    const payload = encodeWorkflowStepPayload(metadata, input.step);
    trajectory
      .prepare(
        `INSERT INTO steps (idx, step_type, status, metadata, step_payload, step_format)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(idx) DO UPDATE SET
           step_type = excluded.step_type,
           status = excluded.status,
           metadata = excluded.metadata,
           step_payload = excluded.step_payload,
           step_format = excluded.step_format`,
      )
      .run(
        input.step.stepIndex,
        input.step.stepType ?? 132,
        input.step.stepStatus,
        metadata,
        payload,
        input.step.stepFormat ?? 0,
      );
  } finally {
    trajectory.close();
  }
}

export function upsertGeminiWorkflowFixtureSummary(input: {
  readonly geminiDir: string;
  readonly summary: FixtureWorkflowChildSummary;
}): void {
  const db = new DatabaseSync(
    join(input.geminiDir, "antigravity-cli", "conversation_summaries.db"),
  );
  try {
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, killed, agent_name)
       VALUES (?, '', 0, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         status = excluded.status,
         not_fully_idle = excluded.not_fully_idle,
         killed = excluded.killed,
         agent_name = excluded.agent_name`,
    ).run(
      input.summary.childId,
      input.summary.status,
      input.summary.notFullyIdle ?? 0,
      input.summary.killed ?? 0,
      input.summary.agentName ?? null,
    );
  } finally {
    db.close();
  }
}
