// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { afterEach, describe, it, assert } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderInstallError,
  ServerProviderUpdateError,
  type ProviderInstanceConfigMap,
  type ServerProvider,
  type ServerProviderInstallState,
  type ServerProviderUpdateState,
  type ServerSettings,
} from "@cafecode/contracts";
import { applyServerSettingsPatch } from "@cafecode/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import {
  ProviderRegistry,
  type ProviderMaintenanceActionInput,
  type ProviderRegistryShape,
} from "./Services/ProviderRegistry.ts";
import { ProviderInstanceRegistryMutator } from "./Services/ProviderInstanceRegistryMutator.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { readActiveManagedProviderRecordSync } from "./managedProviderInstaller.ts";
import { resolveManagedProvidersRoot } from "./managedProviderRuntime.ts";
import {
  clearLatestProviderVersionCacheForTests,
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  resolveLatestProviderVersion,
  type ProviderMaintenanceCapabilities,
} from "./providerMaintenance.ts";
import { CLAUDE_PROVIDER_MAINTENANCE } from "./claudeMaintenance.ts";
import {
  GEMINI_HOMEBREW_CASK_API_URL,
  GEMINI_RELEASE_MANIFEST_BASE_URL,
  resolveGeminiMaintenanceCapabilities,
} from "./geminiMaintenance.ts";

const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);
const isServerProviderInstallError = Schema.is(ServerProviderInstallError);

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const GEMINI_DRIVER = ProviderDriverKind.make("gemini");
const GROK_DRIVER = ProviderDriverKind.make("grok");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const GEMINI_INSTANCE_ID = ProviderInstanceId.make("gemini");
const encoder = new TextEncoder();

function buildTarHeader(input: {
  readonly name: string;
  readonly size: number;
  readonly mode?: number;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  const writeString = (value: string, start: number, length: number) => {
    Buffer.from(value, "utf8").copy(header, start, 0, length);
  };
  writeString(input.name, 0, 100);
  writeString((input.mode ?? 0o755).toString(8).padStart(7, "0") + "\0", 100, 8);
  writeString("0000000\0", 108, 8);
  writeString("0000000\0", 116, 8);
  writeString(input.size.toString(8).padStart(11, "0") + "\0", 124, 12);
  writeString("00000000000\0", 136, 12);
  header.fill(32, 148, 156);
  writeString("0", 156, 1);
  writeString("ustar\0", 257, 6);
  writeString("00", 263, 2);
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i]!;
  writeString(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return header;
}

function makeTarGzFixture(
  entries: ReadonlyArray<{ readonly name: string; readonly content: string }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const payload = Buffer.from(entry.content, "utf8");
    chunks.push(buildTarHeader({ name: entry.name, size: payload.byteLength }));
    if (payload.byteLength > 0) {
      chunks.push(payload);
      const remainder = payload.byteLength % 512;
      if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function makeManagedClaudeHttpClient(
  version: string,
  options?: {
    readonly tamperDigest?: boolean;
    readonly onTarballRequest?: () => Effect.Effect<void>;
  },
) {
  const binaryEntry = process.platform === "win32" ? "package/claude.exe" : "package/claude";
  const archive = makeTarGzFixture([
    { name: binaryEntry, content: `#!/bin/sh\necho ${version}\n` },
  ]);
  const digestBytes = options?.tamperDigest ? Buffer.from("tampered-payload") : archive;
  const integrity = `sha512-${createHash("sha512").update(digestBytes).digest("base64")}`;
  const allPlatforms = [
    "darwin-arm64",
    "darwin-x64",
    "linux-x64",
    "linux-arm64",
    "linux-x64-musl",
    "linux-arm64-musl",
    "win32-x64",
    "win32-arm64",
  ];
  const optionalDependencies = Object.fromEntries(
    allPlatforms.map((suffix) => [`@anthropic-ai/claude-code-${suffix}`, version]),
  );
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.url.endsWith(".tgz")) {
        return (options?.onTarballRequest?.() ?? Effect.void).pipe(
          Effect.as(
            HttpClientResponse.fromWeb(
              request,
              new Response(new Uint8Array(archive), { status: 200 }),
            ),
          ),
        );
      }
      if (request.url.endsWith("/latest")) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              name: "@anthropic-ai/claude-code",
              version,
              optionalDependencies,
            }),
          ),
        );
      }
      const encodedMatch = request.url.match(/%40anthropic-ai%2F(claude-code-[^/]+)\//);
      const nativeUnscoped = encodedMatch?.[1] ?? `claude-code-${process.platform}-${process.arch}`;
      const nativePackage = `@anthropic-ai/${nativeUnscoped}`;
      const tarballUrl = `https://registry.npmjs.org/${nativePackage}/-/${nativeUnscoped}-${version}.tgz`;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            name: nativePackage,
            version,
            os: [process.platform],
            cpu: [process.arch],
            dist: { tarball: tarballUrl, integrity },
          }),
        ),
      );
    }),
  );
}

function makeManagedGeminiHttpClient(version: string) {
  const payload =
    process.platform === "win32"
      ? Buffer.from(`MZ-gemini-${version}`)
      : makeTarGzFixture([{ name: "antigravity", content: `#!/bin/sh\necho ${version}\n` }]);
  const sha512 = createHash("sha512").update(payload).digest("hex");
  const ext = process.platform === "win32" ? ".exe" : ".tar.gz";
  const artifactUrl = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}/antigravity${ext}`;
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.url === artifactUrl) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(new Uint8Array(payload), { status: 200 }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ version, url: artifactUrl, sha512 })),
      );
    }),
  );
}

function makeInMemoryServerSettingsLayer(initial: ServerSettings = DEFAULT_SERVER_SETTINGS) {
  const settingsRef = Ref.makeUnsafe(initial);
  const service = {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.get(settingsRef),
    updateSettings: (patch: Parameters<typeof applyServerSettingsPatch>[1]) =>
      Ref.updateAndGet(settingsRef, (current) => applyServerSettingsPatch(current, patch)),
    updateSettingsWith: (
      prepare: (
        current: ServerSettings,
      ) => Effect.Effect<Parameters<typeof applyServerSettingsPatch>[1]>,
    ) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(settingsRef);
        const patch = yield* prepare(current);
        return yield* Ref.updateAndGet(settingsRef, (latest) =>
          applyServerSettingsPatch(latest, patch),
        );
      }),
    streamChanges: Stream.empty,
  };
  return {
    settingsRef,
    layer: Layer.succeed(ServerSettingsService, service as never),
  };
}

afterEach(() => {
  clearLatestProviderVersionCacheForTests();
});

// Mock-spawner tests use explicit absolute `.exe` spellings on Windows so
// command preparation stays independent of host PATH lookups and batch escaping.
const mockUpdateExecutable = (name: string) =>
  process.platform === "win32" ? `C:\\cafecode-fixture-missing\\${name}.exe` : name;

function lifecycleFor(provider: ProviderDriverKind): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider,
    packageName: provider === CLAUDE_DRIVER ? "@anthropic-ai/claude-code" : "@openai/codex",
    updateExecutable: mockUpdateExecutable("npm"),
    updateArgs:
      provider === CLAUDE_DRIVER
        ? ["install", "-g", "@anthropic-ai/claude-code@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseProvider: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: "0.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseClaudeProvider: ServerProvider = {
  ...baseProvider,
  instanceId: CLAUDE_INSTANCE_ID,
  driver: CLAUDE_DRIVER,
};

const latestVersionHttpClient = (
  version: string,
  options?: {
    readonly nativePackageAvailable?: boolean;
    readonly failVersionAdvisory?: boolean;
  },
) => {
  let nativeManifestRead = false;
  const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  const platformSuffix = `${process.platform}-${process.arch}`;
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const isLatestRequest = request.url.endsWith("/latest");
      const selectedVersion = isLatestRequest ? version : `${version}-${platformSuffix}`;
      const status = !isLatestRequest && options?.nativePackageAvailable === false ? 404 : 200;
      const payload =
        isLatestRequest && nativeManifestRead && options?.failVersionAdvisory
          ? {}
          : {
              name: "@openai/codex",
              version: selectedVersion,
              optionalDependencies: {
                [`@openai/codex-${platformSuffix}`]: `npm:@openai/codex@${version}-${platformSuffix}`,
              },
              os: [process.platform],
              cpu: [process.arch],
              dist: {
                tarball: `https://registry.npmjs.org/@openai/codex/-/codex-${selectedVersion}.tgz`,
                integrity,
              },
            };
      // The preflight reads both manifests before post-update advisory lookup.
      // This lets tests model a failed later lookup without failing preflight.
      nativeManifestRead ||= !isLatestRequest;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(payload, { status, headers: { "content-type": "application/json" } }),
        ),
      );
    }),
  );
};

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function mockSpawnerLayer(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options?: { readonly env?: NodeJS.ProcessEnv };
      };
      return Effect.succeed(
        mockHandle(handler(childProcess.command, childProcess.args, childProcess.options?.env)),
      );
    }),
  );
}

function makeRegistry(
  initialProviders: ServerProvider | ReadonlyArray<ServerProvider> = baseProvider,
) {
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      Array.isArray(initialProviders) ? initialProviders : [initialProviders],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);
    const installStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderInstallState>>([]);

    const setProviderMaintenanceActionState = Effect.fn(
      "providerMaintenanceRunner.test.setProviderMaintenanceActionState",
    )(function* (input: ProviderMaintenanceActionInput) {
      if (input.action === "install") {
        const installState = input.state;
        if (installState) {
          yield* Ref.update(installStatesRef, (states) => [...states, installState]);
        }
        return yield* Ref.updateAndGet(providersRef, (providers) =>
          providers.map((candidate) => {
            if (candidate.instanceId !== input.instanceId) {
              return candidate;
            }
            if (!installState) {
              const { installState: _installState, ...providerWithoutInstallState } = candidate;
              return providerWithoutInstallState;
            }
            return {
              ...candidate,
              installState,
            };
          }),
        );
      }
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(providersRef, (providers) =>
        providers.map((candidate) => {
          if (candidate.instanceId !== input.instanceId) {
            return candidate;
          }
          if (!updateState) {
            const { updateState: _updateState, ...providerWithoutUpdateState } = candidate;
            return providerWithoutUpdateState;
          }
          return {
            ...candidate,
            updateState,
          };
        }),
      );
    });

    const registry: ProviderRegistryShape = {
      getProviders: Ref.get(providersRef),
      refresh: () => Ref.get(providersRef),
      refreshInstance: () => Ref.get(providersRef),
      refreshInstanceAccountUsage: () => Ref.get(providersRef),
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(lifecycleFor(provider)),
      setProviderMaintenanceActionState,
      updateProviderAccountRateLimits: () => Effect.void,
      streamChanges: Stream.empty,
    };

    return {
      registry,
      providersRef,
      updateStatesRef,
      installStatesRef,
    };
  });
}

const makeTestRunner = (registry: ProviderRegistryShape) =>
  // Build the runner in the test's enclosing scope. Extracting a service from
  // a temporarily provided scoped layer would close the server-owned job scope
  // before the returned service is exercised.
  ProviderMaintenanceRunner.make().pipe(Effect.provideService(ProviderRegistry, registry));

describe("providerMaintenanceRunner", () => {
  it.effect(
    "refuses mismatched instance-owned updater capabilities before any state, HTTP or command admission",
    () => {
      let httpCalls = 0;
      let commandCalls = 0;
      return Effect.gen(function* () {
        const { registry, updateStatesRef } = yield* makeRegistry();
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(lifecycleFor(CODEX_DRIVER)),
        });
        const result = yield* updater
          .updateProvider({ provider: CLAUDE_DRIVER, instanceId: CODEX_INSTANCE_ID })
          .pipe(Effect.result);
        assert.isTrue(result._tag === "Failure");
        if (result._tag === "Failure")
          assert.strictEqual(
            result.failure.reason,
            "The selected provider does not match this provider instance.",
          );
        assert.deepStrictEqual(yield* Ref.get(updateStatesRef), []);
        assert.strictEqual(httpCalls, 0);
        assert.strictEqual(commandCalls, 0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                httpCalls += 1;
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" })),
                );
              }),
            ),
            mockSpawnerLayer(() => {
              commandCalls += 1;
              return { code: 1 };
            }),
          ),
        ),
      );
    },
  );

  it.effect("retains completed command metadata when the following timestamp read fails", () => {
    let commandCompleted = false;
    let clockFailures = 0;
    const logs: unknown[] = [];
    const privateClockDetail = "PRIVATE_CLOCK_FAILURE_/private/clock_token";
    const privateOutput = "PRIVATE_COMPLETED_COMMAND_OUTPUT";
    return Effect.gen(function* () {
      const originalClock = yield* Clock.Clock;
      const controlledClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => originalClock.currentTimeMillisUnsafe(),
        currentTimeNanosUnsafe: () => originalClock.currentTimeNanosUnsafe(),
        monotonicTimeNanosUnsafe: () => originalClock.monotonicTimeNanosUnsafe(),
        currentTimeNanos: originalClock.currentTimeNanos,
        monotonicTimeNanos: originalClock.monotonicTimeNanos,
        sleep: (duration) => originalClock.sleep(duration),
        // DateTime.now uses this effect. The fake command's exact exit-code
        // effect arms one synthetic failure only after its native result.
        currentTimeMillis: Effect.suspend(() => {
          if (commandCompleted && clockFailures === 0) {
            clockFailures += 1;
            return Effect.die(new Error(privateClockDetail));
          }
          return originalClock.currentTimeMillis;
        }),
      };
      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry();
        const updater = yield* makeTestRunner(registry);
        const result = yield* updater.updateProvider(CODEX_DRIVER);
        const state = result.providers[0]?.updateState;
        assert.strictEqual(clockFailures, 1);
        assert.strictEqual(state?.status, "failed");
        assert.strictEqual(state?.message, "Provider update failed before completion.");
        assert.strictEqual(state?.output, null);
        assert.deepStrictEqual(state?.diagnostics, {
          phase: "command",
          category: "unexpected_failure",
          exitCode: 1,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          outputTruncated: false,
        });
        const serializedLogs = encodeProviderJsonString(logs);
        assert.notInclude(serializedLogs, privateClockDetail);
        assert.notInclude(serializedLogs, privateOutput);
      }).pipe(Effect.provideService(Clock.Clock, controlledClock));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({
            stderr: privateOutput,
            exitCode: Effect.sync(() => {
              commandCompleted = true;
              return ChildProcessSpawner.ExitCode(1);
            }),
          })),
          Logger.layer(
            [
              Logger.make(({ message }) => {
                logs.push(message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      ),
    );
  });

  for (const variant of ["joined", "stdout", "stderr"] as const) {
    it.effect(
      "reports " +
        variant +
        " truncation as metadata without copying native output into operational logs",
      () => {
        const logs: unknown[] = [];
        const stdoutSentinel = "PRIVATE_STDOUT_/private/stdout_token";
        const stderrSentinel = "PRIVATE_STDERR_/private/stderr_token";
        const stdout =
          stdoutSentinel + (variant === "stdout" ? "a".repeat(11000) : "a".repeat(6000));
        const stderr =
          stderrSentinel + (variant === "stderr" ? "b".repeat(11000) : "b".repeat(6000));
        return Effect.gen(function* () {
          const { registry } = yield* makeRegistry();
          const updater = yield* makeTestRunner(registry);
          const result = yield* updater.updateProvider(CODEX_DRIVER);
          const state = result.providers[0]?.updateState;
          assert.strictEqual(state?.status, "failed");
          assert.strictEqual(state?.message, "Update command exited with code 1.");
          assert.strictEqual(state?.output?.length, 10000);
          assert.include(state?.output ?? "", stderrSentinel);
          assert.deepStrictEqual(state?.diagnostics, {
            phase: "command",
            category: "command_failed",
            exitCode: 1,
            timedOut: false,
            stdoutTruncated: variant === "stdout",
            stderrTruncated: variant === "stderr",
            outputTruncated: true,
          });
          const serializedLogs = encodeProviderJsonString(logs);
          assert.include(serializedLogs, "command_failed");
          assert.notInclude(serializedLogs, stdoutSentinel);
          assert.notInclude(serializedLogs, stderrSentinel);
          assert.notInclude(serializedLogs, stdout);
          assert.notInclude(serializedLogs, stderr);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              latestVersionHttpClient("0.0.0"),
              mockSpawnerLayer(() => ({ stdout, stderr, code: 1 })),
              Logger.layer(
                [
                  Logger.make(({ message }) => {
                    logs.push(message);
                  }),
                ],
                { mergeWithExisting: false },
              ),
            ),
          ),
        );
      },
    );
  }

  for (const dataProfile of ["debug", "production"] as const) {
    it.effect(`runs the qualified native Claude updater in ${dataProfile}`, () => {
      const lookups: Array<{ instanceId: ProviderInstanceId; provider: ProviderDriverKind }> = [];
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      const refreshed: ProviderInstanceId[] = [];
      return Effect.gen(function* () {
        const config = yield* ServerConfig;
        const { registry, updateStatesRef } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider) =>
            Effect.sync(() => {
              lookups.push({ instanceId, provider });
              return makeProviderMaintenanceCapabilities({
                provider,
                packageName: "@anthropic-ai/claude-code",
                updateExecutable: mockUpdateExecutable("claude"),
                updateArgs: ["update"],
                updateLockKey: "claude-native",
              });
            }),
          refreshInstance: (instanceId) => {
            refreshed.push(instanceId);
            return registry.refreshInstance(instanceId);
          },
        }).pipe(Effect.provideService(ServerConfig, { ...config, dataProfile }));
        const result = yield* updater.updateProvider({
          provider: CLAUDE_DRIVER,
          instanceId: CLAUDE_INSTANCE_ID,
        });
        assert.deepStrictEqual(lookups, [
          { instanceId: CLAUDE_INSTANCE_ID, provider: CLAUDE_DRIVER },
        ]);
        assert.deepStrictEqual(calls, [
          { command: mockUpdateExecutable("claude"), args: ["update"] },
        ]);
        assert.deepStrictEqual(refreshed, [CLAUDE_INSTANCE_ID]);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
        assert.deepStrictEqual(
          (yield* Ref.get(updateStatesRef)).map((state) => state.status),
          ["queued", "running", "succeeded"],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), {
              prefix: `cafe-${dataProfile}-maintenance-test-`,
            }),
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer((command, args) => {
              calls.push({ command, args });
              return { stdout: "updated" };
            }),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
    });

    it.effect(`refuses unsupported installations in ${dataProfile} before update work`, () => {
      let spawns = 0;
      let requests = 0;
      let refreshes = 0;
      return Effect.gen(function* () {
        const config = yield* ServerConfig;
        const { registry, updateStatesRef } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
            Effect.succeed(
              makeProviderMaintenanceCapabilities({
                provider,
                packageName: "@anthropic-ai/claude-code",
                updateExecutable: null,
                updateArgs: [],
                updateLockKey: null,
              }),
            ),
          refreshInstance: (instanceId) => {
            refreshes += 1;
            return registry.refreshInstance(instanceId);
          },
        }).pipe(Effect.provideService(ServerConfig, { ...config, dataProfile }));
        const result = yield* updater.updateProvider(CLAUDE_DRIVER).pipe(Effect.result);
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.strictEqual(
            result.failure.reason,
            "This provider does not support one-click updates.",
          );
        assert.strictEqual(spawns, 0);
        assert.strictEqual(requests, 0);
        assert.strictEqual(refreshes, 0);
        assert.deepStrictEqual(yield* Ref.get(updateStatesRef), []);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), {
              prefix: `cafe-${dataProfile}-unsupported-maintenance-test-`,
            }),
            mockSpawnerLayer(() => {
              spawns += 1;
              return {};
            }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => {
                requests += 1;
                return Effect.die("Unexpected unsupported installation update request");
              }),
            ),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
    });
  }
  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: mockUpdateExecutable("npm"),
          args: ["install", "-g", "@openai/codex@0.0.0"],
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => state.status),
        ["queued", "running", "succeeded"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("preserves the installation when the selected native package is not published", () => {
    let commandCalls = 0;
    let refreshCalls = 0;
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry();
      const updater = yield* makeTestRunner({
        ...registry,
        refreshInstance: (instanceId) => {
          refreshCalls += 1;
          return registry.refreshInstance(instanceId);
        },
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);

      assert.strictEqual(commandCalls, 0);
      assert.strictEqual(refreshCalls, 0);
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
      assert.strictEqual(result.providers[0]?.updateState?.output, null);
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => state.status),
        ["queued", "running", "failed"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0", { nativePackageAvailable: false }),
          mockSpawnerLayer(() => {
            commandCalls += 1;
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("verifies the pinned target even when the latest-version advisory is cached", () => {
    const calls: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      // The old version may still be classified as current by the hour-long
      // advisory cache; preflight independently selected a newer exact target.
      yield* resolveLatestProviderVersion(lifecycleFor(CODEX_DRIVER)).pipe(
        Effect.provide(latestVersionHttpClient("0.0.0")),
      );
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);

      assert.deepStrictEqual(calls, [["install", "-g", "@openai/codex@0.157.0"]]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
      assert.strictEqual(
        result.providers[0]?.updateState?.message,
        "Update command completed, but Cafe Code did not detect the selected provider version.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.157.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args);
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("uses the resolved provider capabilities when choosing the update executable", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry({
        ...baseProvider,
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.0.14",
          latestVersion: "2.1.123",
          updateCommand: "pnpm add -g @anthropic-ai/claude-code@latest",
          canUpdate: true,
          checkedAt: "2026-04-30T12:00:00.000Z",
          message: "Update available.",
        },
      });
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: mockUpdateExecutable("pnpm"),
              updateArgs: ["add", "-g", "@openai/codex@latest"],
              updateLockKey: "pnpm-global",
            }),
          ),
      });

      yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: mockUpdateExecutable("pnpm"),
          args: ["add", "-g", "@openai/codex@0.0.0"],
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "runs update commands through Effect ChildProcess when no test runner is injected",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        const runner = yield* makeTestRunner(registry);

        const result = yield* runner.updateProvider(CODEX_DRIVER);

        assert.deepStrictEqual(calls, [
          {
            command: mockUpdateExecutable("npm"),
            args: ["install", "-g", "@openai/codex@0.0.0"],
          },
        ]);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer((command, args) => {
              calls.push({ command, args });
              return { stdout: "updated" };
            }),
          ),
        ),
      );
    },
  );

  it.effect("updates a single provider instance without touching sibling instances", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const personalInstanceId = ProviderInstanceId.make("codex_personal");
      const workInstanceId = ProviderInstanceId.make("codex_work");
      const refreshedInstanceIds: Array<ProviderInstanceId> = [];
      const { registry } = yield* makeRegistry([
        {
          ...baseProvider,
          instanceId: personalInstanceId,
          version: "0.124.0",
        },
        {
          ...baseProvider,
          instanceId: workInstanceId,
          version: "0.124.0",
        },
      ]);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex-instance-test",
              updateExecutable: mockUpdateExecutable("vp"),
              updateArgs: ["i", "-g", "@openai/codex"],
              updateLockKey: "vite-plus-global",
            }),
          ).pipe(
            Effect.tap(() => Effect.sync(() => assert.strictEqual(instanceId, personalInstanceId))),
          ),
        refreshInstance: (instanceId) =>
          registry.refreshInstance(instanceId).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                refreshedInstanceIds.push(instanceId);
              }),
            ),
          ),
      });

      const result = yield* updater.updateProvider({
        provider: CODEX_DRIVER,
        instanceId: personalInstanceId,
      });

      assert.deepStrictEqual(calls, [
        {
          command: mockUpdateExecutable("vp"),
          args: ["i", "-g", "@openai/codex@0.124.0"],
        },
      ]);
      assert.deepStrictEqual(refreshedInstanceIds, [personalInstanceId]);
      assert.strictEqual(result.providers[0]?.instanceId, personalInstanceId);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(result.providers[1]?.instanceId, workInstanceId);
      assert.strictEqual(result.providers[1]?.updateState, undefined);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.124.0"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("records command failure output in provider update state", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      const updateState = result.providers[0]?.updateState;

      assert.strictEqual(updateState?.status, "failed");
      assert.strictEqual(updateState?.message, "Update command exited with code 1.");
      assert.include(updateState?.output ?? "", "permission denied");
      assert.deepStrictEqual(updateState?.diagnostics, {
        phase: "command",
        category: "command_failed",
        exitCode: 1,
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputTruncated: false,
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({ stderr: "permission denied", code: 1 })),
        ),
      ),
    ),
  );

  it.effect("redacts exceptional process failures from renderer-visible update state", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      const serializedState = encodeProviderJsonString(result.providers[0]?.updateState);

      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
      assert.strictEqual(
        result.providers[0]?.updateState?.message,
        "Provider update failed before completion.",
      );
      assert.deepStrictEqual(result.providers[0]?.updateState?.diagnostics, {
        phase: "command",
        category: "unexpected_failure",
        exitCode: null,
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputTruncated: false,
      });
      assert.notInclude(serializedState, "/private/provider/bin/npm");
      assert.notInclude(serializedState, "sensitive-spawn-detail");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.die(
                new Error("sensitive-spawn-detail while opening /private/provider/bin/npm"),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "marks successful commands as unchanged when the refreshed provider is still outdated",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry({
          ...baseProvider,
          installed: true,
          version: "0.1.0",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);

        assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
        assert.include(result.providers[0]?.updateState?.message ?? "", "did not detect");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("9.9.9"),
            mockSpawnerLayer(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  for (const scenario of [
    {
      name: "an incomplete native installation",
      provider: {
        version: null,
        status: "error",
        auth: { status: "unknown" },
        probePhases: [{ phase: "version", outcome: "error", durationMs: 1 }],
      },
      expectedStatus: "failed",
    },
    {
      name: "a missing executable despite a retained version",
      provider: { installed: false },
      expectedStatus: "failed",
    },
    {
      name: "an explicit runtime error despite a retained version",
      provider: { status: "error" },
      expectedStatus: "failed",
    },
    {
      name: "a failed version probe despite retained healthy presentation",
      provider: { probePhases: [{ phase: "version", outcome: "error", durationMs: 1 }] },
      expectedStatus: "failed",
    },
    {
      name: "an inconclusive version probe despite a retained version",
      provider: { probePhases: [{ phase: "version", outcome: "timeout", durationMs: 1 }] },
      expectedStatus: "unchanged",
    },
    {
      name: "a null version",
      provider: { version: null },
      expectedStatus: "unchanged",
    },
    {
      name: "an unrecognized version",
      provider: { version: "unknown" },
      expectedStatus: "unchanged",
    },
    {
      name: "a disabled instance with a cached version",
      provider: { enabled: false },
      expectedStatus: "unchanged",
    },
    {
      name: "an unavailable instance with a cached version",
      provider: { availability: "unavailable" },
      expectedStatus: "unchanged",
    },
  ] as const) {
    it.effect(`does not report update success for ${scenario.name}`, () =>
      Effect.gen(function* () {
        const { registry, updateStatesRef } = yield* makeRegistry({
          ...baseProvider,
          ...scenario.provider,
          message: "private-provider-diagnostic /private/provider/home",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);
        const updateState = result.providers[0]?.updateState;

        assert.strictEqual(updateState?.status, scenario.expectedStatus);
        assert.deepStrictEqual(
          (yield* Ref.get(updateStatesRef)).map((state) => state.status),
          ["queued", "running", scenario.expectedStatus],
        );
        assert.notInclude(encodeProviderJsonString(updateState), "private-provider-diagnostic");
        assert.notInclude(encodeProviderJsonString(updateState), "/private/provider/home");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer(() => ({ stdout: "updated" })),
          ),
        ),
      ),
    );
  }

  it.effect("does not claim latest-version verification when the registry version is unknown", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);

      assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
      assert.strictEqual(
        result.providers[0]?.updateState?.message,
        "Update command completed, but Cafe Code could not verify the latest provider version.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0", { failVersionAdvisory: true }),
          mockSpawnerLayer(() => ({ stdout: "updated" })),
        ),
      ),
    ),
  );

  it.effect("verifies an updated executable independently of account authentication", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry({
        ...baseProvider,
        status: "warning",
        auth: { status: "unauthenticated" },
        probePhases: [
          { phase: "version", outcome: "success", durationMs: 1 },
          { phase: "login-status", outcome: "error", durationMs: 1 },
        ],
      });
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);

      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({ stdout: "updated" })),
        ),
      ),
    ),
  );

  it.effect("prevents concurrent updates for the same provider", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);

      const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(second), true);
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause);
        assert.strictEqual(isServerProviderUpdateError(error), true);
        if (isServerProviderUpdateError(error)) {
          assert.include(error.reason, "already running");
        }
      }

      releaseLatch.resolve();
      yield* Fiber.join(first);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => {
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("serializes different providers that share the same update lock key", () => {
    const firstStartedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseFirstLatch: { resolve: () => void } = { resolve: () => {} };
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedLatch.resolve = resolve;
    });
    const releaseFirst = new Promise<void>((resolve) => {
      releaseFirstLatch.resolve = resolve;
    });
    const secondQueuedLatch: { resolve: () => void } = { resolve: () => {} };
    const secondQueued = new Promise<void>((resolve) => {
      secondQueuedLatch.resolve = resolve;
    });
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry([baseProvider, baseClaudeProvider]);
      const updater = yield* makeTestRunner({
        ...registry,
        setProviderMaintenanceActionState: (input) =>
          registry.setProviderMaintenanceActionState(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (input.instanceId === CLAUDE_INSTANCE_ID && input.state?.status === "queued") {
                  secondQueuedLatch.resolve();
                }
              }),
            ),
          ),
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName:
                provider === CLAUDE_DRIVER ? "@anthropic-ai/claude-code" : "@openai/codex",
              updateExecutable: mockUpdateExecutable("npm"),
              updateArgs:
                provider === CLAUDE_DRIVER
                  ? ["install", "-g", "@anthropic-ai/claude-code@latest"]
                  : ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
            }),
          ),
      });

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => firstStarted);

      const second = yield* updater.updateProvider(CLAUDE_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => secondQueued);
      const providersWhileQueued = yield* registry.getProviders;
      assert.deepStrictEqual(calls, ["install -g @openai/codex@0.0.0"]);
      assert.strictEqual(
        providersWhileQueued.find((provider) => provider.instanceId === CLAUDE_INSTANCE_ID)
          ?.updateState?.status,
        "queued",
      );

      releaseFirstLatch.resolve();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual(calls, [
        "install -g @openai/codex@0.0.0",
        "install -g @anthropic-ai/claude-code@latest",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args.join(" "));
            if (calls.length === 1) {
              firstStartedLatch.resolve();
              return {
                stdout: "updated",
                exitCode: Effect.promise(() => releaseFirst).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              };
            }
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("accepts arbitrary driver-provided update lock keys", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex",
              updateExecutable: mockUpdateExecutable("npm"),
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "unknown-lock-key",
            }),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(calls, ["install -g @openai/codex@0.0.0"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("continues a queued server-owned update when its requester disconnects", () => {
    let commandCalls = 0;
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      let blockQueuedState = true;
      const queuedStateWrittenLatch: { resolve: () => void } = { resolve: () => {} };
      const releaseQueuedStateLatch: { resolve: () => void } = { resolve: () => {} };
      const completedLatch: { resolve: () => void } = { resolve: () => {} };
      const queuedStateWritten = new Promise<void>((resolve) => {
        queuedStateWrittenLatch.resolve = resolve;
      });
      const releaseQueuedState = new Promise<void>((resolve) => {
        releaseQueuedStateLatch.resolve = resolve;
      });
      const completed = new Promise<void>((resolve) => {
        completedLatch.resolve = resolve;
      });

      const updater = yield* makeTestRunner({
        ...registry,
        setProviderMaintenanceActionState: Effect.fn(
          "providerMaintenanceRunner.test.blockQueuedState",
        )(function* (input) {
          const providers = yield* registry.setProviderMaintenanceActionState(input);
          if (input.state?.status === "queued" && blockQueuedState) {
            queuedStateWrittenLatch.resolve();
            yield* Effect.promise(() => releaseQueuedState);
          }
          if (input.state?.status === "succeeded") {
            completedLatch.resolve();
          }
          return providers;
        }),
      });

      const requester = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => queuedStateWritten);
      blockQueuedState = false;

      // This models the RPC/WebSocket fiber disappearing. The admitted update
      // must continue in the maintenance runner's server-owned scope.
      yield* Fiber.interrupt(requester);
      releaseQueuedStateLatch.resolve();
      yield* Effect.promise(() => completed);

      const providers = yield* registry.getProviders;
      assert.strictEqual(commandCalls, 1);
      assert.strictEqual(providers[0]?.updateState?.status, "succeeded");

      const second = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(second.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(commandCalls, 2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => {
            commandCalls += 1;
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("continues a running server-owned update when its requester disconnects", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const completedLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    const completed = new Promise<void>((resolve) => {
      completedLatch.resolve = resolve;
    });
    let commandCalls = 0;

    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        setProviderMaintenanceActionState: (input) =>
          registry.setProviderMaintenanceActionState(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (input.state?.status === "succeeded") {
                  completedLatch.resolve();
                }
              }),
            ),
          ),
      });

      const requester = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);
      yield* Fiber.interrupt(requester);

      const providersWhileRunning = yield* registry.getProviders;
      assert.strictEqual(providersWhileRunning[0]?.updateState?.status, "running");

      releaseLatch.resolve();
      yield* Effect.promise(() => completed);

      const providers = yield* registry.getProviders;
      assert.strictEqual(commandCalls, 1);
      assert.strictEqual(providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => {
            commandCalls += 1;
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("records a terminal state when an admitted update worker dies unexpectedly", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      let failQueuedStateOnce = true;
      const updater = yield* makeTestRunner({
        ...registry,
        setProviderMaintenanceActionState: Effect.fn(
          "providerMaintenanceRunner.test.failQueuedStateOnce",
        )(function* (input) {
          const providers = yield* registry.setProviderMaintenanceActionState(input);
          if (input.state?.status === "queued" && failQueuedStateOnce) {
            failQueuedStateOnce = false;
            return yield* Effect.die(new Error("injected queued-state defect"));
          }
          return providers;
        }),
      });

      const exit = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(exit), true);

      const providers = yield* registry.getProviders;
      assert.strictEqual(providers[0]?.updateState?.status, "failed");
      assert.strictEqual(
        providers[0]?.updateState?.message,
        "Provider update stopped before completion.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({ stdout: "updated" })),
        ),
      ),
    ),
  );

  it.effect(
    "runs native Claude updates against the qualified installation path rather than an unrelated PATH sibling",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      const configuredBinary = "D:\\Users\\One\\.local\\bin\\claude.exe";
      const claudeResolver = makePackageManagedProviderMaintenanceResolver(
        CLAUDE_PROVIDER_MAINTENANCE,
      );
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(
              claudeResolver.resolve({
                binaryPath: configuredBinary,
                realCommandPath: configuredBinary,
                platform: "win32",
                env: { PATH: "C:\\Tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
                probeFile: (target) => target.toLowerCase() === configuredBinary.toLowerCase(),
              }),
            ),
        });

        const result = yield* updater.updateProvider({
          provider: CLAUDE_DRIVER,
          instanceId: CLAUDE_INSTANCE_ID,
        });
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
        assert.deepStrictEqual(calls, [
          {
            command: configuredBinary,
            args: ["update"],
          },
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer((command, args) => {
              calls.push({ command, args });
              return { stdout: "updated" };
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "aborts pnpm-global updates in preflight when pnpm root -g disagrees with the bound layout root",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      const pnpmExecutable = mockUpdateExecutable("pnpm");
      const boundCapabilities = makeProviderMaintenanceCapabilities({
        provider: CLAUDE_DRIVER,
        packageName: "@anthropic-ai/claude-code",
        updateExecutable: "pnpm",
        updateArgs: ["add", "-g", "@anthropic-ai/claude-code@latest"],
        updateLockKey: "pnpm-global",
        executionExecutable: pnpmExecutable,
        expectedPnpmGlobalRoot: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\4\\node_modules",
        executionPlatform: "win32",
      });
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(boundCapabilities),
        });

        const result = yield* updater.updateProvider({
          provider: CLAUDE_DRIVER,
          instanceId: CLAUDE_INSTANCE_ID,
        });
        assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
        assert.strictEqual(result.providers[0]?.updateState?.diagnostics?.phase, "preflight");
        assert.deepStrictEqual(calls, [
          {
            command: pnpmExecutable,
            args: ["root", "-g"],
          },
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer((command, args) => {
              calls.push({ command, args });
              return {
                stdout: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\r\n",
              };
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "runs pnpm root -g preflight for qualified Windows pnpm shims targeting an older layout",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      const claudeResolver = makePackageManagedProviderMaintenanceResolver(
        CLAUDE_PROVIDER_MAINTENANCE,
      );
      const shimPath = "C:\\Users\\Amy\\AppData\\Local\\pnpm\\claude.cmd";
      const targetPath =
        "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\4\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
      // Use `.EXE` for the mocked pnpm executable so native Windows CI runs
      // `makeWindowsSafeCommand` without probing a nonexistent batch file on disk.
      const pnpmExecutable = "C:\\Tools\\pnpm.EXE";
      const shimFiles = new Set([
        shimPath.toLowerCase(),
        targetPath.toLowerCase(),
        pnpmExecutable.toLowerCase(),
      ]);
      const shimCapabilities = claudeResolver.resolve({
        binaryPath: shimPath,
        platform: "win32",
        env: {
          LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
          PATH: "C:\\Tools",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        probeFile: (candidate) => shimFiles.has(candidate.toLowerCase()),
        readShimFile: (candidate) =>
          candidate.toLowerCase() === shimPath.toLowerCase()
            ? '@SETLOCAL\r\n@"%~dp0\\global\\4\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'
            : null,
        resolveRealPath: (candidate) => (shimFiles.has(candidate.toLowerCase()) ? candidate : null),
      });

      return Effect.gen(function* () {
        assert.notStrictEqual(shimCapabilities.update, null);
        const { registry } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(shimCapabilities),
        });

        const result = yield* updater.updateProvider({
          provider: CLAUDE_DRIVER,
          instanceId: CLAUDE_INSTANCE_ID,
        });
        assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
        assert.strictEqual(result.providers[0]?.updateState?.diagnostics?.phase, "preflight");
        assert.deepStrictEqual(calls, [
          {
            command: pnpmExecutable,
            args: ["root", "-g"],
          },
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer((command, args) => {
              calls.push({ command, args });
              return {
                stdout: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\r\n",
              };
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "runs native Gemini updates with AGY_CLI_DISABLE_AUTO_UPDATE stripped and verifies against the Antigravity release manifest",
    () => {
      const calls: Array<{
        command: string;
        args: ReadonlyArray<string>;
        disableAutoUpdate: string | undefined;
      }> = [];
      const isWin32 = process.platform === "win32";
      const nativePath = isWin32
        ? "C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe"
        : "/Users/alice/.local/bin/agy";
      const capabilities = resolveGeminiMaintenanceCapabilities({
        binaryPath: nativePath,
        realCommandPath: nativePath,
        platform: isWin32 ? "win32" : "darwin",
        arch: isWin32 ? "x64" : "arm64",
        env: {
          HOME: "/Users/alice",
          LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        },
        ...(isWin32
          ? {
              probeFile: (candidate) => candidate.toLowerCase() === nativePath.toLowerCase(),
              resolveRealPath: () => nativePath,
            }
          : {}),
      });
      const expectedManifestUrl = `${GEMINI_RELEASE_MANIFEST_BASE_URL}/${isWin32 ? "windows_amd64" : "darwin_arm64"}.json`;
      const baseGeminiProvider: ServerProvider = {
        ...baseProvider,
        instanceId: GEMINI_INSTANCE_ID,
        driver: GEMINI_DRIVER,
        version: "1.5.28",
      };

      return Effect.gen(function* () {
        assert.notStrictEqual(capabilities.update, null);
        const { registry, providersRef } = yield* makeRegistry(baseGeminiProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
          refreshInstance: () =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) =>
                provider.instanceId === GEMINI_INSTANCE_ID
                  ? { ...provider, version: "1.6.1" }
                  : provider,
              ),
            ),
        });

        const result = yield* updater.updateProvider({
          provider: GEMINI_DRIVER,
          instanceId: GEMINI_INSTANCE_ID,
        });

        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
        assert.strictEqual(result.providers[0]?.updateState?.message, "Provider updated.");
        assert.deepStrictEqual(calls, [
          {
            command: nativePath,
            args: ["update"],
            disableAutoUpdate: undefined,
          },
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    request.url === expectedManifestUrl
                      ? Response.json({ version: "1.6.1" })
                      : new Response("Not found", { status: 404 }),
                  ),
                ),
              ),
            ),
            mockSpawnerLayer((command, args, env) => {
              calls.push({
                command,
                args,
                disableAutoUpdate: env?.AGY_CLI_DISABLE_AUTO_UPDATE,
              });
              return { stdout: "Updated Antigravity CLI to 1.6.1" };
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "marks Gemini updates as unchanged when the refreshed CLI version stays behind the release manifest",
    () => {
      const isWin32 = process.platform === "win32";
      const nativePath = isWin32
        ? "C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe"
        : "/Users/alice/.local/bin/agy";
      const capabilities = resolveGeminiMaintenanceCapabilities({
        binaryPath: nativePath,
        realCommandPath: nativePath,
        platform: isWin32 ? "win32" : "darwin",
        arch: isWin32 ? "x64" : "arm64",
        env: { HOME: "/Users/alice", LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
        ...(isWin32
          ? {
              probeFile: (candidate) => candidate.toLowerCase() === nativePath.toLowerCase(),
              resolveRealPath: () => nativePath,
            }
          : {}),
      });
      const expectedManifestUrl = `${GEMINI_RELEASE_MANIFEST_BASE_URL}/${isWin32 ? "windows_amd64" : "darwin_arm64"}.json`;
      const baseGeminiProvider: ServerProvider = {
        ...baseProvider,
        instanceId: GEMINI_INSTANCE_ID,
        driver: GEMINI_DRIVER,
        version: "1.5.28",
      };

      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseGeminiProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
        });

        const result = yield* updater.updateProvider({
          provider: GEMINI_DRIVER,
          instanceId: GEMINI_INSTANCE_ID,
        });

        assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
        assert.strictEqual(
          result.providers[0]?.updateState?.message,
          "Update command completed, but Cafe Code still detects an outdated provider version.",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    request.url === expectedManifestUrl
                      ? Response.json({ version: "1.6.1" })
                      : new Response("Not found", { status: 404 }),
                  ),
                ),
              ),
            ),
            mockSpawnerLayer(() => ({ stdout: "Already up to date" })),
          ),
        ),
      );
    },
  );

  if (process.platform !== "win32") {
    it.effect(
      "runs Homebrew cask upgrades for Gemini and verifies against the Homebrew cask API",
      () => {
        const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
        const capabilities = resolveGeminiMaintenanceCapabilities({
          binaryPath: "/opt/homebrew/bin/agy",
          realCommandPath:
            "/opt/homebrew/Caskroom/antigravity-cli/1.5.28,123/.homebrew-command-wrappers/agy",
          platform: "darwin",
          arch: "arm64",
        });
        const baseGeminiProvider: ServerProvider = {
          ...baseProvider,
          instanceId: GEMINI_INSTANCE_ID,
          driver: GEMINI_DRIVER,
          version: "1.5.28",
        };

        return Effect.gen(function* () {
          const { registry, providersRef } = yield* makeRegistry(baseGeminiProvider);
          const updater = yield* makeTestRunner({
            ...registry,
            getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
            refreshInstance: () =>
              Ref.updateAndGet(providersRef, (providers) =>
                providers.map((provider) =>
                  provider.instanceId === GEMINI_INSTANCE_ID
                    ? { ...provider, version: "1.6.1" }
                    : provider,
                ),
              ),
          });

          const result = yield* updater.updateProvider({
            provider: GEMINI_DRIVER,
            instanceId: GEMINI_INSTANCE_ID,
          });

          assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
          assert.deepStrictEqual(calls, [
            {
              command: "brew",
              args: ["upgrade", "--cask", "antigravity-cli"],
            },
          ]);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      request.url === GEMINI_HOMEBREW_CASK_API_URL
                        ? Response.json({
                            token: "antigravity-cli",
                            version: "1.6.1,5833254750781440",
                          })
                        : new Response("Not found", { status: 404 }),
                    ),
                  ),
                ),
              ),
              mockSpawnerLayer((command, args) => {
                calls.push({ command, args });
                return { stdout: "antigravity-cli was successfully upgraded!" };
              }),
            ),
          ),
        );
      },
    );
  }

  it.effect(
    "installs a managed provider, emits live phases, persists managed runtimeSource, and reconciles synchronously",
    () => {
      const events: Array<string> = [];
      const reconciledMaps: Array<ProviderInstanceConfigMap> = [];
      const settingsFixture = makeInMemoryServerSettingsLayer();
      return Effect.gen(function* () {
        const config = yield* ServerConfig;
        const { registry, installStatesRef } = yield* makeRegistry({
          ...baseClaudeProvider,
          installed: false,
          version: null,
          status: "error",
        });
        const runner = yield* makeTestRunner({
          ...registry,
          syncInstances: Effect.sync(() => {
            events.push("syncInstances");
          }),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              events.push(`refresh:${instanceId}`);
            }).pipe(Effect.andThen(registry.refreshInstance(instanceId))),
        }).pipe(
          Effect.provide(settingsFixture.layer),
          Effect.provideService(ProviderInstanceRegistryMutator, {
            reconcile: (configMap) =>
              Effect.sync(() => {
                reconciledMaps.push(configMap);
                events.push("reconcile");
              }),
            reloadInstance: (instanceId) =>
              Effect.sync(() => {
                events.push(`reload:${instanceId}`);
              }),
          }),
        );

        const result = yield* runner.installProvider({
          provider: CLAUDE_DRIVER,
          instanceId: CLAUDE_INSTANCE_ID,
        });
        const finalState = result.providers[0]?.installState;
        assert.strictEqual(finalState?.status, "succeeded");
        assert.strictEqual(finalState?.targetVersion, "2.1.350");

        const phases = (yield* Ref.get(installStatesRef)).map((state) => state.phase);
        assert.includeMembers(phases, [
          "preflight",
          "downloading",
          "verifying",
          "extracting",
          "probing",
          "activating",
        ]);

        const updatedSettings = yield* Ref.get(settingsFixture.settingsRef);
        assert.strictEqual(updatedSettings.providers.claudeAgent.runtimeSource, "managed");
        assert.strictEqual(updatedSettings.providers.claudeAgent.enabled, true);
        assert.strictEqual(reconciledMaps.length, 1);
        assert.deepStrictEqual(events, [
          "reconcile",
          "syncInstances",
          `refresh:${CLAUDE_INSTANCE_ID}`,
        ]);

        const managedRoot = resolveManagedProvidersRoot({
          configuredBaseDir: config.configuredBaseDir,
          baseDir: config.baseDir,
        });
        const active = readActiveManagedProviderRecordSync({
          managedProvidersRoot: managedRoot,
          driver: CLAUDE_DRIVER,
        });
        assert.strictEqual(active?.record.installedVersion, "2.1.350");
        assert.isTrue(active ? existsSync(active.binaryPath) : false);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "cafe-managed-install-claude-" }),
            makeManagedClaudeHttpClient("2.1.350"),
            mockSpawnerLayer(() => ({ stdout: "2.1.350 (Claude Code)\n", code: 0 })),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
    },
  );

  it.effect(
    "creates a private managed Gemini provider instance when installing Gemini for the first time",
    () => {
      const settingsFixture = makeInMemoryServerSettingsLayer();
      const reconciledMaps: Array<ProviderInstanceConfigMap> = [];
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry([]);
        const runner = yield* makeTestRunner(registry).pipe(
          Effect.provide(settingsFixture.layer),
          Effect.provideService(ProviderInstanceRegistryMutator, {
            reconcile: (configMap) =>
              Effect.sync(() => {
                reconciledMaps.push(configMap);
              }),
          }),
        );

        yield* runner.installProvider({
          provider: GEMINI_DRIVER,
          instanceId: GEMINI_INSTANCE_ID,
        });
        const updatedSettings = yield* Ref.get(settingsFixture.settingsRef);
        const geminiEntry = updatedSettings.providerInstances?.[GEMINI_INSTANCE_ID];
        assert.strictEqual(geminiEntry?.driver, GEMINI_DRIVER);
        assert.strictEqual(geminiEntry?.enabled, true);
        assert.strictEqual(geminiEntry?.nativeHomeMode, "private");
        assert.deepStrictEqual(geminiEntry?.config, { runtimeSource: "managed" });
        assert.strictEqual(reconciledMaps.length, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "cafe-managed-install-gemini-" }),
            makeManagedGeminiHttpClient("0.42.0"),
            mockSpawnerLayer(() => ({ stdout: "0.42.0\n", code: 0 })),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
    },
  );

  it.effect("refuses automatic installation for unsupported manual-only providers", () => {
    let httpCalls = 0;
    return Effect.gen(function* () {
      const { registry, installStatesRef } = yield* makeRegistry();
      const runner = yield* makeTestRunner(registry);
      const exit = yield* runner.installProvider(GROK_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(exit), true);
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        assert.strictEqual(isServerProviderInstallError(error), true);
      }
      assert.strictEqual(httpCalls, 0);
      assert.deepStrictEqual(yield* Ref.get(installStatesRef), []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              httpCalls += 1;
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("nope", { status: 500 })),
              );
            }),
          ),
          mockSpawnerLayer(() => ({ code: 0 })),
        ),
      ),
    );
  });

  it.effect("does not mutate settings when managed install fails SHA-512 verification", () => {
    const settingsFixture = makeInMemoryServerSettingsLayer();
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry({
        ...baseClaudeProvider,
        installed: false,
        version: null,
        status: "error",
      });
      const runner = yield* makeTestRunner(registry).pipe(Effect.provide(settingsFixture.layer));

      const result = yield* runner.installProvider(CLAUDE_DRIVER);
      const state = result.providers[0]?.installState;
      assert.strictEqual(state?.status, "failed");
      assert.deepStrictEqual(state?.diagnostics, {
        phase: "verifying",
        category: "integrity_failed",
      });
      const settingsAfter = yield* Ref.get(settingsFixture.settingsRef);
      assert.strictEqual(settingsAfter.providers.claudeAgent.runtimeSource, "system");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "cafe-managed-install-badsha-" }),
          makeManagedClaudeHttpClient("2.1.351", { tamperDigest: true }),
          mockSpawnerLayer(() => ({ stdout: "2.1.351\n", code: 0 })),
        ).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
  });

  it.effect(
    "runs managed provider updates atomically via managedInstallDriver, reloads the instance, and verifies the new version",
    () => {
      const events: Array<string> = [];
      const spawnedCommands: Array<string> = [];
      return Effect.gen(function* () {
        const { registry, providersRef } = yield* makeRegistry({
          ...baseClaudeProvider,
          version: "2.1.300",
        });
        const runner = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(
              makeProviderMaintenanceCapabilities({
                provider: CLAUDE_DRIVER,
                packageName: "@anthropic-ai/claude-code",
                updateExecutable: "cafe-managed",
                updateArgs: ["update", "claudeAgent"],
                updateLockKey: "managed-provider:claudeAgent",
                managedInstallDriver: CLAUDE_DRIVER,
              }),
            ),
          syncInstances: Effect.sync(() => {
            events.push("syncInstances");
          }),
          refreshInstance: (instanceId) =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) =>
                provider.instanceId === instanceId ? { ...provider, version: "2.1.360" } : provider,
              ),
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  events.push(`refresh:${instanceId}`);
                }),
              ),
            ),
        }).pipe(
          Effect.provideService(ProviderInstanceRegistryMutator, {
            reconcile: () => Effect.void,
            reloadInstance: (instanceId) =>
              Effect.sync(() => {
                events.push(`reload:${instanceId}`);
              }),
          }),
        );

        const result = yield* runner.updateProvider({
          provider: CLAUDE_DRIVER,
          instanceId: CLAUDE_INSTANCE_ID,
        });
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
        assert.deepStrictEqual(events, [
          `reload:${CLAUDE_INSTANCE_ID}`,
          "syncInstances",
          `refresh:${CLAUDE_INSTANCE_ID}`,
        ]);
        // Only the managed binary `--version` probe ran; no npm/claude update command ran.
        assert.strictEqual(spawnedCommands.length, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "cafe-managed-update-claude-" }),
            makeManagedClaudeHttpClient("2.1.360"),
            mockSpawnerLayer((command) => {
              spawnedCommands.push(command);
              return { stdout: "2.1.360 (Claude Code)\n", code: 0 };
            }),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
    },
  );

  it.effect("refuses a concurrent install or update on the same provider instance", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseClaudeProvider);
      const runner = yield* makeTestRunner(registry);

      const first = yield* runner.installProvider(CLAUDE_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);

      const secondInstall = yield* runner.installProvider(CLAUDE_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(secondInstall), true);
      if (Exit.isFailure(secondInstall)) {
        const error = Cause.squash(secondInstall.cause);
        assert.strictEqual(isServerProviderInstallError(error), true);
        if (isServerProviderInstallError(error)) {
          assert.include(error.reason, "already running");
        }
      }

      const concurrentUpdate = yield* runner.updateProvider(CLAUDE_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(concurrentUpdate), true);
      if (Exit.isFailure(concurrentUpdate)) {
        const error = Cause.squash(concurrentUpdate.cause);
        assert.strictEqual(isServerProviderUpdateError(error), true);
      }

      releaseLatch.resolve();
      const settled = yield* Fiber.join(first);
      assert.strictEqual(settled.providers[0]?.installState?.status, "succeeded");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "cafe-managed-lock-claude-" }),
          makeManagedClaudeHttpClient("2.1.365", {
            onTarballRequest: () =>
              Effect.sync(() => {
                startedLatch.resolve();
              }).pipe(Effect.andThen(Effect.promise(() => release))),
          }),
          mockSpawnerLayer(() => ({ stdout: "2.1.365 (Claude Code)\n", code: 0 })),
        ).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
  });
});
