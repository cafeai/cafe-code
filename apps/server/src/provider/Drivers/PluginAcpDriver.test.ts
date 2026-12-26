import { randomUUID } from "node:crypto";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderRuntimeEvent,
  ServerProvider,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";
import { summarizeProvider } from "../../mcp/views.ts";
import type { ApprovedDriver } from "../ApprovedDriverCatalog.ts";
import { makeProviderInstanceRegistry } from "../Layers/ProviderInstanceRegistryLive.ts";
import { hydrateCachedProvider } from "../providerStatusCache.ts";
import {
  driver,
  entry,
  instanceId,
  opening,
  pluginPeerFixture,
  provider,
  threadId,
} from "../testUtils/pluginAcp.test.fixture.ts";
import { makePluginAcpDriver } from "./PluginAcpDriver.ts";

const isRuntimeEvent = Schema.is(ProviderRuntimeEvent);
const isProvider = Schema.is(ServerProvider);
const fixture = Effect.gen(function* () {
  const peer = pluginPeerFixture();
  let granted = true;
  const revision: ApprovedDriver = {
    digest: "a".repeat(64),
    grantId: randomUUID(),
    pluginId: driver.id,
    driver,
    admitted: Effect.sync(() => granted),
  };
  const current = yield* SubscriptionRef.make<ApprovedDriver | null>(revision);
  const factory = makePluginAcpDriver(provider, current, yield* Semaphore.make(2));
  const instance = yield* factory
    .create({
      enabled: true,
      instanceId,
      displayName: undefined,
      environment: [],
      savedEntry: entry,
      config: entry.config,
      processEnvironment: {
        HOME: "/admitted",
        CAFE_CODE_TOKEN: "PRIVATE",
        NODE_OPTIONS: "PRIVATE",
        API_KEY: "PRIVATE",
      },
    })
    .pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner),
      Effect.provide(NodePath.layer),
    );
  const events = yield* Queue.bounded<ProviderRuntimeEvent>(256);
  const seen: ProviderRuntimeEvent[] = [];
  yield* instance.adapter.streamEvents.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        expect(isRuntimeEvent(event)).toBe(true);
        seen.push(event);
        yield* Queue.offer(events, event);
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  const waitFor = <T extends ProviderRuntimeEvent["type"]>(type: T) =>
    Effect.gen(function* () {
      for (;;) {
        const event = yield* Queue.take(events);
        if (event.type === type) return event;
      }
    });
  return {
    ...instance,
    events: seen,
    peer,
    current,
    revision,
    waitFor,
    revoke: () => {
      granted = false;
    },
  };
});

describe("owner-approved text ACP", () => {
  for (const stage of ["probe", "session", "stop"] as const) {
    it.effect(
      "retires a stalled " + stage + " immediately without waiting for a launch deadline",
      () =>
        Effect.gen(function* () {
          const { snapshot, adapter, current, peer } = yield* fixture;
          peer.behavior.stallMethod = stage === "probe" ? "initialize" : "session/new";
          const pending =
            stage === "probe"
              ? snapshot.refresh.pipe(Effect.map((status) => !status.installed))
              : adapter.startSession(opening).pipe(Effect.isFailure);
          const running = yield* pending.pipe(Effect.forkChild);
          yield* peer.stalled;
          if (stage === "stop") yield* adapter.stopSession(threadId);
          else yield* SubscriptionRef.set(current, null);
          expect(yield* Fiber.join(running)).toBe(true);
          expect(yield* adapter.listSessions()).toHaveLength(0);
          expect(peer.signals).toEqual(["SIGTERM"]);
        }),
    );
  }
  it.effect(
    "qualifies only after account creation, publishes a public allowlist, denies other capabilities and never shares server env",
    () =>
      Effect.gen(function* () {
        const { peer, snapshot, textGeneration, adapter } = yield* fixture;
        expect(peer.commands).toHaveLength(0);
        const offered = yield* snapshot.refresh;
        expect(isProvider(offered)).toBe(true);
        expect(offered.status).toBe("ready");
        expect(peer.messages.map((m) => m.method)).toEqual(["initialize"]);
        expect(peer.commands[0]?.options).toMatchObject({
          shell: false,
          extendEnv: false,
          stderr: "ignore",
          env: { HOME: "/admitted" },
        });
        expect(peer.commands[0]?.options.env).toEqual({ HOME: "/admitted" });
        expect(peer.signals).toEqual(["SIGTERM"]);
        const summary = summarizeProvider(offered, true);
        expect(summary.pluginDriver).toEqual({
          pluginId: driver.id,
          protocol: "acp",
          name: driver.name,
          digest: "a".repeat(64),
        });
        expect(summary.models?.map((m) => m.slug)).toEqual(["first", "next"]);
        expect(summary).not.toHaveProperty("executable");
        expect(summary).not.toHaveProperty("args");
        expect(
          hydrateCachedProvider({
            fallbackProvider: { ...offered, models: [] },
            cachedProvider: offered,
          }).models,
        ).toEqual([]);
        expect(
          yield* Effect.isFailure(
            textGeneration.generateThreadTitle({
              message: "unrelated",
              cwd: opening.cwd,
              modelSelection: opening.modelSelection,
            }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            adapter.startSession({ ...opening, runtimeMode: "approval-required" }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            adapter.startSession({ ...opening, modelSelection: { instanceId, model: "other" } }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            adapter.startSession({
              ...opening,
              providerInstanceId: ProviderInstanceId.make("codex"),
            }),
          ),
        ).toBe(true);
        expect(peer.commands).toHaveLength(1);
        expect(adapter.capabilities.liveSteer).toBe("unsupported");
        expect(adapter.manageMcp).toBeUndefined();
      }),
  );

  it.effect(
    "orders assigned text, rejects foreign or duplicate notifications and duplicate completions, and drains only the old turn on upgrade",
    () =>
      Effect.gen(function* () {
        const { peer, adapter, current, revision, events, waitFor } = yield* fixture;
        const session = yield* adapter.startSession(opening);
        expect(session.model).toBe("next");
        expect(peer.messages.map((m) => m.method)).toEqual([
          "initialize",
          "session/new",
          "session/set_config_option",
        ]);
        expect(peer.messages[1]?.params).toEqual({ cwd: opening.cwd, mcpServers: [] });
        const { turnId } = yield* adapter.sendTurn({ threadId, input: "assigned" });
        yield* peer.prompted;
        expect(yield* Effect.isFailure(adapter.sendTurn({ threadId, input: "duplicate" }))).toBe(
          true,
        );
        expect(
          yield* Effect.isFailure(adapter.interruptTurn(threadId, TurnId.make("different"))),
        ).toBe(true);
        yield* peer.update("ignore", 1, "other-session");
        yield* peer.update("ignore", 1, undefined, "different-turn");
        yield* peer.update("Hello", 1);
        yield* peer.update("ignore", 1);
        yield* waitFor("content.delta");
        yield* TestClock.adjust("17 hours");
        const second = {
          ...revision,
          digest: "b".repeat(64),
          driver: { ...driver, name: "Demo v2" },
        };
        yield* SubscriptionRef.set(current, second);
        expect((yield* adapter.listSessions())[0]?.activeTurnId).toBe(turnId);
        yield* peer.update("Hello", 2);
        yield* peer.complete();
        yield* peer.complete();
        yield* waitFor("session.exited");
        expect(
          events
            .filter((event) => event.type === "content.delta")
            .map((event) => event.payload.delta),
        ).toEqual(["Hello", "Hello"]);
        expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
        expect(events.find((event) => event.type === "turn.completed")?.payload.state).toBe(
          "completed",
        );
        expect(
          events.every(
            (event) => event.providerInstanceId === instanceId && event.threadId === threadId,
          ),
        ).toBe(true);
        expect(yield* adapter.hasSession(threadId)).toBe(false);
        expect(
          yield* Effect.isFailure(
            adapter.startSession({ ...opening, resumeCursor: session.resumeCursor }),
          ),
        ).toBe(true);
        expect(peer.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);
      }),
  );
  it.effect(
    "requires exact cursor, native resume capability, model acknowledgement and a live grant on each send",
    () =>
      Effect.gen(function* () {
        const { peer, adapter, revoke } = yield* fixture;
        const { resumeCursor } = yield* adapter.startSession(opening);
        yield* adapter.stopSession(threadId);
        expect(
          yield* Effect.isFailure(
            adapter.startSession({ ...opening, threadId: ThreadId.make("another"), resumeCursor }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            adapter.startSession({ ...opening, cwd: opening.cwd + "-other", resumeCursor }),
          ),
        ).toBe(true);
        peer.behavior.noResume = true;
        expect(yield* Effect.isFailure(adapter.startSession({ ...opening, resumeCursor }))).toBe(
          true,
        );
        peer.behavior.noResume = false;
        peer.behavior.rejectSwitch = true;
        expect(yield* Effect.isFailure(adapter.startSession({ ...opening, resumeCursor }))).toBe(
          true,
        );
        peer.behavior.rejectSwitch = false;
        yield* adapter.startSession({ ...opening, resumeCursor });
        expect(peer.messages.filter((m) => m.method === "session/new")).toHaveLength(1);
        expect(peer.messages.filter((m) => m.method === "session/load")).toHaveLength(2);
        revoke();
        expect(yield* Effect.isFailure(adapter.sendTurn({ threadId, input: "blocked" }))).toBe(
          true,
        );
        expect(peer.messages.some((m) => m.method === "session/prompt")).toBe(false);
      }),
  );
  it.effect("bounds a stalled reader and preserves termination events and process cleanup", () =>
    Effect.gen(function* () {
      const { adapter, peer, events, waitFor } = yield* fixture;
      yield* adapter.streamEvents.pipe(
        Stream.runForEach(() => Effect.never),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* adapter.startSession(opening);
      yield* adapter.sendTurn({ threadId, input: "assigned" });
      yield* peer.prompted;
      for (let index = 1; index <= 150; index++) yield* peer.update("data", index);
      yield* TestClock.adjust("50 millis");
      expect(events.length).toBeGreaterThan(50);
      expect(events.length).toBeLessThan(70);
      yield* adapter.stopSession(threadId);
      yield* waitFor("session.exited");
      expect(events.find((event) => event.type === "turn.completed")?.payload.state).toBe(
        "cancelled",
      );
      expect(peer.signals).toEqual(["SIGTERM"]);
    }),
  );
  for (const failure of ["wrong model", "timeout"] as const) {
    it.effect(
      "reconfirms the model before every turn and retires ambiguous native state on " + failure,
      () =>
        Effect.gen(function* () {
          const { adapter, peer, waitFor } = yield* fixture;
          yield* adapter.startSession(opening);
          peer.behavior.ignoreSwitch = failure === "timeout";
          peer.behavior.rejectSwitch = failure === "wrong model";
          const sent = yield* adapter
            .sendTurn({ threadId, input: "never queued" })
            .pipe(Effect.isFailure, Effect.forkChild);
          if (failure === "timeout") yield* TestClock.adjust("6 seconds");
          expect(yield* Fiber.join(sent)).toBe(true);
          yield* waitFor("session.exited");
          expect(yield* adapter.hasSession(threadId)).toBe(false);
          expect(
            peer.messages.filter((message) => message.method === "session/set_config_option"),
          ).toHaveLength(2);
          expect(peer.messages.some((message) => message.method === "session/prompt")).toBe(false);
        }),
    );
  }
  for (const failure of ["exit", "oversize", "revoke", "cancel", "ignored cancel"] as const) {
    it.effect("settles exactly once and retires the child on " + failure, () =>
      Effect.gen(function* () {
        const { adapter, current, peer, events, waitFor, snapshot } = yield* fixture;
        yield* adapter.startSession(opening);
        const { turnId } = yield* adapter.sendTurn({ threadId, input: "assigned" });
        yield* peer.prompted;
        switch (failure) {
          case "exit":
            yield* peer.exit();
            break;
          case "oversize":
            yield* peer.update("X".repeat(65536), 1);
            break;
          case "revoke":
            yield* SubscriptionRef.set(current, null);
            break;
          case "cancel":
            yield* adapter.interruptTurn(threadId, turnId);
            yield* adapter.stopSession(threadId);
            break;
          case "ignored cancel": {
            peer.behavior.ignoreCancel = true;
            peer.behavior.ignoreTerm = true;
            const stopping = yield* adapter.interruptTurn(threadId, turnId).pipe(Effect.forkChild);
            yield* TestClock.adjust("4 seconds");
            yield* Fiber.join(stopping);
            expect(peer.signals).toEqual(["SIGTERM", "SIGKILL"]);
            break;
          }
        }
        yield* waitFor("session.exited");
        const failures = failure === "exit" || failure === "oversize";
        expect(
          events
            .filter((event) => event.type === "turn.completed")
            .map((event) => event.payload.state),
        ).toEqual([failures ? "failed" : "cancelled"]);
        expect(yield* adapter.listSessions()).toHaveLength(0);
        if (failures) expect((yield* snapshot.getSnapshot).availability).toBe("unavailable");
      }),
    );
  }
  it.effect(
    "refuses an unqualified protocol, unassigned config, reserved account, injection or shared Debug state by default",
    () =>
      Effect.gen(function* () {
        const { current, peer, snapshot } = yield* fixture;
        peer.behavior.protocolVersion = 2;
        expect((yield* snapshot.refresh).availability).toBe("unavailable");
        const factory = makePluginAcpDriver(provider, current, yield* Semaphore.make(2));
        for (const change of [
          { config: { binaryPath: "untrusted" } },
          { config: { protocol: "acp", pluginId: "peer" } },
          { environment: [{ name: "NODE_OPTIONS", value: "private", sensitive: true }] },
          { instanceId: ProviderInstanceId.make("codex") },
        ]) {
          const result = yield* factory
            .create({
              instanceId,
              enabled: true,
              displayName: undefined,
              environment: [],
              savedEntry: entry,
              config: entry.config,
              processEnvironment: {},
              ...change,
            })
            .pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner),
              Effect.provide(NodePath.layer),
              Effect.result,
            );
          expect(result._tag).toBe("Failure");
        }
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [factory],
          configMap: { [instanceId]: entry },
          profile: { baseDir: opening.cwd, dataProfile: "debug" },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peer.spawner),
          Effect.provide(NodePath.layer),
        );
        expect(yield* registry.listInstances).toEqual([]);
        expect((yield* registry.listUnavailable)[0]?.unavailableReason).toContain("Debug");
        expect(peer.commands).toHaveLength(1);
      }),
  );
});
