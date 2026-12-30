// Native filesystem identity is the substance of this test. The temporary
// directory provides real device, inode and birthtime values on each host.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
// Host-native path handling includes drive letters on Windows.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { workspaceOwners } from "./database.ts";

it("requires exact volume evidence before a workspace owner can authorize a move", (t) => {
  const base = mkdtempSync(join(tmpdir(), "cafe-volume-"));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "standalone-workspaces");
  mkdirSync(root);
  const stat = lstatSync(root, { bigint: true });
  const observed = {
    nativeDevice: stat.dev,
    inode: stat.ino,
    birthtimeNs: stat.birthtimeNs,
    directoryDevice: "darwin-volume:11111111-2222-4333-8444-555555555555",
  };

  // The OS helper has its own native tests. Simulate two verified volumes with
  // colliding inode numbers here, without launching any disk tools on the host.
  const db = new DatabaseSync(":memory:");
  t.onTestFinished(() => db.close());
  db.exec(`
    CREATE TABLE standalone_workspace_root_identity(singleton INTEGER,directory_device TEXT,directory_inode TEXT);
    CREATE TABLE standalone_thread_workspaces(workspace_id TEXT,directory_device TEXT,directory_inode TEXT,cleanup_name TEXT,thread_id TEXT);
    CREATE TABLE projection_threads(thread_id TEXT,title TEXT,deleted_at TEXT,archived_at TEXT,pending_approval_count INTEGER,pending_user_input_count INTEGER);
    CREATE TABLE hard_deleted_threads(thread_id TEXT);
    CREATE TABLE projection_thread_sessions(thread_id TEXT,status TEXT,active_turn_id TEXT);
    INSERT INTO projection_threads VALUES('t','Example',NULL,NULL,0,0);
  `);
  db.prepare("INSERT INTO standalone_workspace_root_identity VALUES(1,?,?)").run(
    observed.directoryDevice,
    String(stat.ino),
  );
  db.prepare("INSERT INTO standalone_thread_workspaces VALUES('w',?,'123',NULL,'t')").run(
    observed.directoryDevice,
  );
  expect(workspaceOwners(db, base, observed).get("w")?.status).toBe("current");
  expect(workspaceOwners(db, base, null, "w").size).toBe(0);
  expect(
    workspaceOwners(
      db,
      base,
      { ...observed, directoryDevice: "darwin-volume:99999999-2222-4333-8444-555555555555" },
      "w",
    ).size,
  ).toBe(0);
  expect(workspaceOwners(db, base, { ...observed, nativeDevice: stat.dev + 1n }, "w").size).toBe(0);
  expect(workspaceOwners(db, base, { ...observed, inode: stat.ino + 1n }, "w").size).toBe(0);

  // Linux and Windows persist the raw device number in both records.
  const raw = String(stat.dev);
  db.prepare("UPDATE standalone_workspace_root_identity SET directory_device=?").run(raw);
  expect(
    workspaceOwners(db, base, { ...observed, directoryDevice: raw }, "w").get("w")?.status,
  ).toBe("unknown");
  db.prepare("UPDATE standalone_thread_workspaces SET directory_device=?").run(raw);
  expect(
    workspaceOwners(db, base, { ...observed, directoryDevice: raw }, "w").get("w")?.status,
  ).toBe("current");
});
