import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ServerProvider,
} from "@cafecode/contracts";
import { assert, it, vi } from "@effect/vitest";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ProviderUnsupportedError } from "../Errors.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import type { ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import type { CodexAdapterShape } from "../Services/CodexAdapter.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import { ProviderAdapterRegistryLive } from "./ProviderAdapterRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");

const fakeCodexAdapter: CodexAdapterShape = {
  provider: CODEX_DRIVER,
  capabilities: { sessionModelSwitch: "in-session", liveSteer: "unsupported" },
  startSession: vi.fn(),
  sendTurn: vi.fn(),
  steerTurn: vi.fn(),
  interruptTurn: vi.fn(),
  respondToRequest: vi.fn(),
  respondToUserInput: vi.fn(),
  stopSession: vi.fn(),
  listSessions: vi.fn(),
  hasSession: vi.fn(),
  readThread: vi.fn(),
  rollbackThread: vi.fn(),
  stopAll: vi.fn(),
  streamEvents: Stream.empty,
};

const fakeClaudeAdapter: ClaudeAdapterShape = {
  provider: CLAUDE_AGENT_DRIVER,
  capabilities: { sessionModelSwitch: "in-session", liveSteer: "unsupported" },
  startSession: vi.fn(),
  sendTurn: vi.fn(),
  steerTurn: vi.fn(),
  interruptTurn: vi.fn(),
  respondToRequest: vi.fn(),
  respondToUserInput: vi.fn(),
  stopSession: vi.fn(),
  listSessions: vi.fn(),
  hasSession: vi.fn(),
  readThread: vi.fn(),
  rollbackThread: vi.fn(),
  stopAll: vi.fn(),
  streamEvents: Stream.empty,
};

// ProviderAdapterRegistryLive is now a facade over ProviderInstanceRegistry —
// it walks `listInstances` once at boot and surfaces the default-instance
// adapter keyed by its driver kind. To test the facade we supply fake
// instances whose `instanceId === defaultInstanceIdForDriver(driverKind)` so
// they pass the default-instance filter.
const makeFakeInstance = (
  driverKindString: "codex" | "claudeAgent",
  adapter: ProviderInstance["adapter"],
): ProviderInstance => {
  const driverKind = ProviderDriverKind.make(driverKindString);
  return {
    instanceId: defaultInstanceIdForDriver(driverKind),
    driverKind,
    continuationIdentity: {
      driverKind,
      continuationKey: `${driverKind}:instance:${defaultInstanceIdForDriver(driverKind)}`,
    },
    displayName: undefined,
    enabled: true,
    snapshot: {
      maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
        provider: driverKind,
        packageName: null,
      }),
      getSnapshot: Effect.succeed<ServerProvider>({
        instanceId: defaultInstanceIdForDriver(driverKind),
        driver: driverKind,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-04-10T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: `${driverKindString}-model`,
            name: "Fixture model",
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      refresh: Effect.die("Inventory reads must not refresh a provider"),
      streamChanges: Stream.empty,
    },
    adapter,
    textGeneration: { generateThreadTitle: () => Effect.die("unused") },
  };
};

const fakeInstances: ReadonlyArray<ProviderInstance> = [
  makeFakeInstance("codex", fakeCodexAdapter),
  makeFakeInstance("claudeAgent", fakeClaudeAdapter),
];

const fakeInstanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
  getInstance: (instanceId) =>
    Effect.succeed(fakeInstances.find((instance) => instance.instanceId === instanceId)),
  listInstances: Effect.succeed(fakeInstances),
  listUnavailable: Effect.succeed([]),
  streamChanges: Stream.empty,
  // Tests never drive changes through this fake; acquire a throwaway
  // subscription on an unused PubSub so the shape is satisfied.
  subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) => PubSub.subscribe(pubsub)),
});

const layer = Layer.mergeAll(
  Layer.provide(ProviderAdapterRegistryLive, fakeInstanceRegistryLayer),
  NodeServices.layer,
);

it.layer(layer)("ProviderAdapterRegistryLive", (it) => {
  it("reads model inventory only from the exact instance's cached snapshot", () =>
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry;
      const codex = yield* registry.getModels(defaultInstanceIdForDriver(CODEX_DRIVER));
      const claude = yield* registry.getModels(defaultInstanceIdForDriver(CLAUDE_AGENT_DRIVER));
      assert.deepEqual(
        codex.map((model) => model.slug),
        ["codex-model"],
      );
      assert.deepEqual(
        claude.map((model) => model.slug),
        ["claudeAgent-model"],
      );
    }));
  it("resolves adapters and routing metadata from provider instances", () =>
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry;
      const claudeInstanceId = defaultInstanceIdForDriver(CLAUDE_AGENT_DRIVER);

      const adapter = yield* registry.getByInstance(claudeInstanceId);
      assert.strictEqual(adapter, fakeClaudeAdapter);

      const info = yield* registry.getInstanceInfo(claudeInstanceId);
      assert.deepStrictEqual(info, {
        instanceId: claudeInstanceId,
        driverKind: CLAUDE_AGENT_DRIVER,
        displayName: undefined,
        accentColor: undefined,
        enabled: true,
        continuationIdentity: {
          driverKind: CLAUDE_AGENT_DRIVER,
          continuationKey: "claudeAgent:instance:claudeAgent",
        },
      });

      const instances = yield* registry.listInstances();
      assert.deepStrictEqual(instances, [
        defaultInstanceIdForDriver(CODEX_DRIVER),
        claudeInstanceId,
      ]);

      const providers = yield* registry.listProviders();
      assert.deepStrictEqual(providers, [CODEX_DRIVER, CLAUDE_AGENT_DRIVER]);
    }));
});

it.layer(fakeInstanceRegistryLayer)("passive model inventory", (it) => {
  it("reads the current owner without applying settings or waiting for an in-flight refresh", () =>
    Effect.gen(function* () {
      const instances = yield* ProviderInstanceRegistry;
      const instance = makeFakeInstance("codex", fakeCodexAdapter);
      const { instanceId } = instance;
      const initial = yield* instance.snapshot.getSnapshot;
      const refreshed = {
        ...initial,
        models: initial.models.map((model) => ({ ...model, slug: "updated" })),
      };
      const settings = yield* Ref.make(1);
      const reads = yield* Ref.make(0);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const snapshot = yield* makeManagedServerProvider<number>({
        maintenanceCapabilities: instance.snapshot.maintenanceCapabilities,
        getSettings: Ref.update(reads, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(settings)),
        ),
        streamSettings: Stream.never,
        haveSettingsChanged: (previous, next) => previous !== next,
        initialSnapshot: () => Effect.succeed(initial),
        checkProvider: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(refreshed),
        ),
        refreshInterval: null,
        probePolicy: { initialRefresh: "external" },
      });
      const current = yield* Ref.make<ProviderInstance | undefined>({ ...instance, snapshot });
      const registry = yield* Effect.service(ProviderAdapterRegistry).pipe(
        Effect.provide(
          Layer.provide(
            ProviderAdapterRegistryLive,
            Layer.succeed(ProviderInstanceRegistry, {
              ...instances,
              getInstance: (id) =>
                id === instanceId ? Ref.get(current) : Effect.succeed(undefined),
            }),
          ),
        ),
      );

      yield* Ref.set(settings, 2);
      const readsAtStart = yield* Ref.get(reads);
      assert.deepEqual(yield* registry.getModels(instanceId), initial.models);
      assert.strictEqual(yield* Ref.get(reads), readsAtStart);
      const refresh = yield* Effect.forkChild(snapshot.refresh);
      yield* Deferred.await(started);
      const readsDuringRefresh = yield* Ref.get(reads);
      assert.deepEqual(yield* registry.getModels(instanceId), initial.models);
      assert.strictEqual(yield* Ref.get(reads), readsDuringRefresh);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(refresh);
      assert.deepEqual(yield* registry.getModels(instanceId), refreshed.models);

      // An owner replacement can reuse the same instance ID and expose different models.
      yield* Ref.set(current, {
        ...instance,
        snapshot: {
          ...instance.snapshot,
          getCurrentSnapshot: Effect.succeed(initial),
          getSnapshot: Effect.die("passive reads cannot probe a replacement"),
        },
      });
      assert.deepEqual(yield* registry.getModels(instanceId), initial.models);
      yield* Ref.set(current, undefined);
      const missing = yield* Effect.flip(registry.getModels(instanceId));
      assert.instanceOf(missing, ProviderUnsupportedError);
      assert.strictEqual(missing.provider, instanceId);
    }).pipe(Effect.scoped));
});
