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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import { ServerConfig } from "../../config.ts";
import { claudeCommandsConfigurationKey } from "../claudeCommands.ts";
import { readBoundProviderCommands } from "../providerCommandsSubscription.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { deriveProviderInstanceConfigMap } from "../Layers/ProviderInstanceRegistryHydration.ts";
import { makeProviderInstanceRegistry } from "../Layers/ProviderInstanceRegistryLive.ts";
import { ClaudeDriver } from "./ClaudeDriver.ts";

vi.mock("../Layers/ClaudeAdapter.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../Layers/ClaudeAdapter.ts")>();
  return {
    ...actual,
    makeClaudeAdapter: (
      settings: Parameters<typeof actual.makeClaudeAdapter>[0],
      options?: Parameters<typeof actual.makeClaudeAdapter>[1],
    ) =>
      actual.makeClaudeAdapter(settings, {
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
      }),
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
