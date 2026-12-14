import { describe, assert, it } from "@effect/vitest";
import type { ProviderSession, ProviderSessionQuotaResult } from "@cafecode/contracts";
import { ThreadId } from "@cafecode/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@cafecode/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  readBoundProviderQuota,
  readBoundInstanceQuota,
  subscribeGeminiQuotaRefresh,
  subscribeProviderQuota,
  UNAVAILABLE_SESSION_QUOTA,
  unavailableProviderQuotaStream,
  type ProviderQuotaAuthority,
} from "./providerQuotaSubscription.ts";

const input = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  session: {
    threadId: ThreadId.make("chat"),
    runtimeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  },
};
const report = {
  source: "claude-session" as const,
  observedAt: "2026-10-09T00:00:00.000Z",
  meters: [],
};
const available: ProviderSessionQuotaResult = { report };
const session: ProviderSession = {
  threadId: input.session.threadId,
  provider: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: input.instanceId,
  subagentRuntimeId: input.session.runtimeId,
  cwd: "saved-workspace",
  status: "ready",
  runtimeMode: "full-access",
  createdAt: report.observedAt,
  updatedAt: report.observedAt,
  quotaReport: report,
  commandCatalogConfigurationKey: "a".repeat(64),
};
const authority: ProviderQuotaAuthority = {
  configuration: session.commandCatalogConfigurationKey!,
  snapshotSequence: 1,
  sessions: [{ ...input.session, cwd: session.cwd! }],
};

it.effect(
  "checks visible Gemini quota again a minute after settlement and stops on revocation",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const firstPublished = yield* Deferred.make<void>();
      const refused = yield* Deferred.make<void>();
      let checks = 0;
      const subscription = yield* subscribeGeminiQuotaRefresh(
        Effect.suspend(() => {
          if (++checks === 1) {
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.sleep(8_000)),
              Effect.as(true),
            );
          }
          return Deferred.succeed(refused, undefined).pipe(Effect.as(false));
        }),
      ).pipe(
        Stream.runForEach(() => Deferred.succeed(firstPublished, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust(8_000);
      yield* Deferred.await(firstPublished);
      yield* TestClock.adjust(59_999);
      assert.equal(checks, 1);
      yield* TestClock.adjust(1);
      yield* Deferred.await(refused);
      yield* TestClock.adjust(120_000);
      assert.equal(checks, 2);
      yield* Fiber.interrupt(subscription);
    }),
);

describe("passive session quota subscriptions", () => {
  it.effect("reads native allowances without a chat and retains passive compatibility", () =>
    Effect.gen(function* () {
      const nativeReport = { ...report, source: "claude-cli" as const };
      const noChats = { ...authority, sessions: [] };
      let calls = 0;
      const native = Effect.sync(() => {
        calls++;
        return { report: nativeReport };
      });
      assert.deepEqual(
        yield* readBoundProviderQuota(
          { instanceId: input.instanceId },
          Effect.succeed(noChats),
          Effect.succeed([]),
          native,
        ),
        { report: nativeReport },
      );
      assert.equal(calls, 1);
      assert.deepEqual(
        yield* readBoundProviderQuota(input, Effect.succeed(noChats), Effect.succeed([]), native),
        UNAVAILABLE_SESSION_QUOTA,
      );
      assert.equal(calls, 1);
      assert.deepEqual(
        yield* readBoundProviderQuota(
          input,
          Effect.succeed(authority),
          Effect.succeed([session]),
          Effect.succeed(UNAVAILABLE_SESSION_QUOTA),
        ),
        available,
      );
    }),
  );

  it.effect("rejects native results across authority changes and never probes a denied scope", () =>
    Effect.gen(function* () {
      let current: ProviderQuotaAuthority | undefined = authority;
      let calls = 0;
      const read = Effect.sync(() => {
        calls++;
        current = { ...authority, configuration: "changed" };
        return { report: { ...report, source: "claude-cli" as const }, stale: true as const };
      });
      assert.deepEqual(
        yield* readBoundProviderQuota(
          input,
          Effect.sync(() => current),
          Effect.succeed([session]),
          read,
        ),
        UNAVAILABLE_SESSION_QUOTA,
      );
      assert.equal(calls, 1);
      current = undefined;
      assert.deepEqual(
        yield* readBoundProviderQuota(
          input,
          Effect.sync(() => current),
          Effect.succeed([session]),
          read,
        ),
        UNAVAILABLE_SESSION_QUOTA,
      );
      assert.equal(calls, 1);
    }),
  );

  it.effect(
    "keeps account-only reads independent of chat inventory while fencing passive fallback",
    () =>
      Effect.gen(function* () {
        const account = { instanceId: input.instanceId };
        const native = { report: { ...report, source: "claude-cli" as const } };
        const configuration = Effect.succeed(authority.configuration);
        assert.deepEqual(
          yield* readBoundProviderQuota(
            account,
            Effect.die("native report cannot depend on chat projection"),
            Effect.die("native report cannot depend on passive inventory"),
            Effect.succeed(native),
            configuration,
          ),
          native,
        );
        // A passive report cannot use the queryless shortcut. Both a changed
        // selection and a duplicated runtime owner must fail closed.
        for (const invalid of [
          { ...authority, configuration: "different" },
          { ...authority, sessions: [...authority.sessions, ...authority.sessions] },
        ]) {
          assert.deepEqual(
            yield* readBoundProviderQuota(
              account,
              Effect.succeed(invalid),
              Effect.die("unverified session"),
              Effect.succeed(available),
              configuration,
            ),
            UNAVAILABLE_SESSION_QUOTA,
          );
        }
      }),
  );

  it.effect("keeps a session change from discarding the native account reading only", () =>
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      for (const source of ["claude-cli", "claude-session"] as const) {
        const reading = { report: { ...report, source } };
        const read = Effect.gen(function* () {
          yield* PubSub.publish(changes, undefined);
          yield* Effect.yieldNow;
          return reading;
        });
        const values = yield* subscribeProviderQuota(
          read,
          [],
          [],
          [Stream.fromPubSub(changes)],
        ).pipe(Stream.take(1), Stream.runCollect);
        assert.deepEqual(Array.from(values), [
          source === "claude-cli" ? reading : UNAVAILABLE_SESSION_QUOTA,
        ]);
      }
    }),
  );

  it.effect("binds native reads to the exact enabled Claude instance generation", () =>
    Effect.gen(function* () {
      let calls = 0;
      const previous = {
        report: { ...report, source: "claude-cli" as const },
        stale: true as const,
      };
      const original = {
        enabled: true,
        driverKind: ProviderDriverKind.make("claudeAgent"),
        readAccountQuota: Effect.sync(() => {
          calls++;
          return previous;
        }),
      };
      const { readAccountQuota: _read, ...unsupported } = original;
      for (const instance of [
        undefined,
        { ...original, enabled: false },
        { ...original, driverKind: ProviderDriverKind.make("codex") },
        unsupported,
      ])
        assert.deepEqual(
          yield* readBoundInstanceQuota(Effect.succeed(instance)),
          UNAVAILABLE_SESSION_QUOTA,
        );
      assert.equal(calls, 0);
      // The first health observation retires previous login evidence. Never
      // spend the minute-long native cache on a probe that will be retired.
      const admitted = yield* Deferred.make<typeof original>();
      const waiting = yield* readBoundInstanceQuota(
        Effect.succeed(original),
        Deferred.await(admitted),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      assert.equal(calls, 0);
      yield* Deferred.succeed(admitted, { ...original });
      assert.deepEqual(yield* Fiber.join(waiting), UNAVAILABLE_SESSION_QUOTA);
      assert.equal(calls, 0);
      assert.deepEqual(
        yield* readBoundInstanceQuota(Effect.succeed(original), Effect.succeed(original)),
        previous,
      );
      let reads = 0;
      assert.deepEqual(
        yield* readBoundInstanceQuota(
          Effect.sync(() => (++reads === 1 ? original : { ...original })),
        ),
        UNAVAILABLE_SESSION_QUOTA,
      );
      assert.equal(calls, 2);
    }),
  );

  it.effect("holds one denied null without work or completion until the consumer cancels", () =>
    Effect.gen(function* () {
      const initial = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const values: ProviderSessionQuotaResult[] = [];
      const receiver = yield* unavailableProviderQuotaStream().pipe(
        Stream.ensuring(Deferred.succeed(finished, undefined)),
        Stream.runForEach((value) =>
          Effect.gen(function* () {
            values.push(value);
            yield* Deferred.succeed(initial, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(initial);
      yield* TestClock.adjust(10_000);
      assert.deepEqual(values, [UNAVAILABLE_SESSION_QUOTA]);
      assert.equal(yield* Deferred.isDone(finished), false);
      yield* Fiber.interrupt(receiver);
      assert.equal(yield* Deferred.isDone(finished), true);
      assert.deepEqual(values, [UNAVAILABLE_SESSION_QUOTA]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "admits only a singular current query/configuration/workspace of the exact instance",
    () =>
      Effect.gen(function* () {
        assert.deepEqual(
          yield* readBoundProviderQuota(
            input,
            Effect.succeed(authority),
            Effect.succeed([session]),
          ),
          available,
        );
        for (const invalid of [
          { ...session, providerInstanceId: ProviderInstanceId.make("other") },
          { ...session, provider: ProviderDriverKind.make("codex") },
          { ...session, subagentRuntimeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
          { ...session, cwd: "other-workspace" },
          { ...session, commandCatalogConfigurationKey: "b".repeat(64) },
          { ...session, status: "closed" as const },
          { ...session, status: "error" as const },
          { ...session, quotaReport: undefined },
        ])
          assert.deepEqual(
            yield* readBoundProviderQuota(
              input,
              Effect.succeed(authority),
              Effect.succeed([invalid]),
            ),
            UNAVAILABLE_SESSION_QUOTA,
          );
        assert.deepEqual(
          yield* readBoundProviderQuota(
            input,
            Effect.succeed(authority),
            Effect.succeed([session, session]),
          ),
          UNAVAILABLE_SESSION_QUOTA,
        );
        assert.deepEqual(
          yield* readBoundProviderQuota(
            input,
            Effect.succeed(undefined),
            Effect.die("must not read"),
          ),
          UNAVAILABLE_SESSION_QUOTA,
        );
        assert.deepEqual(
          yield* readBoundProviderQuota(
            input,
            Effect.succeed({
              ...authority,
              sessions: [...authority.sessions, ...authority.sessions],
            }),
            Effect.die("ambiguous authority must not read"),
          ),
          UNAVAILABLE_SESSION_QUOTA,
        );
      }),
  );

  it.effect(
    "selects Settings' newest eligible observation without borrowing a different query",
    () =>
      Effect.gen(function* () {
        const newer = {
          ...session,
          threadId: ThreadId.make("second"),
          subagentRuntimeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          quotaReport: { ...report, observedAt: "2026-10-09T00:01:00.000Z", meters: null },
        };
        const multiple = {
          ...authority,
          sessions: [
            ...authority.sessions,
            { threadId: newer.threadId, runtimeId: newer.subagentRuntimeId, cwd: session.cwd! },
          ],
        };
        assert.deepEqual(
          yield* readBoundProviderQuota(
            { instanceId: input.instanceId },
            Effect.succeed(multiple),
            Effect.succeed([session, newer]),
          ),
          { report: newer.quotaReport },
        );
        assert.deepEqual(
          yield* readBoundProviderQuota(
            input,
            Effect.succeed(multiple),
            Effect.succeed([session, newer]),
          ),
          available,
        );
        assert.deepEqual(
          yield* readBoundProviderQuota(
            { instanceId: input.instanceId },
            Effect.succeed(authority),
            Effect.succeed([newer]),
          ),
          UNAVAILABLE_SESSION_QUOTA,
        );
      }),
  );

  it.effect(
    "preserves a report while unrelated projection progress leaves exact authority unchanged",
    () =>
      Effect.gen(function* () {
        let current = authority;
        assert.deepEqual(
          yield* readBoundProviderQuota(
            input,
            Effect.sync(() => current),
            Effect.sync(() => {
              current = { ...authority, snapshotSequence: authority.snapshotSequence + 1 };
              return [session];
            }),
          ),
          available,
        );
      }),
  );

  it.effect("discards inventory after configuration, workspace or runtime replacement", () =>
    Effect.gen(function* () {
      for (const replacement of [
        { ...authority, configuration: "b".repeat(64) },
        { ...authority, sessions: [{ ...authority.sessions[0]!, cwd: "moved" }] },
        {
          ...authority,
          sessions: [
            { ...authority.sessions[0]!, runtimeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
          ],
        },
        { ...authority, sessions: [] },
      ]) {
        let current = authority;
        assert.deepEqual(
          yield* readBoundProviderQuota(
            input,
            Effect.sync(() => current),
            Effect.sync(() => {
              current = replacement;
              return [session];
            }),
          ),
          UNAVAILABLE_SESSION_QUOTA,
        );
      }
    }),
  );

  it.effect("fences an in-flight invalidation and coalesces a burst into one trailing read", () =>
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const values: ProviderSessionQuotaResult[] = [];
      let reads = 0;
      const read = Effect.gen(function* () {
        if (++reads === 1) {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }
        return available;
      });
      yield* subscribeProviderQuota(read, [Stream.fromPubSub(changes)]).pipe(
        Stream.runForEach((value) =>
          Effect.gen(function* () {
            values.push(value);
            if (values.length === 2) yield* Deferred.succeed(settled, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(entered);
      for (let count = 0; count < 30; count++) yield* PubSub.publish(changes, undefined);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(settled);
      assert.equal(reads, 2);
      assert.deepEqual(values, [UNAVAILABLE_SESSION_QUOTA, available]);
    }).pipe(Effect.scoped),
  );

  it.effect("retires only the subscriber when its consumer leaves", () =>
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      let reads = 0;
      yield* Effect.scoped(
        subscribeProviderQuota(
          Effect.sync(() => {
            reads++;
            return available;
          }),
          [Stream.fromPubSub(changes)],
        ).pipe(Stream.take(1), Stream.runDrain),
      );
      yield* PubSub.publish(changes, undefined);
      yield* Effect.yieldNow;
      assert.equal(reads, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("bounds a stalled inventory and allows content-free notification recovery", () =>
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      const entered = yield* Deferred.make<void>();
      const failed = yield* Deferred.make<void>();
      const recovered = yield* Deferred.make<void>();
      const values: ProviderSessionQuotaResult[] = [];
      let reads = 0;
      yield* subscribeProviderQuota(
        Effect.suspend(() =>
          ++reads === 1
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(available),
        ),
        [Stream.fromPubSub(changes)],
      ).pipe(
        Stream.runForEach((value) =>
          Effect.gen(function* () {
            values.push(value);
            yield* Deferred.succeed(value.report === null ? failed : recovered, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust(15_000);
      yield* Deferred.await(failed);
      yield* PubSub.publish(changes, undefined);
      yield* Deferred.await(recovered);
      assert.deepEqual(values, [UNAVAILABLE_SESSION_QUOTA, available]);
    }).pipe(Effect.scoped),
  );

  it.effect("refreshes one minute after a cold read completes its independent phases", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const refreshed = yield* Deferred.make<void>();
      const values: ProviderSessionQuotaResult[] = [];
      const newer = { report: { ...report, observedAt: "2026-10-09T00:01:13.000Z" } };
      let reads = 0;
      yield* subscribeProviderQuota(
        Effect.suspend(() =>
          ++reads === 1
            ? Effect.yieldNow.pipe(
                Effect.andThen(Deferred.succeed(entered, undefined)),
                // Cold selection and native control work have independent bounds.
                Effect.andThen(Effect.sleep(13_000)),
                Effect.as(available),
              )
            : Effect.succeed(newer),
        ),
        [],
      ).pipe(
        Stream.runForEach((value) =>
          Effect.gen(function* () {
            values.push(value);
            yield* Deferred.succeed(values.length === 1 ? ready : refreshed, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust(5_000);
      assert.deepEqual(values, []);
      yield* TestClock.adjust(8_000);
      yield* Deferred.await(ready);
      assert.deepEqual(values, [available]);
      yield* TestClock.adjust(59_999);
      assert.equal(reads, 1);
      yield* TestClock.adjust(1);
      yield* Deferred.await(refreshed);
      assert.deepEqual(values, [available, newer]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "wakes sleeping consumers immediately on notifications without fencing an in-flight read",
    () =>
      Effect.gen(function* () {
        const notifications = yield* PubSub.unbounded<void>();
        const firstEntered = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const firstDelivered = yield* Deferred.make<void>();
        const secondDelivered = yield* Deferred.make<void>();
        const newer = { report: { ...report, observedAt: "2026-10-09T00:00:10.000Z" } };
        const values: ProviderSessionQuotaResult[] = [];
        let reads = 0;

        yield* subscribeProviderQuota(
          Effect.gen(function* () {
            reads++;
            if (reads === 1) {
              yield* Deferred.succeed(firstEntered, undefined);
              yield* Deferred.await(releaseFirst);
              return available;
            }
            return newer;
          }),
          [],
          [Stream.fromPubSub(notifications)],
        ).pipe(
          Stream.runForEach((value) =>
            Effect.gen(function* () {
              values.push(value);
              if (values.length === 1) yield* Deferred.succeed(firstDelivered, undefined);
              if (values.length === 2) yield* Deferred.succeed(secondDelivered, undefined);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );

        // Notification during an active read queues a recheck without emitting null.
        yield* Deferred.await(firstEntered);
        yield* PubSub.publish(notifications, undefined);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Deferred.await(firstDelivered);

        // A sleeping subscriber wakes immediately on notification, without waiting 60s.
        yield* Deferred.await(secondDelivered);
        assert.deepEqual(values, [available, newer]);

        const thirdDelivered = yield* Deferred.make<void>();
        const latest = { report: { ...report, observedAt: "2026-10-09T00:00:20.000Z" } };
        const lateValues: ProviderSessionQuotaResult[] = [];
        let lateReads = 0;
        const sleepingNotifications = yield* PubSub.unbounded<void>();
        yield* subscribeProviderQuota(
          Effect.sync(() => (++lateReads === 1 ? available : latest)),
          [],
          [Stream.fromPubSub(sleepingNotifications)],
        ).pipe(
          Stream.runForEach((value) =>
            Effect.gen(function* () {
              lateValues.push(value);
              if (lateValues.length === 2) yield* Deferred.succeed(thirdDelivered, undefined);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* PubSub.publish(sleepingNotifications, undefined);
        yield* Deferred.await(thirdDelivered);
        assert.deepEqual(lateValues, [available, latest]);
      }).pipe(Effect.scoped),
  );
});
