// The fixture is an actual temporary profile with a native SQLite file.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// Desktop worker uses the host's actual bundle path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { it, expect, vi } from "vitest";
import { storageInventory, useStorageReview } from "./inventory.ts";

it("runs the private worker and binds an approved batch to one review and native document", async (t) => {
  const baseDir = realpathSync.native(mkdtempSync(join(tmpdir(), "storage-review-")));
  t.onTestFinished(() => rmSync(baseDir, { recursive: true, force: true }));
  const environment = { baseDir, dirname: baseDir, dataProfile: "debug" as const };
  const state = join(baseDir, "userdata");
  mkdirSync(join(state, "attachments"), { recursive: true });
  writeFileSync(join(state, "attachments", "file"), "123");
  // Load the real worker entry using the repository's pinned Node type stripping.
  const entry = fileURLToPath(new URL("./worker.ts", import.meta.url));
  writeFileSync(join(baseDir, "storage-worker.cjs"), "require(" + JSON.stringify(entry) + ")");
  const path = join(state, "state.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE storage_event_compaction(singleton INTEGER PRIMARY KEY,through_sequence INTEGER);
 CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,event_id TEXT,command_id TEXT,correlation_id TEXT,occurred_at TEXT);
 CREATE INDEX idx_orch_events_command_id ON orchestration_events(command_id);
 CREATE INDEX idx_orch_events_correlation_id ON orchestration_events(correlation_id);`);
  } finally {
    db.close();
  }
  const frame = { url: "app://test/", detached: false, frameToken: "original" };
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false } };
  const overview = await storageInventory(environment, event, "files");
  expect(overview?.partial).toBe(false);
  expect(overview?.attachmentBytes).toBe(3);
  expect(overview?.maintenance.map((p) => p.kind)).toEqual(["index"]);
  expect((await storageInventory(environment, event, "quick"))?.reviewId).toBe("");
  const action = { kind: "index" as const, id: "", reviewId: overview!.reviewId };
  const actions = {
    signal: new AbortController().signal,
    isCurrent: () => true,
    reveal: vi.fn(),
    maintain: vi.fn(async () => false),
    confirm: vi.fn(async () => false),
    trash: vi.fn(async () => {}),
  };
  const apply = () => useStorageReview(environment, event, action, actions);
  frame.frameToken = "different";
  expect((await apply()).status).toBe("stale");
  expect(actions.maintain).not.toHaveBeenCalled();
  frame.frameToken = "original";
  expect((await apply()).status).toBe("cancelled");
  expect((await apply()).status).toBe("stale");
  expect(actions.maintain).toHaveBeenCalledTimes(1);
  expect(actions.trash).not.toHaveBeenCalled();
  expect((await storageInventory(environment, event, "files"))?.maintenance).toEqual(
    overview?.maintenance,
  );
});
