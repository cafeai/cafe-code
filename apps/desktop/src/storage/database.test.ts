import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { applyDatabasePlan, databasePlans } from "./database.ts";

// Exercise the real native SQLite parser, authorizer, transaction rollback
// and affinity rules on a test-owned database. No application profile.
const now = Date.UTC(2026, 9, 1);
function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.onTestFinished(() => db.close());
  db.exec(`CREATE TABLE projection_thread_sessions(active_turn_id TEXT,status TEXT);
 CREATE TABLE projection_state(projector TEXT PRIMARY KEY,last_applied_sequence INTEGER);
 INSERT INTO projection_state VALUES('provider-daemon-runtime-ingestion:0123456789abcdef',5);
 CREATE TABLE storage_event_compaction(singleton INTEGER PRIMARY KEY,through_sequence INTEGER);
 CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,event_id TEXT,command_id TEXT,correlation_id TEXT,occurred_at TEXT DEFAULT '2026-01-01T00:00:00Z');
 CREATE INDEX IF NOT EXISTS idx_orch_events_command_id ON orchestration_events(command_id);
 CREATE INDEX IF NOT EXISTS idx_orch_events_correlation_id ON orchestration_events(correlation_id);
 INSERT INTO orchestration_events(sequence,event_id,command_id,correlation_id) VALUES
 (1,'event','A漢','A漢'),(2,'other','b','c'),(3,'missing','b',NULL),(4,'empty','x','');
 INSERT INTO orchestration_events VALUES (5,'recent','X','X','2026-10-01T00:00:00Z');
 CREATE TABLE storage_journal_retirements(owner_key TEXT PRIMARY KEY,last_cursor INTEGER,retired_at TEXT);
 CREATE TABLE provider_daemon_events(cursor INTEGER PRIMARY KEY,owner_key TEXT DEFAULT 'provider-daemon:0123456789abcdef',event_json TEXT,emitted_at TEXT DEFAULT '2026-01-01');
 CREATE INDEX idx_sample_event ON provider_daemon_events(owner_key,json_extract(event_json,'$.eventId')) WHERE json_valid(event_json);
 CREATE TABLE provider_daemon_event_threads(cursor INTEGER PRIMARY KEY,thread_id TEXT);
 CREATE TRIGGER trg_provider_daemon_events_identity_cleanup AFTER DELETE ON provider_daemon_events
 BEGIN DELETE FROM provider_daemon_event_threads WHERE cursor=OLD.cursor; END;
 INSERT INTO provider_daemon_events(cursor,event_json) VALUES
 (1,'{"type":"content.delta","provider":"codex","threadId":"t"}'),
 (2,'{"type":"item.completed","provider":"codex","threadId":"t"}'),
 (3,'{"type":"content.delta","provider":"axiom","threadId":"t"}'),
 (4,'{"type":"request.opened","provider":"codex","threadId":"t"}'),
 (5,'{"type":"content.delta","provider":"codex","threadId":"t"}');
 INSERT INTO provider_daemon_event_threads SELECT cursor,'t' FROM provider_daemon_events;
 INSERT INTO storage_journal_retirements VALUES ('provider-daemon:0123456789abcdef',5,'2026-01-05');`);
  return db;
}
it("compacts only identical historical text IDs and preserves logical replay", (t) => {
  const db = fixture(t);
  const read = () =>
    db
      .prepare(
        "SELECT sequence,event_id,command_id,CASE WHEN correlation_id=X'' THEN command_id ELSE correlation_id END AS correlation FROM orchestration_events ORDER BY sequence",
      )
      .all();
  const before = read();
  const plan = databasePlans(db, now).find((p) => p.kind === "compact")!;
  expect(
    db
      .prepare("SELECT typeof(correlation_id) AS type FROM orchestration_events WHERE sequence=1")
      .get()?.type,
  ).toBe("text");
  expect(applyDatabasePlan(db, plan, () => true)).toEqual({ status: "done", count: 1, bytes: 4 });
  expect(read()).toEqual(before);
  expect(databasePlans(db, now).some((p) => p.kind === "compact")).toBe(false);
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("stale");
});
it("rolls back revoked actions and protects modified data and running turns", (t) => {
  const db = fixture(t);
  const plan = databasePlans(db, now).find((p) => p.kind === "compact")!;
  let current = true;
  expect(
    applyDatabasePlan(db, plan, () => {
      const ok = current;
      current = false;
      return ok;
    }).status,
  ).toBe("stale");
  expect(
    db.prepare("SELECT correlation_id FROM orchestration_events WHERE sequence=1").get()
      ?.correlation_id,
  ).toBe("A漢");
  db.exec("UPDATE orchestration_events SET command_id='new',correlation_id='new' WHERE sequence=1");
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("stale");
  db.exec("INSERT INTO projection_thread_sessions VALUES('id','running')");
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("busy");
});
it("revalidates both indexes, rejects changed schemas and drops only the reviewed index", (t) => {
  const db = fixture(t);
  const plan = databasePlans(db, now).find((p) => p.kind === "index")!;
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("done");
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='orchestration_events'",
      )
      .all(),
  ).toEqual([{ name: "idx_orch_events_command_id" }]);
  db.exec("CREATE UNIQUE INDEX idx_orch_events_correlation_id ON orchestration_events(event_id)");
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("stale");
});
it("requires a current retirement receipt and preserves completions, private data, requests and tail", (t) => {
  const db = fixture(t);
  const review = () => databasePlans(db, now).find((p) => p.kind === "journal");
  const plan = review()!;
  expect(plan.count).toBe(1);
  db.exec("UPDATE projection_state SET last_applied_sequence=4");
  expect(review()).toBeUndefined();
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("stale");
  db.exec("UPDATE projection_state SET last_applied_sequence=5");
  db.exec("UPDATE storage_journal_retirements SET retired_at=NULL");
  expect(review()).toBeUndefined();
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("stale");
  db.exec("UPDATE storage_journal_retirements SET retired_at='2026-01-05'");
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("done");
  expect(
    db
      .prepare("SELECT cursor FROM provider_daemon_events ORDER BY cursor")
      .all()
      .map((r) => r.cursor),
  ).toEqual([2, 3, 4, 5]);
  expect(
    db
      .prepare("SELECT cursor FROM provider_daemon_event_threads ORDER BY cursor")
      .all()
      .map((r) => r.cursor),
  ).toEqual([2, 3, 4, 5]);
  expect(review()).toBeUndefined();
});
it("blocks a trigger trying to broaden a confirmed operation", (t) => {
  const db = fixture(t);
  const plan = databasePlans(db, now).find((p) => p.kind === "journal")!;
  db.exec(
    "CREATE TRIGGER extra AFTER DELETE ON provider_daemon_events BEGIN DELETE FROM orchestration_events; END;",
  );
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("failed");
  expect(db.prepare("SELECT count(*) AS n FROM provider_daemon_events").get()?.n).toBe(5);
});

it("rejects a substituted sidecar cleanup trigger even under its original name", (t) => {
  const db = fixture(t);
  const plan = databasePlans(db, now).find((p) => p.kind === "journal")!;
  db.exec(
    "DROP TRIGGER trg_provider_daemon_events_identity_cleanup; CREATE TRIGGER trg_provider_daemon_events_identity_cleanup AFTER DELETE ON provider_daemon_events BEGIN DELETE FROM provider_daemon_event_threads; END;",
  );
  expect(applyDatabasePlan(db, plan, () => true).status).toBe("stale");
  expect(db.prepare("SELECT count(*) AS n FROM provider_daemon_event_threads").get()?.n).toBe(5);
});
