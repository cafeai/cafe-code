// Test-owned native files exercise the provider's SQLite, registry and OS link semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RuntimeSubagentPresentation } from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  updateGeminiSubagentFixtureStatus,
  writeGeminiSubagentFixture,
} from "../testUtils/geminiSubagentRecords.ts";
import { readGeminiSubagentRecords } from "./GeminiSubagentRecords.ts";

const isRuntimeSubagent = Schema.is(RuntimeSubagentPresentation);
const parent = "11111111-1111-4111-8111-111111111111";
const first = "22222222-2222-4222-8222-222222222222";
const second = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const geminiDir = fs.mkdtempSync(join(tmpdir(), "cafe-agy-children-"));
  roots.push(geminiDir);
  writeGeminiSubagentFixture({
    geminiDir,
    sessionId: parent,
    children: [
      { childId: first, spawnCallId: "batch", role: "Review", status: "active" },
      { childId: second, spawnCallId: "batch", role: "Review", status: "waiting" },
      { childId: other, spawnCallId: "separate", role: "Review", status: "idle" },
    ],
  });
  const dir = join(geminiDir, "antigravity-cli");
  return {
    geminiDir,
    summary: join(dir, "conversation_summaries.db"),
    trajectory: join(dir, "conversations", parent + ".db"),
    registry: join(dir, "brain", parent, ".system_generated", "subagents"),
    read: (pendingSpawnCallIds: string[], knownChildIds: string[] = []) =>
      readGeminiSubagentRecords({
        geminiDir,
        sessionId: parent,
        pendingSpawnCallIds,
        knownChildIds,
      }),
  };
}

function change(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe("Gemini native subagent records", () => {
  it("binds a complete typed batch to its exact native call, including far behind a long root trajectory", async () => {
    const f = fixture();
    change(
      f.trajectory,
      "INSERT INTO steps (idx,step_type,status,step_format) VALUES (9000,15,3,0)",
    );
    const batch = await f.read(["batch", "unrelated"]);
    expect(batch).toEqual([
      {
        childId: first,
        spawnCallId: "batch",
        role: "Review",
        typeName: "test-agent",
        status: "active",
      },
      {
        childId: second,
        spawnCallId: "batch",
        role: "Review",
        typeName: "test-agent",
        status: "waiting",
      },
    ]);
    expect(await f.read(["separate"])).toMatchObject([
      { childId: other, spawnCallId: "separate", status: "idle" },
    ]);
    expect(await f.read(["Review"])).toEqual([]);
  });

  it("requires the matching parent, every registry, and the complete result before admitting a batch", async () => {
    const f = fixture();
    const path = join(f.registry, second + ".json");
    const original = fs.readFileSync(path);
    fs.writeFileSync(path, "{");
    expect(await f.read(["batch", "separate"])).toMatchObject([{ childId: other }]);
    fs.writeFileSync(path, original);
    change(
      f.summary,
      `UPDATE conversation_summaries SET parent_conversation_id='another' WHERE conversation_id='${second}'`,
    );
    expect(await f.read(["batch"], [second])).toEqual([]);
    change(
      f.summary,
      `UPDATE conversation_summaries SET parent_conversation_id='${parent}' WHERE conversation_id='${second}'`,
    );
    expect(await f.read(["batch"])).toHaveLength(2);
    change(f.trajectory, "UPDATE trajectory_meta SET cascade_id='another'");
    expect(await f.read(["batch"])).toEqual([]);
  });

  it("reads current statuses from a committed live WAL and can observe a previously idle child working again", async () => {
    const f = fixture();
    const writer = new DatabaseSync(f.summary);
    try {
      writer.exec("PRAGMA journal_mode=WAL");
      for (const status of ["idle", "active", "waiting", "unknown", "stopped"] as const) {
        updateGeminiSubagentFixtureStatus({ geminiDir: f.geminiDir, childId: first, status });
        const records = await f.read([], [first]);
        expect(records).toEqual([
          { childId: first, role: "Review", typeName: "test-agent", status },
        ]);
      }
    } finally {
      writer.close();
    }
  });

  it("bounds displayed native strings in UTF-16 and discards controls without leaking private fields", async () => {
    const f = fixture();
    const file = join(f.registry, first + ".json");
    const descriptor = (role: string, typeName: string) =>
      fs.writeFileSync(
        file,
        JSON.stringify({
          conversationId: first,
          spawnStepIndex: 1,
          state: "SUBAGENT_STATE_ALIVE",
          subagentDescriptor: { role, typeName, prompt: "private field" },
        }),
      );
    descriptor("A" + "𠮷".repeat(60), "T" + "𠮷".repeat(50));
    const [record] = await f.read([], [first]);
    expect(record?.role).toHaveLength(95);
    expect(record?.typeName).toHaveLength(79);
    expect(
      isRuntimeSubagent({
        threadId: first,
        label: record?.role,
        role: record?.typeName,
        status: record?.status,
        source: "gemini-subagent-record",
      }),
    ).toBe(true);
    expect(JSON.stringify(record)).not.toContain("private field");
    descriptor("misleading\u202ename", "valid type");
    expect(await f.read([], [first])).toMatchObject([
      { role: "valid type", typeName: "valid type" },
    ]);
    descriptor("bad\ud800", "bad\u0000");
    expect(await f.read([], [first])).toEqual([]);
  });

  it("rejects ambiguous repeated call IDs, malformed/oversized step bodies and non-tool steps", async () => {
    const f = fixture();
    change(
      f.trajectory,
      "INSERT INTO steps SELECT 3, step_type,status,metadata,step_payload,step_format FROM steps WHERE idx=0",
    );
    expect(await f.read(["batch"])).toEqual([]);
    change(
      f.trajectory,
      "DELETE FROM steps WHERE idx=3; UPDATE steps SET step_payload=zeroblob(1048577) WHERE idx=0",
    );
    expect(await f.read(["batch"])).toEqual([]);
    change(f.trajectory, "UPDATE steps SET step_payload=X'0b' WHERE idx=0");
    expect(await f.read(["batch"])).toEqual([]);
    change(f.trajectory, "UPDATE steps SET step_type=15 WHERE idx=1");
    expect(await f.read(["separate"])).toEqual([]);
    expect(await f.read([], [other])).toHaveLength(1);
  });

  it("refuses multi-link databases and a half-present WAL without creating the other sidecar", async () => {
    const f = fixture();
    const alias = f.trajectory + ".other-link";
    fs.linkSync(f.trajectory, alias);
    expect(await f.read(["batch"])).toEqual([]);
    fs.rmSync(alias);
    fs.writeFileSync(f.trajectory + "-wal", "partial");
    expect(await f.read(["batch"])).toEqual([]);
    expect(() => fs.readFileSync(f.trajectory + "-shm")).toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "refuses a linked registry path and linked SQLite sidecar",
    async () => {
      const f = fixture();
      fs.renameSync(f.registry, f.registry + ".actual");
      fs.symlinkSync(f.registry + ".actual", f.registry, "dir");
      expect(await f.read(["batch"], [first])).toEqual([]);
      fs.rmSync(f.registry);
      fs.renameSync(f.registry + ".actual", f.registry);
      fs.symlinkSync(f.summary, f.trajectory + "-shm");
      expect(await f.read(["batch"])).toEqual([]);
    },
  );
});
