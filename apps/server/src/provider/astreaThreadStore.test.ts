import { assert, it } from "@effect/vitest";
import { MessageId, ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as AcpErrors from "effect-acp/errors";
import { runMigrations } from "../persistence/Migrations.ts";
import * as TestSqliteClient from "../persistence/TestSqliteClient.ts";
import {
  makeAstreaThreadStore,
  astreaClientItemId,
  type AstreaConnection,
} from "./astreaThreadStore.ts";
import { axiomAccountKey } from "./acp/AxiomAcpSupport.ts";

const threadId = ThreadId.make("cafe-private");
const nativeId = "21a75744-4a45-4b88-9a83-c24c527eef12";
const messageId = MessageId.make("local-message");
const accountId = "test-account";
const now = "2026-12-25T10:00:00Z";
const features = { threadBinding: 1, localPayload: 2, timeline: 2 };
const params = Schema.decodeUnknownSync(
  Schema.Struct({
    accountId: Schema.String,
    profileId: Schema.String,
    creationId: Schema.String,
    action: Schema.Struct({
      kind: Schema.String,
      threadId: Schema.optional(Schema.String),
      clientItemId: Schema.optional(Schema.String),
    }),
  }),
);

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations();
  yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
    VALUES(${threadId},NULL,'Locked',${now},${now})`;
  const options = {
    sql,
    instanceId: ProviderInstanceId.make("axiom"),
    scope: "server-profile",
    profileId: "a".repeat(64),
  };
  const store = makeAstreaThreadStore(options);
  const calls: ReturnType<typeof params>[] = [];
  let account = accountId;
  const request: AstreaConnection["request"] = (method, payload) =>
    Effect.sync(() => {
      if (method === "_axiom/account/status")
        return { status: { revision: 1, state: "valid", account: { id: account } } };
      assert.strictEqual(method, "_axiom/thread/binding");
      const { action, ...identity } = params(payload);
      calls.push({ ...identity, action });
      if (identity.accountId !== account) return {};
      return {
        ...identity,
        threadId: nativeId,
        ...(action.kind === "lookup"
          ? { item: { itemId: "i", turnId: "t", status: "interrupted" } }
          : {}),
      };
    });
  const input = { request, features, threadId, accountId, chatCwd: "/native", cwd: "/workspace" };
  return {
    sql,
    options,
    store,
    input,
    calls,
    changeAccount: () => {
      account = "other";
    },
  };
});

it.effect(
  "survives lost reserve acknowledgements and failed receipt writes with one stable creation ID",
  () =>
    Effect.gen(function* () {
      const { sql, options, store, input, calls } = yield* fixture;
      const lost: AstreaConnection["request"] = (method, payload) =>
        input
          .request(method, payload)
          .pipe(
            Effect.andThen(
              Effect.fail(AcpErrors.AcpRequestError.invalidParams("sensitive peer failure")),
            ),
          );
      const failure = yield* Effect.flip(store.open({ ...input, request: lost }));
      assert.notInclude(String(failure), "sensitive peer failure");
      yield* sql`CREATE TRIGGER refuse_receipt BEFORE INSERT ON provider_native_history
      BEGIN SELECT RAISE(ABORT,'disk full'); END`;
      assert.isTrue(yield* Effect.isFailure(store.open(input)));
      assert.deepEqual(
        (yield* sql`SELECT native_id FROM astrea_thread_bindings`).map((r) => r.native_id),
        [null],
      );
      yield* sql`DROP TRIGGER refuse_receipt`;
      const restarted = makeAstreaThreadStore(options);
      assert.strictEqual(yield* restarted.open(input), nativeId);
      assert.strictEqual(
        yield* restarted.open({ ...input, resume: { sessionId: nativeId, bound: true } }),
        nativeId,
      );
      assert.strictEqual(yield* restarted.open(input), nativeId);
      assert.deepEqual(
        calls.map((c) => c.action.kind),
        ["reserve", "reserve", "reserve", "verify", "verify"],
      );
      assert.strictEqual(new Set(calls.map((c) => c.creationId)).size, 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM provider_native_history WHERE owned=1`, 1);
      const [row] = yield* sql`SELECT * FROM astrea_thread_bindings`;
      assert.strictEqual(row?.account_key, axiomAccountKey(accountId));
      assert.notInclude(Object.values(row ?? {}), accountId);
      assert.isTrue(
        yield* Effect.isFailure(sql`UPDATE astrea_thread_bindings SET native_id='substitute'`),
      );
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "admits one concurrent reservation and blocks scope changes, downgrades and stale resume cursors",
  () =>
    Effect.gen(function* () {
      const { sql, options, store, input, calls } = yield* fixture;
      const ids = yield* Effect.all([store.open(input), store.open(input)], { concurrency: 2 });
      assert.deepEqual(ids, [nativeId, nativeId]);
      assert.strictEqual(new Set(calls.map((c) => c.creationId)).size, 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM provider_native_history`, 1);
      for (const attempt of [
        store.open({ ...input, accountId: "elsewhere" }),
        store.open({ ...input, features: {} }),
        store.open({ ...input, resume: { sessionId: nativeId, bound: false } }),
        store.open({ ...input, resume: { sessionId: "wrong", bound: true } }),
        makeAstreaThreadStore({ ...options, profileId: "b".repeat(64) }).open(input),
        makeAstreaThreadStore({ ...options, instanceId: ProviderInstanceId.make("another") }).open(
          input,
        ),
      ])
        assert.isTrue(yield* Effect.isFailure(attempt));
      assert.lengthOf(calls, 2);
      assert.isTrue(
        yield* Effect.isFailure(
          store.open({
            ...input,
            request: (_, payload) =>
              Effect.succeed({
                ...params(payload),
                threadId: "4b358464-6457-49a3-bc85-57b07c961626",
              }),
          }),
        ),
      );
      yield* sql`UPDATE provider_native_history SET claimed=1`;
      assert.isTrue(yield* Effect.isFailure(store.open(input)));
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "never adopts legacy cursors, changes owners, or revives purged threads during a late RPC",
  () =>
    Effect.gen(function* () {
      const { sql, store, input, calls } = yield* fixture;
      assert.isUndefined(yield* store.open({ ...input, features: {} }));
      assert.isUndefined(
        yield* store.open({ ...input, resume: { sessionId: nativeId, bound: false } }),
      );
      assert.isTrue(
        yield* Effect.isFailure(
          store.open({ ...input, resume: { sessionId: nativeId, bound: true } }),
        ),
      );
      assert.isTrue(
        yield* Effect.isFailure(store.open({ ...input, threadId: ThreadId.make("unknown") })),
      );
      assert.lengthOf(calls, 0);
      const purge: AstreaConnection["request"] = (method, payload) =>
        input
          .request(method, payload)
          .pipe(
            Effect.tap(() =>
              sql`INSERT INTO hard_deleted_threads(thread_id,deleted_at)VALUES(${threadId},${now})`.pipe(
                Effect.orDie,
              ),
            ),
          );
      assert.isTrue(yield* Effect.isFailure(store.open({ ...input, request: purge })));
      assert.isTrue(yield* Effect.isFailure(store.open(input)));
      assert.lengthOf(yield* sql`SELECT * FROM astrea_thread_bindings`, 0);
      assert.lengthOf(yield* sql`SELECT * FROM provider_native_history`, 0);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect("rejects mismatched identities and temporary sessions before saving any native ID", () =>
  Effect.gen(function* () {
    const { sql, store, input } = yield* fixture;
    for (const wrong of [
      { creationId: "wrong" },
      { accountId: "wrong" },
      { profileId: "wrong" },
      { threadId: "21a75744-4a45-8b88-9a83-c24c527eef12" },
      { threadId: "garbage" },
    ]) {
      const request: AstreaConnection["request"] = (_, payload) =>
        Effect.succeed({ ...params(payload), threadId: nativeId, ...wrong });
      assert.isTrue(yield* Effect.isFailure(store.open({ ...input, request })));
    }
    assert.lengthOf(
      yield* sql`SELECT * FROM astrea_thread_bindings WHERE native_id IS NOT NULL`,
      0,
    );
    assert.lengthOf(yield* sql`SELECT * FROM provider_native_history`, 0);
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "bounds a stalled control request and checks loaded sessions without a remote status poll",
  () =>
    Effect.gen(function* () {
      const { store, input, changeAccount } = yield* fixture;
      yield* store.open(input);
      const stalled = yield* store
        .lookup({ ...input, request: () => Effect.never }, threadId, messageId)
        .pipe(Effect.isFailure, Effect.forkChild);
      yield* TestClock.adjust("16 seconds");
      assert.isTrue(yield* Fiber.join(stalled));
      assert.isTrue(
        yield* Effect.isFailure(
          store.verify({ ...input, loaded: { nativeId, accountId: "wrong" } }, threadId),
        ),
      );
      const loaded: AstreaConnection = {
        features,
        loaded: { nativeId, accountId },
        request: (method, payload) =>
          method === "_axiom/account/status"
            ? Effect.die("A loaded session must verify the binding locally")
            : input.request(method, payload),
      };
      yield* store.verify(loaded, threadId);
      assert.strictEqual((yield* store.lookup(loaded, threadId, messageId))?.status, "interrupted");
      changeAccount();
      assert.isTrue(yield* Effect.isFailure(store.verify(loaded, threadId)));
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect("recovers prompt identity and rejects cross-thread, stalled, changed or late pages", () =>
  Effect.gen(function* () {
    const { store, input, calls, changeAccount } = yield* fixture;
    yield* store.open(input);
    assert.strictEqual((yield* store.lookup(input, threadId, messageId))?.status, "interrupted");
    assert.strictEqual(calls.at(-1)?.action.clientItemId, astreaClientItemId(threadId, messageId));
    assert.notStrictEqual(
      astreaClientItemId(threadId, messageId),
      astreaClientItemId(ThreadId.make("other"), messageId),
    );
    const item = {
      id: "u1",
      threadId: nativeId,
      kind: "user_message",
      status: "completed",
      sequence: 1,
      content: "text",
    };
    const thread = { threadId: nativeId, revision: 5, lastTimelineSequence: 2 };
    const page = { thread, items: [item], nextCursor: 1 };
    const connection = (result: unknown, change = false): AstreaConnection => ({
      features,
      request: (method, payload) =>
        method === "_axiom/thread/timeline"
          ? Effect.sync(() => {
              if (change) changeAccount();
              return result;
            })
          : input.request(method, payload),
    });
    const first = yield* store.readPage(connection(page), threadId);
    assert.deepEqual(first.next, { revision: 5, afterSequence: 1 });
    for (const broken of [
      { ...page, items: [{ ...item, threadId: "4b358464-6457-49a3-bc85-57b07c961626" }] },
      { ...page, nextCursor: 0 },
      { ...page, items: [] },
      { ...page, items: [item, item] },
    ])
      assert.isTrue(yield* Effect.isFailure(store.readPage(connection(broken), threadId)));
    const last = { thread: { ...thread, revision: 6 }, items: [{ ...item, sequence: 2 }] };
    assert.isTrue(yield* Effect.isFailure(store.readPage(connection(last), threadId, first.next)));
    assert.isTrue(yield* Effect.isFailure(store.readPage(connection(page, true), threadId)));
    assert.isTrue(yield* Effect.isFailure(store.draft(input, threadId, { kind: "get" })));
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
