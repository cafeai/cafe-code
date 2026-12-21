import * as ProviderJsonSchema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { makeClaudeAccountQuotaReader } from "./claudeAccountQuota.ts";

const decodeProviderJsonString = ProviderJsonSchema.decodeUnknownSync(
  ProviderJsonSchema.fromJsonString(ProviderJsonSchema.Unknown),
);
const encodeProviderJsonString = ProviderJsonSchema.encodeUnknownSync(
  ProviderJsonSchema.fromJsonString(ProviderJsonSchema.Unknown),
);

const native = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 57, resets_at: "2026-10-16T22:40:00.143878+00:00" },
    seven_day: { utilization: 18, resets_at: "2026-10-20T11:00:00.143906+00:00" },
  },
};
const mockClaudeBinary = (name: string) =>
  process.platform === "win32" ? `C:\\cafecode-fixture\\${name}` : `/cafecode-fixture/${name}`;
const SELECTED_CLAUDE_BIN = mockClaudeBinary("selected-claude.exe");
const OTHER_CLAUDE_BIN = mockClaudeBinary("other-claude.exe");
const MISSING_CLAUDE_BIN = mockClaudeBinary("missing-claude.exe");

const environment = Object.freeze({
  HOME: "/selected-home",
  CLAUDE_CONFIG_DIR: "/selected-config",
});
const encoder = new TextEncoder();
function fixture(output?: (requestId: string) => Stream.Stream<Uint8Array> | undefined) {
  const commands: ChildProcess.StandardCommand[] = [];
  const requests: unknown[] = [];
  const kills: string[] = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand" || !Stream.isStream(command.options.stdin))
        throw new Error("Expected a control stream");
      commands.push(command);
      const request = decodeProviderJsonString(
        new TextDecoder().decode(Option.getOrThrow(yield* Stream.runHead(command.options.stdin))),
      ) as { request_id: string };
      requests.push(request);
      let running = true;
      const reply =
        encodeProviderJsonString({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: request.request_id,
            response: native,
          },
        }) + "\n";
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.never,
        isRunning: Effect.sync(() => running),
        kill: (options) =>
          Effect.sync(() => {
            kills.push(options?.killSignal ?? "unknown");
            running = false;
          }),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        // Split a reply across chunks to exercise native NDJSON framing.
        stdout:
          output?.(request.request_id) ??
          Stream.make(encoder.encode(reply.slice(0, 53)), encoder.encode(reply.slice(53))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, commands, requests, kills };
}

describe("Claude control-only account allowances", () => {
  it.effect("preserves the native quota allowance after bounded cold login selection", () =>
    Effect.gen(function* () {
      const selecting = yield* Deferred.make<void>();
      const selected = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const response = yield* Deferred.make<void>();
      const peer = fixture((request_id) =>
        Stream.fromEffect(
          Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(response))),
        ).pipe(
          Stream.flatMap(() =>
            Stream.make(
              encoder.encode(
                JSON.stringify({
                  type: "control_response",
                  response: { subtype: "success", request_id, response: native },
                }) + "\n",
              ),
            ),
          ),
        ),
      );
      const { read: reader } = yield* makeClaudeAccountQuotaReader(
        SELECTED_CLAUDE_BIN,
        Deferred.succeed(selecting, undefined).pipe(
          Effect.andThen(Deferred.await(selected)),
          Effect.as(environment),
        ),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
      const pending = yield* reader.pipe(Effect.forkChild);
      yield* Deferred.await(selecting);
      yield* TestClock.adjust(3_000);
      expect(peer.commands).toHaveLength(0);
      yield* Deferred.succeed(selected, undefined);
      yield* Deferred.await(reading);
      yield* TestClock.adjust(2_000);
      yield* Deferred.succeed(response, undefined);
      expect(
        (yield* Fiber.join(pending)).report?.meters?.map((meter) => meter.usedPercent),
      ).toEqual([57, 18]);
      expect(peer.commands).toHaveLength(1);
      expect(peer.kills).toEqual(["SIGTERM"]);
    }),
  );

  for (const action of ["timeout", "cancel"] as const)
    it.effect(`never starts quota collection after login-selection ${action}`, () =>
      Effect.gen(function* () {
        const selecting = yield* Deferred.make<void>();
        const retired = yield* Deferred.make<void>();
        const peer = fixture();
        const { read: reader } = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.acquireRelease(Effect.void, () => Deferred.succeed(retired, undefined)).pipe(
            // A real auth-status child/pipe reports readiness asynchronously.
            // Yield before notifying the test so it cannot synchronously
            // interrupt the timeout while its cancel hook is being installed.
            Effect.andThen(Effect.yieldNow),
            Effect.andThen(Deferred.succeed(selecting, undefined)),
            Effect.andThen(Effect.never),
            Effect.scoped,
          ),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        const pending = yield* reader.pipe(Effect.forkChild);
        yield* Deferred.await(selecting);
        if (action === "timeout") {
          yield* TestClock.adjust(9_000);
          expect(yield* Fiber.join(pending)).toEqual({ report: null });
        } else yield* Fiber.interrupt(pending);
        expect(yield* Deferred.isDone(retired)).toBe(true);
        expect(peer.commands).toHaveLength(0);
        expect(peer.kills).toHaveLength(0);
      }),
    );

  it.effect(
    "sends only get_usage with transcript scanning disabled and retires its exact child",
    () =>
      Effect.gen(function* () {
        const peer = fixture();
        const { read } = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.succeed(environment),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        const { report } = yield* read;
        expect(report?.meters?.map((meter) => meter.usedPercent)).toEqual([57, 18]);
        expect(peer.requests).toEqual([
          {
            type: "control_request",
            request_id: expect.any(String),
            request: { subtype: "get_usage", skip_behaviors: true },
          },
        ]);
        expect(peer.commands).toHaveLength(1);
        const command = peer.commands[0]!;
        expect(command.command).toBe(SELECTED_CLAUDE_BIN);
        expect(command.args).toEqual([
          "--print",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--no-session-persistence",
          "--tools=",
          "--setting-sources=",
          "--settings",
          '{"disableAllHooks":true}',
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
        ]);
        expect(command.options).toMatchObject({
          env: environment,
          cwd: environment.HOME,
          extendEnv: false,
          shell: false,
          stderr: "ignore",
        });
        expect(peer.kills).toEqual(["SIGTERM"]);
      }),
  );

  for (const [name, output] of [
    [
      "foreign reply",
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "foreign", response: native },
      }) + "\n",
    ],
    ["malformed reply", "not-json\n"],
    ["oversized output", " ".repeat(262_145)],
    ["too many frames", (JSON.stringify({ type: "system" }) + "\n").repeat(129)],
    ["early exit", ""],
  ] as const)
    it.effect(`returns unavailable and cleans up on ${name}`, () =>
      Effect.gen(function* () {
        const peer = fixture(() => Stream.make(encoder.encode(output)));
        const { read } = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.succeed(environment),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        expect((yield* read).report).toBeNull();
        expect(peer.kills).toEqual(["SIGTERM"]);
      }),
    );

  it.effect("does not expose a matching error response or launch failure", () =>
    Effect.gen(function* () {
      const peer = fixture((request_id) =>
        Stream.make(
          encoder.encode(
            JSON.stringify({
              type: "control_response",
              response: { subtype: "error", request_id, error: "private failure" },
            }) + "\n",
          ),
        ),
      );
      const { read } = yield* makeClaudeAccountQuotaReader(
        SELECTED_CLAUDE_BIN,
        Effect.succeed(environment),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
      expect((yield* read).report).toBeNull();
      let failingSpawnCalls = 0;
      const failing = ChildProcessSpawner.make(() => {
        failingSpawnCalls += 1;
        return Effect.die(new Error("private launch failure"));
      });
      const { read: readMissing } = yield* makeClaudeAccountQuotaReader(
        MISSING_CLAUDE_BIN,
        Effect.succeed(environment),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failing));
      expect((yield* readMissing).report).toBeNull();
      expect(failingSpawnCalls).toBe(1);
      expect(peer.kills).toEqual(["SIGTERM"]);
    }),
  );

  for (const action of ["timeout", "cancel"] as const)
    it.effect(`retires a stalled child on ${action}`, () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const peer = fixture(() =>
          Stream.fromEffect(Deferred.succeed(reading, undefined)).pipe(
            Stream.flatMap(() => Stream.never),
          ),
        );
        const { read } = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.succeed(environment),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        const fiber = yield* read.pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        if (action === "timeout") {
          yield* TestClock.adjust(4_000);
          expect((yield* Fiber.join(fiber)).report).toBeNull();
        } else yield* Fiber.interrupt(fiber);
        expect(peer.kills).toEqual(["SIGTERM"]);
      }),
    );

  it.effect(
    "coalesces consumers, caches unavailable results for one minute and isolates instances",
    () =>
      Effect.gen(function* () {
        const peer = fixture(() => Stream.empty);
        const { read: reader } = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.succeed(environment),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        expect(yield* Effect.all([reader, reader, reader], { concurrency: "unbounded" })).toEqual([
          { report: null },
          { report: null },
          { report: null },
        ]);
        expect(peer.commands).toHaveLength(1);
        yield* TestClock.adjust(59_000);
        yield* reader;
        expect(peer.commands).toHaveLength(1);
        yield* TestClock.adjust(1_001);
        yield* reader;
        expect(peer.commands).toHaveLength(2);
        const { read: other } = yield* makeClaudeAccountQuotaReader(
          OTHER_CLAUDE_BIN,
          Effect.succeed({ HOME: "/other" }),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        yield* other;
        expect(peer.commands[2]?.command).toBe(OTHER_CLAUDE_BIN);
        expect(peer.commands[2]?.options.env).toEqual({ HOME: "/other" });
        expect(peer.kills).toHaveLength(3);
      }),
  );

  it.effect(
    "coalesces concurrent visible consumers and reuses successful reads for one minute",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const peer = fixture((request_id) =>
          Stream.fromEffect(
            Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ).pipe(
            Stream.flatMap(() =>
              Stream.make(
                encoder.encode(
                  JSON.stringify({
                    type: "control_response",
                    response: { subtype: "success", request_id, response: native },
                  }) + "\n",
                ),
              ),
            ),
          ),
        );
        const { read: reader } = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.succeed(environment),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        const consumers = yield* Effect.all([reader, reader, reader], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        // This subscriber joins an already admitted probe, then closes its view.
        // Only cancellation of the owner may retire the underlying native child.
        const waiter = yield* Effect.forkChild(reader, { startImmediately: true });
        yield* Fiber.interrupt(waiter);
        const waiterExit = yield* Fiber.await(waiter);
        expect(Exit.isFailure(waiterExit) && Cause.hasInterruptsOnly(waiterExit.cause)).toBe(true);
        expect(peer.kills).toEqual([]);
        expect(peer.commands).toHaveLength(1);
        yield* Deferred.succeed(release, undefined);
        const reports = yield* Fiber.join(consumers);
        expect(reports[0]?.report?.meters?.map((meter) => meter.usedPercent)).toEqual([57, 18]);
        expect(reports).toEqual([reports[0], reports[0], reports[0]]);
        yield* TestClock.adjust(59_000);
        expect(yield* reader).toEqual(reports[0]);
        expect(peer.commands).toHaveLength(1);
        yield* TestClock.adjust(1_001);
        yield* reader;
        expect(peer.commands).toHaveLength(2);
        expect(peer.kills).toEqual(["SIGTERM", "SIGTERM"]);
      }),
  );

  it.effect("reuses the last native allowance only until the observed login changes", () =>
    Effect.gen(function* () {
      let unavailable = false;
      let selectionUnavailable = false;
      let waitForCancellation = false;
      const selecting = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const peer = fixture(() => {
        if (waitForCancellation) {
          return Stream.fromEffect(Deferred.succeed(reading, undefined)).pipe(
            Stream.flatMap(() => Stream.never),
          );
        }
        return unavailable ? Stream.empty : undefined;
      });
      const quota = yield* makeClaudeAccountQuotaReader(
        SELECTED_CLAUDE_BIN,
        Effect.suspend(() =>
          selectionUnavailable
            ? Effect.yieldNow.pipe(
                Effect.andThen(Deferred.succeed(selecting, undefined)),
                Effect.andThen(Effect.never),
              )
            : Effect.succeed(environment),
        ),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
      const original = { status: "authenticated", email: "first@example.test" } as const;
      yield* quota.observeAuthentication(original);
      const fresh = yield* quota.read;
      expect(fresh.report?.meters?.map((meter) => meter.usedPercent)).toEqual([57, 18]);
      expect(fresh.stale).toBeUndefined();

      unavailable = true;
      yield* TestClock.adjust(60_001);
      expect(yield* quota.read).toMatchObject({ report: fresh.report, stale: true });
      expect(yield* quota.read).toMatchObject({ report: fresh.report, stale: true });

      selectionUnavailable = true;
      yield* TestClock.adjust(60_001);
      const pending = yield* quota.read.pipe(Effect.forkChild);
      yield* Deferred.await(selecting);
      yield* TestClock.adjust(9_000);
      expect(yield* Fiber.join(pending)).toMatchObject({ report: fresh.report, stale: true });

      // A sign-out and relogin can reuse both the configured instance and the
      // displayed account string. They must still retire its exact old report.
      yield* quota.observeAuthentication({ status: "unauthenticated" });
      yield* quota.observeAuthentication(original);
      expect(yield* quota.read).toEqual({ report: null });
      expect(peer.commands).toHaveLength(2);

      unavailable = false;
      selectionUnavailable = false;
      yield* TestClock.adjust(60_001);
      const recovered = yield* quota.read;
      expect(recovered.report?.meters?.map((meter) => meter.usedPercent)).toEqual([57, 18]);
      expect(recovered.stale).toBeUndefined();

      waitForCancellation = true;
      yield* TestClock.adjust(60_001);
      const cancelled = yield* quota.read.pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* Fiber.interrupt(cancelled);
      const exit = yield* Fiber.await(cancelled);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(yield* quota.read).toMatchObject({ report: recovered.report, stale: true });

      yield* quota.observeEnvironment({ HOME: "/other-home" });
      expect(yield* quota.read).toEqual({ report: null });
      expect(peer.commands).toHaveLength(4);
    }),
  );

  it.effect(
    "retires a cancelled read and prevents reopen/reconnect bursts from probing again",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        let attempts = 0;
        const peer = fixture(() =>
          ++attempts === 1
            ? Stream.fromEffect(Deferred.succeed(reading, undefined)).pipe(
                Stream.flatMap(() => Stream.never),
              )
            : Stream.empty,
        );
        const { read: reader } = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.succeed(environment),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        const fiber = yield* reader.pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        yield* Fiber.interrupt(fiber);
        expect(peer.kills).toEqual(["SIGTERM"]);
        // Interrupted exits also retain the reader's retry interval. Repeated
        // subscribers may observe unavailable, but cannot restart the probe.
        yield* Effect.all(
          Array.from({ length: 12 }, () => Effect.exit(reader)),
          {
            concurrency: "unbounded",
          },
        );
        yield* TestClock.adjust(59_000);
        yield* Effect.exit(reader);
        expect(peer.commands).toHaveLength(1);
        yield* TestClock.adjust(1_001);
        expect(yield* reader).toEqual({ report: null });
        expect(peer.commands).toHaveLength(2);
        expect(peer.kills).toEqual(["SIGTERM", "SIGTERM"]);
      }),
  );

  it.effect(
    "emits update wakeups only on fresh lookups and reading retirement, not on cache hits",
    () =>
      Effect.gen(function* () {
        const peer = fixture();
        const quota = yield* makeClaudeAccountQuotaReader(
          SELECTED_CLAUDE_BIN,
          Effect.succeed(environment),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner));
        yield* Effect.addFinalizer(() => quota.shutdown);

        const emissions = yield* Ref.make(0);
        yield* quota.streamUpdates.pipe(
          Stream.runForEach(() => Ref.update(emissions, (count) => count + 1)),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Effect.yieldNow;

        expect((yield* quota.read).report).not.toBeNull();
        yield* Effect.yieldNow;
        expect(peer.commands).toHaveLength(1);
        expect(yield* Ref.get(emissions)).toBe(1);

        yield* TestClock.adjust(10_000);
        expect((yield* quota.read).report).not.toBeNull();
        yield* Effect.yieldNow;
        expect(peer.commands).toHaveLength(1);
        expect(yield* Ref.get(emissions)).toBe(1);

        quota.retireReading();
        yield* Effect.yieldNow;
        expect(yield* Ref.get(emissions)).toBe(2);

        quota.retireReading();
        yield* Effect.yieldNow;
        expect(yield* Ref.get(emissions)).toBe(2);

        yield* TestClock.adjust(51_000);
        expect((yield* quota.read).report).not.toBeNull();
        yield* Effect.yieldNow;
        expect(peer.commands).toHaveLength(2);
        expect(yield* Ref.get(emissions)).toBe(3);
      }).pipe(Effect.scoped),
  );
});
