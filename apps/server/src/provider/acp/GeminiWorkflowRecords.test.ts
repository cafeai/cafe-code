// Test-owned native files exercise the provider's SQLite, protobuf and OS link semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  RuntimeWorkflowPresentation,
  SubagentRuntimeId,
  ProviderInstanceId,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  upsertGeminiWorkflowFixtureStep,
  upsertGeminiWorkflowFixtureSummary,
  writeGeminiWorkflowFixture,
  type FixtureWorkflowBlock,
} from "../testUtils/geminiWorkflowRecords.ts";
import { readGeminiWorkflowRecords } from "./GeminiWorkflowRecords.ts";

const isRuntimeWorkflow = Schema.is(RuntimeWorkflowPresentation);
const sessionId = "11111111-1111-4111-8111-111111111111";
const childA = "22222222-2222-4222-8222-222222222222";
const childB = "33333333-3333-4333-8333-333333333333";
const childC = "44444444-4444-4444-8444-444444444444";
const childD = "55555555-5555-4555-8555-555555555555";
const childE = "66666666-6666-4666-8666-666666666666";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempGeminiDir(): string {
  const geminiDir = fs.mkdtempSync(join(tmpdir(), "cafe-agy-workflow-"));
  roots.push(geminiDir);
  return geminiDir;
}

function change(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe("Gemini native workflow records", () => {
  it("parses multi-phase workflows, skips oversized body markdown and collapsible blocks, and omits child UUIDs", async () => {
    const geminiDir = tempGeminiDir();
    writeGeminiWorkflowFixture({
      geminiDir,
      sessionId,
      steps: [
        {
          stepIndex: 12,
          callId: "call_wf_1",
          stepStatus: 2,
          headerTitle: "Audit all sections workflow",
          badgeText: "Running",
          blocks: [
            { kind: "markdown", text: "Preamble note\nIgnored before first heading" },
            { kind: "markdown", text: "### Phase 1: Discovery\r\n" + "x".repeat(10_000) },
            { kind: "markdown", text: "Long non-heading prose\n" + "y".repeat(12_000) },
            { kind: "collapsible" },
            { kind: "agent", childId: childA, label: "auditor-1", subtitle: "Running · self" },
            { kind: "agent", childId: childB, label: "auditor-2", subtitle: "Waiting · flash" },
            { kind: "markdown", text: "### Phase 2: Verification" },
            { kind: "agent", childId: childC, label: "verifier", subtitle: "self" },
            {
              kind: "agent",
              childId: childD,
              label: "failed-agent",
              subtitle: "Failed · research",
            },
            { kind: "agent", childId: childE, label: "killed-agent", subtitle: "Running · self" },
            { kind: "agent", label: "done-no-summary", subtitle: "Done · pro" },
          ],
        },
      ],
      summaries: [
        { childId: childA, status: "CASCADE_RUN_STATUS_RUNNING", agentName: "self" },
        {
          childId: childB,
          status: "CASCADE_RUN_STATUS_IDLE",
          notFullyIdle: 1,
          agentName: "ignored-subtitle-wins",
        },
        { childId: childC, status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0, agentName: "flash" },
        {
          childId: childD,
          status: "CASCADE_RUN_STATUS_IDLE",
          notFullyIdle: 0,
          agentName: "research",
        },
        {
          childId: childE,
          status: "CASCADE_RUN_STATUS_IDLE",
          notFullyIdle: 0,
          killed: 1,
          agentName: "self",
        },
      ],
    });

    // Does not require brain/<sessionId>/.system_generated/subagents
    expect(fs.existsSync(join(geminiDir, "antigravity-cli", "brain"))).toBe(false);

    const records = await readGeminiWorkflowRecords({
      geminiDir,
      sessionId,
      pendingCallIds: ["call_wf_1", "unrelated"],
      knownWorkflows: [],
    });

    expect(records).toEqual([
      {
        callId: "call_wf_1",
        stepIndex: 12,
        name: "Audit all sections",
        status: "running",
        phases: [
          { index: 1, title: "Phase 1: Discovery" },
          { index: 2, title: "Phase 2: Verification" },
        ],
        agents: [
          { index: 1, phaseIndex: 1, label: "auditor-1", model: "self", status: "running" },
          { index: 2, phaseIndex: 1, label: "auditor-2", model: "flash", status: "pending" },
          { index: 3, phaseIndex: 2, label: "verifier", model: "self", status: "completed" },
          { index: 4, phaseIndex: 2, label: "failed-agent", model: "research", status: "failed" },
          { index: 5, phaseIndex: 2, label: "killed-agent", model: "self" },
          { index: 6, phaseIndex: 2, label: "done-no-summary", model: "pro", status: "completed" },
        ],
        truncated: false,
      },
    ]);
    expect(JSON.stringify(records)).not.toContain(childA);
    expect(JSON.stringify(records)).not.toContain(childB);
    expect(
      isRuntimeWorkflow({
        runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001"),
        providerInstanceId: ProviderInstanceId.make("gemini"),
        source: "gemini-workflow-record",
        name: records[0]?.name,
        phases: records[0]?.phases,
        agents: records[0]?.agents,
        truncated: records[0]?.truncated,
      }),
    ).toBe(true);
  });

  it("maps terminal step statuses, summary-derived fallback models, and 128-row truncation", async () => {
    const geminiDir = tempGeminiDir();
    const blocks: FixtureWorkflowBlock[] = [{ kind: "markdown", text: "### Massive phase" }];
    for (let i = 0; i < 130; i++) {
      blocks.push({ kind: "agent", label: `worker-${i}`, subtitle: "Completed" });
    }
    writeGeminiWorkflowFixture({
      geminiDir,
      sessionId,
      steps: [
        {
          stepIndex: 1,
          callId: "call_trunc",
          stepStatus: 3,
          badgeText: "Completed",
          detailsDescription: "Bounded workflow",
          blocks,
        },
        {
          stepIndex: 2,
          callId: "call_err",
          stepStatus: 3,
          badgeText: "Error",
          description: "Errored workflow",
        },
        {
          stepIndex: 3,
          callId: "call_stop",
          stepStatus: 5,
          description: "Cancelled workflow",
        },
      ],
    });

    const records = await readGeminiWorkflowRecords({
      geminiDir,
      sessionId,
      pendingCallIds: ["call_trunc", "call_err", "call_stop"],
      knownWorkflows: [],
    });
    const byId = new Map(records.map((r) => [r.callId, r]));
    expect(byId.get("call_trunc")?.status).toBe("completed");
    expect(byId.get("call_trunc")?.name).toBe("Bounded workflow");
    expect(byId.get("call_trunc")?.phases).toHaveLength(1);
    expect(byId.get("call_trunc")?.agents).toHaveLength(127);
    expect(byId.get("call_trunc")?.truncated).toBe(true);
    expect(byId.get("call_err")?.status).toBe("failed");
    expect(byId.get("call_stop")?.status).toBe("stopped");

    upsertGeminiWorkflowFixtureStep({
      geminiDir,
      sessionId,
      step: {
        stepIndex: 4,
        callId: "call_summary_model",
        stepStatus: 2,
        blocks: [{ kind: "agent", childId: childA, label: "named-from-summary" }],
      },
    });
    upsertGeminiWorkflowFixtureSummary({
      geminiDir,
      summary: {
        childId: childA,
        status: "CASCADE_RUN_STATUS_RUNNING",
        agentName: "gemini-4-neon",
      },
    });
    const [knownRecord] = await readGeminiWorkflowRecords({
      geminiDir,
      sessionId,
      pendingCallIds: ["call_summary_model"],
      knownWorkflows: [],
    });
    expect(knownRecord?.agents[0]).toEqual({
      index: 1,
      label: "named-from-summary",
      model: "gemini-4-neon",
      status: "running",
    });
  });

  it("strips unsafe URLs, paths, secrets, and bidi controls from displayed workflow labels", async () => {
    const geminiDir = tempGeminiDir();
    writeGeminiWorkflowFixture({
      geminiDir,
      sessionId,
      steps: [
        {
          stepIndex: 0,
          callId: "call_sanitize",
          stepStatus: 2,
          description: "https://private.example.com/secret",
          detailsField: 7,
          detailsDescription: "Safe workflow fallback",
          blocks: [
            { kind: "markdown", text: "### /Users/alice/private/path" },
            { kind: "agent", label: "Bearer sk-abcdefgh123456", subtitle: "Running · token=abc" },
            { kind: "agent", label: "Safe\u202Ebidi", subtitle: "Done · valid-model" },
          ],
        },
      ],
    });
    const [record] = await readGeminiWorkflowRecords({
      geminiDir,
      sessionId,
      pendingCallIds: ["call_sanitize"],
      knownWorkflows: [],
    });
    expect(record).toEqual({
      callId: "call_sanitize",
      stepIndex: 0,
      name: "Safe workflow fallback",
      status: "running",
      phases: [{ index: 1 }],
      agents: [
        { index: 1, phaseIndex: 1, status: "running" },
        { index: 2, phaseIndex: 1, model: "valid-model", status: "completed" },
      ],
      truncated: false,
    });
  });

  it("fails closed on wrong cascade_id, mismatched step_payload.5, duplicate callId, non-workflow tools, and symlinks", async () => {
    const geminiDir = tempGeminiDir();
    writeGeminiWorkflowFixture({
      geminiDir,
      sessionId,
      steps: [
        { stepIndex: 0, callId: "call_ok", stepStatus: 2, description: "Valid" },
        {
          stepIndex: 1,
          callId: "call_bad_meta",
          stepStatus: 2,
          description: "Spoofed",
          overrideStepPayloadFive: Buffer.from("wrong"),
        },
        {
          stepIndex: 2,
          callId: "call_other_tool",
          toolName: "invoke_subagent",
          stepStatus: 2,
          description: "Wrong tool",
        },
      ],
    });
    expect(
      (
        await readGeminiWorkflowRecords({
          geminiDir,
          sessionId,
          pendingCallIds: ["call_ok", "call_bad_meta", "call_other_tool"],
          knownWorkflows: [],
        })
      ).map((r) => r.callId),
    ).toEqual(["call_ok"]);

    // Duplicate callId fails closed for that callId
    const dbPath = join(geminiDir, "antigravity-cli", "conversations", `${sessionId}.db`);
    change(
      dbPath,
      "INSERT INTO steps SELECT 5, step_type, status, metadata, step_payload, step_format FROM steps WHERE idx = 0",
    );
    expect(
      await readGeminiWorkflowRecords({
        geminiDir,
        sessionId,
        pendingCallIds: ["call_ok"],
        knownWorkflows: [],
      }),
    ).toEqual([]);

    // Known lookup by stepIndex
    change(dbPath, "DELETE FROM steps WHERE idx = 5");
    expect(
      await readGeminiWorkflowRecords({
        geminiDir,
        sessionId,
        pendingCallIds: [],
        knownWorkflows: [{ callId: "call_ok", stepIndex: 0 }],
      }),
    ).toHaveLength(1);

    // Wrong cascade_id rejects all workflows
    change(dbPath, "UPDATE trajectory_meta SET cascade_id = 'other'");
    expect(
      await readGeminiWorkflowRecords({
        geminiDir,
        sessionId,
        pendingCallIds: ["call_ok"],
        knownWorkflows: [],
      }),
    ).toEqual([]);
    change(dbPath, `UPDATE trajectory_meta SET cascade_id = '${sessionId}'`);

    if (process.platform !== "win32") {
      const summaryDb = join(geminiDir, "antigravity-cli", "conversation_summaries.db");
      fs.symlinkSync(summaryDb, dbPath + "-shm");
      expect(
        await readGeminiWorkflowRecords({
          geminiDir,
          sessionId,
          pendingCallIds: ["call_ok"],
          knownWorkflows: [],
        }),
      ).toEqual([]);
    }
  });
});
