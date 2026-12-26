import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@cafecode/contracts";
import { applyServerSettingsPatch } from "@cafecode/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ThreadDeletionPreview } from "@cafecode/contracts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as TestSqliteClient from "../persistence/TestSqliteClient.ts";
import { makeNativeHistory, type NativeHistory } from "./nativeHistory.ts";
import { makeNativeHistoryDeletion } from "./nativeHistoryDeletion.ts";
import { registerPrivateFixture } from "./astreaPrivacy.testSupport.ts";
import { astreaDraft } from "./astreaPrivacy.ts";

const encodePreview = Schema.encodeEffect(Schema.fromJsonString(ThreadDeletionPreview));
const threadId = ThreadId.make("cafe-chat");
const nativeId = "01922222-aaaa-4000-bbbb-123456781234";
const cwd = "/private/owned";
const now = "2026-12-14T00:00:00.000Z";
const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations();
  yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at) VALUES(${threadId},NULL,'Test',${now},${now})`;
  const received: string[] = [];
  const providers = new Map<string, NativeHistory>();
  let scope = "profile1";
  let enabled = DEFAULT_SERVER_SETTINGS.deleteProviderHistory;
  let owner = true;
  const open = (driver: string, created = true, id = threadId) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make(driver);
      const handler = yield* makeNativeHistory({
        driver,
        instanceId,
        scope: Effect.sync(() => scope),
        remote: driver === "grok",
        remove: (target) =>
          Effect.gen(function* () {
            received.push(driver + "/" + target.nativeId);
            if (driver === "grok") return yield* Effect.fail("private failure detail");
            return driver === "gemini" ? ("busy" as const) : ("removed" as const);
          }),
      });
      providers.set(driver, handler);
      yield* handler.record({ nativeId, threadId: id, cwd, created });
      return handler;
    });
  const create = () =>
    makeNativeHistoryDeletion({
      sql,
      enabled: Effect.sync(() => enabled),
      owner: Effect.suspend(() => (owner ? Effect.void : Effect.fail("expired"))),
      registry: {
        getInstance: (id) =>
          Effect.sync(() => ({
            driverKind: ProviderDriverKind.make(id),
            enabled: true,
            displayName: "Account " + id,
            nativeHistory: providers.get(id)!,
          })),
      },
    });
  const trash = (commandId: string) =>
    Effect.gen(function* () {
      yield* sql`UPDATE projection_threads SET deleted_at=${now} WHERE thread_id=${threadId}`;
      yield* sql`INSERT OR REPLACE INTO projection_thread_metadata(thread_id,deletion_id,updated_at) VALUES(${threadId},${commandId},${now})`;
    });
  const purge = sql`INSERT INTO hard_deleted_threads(thread_id,deleted_at)VALUES(${threadId},${now})`;
  return {
    sql,
    received,
    open,
    create,
    trash,
    purge,
    setScope: (s: string) => {
      scope = s;
    },
    setOwner: (v: boolean) => {
      owner = v;
    },
    setDefault: (v: boolean) => {
      enabled = v;
    },
  };
});

it.effect(
  "keeps every driver across switches, runs only the approved scope once and reports partial results",
  () =>
    Effect.gen(function* () {
      const { open, sql, purge, create, trash, received } = yield* fixture;
      const review = create();
      const drivers = ["codex", "claudeAgent", "gemini", "grok", "opencode", "axiom"];
      for (const driver of drivers) yield* open(driver);
      const command = CommandId.make("approve");
      const plan = yield* review.preview({ threadId, trashCommandId: command });
      assert.isTrue(plan.enabled);
      assert.lengthOf(plan.providers, 6);
      assert.equal(plan.providers.find((p) => p.remote)?.name, "Account grok");
      const response = yield* encodePreview(plan);
      assert.notInclude(response, nativeId);
      assert.notInclude(response, cwd);
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, plan.ticket)));
      yield* trash(command);
      assert.isTrue(yield* Effect.isFailure(create().claim(threadId, plan.ticket)));
      assert.isTrue(
        yield* Effect.isFailure(sql`UPDATE provider_native_history SET native_id='other'`),
      );
      const remove = yield* review.claim(threadId, plan.ticket);
      assert.isTrue(yield* Effect.isFailure(sql`UPDATE provider_native_history SET claimed=0`));
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, plan.ticket)));
      assert.deepEqual(received, []);
      yield* purge;
      assert.lengthOf(yield* sql`SELECT * FROM provider_native_history`, 0);
      const result = yield* remove;
      assert.deepEqual(
        received,
        drivers.toSorted().map((driver) => driver + "/" + nativeId),
      );
      assert.deepEqual(result, {
        removed: 4,
        retained: 1,
        unconfirmed: 1,
        details: [
          { name: "Account gemini", reason: "busy" },
          { name: "Account grok", reason: "unconfirmed" },
        ],
      });
      yield* remove;
      assert.lengthOf(received, 6);
      yield* open("codex");
      assert.lengthOf(yield* sql`SELECT * FROM provider_native_history`, 0);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "keeps shared or resumed sessions, refuses switched profiles, restored chats and revoked owners",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const review = f.create();
      yield* f.open("codex");
      yield* f.open("claudeAgent", false);
      yield* f.open("claudeAgent");
      yield* f.trash("original");
      const plan = yield* review.preview({ threadId });
      assert.equal(plan.unverified, 1);
      assert.lengthOf(plan.providers, 1);
      f.setScope("new-home");
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, plan.ticket)));
      f.setScope("profile1");
      f.setOwner(false);
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, plan.ticket)));
      f.setOwner(true);
      yield* f.trash("after-restore");
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, plan.ticket)));
      const next = yield* review.preview({ threadId });
      yield* f.open("codex", false, ThreadId.make("another-chat"));
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, next.ticket)));
      const shared = yield* review.preview({ threadId });
      assert.lengthOf(shared.providers, 0);
      assert.equal(shared.unverified, 2);
      assert.lengthOf(f.received, 0);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "revokes prior previews on opt-out and leaves native history alone on ordinary local purge",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const review = f.create();
      yield* f.open("codex");
      yield* f.trash("trash");
      const plan = yield* review.preview({ threadId });
      const disabled = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        deleteProviderHistory: false,
      });
      assert.isFalse(disabled.deleteProviderHistory);
      f.setDefault(disabled.deleteProviderHistory);
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, plan.ticket)));
      assert.isFalse((yield* review.preview({ threadId })).enabled);
      yield* f.purge;
      assert.lengthOf(f.received, 0);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "requires a reviewed private namespace deletion even before the first native prompt",
  () =>
    Effect.gen(function* () {
      const { sql, create, trash, purge } = yield* fixture;
      const { instanceId, contentScope, values } = yield* registerPrivateFixture(sql);
      yield* sql`UPDATE projection_threads SET model_selection_json='{"instanceId":"axiom","model":"auto"}' WHERE thread_id=${threadId}`;
      yield* astreaDraft(sql, {
        action: "save",
        threadId,
        instanceId,
        contentScope,
        slot: "draft",
        draft: { prompt: "isolated draft fixture", attachments: [] },
        revision: 0,
      });
      const review = create();
      const deletionId = CommandId.make("approve-private");
      const preview = yield* review.preview({ threadId, trashCommandId: deletionId });
      assert.lengthOf(preview.providers, 1);
      yield* trash(deletionId);
      const cleanup = yield* review.claim(threadId, preview.ticket);
      assert.isTrue(yield* Effect.isFailure(review.claim(threadId, preview.ticket)));
      assert.equal(values.size, 1);
      yield* purge;
      assert.equal(values.size, 1);
      assert.equal((yield* cleanup).removed, 1);
      assert.equal(values.size, 0);
      assert.equal((yield* cleanup).removed, 0);
    }).pipe(Effect.scoped, Effect.provide(TestSqliteClient.layerMemory())),
);
