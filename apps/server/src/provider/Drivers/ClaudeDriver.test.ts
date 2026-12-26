import { describe, expect, it } from "@effect/vitest";
import { vi } from "vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderInstanceConfig,
  type ServerSettings,
} from "@cafecode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import { ServerConfig } from "../../config.ts";
import { claudeCommandsConfigurationKey } from "../claudeCommands.ts";
import { readBoundProviderCommands } from "../providerCommandsSubscription.ts";
import { deterministicProviderProbePhaseOffsetMs } from "../providerProbePolicy.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import type { ClaudeAdapterLiveOptions } from "../Layers/ClaudeAdapter.ts";
import type { ClaudeCapabilitiesResult } from "../Layers/ClaudeProvider.ts";
import { mergeProviderSnapshot } from "../Layers/ProviderRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../Layers/ProviderInstanceRegistryHydration.ts";
import { makeProviderInstanceRegistry } from "../Layers/ProviderInstanceRegistryLive.ts";
import { ClaudeDriver } from "./ClaudeDriver.ts";

type ProbeClaudeCapabilitiesFn =
  (typeof import("../Layers/ClaudeProvider.ts"))["probeClaudeCapabilities"];
let probeCapabilitiesOverride: ProbeClaudeCapabilitiesFn | undefined;
let getModelCapabilities: ClaudeAdapterLiveOptions["getModelCapabilities"];

vi.mock("../Layers/ClaudeProvider.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../Layers/ClaudeProvider.ts")>();
  return {
    ...actual,
    probeClaudeCapabilities: ((settings, environment) =>
      probeCapabilitiesOverride
        ? probeCapabilitiesOverride(settings, environment)
        : actual.probeClaudeCapabilities(settings, environment)) as ProbeClaudeCapabilitiesFn,
  };
});

vi.mock("../Layers/ClaudeAdapter.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../Layers/ClaudeAdapter.ts")>();
  return {
    ...actual,
    makeClaudeAdapter: (
      settings: Parameters<typeof actual.makeClaudeAdapter>[0],
      options?: Parameters<typeof actual.makeClaudeAdapter>[1],
    ) => {
      getModelCapabilities = options?.getModelCapabilities;
      return actual.makeClaudeAdapter(settings, {
        ...options,
        createQuery: () => {
          let resolveEnd: (() => void) | undefined;
          const ended = new Promise<void>((resolve) => {
            resolveEnd = resolve;
          });
          return {
            [Symbol.asyncIterator]: () => ({
              next: async () => {
                await ended;
                return { done: true as const, value: undefined };
              },
            }),
            supportedCommands: async () => [{ name: "plugin:Review", description: "Review code" }],
            interrupt: async () => undefined,
            setModel: async () => undefined,
            applyFlagSettings: async () => undefined,
            setPermissionMode: async () => undefined,
            setMaxThinkingTokens: async () => undefined,
            close: () => {
              resolveEnd?.();
            },
            waitForExit: () => ended,
          };
        },
      });
    },
  };
});

const TestHttpClientLive = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

describe("ClaudeDriver command catalog configuration key", () => {
  it.effect(
    "matches the saved envelope key for a private-home Claude account after profile admission",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "claude-driver-a1-" });
        const workspaceDir = path.join(tmpDir, "workspace");
        yield* fs.makeDirectory(workspaceDir, { recursive: true });
        const instanceId = ProviderInstanceId.make("claude_private");
        const entry: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          nativeHomeMode: "private",
          accountGeneration: "6d846290-0ad8-43b3-b761-208b4506d261",
          environment: [{ name: "CAFE_TEST_MARKER", value: "alpha", sensitive: false }],
          config: {
            binaryPath: path.join(tmpDir, "absent-claude"),
            homePath: "",
          },
        };
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [instanceId]: entry,
          },
        };
        const configMap = deriveProviderInstanceConfigMap(settings);

        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap,
          profile: { baseDir: tmpDir, dataProfile: "production" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(tmpDir, tmpDir),
              Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
              TestHttpClientLive,
            ),
          ),
        );

        const claude = yield* registry.getInstance(instanceId);
        expect(claude).toBeDefined();

        // Confirm profile admission actually rewrote homePath to the private home.
        const snapshot = yield* claude!.snapshot.getSnapshot;
        expect(snapshot.continuation?.groupKey).toContain(
          path.join(tmpDir, "provider-homes", "claudeAgent"),
        );

        const threadId = ThreadId.make("thread-private-a1");
        const session = yield* claude!.adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: instanceId,
          cwd: workspaceDir,
          runtimeMode: "full-access",
        });

        const expectedKey = claudeCommandsConfigurationKey({
          config: entry.config ?? {},
          enabled: entry.enabled,
          environment: entry.environment,
          nativeHomeMode: entry.nativeHomeMode,
          accountGeneration: entry.accountGeneration,
          debugStateSharing: entry.debugStateSharing,
        });
        expect(session.commandCatalogConfigurationKey).toBe(expectedKey);

        const catalog = yield* readBoundProviderCommands(
          {
            threadId,
            instanceId,
            runtimeId: session.subagentRuntimeId!,
          },
          Effect.succeed({
            cwd: workspaceDir,
            configuration: expectedKey,
          }),
          claude!.adapter.listSessions(),
        );
        expect(catalog.status).not.toBe("unavailable");

        // Changing runtime settings/env/mode/generation invalidates the old session key.
        for (const mutated of [
          { ...entry, config: { binaryPath: path.join(tmpDir, "other-claude"), homePath: "" } },
          {
            ...entry,
            environment: [{ name: "CAFE_TEST_MARKER", value: "beta", sensitive: false }],
          },
          { ...entry, accountGeneration: "2b12685f-1d6d-4335-a564-2a305a1fbe33" },
          { ...entry, nativeHomeMode: "existing" as const },
        ]) {
          const mutatedKey = claudeCommandsConfigurationKey({
            config: mutated.config ?? {},
            enabled: mutated.enabled,
            environment: mutated.environment,
            nativeHomeMode: mutated.nativeHomeMode,
            accountGeneration: mutated.accountGeneration,
            debugStateSharing: mutated.debugStateSharing,
          });
          expect(mutatedKey).not.toBe(expectedKey);
          const staleCatalog = yield* readBoundProviderCommands(
            {
              threadId,
              instanceId,
              runtimeId: session.subagentRuntimeId!,
            },
            Effect.succeed({
              cwd: workspaceDir,
              configuration: mutatedKey,
            }),
            claude!.adapter.listSessions(),
          );
          expect(staleCatalog).toEqual({ status: "unavailable", commands: [] });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("matches the saved envelope key for a Debug-profile private Claude account", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "claude-driver-debug-a1-" });
      const workspaceDir = path.join(tmpDir, "workspace");
      yield* fs.makeDirectory(workspaceDir, { recursive: true });
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          ...DEFAULT_SERVER_SETTINGS.providers,
          claudeAgent: {
            ...DEFAULT_SERVER_SETTINGS.providers.claudeAgent,
            enabled: true,
            binaryPath: path.join(tmpDir, "absent-claude"),
            homePath: "",
          },
        },
      };
      const configMap = deriveProviderInstanceConfigMap(settings);

      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [ClaudeDriver],
        configMap,
        profile: { baseDir: tmpDir, dataProfile: "debug" },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(tmpDir, tmpDir),
            Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
            TestHttpClientLive,
          ),
        ),
      );

      const claude = yield* registry.getInstance(instanceId);
      expect(claude).toBeDefined();
      const snapshot = yield* claude!.snapshot.getSnapshot;
      expect(snapshot.continuation?.groupKey).toContain(
        path.join(tmpDir, "provider-homes", "claudeAgent"),
      );

      const session = yield* claude!.adapter.startSession({
        threadId: ThreadId.make("thread-debug-a1"),
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        cwd: workspaceDir,
        runtimeMode: "full-access",
      });

      const expectedKey = claudeCommandsConfigurationKey({
        config: settings.providers.claudeAgent,
        enabled: true,
      });
      expect(session.commandCatalogConfigurationKey).toBe(expectedKey);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("ClaudeDriver continuation group key", () => {
  it.effect(
    "separates accounts differing only by CLAUDE_CONFIG_DIR while keeping private-home keys byte-for-byte unchanged",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "claude-driver-a4-" });
        const sharedHome = path.join(tmpDir, "shared-home");
        const configA = path.join(tmpDir, "config-a");
        const configB = path.join(tmpDir, "config-b");
        const idDefault = ProviderInstanceId.make("claude_default");
        const idA = ProviderInstanceId.make("claude_config_a");
        const idB = ProviderInstanceId.make("claude_config_b");
        const idPrivate = ProviderInstanceId.make("claude_private_a4");

        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [idDefault]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { binaryPath: path.join(tmpDir, "absent-claude"), homePath: sharedHome },
            },
            [idA]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              environment: [
                { name: "CLAUDE_CONFIG_DIR", value: configA, sensitive: false },
                { name: "ANTHROPIC_API_KEY", value: "secret-canary-a", sensitive: true },
              ],
              config: { binaryPath: path.join(tmpDir, "absent-claude"), homePath: sharedHome },
            },
            [idB]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              environment: [
                { name: "CLAUDE_CONFIG_DIR", value: configB, sensitive: false },
                { name: "ANTHROPIC_API_KEY", value: "secret-canary-b", sensitive: true },
              ],
              config: { binaryPath: path.join(tmpDir, "absent-claude"), homePath: sharedHome },
            },
            [idPrivate]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              nativeHomeMode: "private",
              accountGeneration: "6d846290-0ad8-43b3-b761-208b4506d261",
              config: { binaryPath: path.join(tmpDir, "absent-claude"), homePath: "" },
            },
          },
        };

        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: deriveProviderInstanceConfigMap(settings),
          profile: { baseDir: tmpDir, dataProfile: "production" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(tmpDir, tmpDir),
              Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
              TestHttpClientLive,
            ),
          ),
        );

        const defaultInstance = (yield* registry.getInstance(idDefault))!;
        const instanceA = (yield* registry.getInstance(idA))!;
        const instanceB = (yield* registry.getInstance(idB))!;
        const privateInstance = (yield* registry.getInstance(idPrivate))!;

        const defaultSnap = yield* defaultInstance.snapshot.getSnapshot;
        const snapA = yield* instanceA.snapshot.getSnapshot;
        const snapB = yield* instanceB.snapshot.getSnapshot;
        const privateSnap = yield* privateInstance.snapshot.getSnapshot;

        // No override keeps exact claude:home:<resolvedHome> key.
        expect(defaultSnap.continuation?.groupKey).toBe(`claude:home:${path.resolve(sharedHome)}`);
        expect(defaultInstance.continuationIdentity.continuationKey).toBe(
          `claude:home:${path.resolve(sharedHome)}`,
        );

        // Private-home accounts have CLAUDE_CONFIG_DIR=<privateHome>/.claude and must keep claude:home:<privateHome>.
        expect(privateSnap.continuation?.groupKey).toMatch(/^claude:home:/);
        expect(privateSnap.continuation?.groupKey).toContain(
          path.join(tmpDir, "provider-homes", "claudeAgent"),
        );
        expect(privateInstance.continuationIdentity.continuationKey).toBe(
          privateSnap.continuation?.groupKey,
        );

        // Accounts separated only by CLAUDE_CONFIG_DIR get distinct keys without leaking raw env.
        expect(snapA.continuation?.groupKey).toBe(
          `claude:home:${path.resolve(sharedHome)}:config:${path.resolve(configA)}`,
        );
        expect(snapB.continuation?.groupKey).toBe(
          `claude:home:${path.resolve(sharedHome)}:config:${path.resolve(configB)}`,
        );
        expect(instanceA.continuationIdentity.continuationKey).toBe(snapA.continuation?.groupKey);
        expect(instanceB.continuationIdentity.continuationKey).toBe(snapB.continuation?.groupKey);
        expect(snapA.continuation?.groupKey).not.toBe(snapB.continuation?.groupKey);
        expect(snapA.continuation?.groupKey).not.toBe(defaultSnap.continuation?.groupKey);
        expect(snapA.continuation?.groupKey).not.toContain("secret-canary");
        expect(snapB.continuation?.groupKey).not.toContain("secret-canary");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

function authenticatedClaude(email: string): ClaudeCapabilitiesResult {
  return {
    kind: "success",
    capabilities: {
      email,
      subscriptionType: "max",
      tokenSource: "oauth",
      apiProvider: "firstParty",
      slashCommands: [{ name: "native-review" }],
      models: [
        { value: "native-only", displayName: "Native only" },
        { value: "claude-opus-5-6", displayName: "Opus", supportsFastMode: false },
      ],
    },
  };
}

const probeInstanceId = ProviderInstanceId.make("claude_periodic_ttl_test");

const makeProbeDriver = (version: () => string, versionDelay = 0) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "claude-driver-ttl-" });
    const customHome = path.join(tmpDir, "claude-home");
    // A native Windows path reaches the fake spawner without a PATH search for a real executable.
    const mockBinary = path.join(
      tmpDir,
      process.platform === "win32" ? "mock-claude.exe" : "mock-claude",
    );
    const encoder = new TextEncoder();

    const spawner = ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        if (versionDelay) yield* Effect.sleep(Duration.millis(versionDelay));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(version() + " (Claude Code)\n")),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );

    return yield* ClaudeDriver.create({
      instanceId: probeInstanceId,
      displayName: "Claude",
      enabled: true,
      environment: [],
      config: {
        ...ClaudeDriver.defaultConfig(),
        binaryPath: mockBinary,
        homePath: customHome,
      },
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(tmpDir, tmpDir),
          Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          TestHttpClientLive,
        ),
      ),
    );
  });

describe("ClaudeDriver periodic capabilities probe TTL", () => {
  it.effect(
    "requires a real successful check, tolerates two deadlines and expires discovery on the third",
    () =>
      Effect.gen(function* () {
        let probes = 0;
        let result: ClaudeCapabilitiesResult = { kind: "timeout" };
        probeCapabilitiesOverride = () =>
          Effect.sync(() => {
            probes++;
            return result;
          });
        const { snapshot } = yield* makeProbeDriver(() => "2.1.358");
        const cold = yield* snapshot.refresh;
        expect(cold.auth.status).toBe("unknown");
        expect(cold.status).toBe("warning");
        expect(cold.probePhases?.at(-1)?.outcome).toBe("timeout");
        result = authenticatedClaude("first@example.test");
        const initial = yield* snapshot.refresh;
        expect(initial.auth.status).toBe("authenticated");

        // Miss a manual check just before the next periodic tick. That tick
        // must launch another query, not replay the previous missed deadline.
        const period = 300_000;
        yield* TestClock.adjust(
          period + deterministicProviderProbePhaseOffsetMs(probeInstanceId, period) - 1_000,
        );
        result = { kind: "timeout" };
        const first = yield* snapshot.refresh;
        expect(probes).toBe(3);
        yield* TestClock.adjust(1_000);
        const second = yield* snapshot.getCurrentSnapshot!;
        expect(probes).toBe(4);
        for (const retained of [first, second]) {
          expect(retained.auth).toEqual(initial.auth);
          expect(retained.models).toBe(initial.models);
          expect(retained.checkedAt).toBe(initial.checkedAt);
          expect(retained.status).toBe("ready");
        }
        expect(second.probeDiagnostics?.consecutiveInconclusiveCount).toBe(2);
        const older = {
          ...initial,
          auth: { ...initial.auth, email: "older@example.test" },
          models: [],
          slashCommands: [],
        };
        const published = mergeProviderSnapshot(older, second);
        expect(published.auth).toEqual(initial.auth);
        expect(published.models).toEqual(initial.models);
        expect(published.slashCommands).toEqual(initial.slashCommands);
        yield* TestClock.adjust(1);
        const third = yield* snapshot.refresh;
        expect(third.probeDiagnostics?.consecutiveInconclusiveCount).toBe(3);
        for (const exposed of [third, mergeProviderSnapshot(second, third)]) {
          expect(exposed.status).toBe("warning");
          expect(exposed.auth).toEqual({ status: "unknown" });
          expect(exposed.message).toContain("timed out");
          expect(exposed.models.some((model) => model.slug === "native-only")).toBe(false);
          expect(exposed.slashCommands).toEqual([]);
        }
        expect(
          (yield* getModelCapabilities!("claude-opus-5-6")).optionDescriptors?.some(
            (descriptor) => descriptor.id === "fastMode",
          ),
        ).toBe(true);
        result = authenticatedClaude("new@example.test");
        const recovered = yield* snapshot.refresh;
        expect(recovered.auth.email).toBe("new@example.test");
        expect(recovered.probeDiagnostics?.consecutiveInconclusiveCount).toBe(0);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            probeCapabilitiesOverride = undefined;
          }),
        ),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "never treats a changed CLI, rejected login, SDK error or missing account as a transient timeout",
    () =>
      Effect.gen(function* () {
        let version = "2.1.358";
        const { snapshot } = yield* makeProbeDriver(() => version);
        const refresh = (result: ClaudeCapabilitiesResult) => {
          probeCapabilitiesOverride = () => Effect.succeed(result);
          return snapshot.refresh;
        };
        const healthy = authenticatedClaude("known@example.test");
        yield* refresh(healthy);
        version = "2.1.301";
        const downgraded = yield* refresh({ kind: "timeout" });
        expect(downgraded.status).toBe("warning");
        expect(downgraded.auth.status).toBe("unknown");
        expect(downgraded.models.some((row) => row.slug === "claude-opus-5-6")).toBe(false);

        const empty = {
          email: undefined,
          tokenSource: undefined,
          subscriptionType: undefined,
          slashCommands: [],
          models: [{ value: "claude-opus-5-6", displayName: "Opus", supportsFastMode: false }],
        };
        version = "2.1.358";
        yield* refresh(healthy);
        const missing = yield* refresh({ kind: "success", capabilities: empty });
        expect(missing.status).toBe("warning");
        expect(missing.auth.status).toBe("unknown");
        expect(missing.probePhases?.at(-1)?.outcome).toBe("success");
        expect(
          (yield* getModelCapabilities!("claude-opus-5-6")).optionDescriptors?.some(
            (descriptor) => descriptor.id === "fastMode",
          ),
        ).toBe(false);
        const afterMissing = yield* refresh({ kind: "timeout" });
        expect(afterMissing.auth.status).toBe("unknown");
        expect(afterMissing.status).toBe("warning");
        yield* refresh(healthy);
        const failed = yield* refresh({ kind: "error" });
        expect(failed.status).toBe("warning");
        expect(failed.auth.status).toBe("unknown");
        expect(failed.probePhases?.at(-1)?.outcome).toBe("error");
        yield* refresh(healthy);
        yield* refresh({ kind: "timeout" });
        const signedOut = yield* refresh({
          kind: "success",
          capabilities: { ...empty, apiProvider: "firstParty", tokenSource: "none" },
        });
        expect(signedOut.status).toBe("error");
        expect(signedOut.auth.status).toBe("unauthenticated");
        expect(signedOut.probeDiagnostics?.consecutiveInconclusiveCount).toBe(0);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            probeCapabilitiesOverride = undefined;
          }),
        ),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "refreshes capabilities on every 5-minute periodic tick and recovers from a timed-out probe on the next tick",
    () =>
      Effect.gen(function* () {
        const refreshIntervalMs = 5 * 60_000;
        const phaseOffsetMs = deterministicProviderProbePhaseOffsetMs(
          probeInstanceId,
          refreshIntervalMs,
        );
        let probeCalls = 0;
        const scriptedProbes: ReadonlyArray<{
          readonly durationMs: number;
          readonly email?: string;
        }> = [
          { durationMs: 1_000, email: "initial@example.test" },
          { durationMs: 8_000 }, // timed-out capabilities probe
          { durationMs: 1_000, email: "recovered@example.test" },
          { durationMs: 1_000, email: "refreshed@example.test" },
          { durationMs: 1_000, email: "manual@example.test" },
        ];
        probeCapabilitiesOverride = () =>
          Effect.gen(function* () {
            const index = probeCalls++;
            const step = scriptedProbes[index] ?? {
              durationMs: 1_000,
              email: `extra-${index}@example.test`,
            };
            yield* Effect.sleep(Duration.millis(step.durationMs));
            return step.email === undefined
              ? { kind: "timeout" as const }
              : authenticatedClaude(step.email);
          });

        const claude = yield* makeProbeDriver(() => "2.1.358", 50);

        // External initial refresh policy: nothing runs until refresh is admitted.
        expect(probeCalls).toBe(0);

        // Initial refresh runs Call 1 (50ms --version + 1000ms capabilities probe).
        const initialFiber = yield* claude.snapshot.refresh.pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.millis(1_050));
        const initial = yield* Fiber.join(initialFiber);
        expect(probeCalls).toBe(1);
        expect(initial.status).toBe("ready");
        expect(initial.auth.email).toBe("initial@example.test");

        // Periodic tick 1 fires at 5m + deterministic phase offset after initial refresh.
        yield* TestClock.adjust(Duration.millis(refreshIntervalMs + phaseOffsetMs - 1_000));
        expect(probeCalls).toBe(1);
        yield* TestClock.adjust(Duration.millis(1_000 + 50 + 8_000));
        expect(probeCalls).toBe(2);
        const afterTimeout = yield* claude.snapshot.getCurrentSnapshot!;
        expect(afterTimeout.status).toBe("ready");
        expect(afterTimeout.auth).toEqual(initial.auth);
        expect(afterTimeout.checkedAt).toBe(initial.checkedAt);
        expect(afterTimeout.message).toBeUndefined();
        expect(afterTimeout.probeDiagnostics).toMatchObject({
          lastOutcome: "inconclusive",
          consecutiveInconclusiveCount: 1,
        });
        expect(afterTimeout.probePhases).toEqual([
          { phase: "version", outcome: "success", durationMs: 50 },
          { phase: "login-status", outcome: "timeout", durationMs: 8_000 },
        ]);
        expect(afterTimeout.models).toEqual(initial.models);
        expect(afterTimeout.slashCommands).toEqual([{ name: "native-review" }]);
        expect(afterTimeout.models.some((model) => model.slug === "native-only")).toBe(true);
        expect(
          (yield* getModelCapabilities!("claude-opus-5-6")).optionDescriptors?.some(
            (descriptor) => descriptor.id === "fastMode",
          ),
        ).toBe(false);

        // Periodic tick 2 fires 5 minutes after tick 1's fixed grid start.
        // Because tick 1 spent 8_050ms probing, tick 2 arrives 291_950ms later;
        // it must miss the cache and recover immediately on the 5-minute cadence.
        yield* TestClock.adjust(Duration.millis(refreshIntervalMs - 8_050 + 1_050));
        expect(probeCalls).toBe(3);
        const afterRecovery = yield* claude.snapshot.getCurrentSnapshot!;
        expect(afterRecovery.status).toBe("ready");
        expect(afterRecovery.auth.email).toBe("recovered@example.test");
        expect(afterRecovery.probeDiagnostics?.consecutiveInconclusiveCount).toBe(0);

        // Periodic tick 3 fires 5 minutes after tick 2's fixed grid start and refreshes again.
        yield* TestClock.adjust(Duration.millis(refreshIntervalMs - 1_050 + 1_050));
        expect(probeCalls).toBe(4);
        const afterThirdTick = yield* claude.snapshot.getCurrentSnapshot!;
        expect(afterThirdTick.status).toBe("ready");
        expect(afterThirdTick.auth.email).toBe("refreshed@example.test");

        // Manual refresh 30 seconds before tick 4 invalidates the cache immediately.
        yield* TestClock.adjust(Duration.millis(refreshIntervalMs - 1_050 - 30_000));
        const manualFiber = yield* claude.snapshot.refresh.pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.millis(1_050));
        const afterManual = yield* Fiber.join(manualFiber);
        expect(probeCalls).toBe(5);
        expect(afterManual.auth.email).toBe("manual@example.test");

        // Tick 4 arrives ~29 seconds after the manual refresh and reuses its bounded cache entry.
        yield* TestClock.adjust(Duration.millis(30_000));
        expect(probeCalls).toBe(5);
        const afterCoalescedTick = yield* claude.snapshot.getCurrentSnapshot!;
        expect(afterCoalescedTick.auth.email).toBe("manual@example.test");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            probeCapabilitiesOverride = undefined;
          }),
        ),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
  );
});

const decodeControlRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ request_id: Schema.String })),
);
const encodeControlResponse = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe("ClaudeDriver account changes", () => {
  it.effect(
    "retires a reading on a successful login even if the following account probe is inconclusive",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "claude-driver-login-" });
        const customHome = path.join(tmpDir, "claude-home");
        // A native Windows path reaches the fake spawner without a PATH search for a real executable.
        const mockBinary = path.join(
          tmpDir,
          process.platform === "win32" ? "mock-claude.exe" : "mock-claude",
        );
        const instanceId = ProviderInstanceId.make("claude_login_quota_test");
        const encoder = new TextEncoder();

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            let output = "2.1.301 (Claude Code)\n";
            if (command._tag === "StandardCommand" && Stream.isStream(command.options.stdin)) {
              const request = new TextDecoder().decode(
                Option.getOrThrow(yield* Stream.runHead(command.options.stdin)),
              );
              const { request_id } = decodeControlRequest(request);
              output =
                encodeControlResponse({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id,
                    response: {
                      rate_limits_available: true,
                      rate_limits: {
                        five_hour: {
                          utilization: 57,
                          resets_at: "2026-10-16T22:40:00.143878+00:00",
                        },
                      },
                    },
                  },
                }) + "\n";
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode(output)),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            });
          }),
        );

        probeCapabilitiesOverride = () =>
          Effect.succeed(authenticatedClaude("previous@example.test"));
        const claude = yield* ClaudeDriver.create({
          instanceId,
          displayName: "Claude",
          enabled: true,
          environment: [],
          config: {
            ...ClaudeDriver.defaultConfig(),
            binaryPath: mockBinary,
            homePath: customHome,
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(tmpDir, tmpDir),
              Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              TestHttpClientLive,
            ),
          ),
        );

        const previous = yield* claude.snapshot.refresh;
        expect(previous.auth.email).toBe("previous@example.test");
        const before = yield* claude.readAccountQuota!;
        expect(before.report).not.toBeNull();
        expect(before.isCurrent?.()).toBe(true);
        probeCapabilitiesOverride = () => Effect.succeed({ kind: "timeout" });
        expect(yield* claude.adapter.login!()).toBe("authenticated");
        const current = yield* claude.snapshot.getCurrentSnapshot!;
        for (const snapshot of [current, mergeProviderSnapshot(previous, current)]) {
          expect(snapshot.status).toBe("warning");
          expect(snapshot.auth).toEqual({ status: "unknown" });
          expect(snapshot.models.some((model) => model.slug === "native-only")).toBe(false);
          expect(snapshot.slashCommands).toEqual([]);
        }
        expect(before.isCurrent?.()).toBe(false);
        expect((yield* claude.readAccountQuota!).report).toBeNull();
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            probeCapabilitiesOverride = undefined;
          }),
        ),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
  );
});
