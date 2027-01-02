import * as NodeServices from "@effect/platform-node/NodeServices";
// Native provider path boundary: retain host drive, namespace and separator semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { GrokSettings, ProviderInstanceId } from "@cafecode/contracts";

import {
  isGrokNativeUpdatePath,
  makeGrokContinuationGroupKey,
  parseGrokLatestVersionFromUpdateCheck,
  resolveGrokMaintenanceCapabilities,
} from "../Drivers/GrokDriver.ts";
import {
  checkGrokProviderStatus as checkGrokProviderStatusLive,
  grokSlashCommandsFromAcp,
  parseGrokInspectSkills,
  runGrokAcpProbe,
} from "./GrokProvider.ts";
import {
  provideGrokTestProcessSpawner,
  writeGrokAcpMockShim,
  writeGrokTestShim,
} from "../testUtils/grokProcessFixture.ts";

const decodeProviderJsonString = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const decodeGrokSettings = Schema.decodeSync(GrokSettings);
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");

const makeFakeGrok = Effect.fn(function* (input: {
  readonly prefix: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly versionResponse?: {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
  };
  readonly inspectResponse?: {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
  };
  readonly runAgent?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: input.prefix });
  return yield* Effect.promise(() =>
    writeGrokAcpMockShim({
      directory: dir,
      mockAgentPath,
      ...(input.environment ? { environment: input.environment } : {}),
      ...(input.versionResponse ? { versionResponse: input.versionResponse } : {}),
      ...(input.inspectResponse ? { inspectResponse: input.inspectResponse } : {}),
      ...(input.runAgent === undefined ? {} : { runAgent: input.runAgent }),
    }),
  );
});

const makeQualifiedFakeGrok = Effect.fn(function* (input?: {
  readonly noAuth?: boolean;
  readonly disableInterject?: boolean;
  readonly exposeBilling?: boolean;
}) {
  return yield* makeFakeGrok({
    prefix: "cafecode-grok-qualified-",
    environment: {
      CAFE_CODE_ACP_EMIT_AVAILABLE_COMMANDS: "1",
      ...(input?.noAuth ? { CAFE_CODE_ACP_NO_AUTH: "1" } : {}),
      ...(input?.disableInterject ? { CAFE_CODE_ACP_DISABLE_INTERJECT: "1" } : {}),
      ...(input?.exposeBilling ? { CAFE_CODE_ACP_EXPOSE_BILLING: "1" } : {}),
    },
    versionResponse: { stdout: "grok 1.0.4\n" },
    inspectResponse: {
      stdout: `${encodeProviderJsonString({
        skills: [
          {
            name: "repository-review",
            description: "Review repository changes",
            source: { type: "user", path: "/tmp/grok/skills/repository-review/SKILL.md" },
            userInvocable: true,
          },
        ],
      })}\n`,
    },
  });
});

const checkGrokProviderStatus = (
  settings: GrokSettings,
  cwd: string = process.cwd(),
  environment: NodeJS.ProcessEnv = process.env,
) =>
  provideGrokTestProcessSpawner(
    settings.binaryPath || "grok",
    checkGrokProviderStatusLive(settings, cwd, environment),
  );

// Simulate a bundled startup catalog on an authenticated account. A later
// models/list response can replace it once Grok has finished its fetch.
const probeWithCatalog = (catalog?: unknown, hung?: Deferred.Deferred<void>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("Unexpected pipeline command");
        }
        if (command.args.length === 1 && command.args[0] === "--version") {
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(7_101),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode("grok 1.0.4\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }
        if (command.args.includes("inspect")) {
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(7_102),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode('{"skills":[]}\n')),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }
        return Effect.gen(function* () {
          const output = yield* Queue.unbounded<Uint8Array>();
          let pending = "";
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(7_103),
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach((chunk: Uint8Array) =>
              Effect.gen(function* () {
                pending += decoder.decode(chunk, { stream: true });
                const lines = pending.split("\n");
                pending = lines.pop() ?? "";
                for (const line of lines) {
                  if (!line.trim()) continue;
                  const req = decodeProviderJsonString(line) as {
                    readonly id?: string | number;
                    readonly method: string;
                  };
                  if (req.id === undefined) continue;
                  let response: unknown;
                  if (req.method === "initialize") {
                    response = {
                      jsonrpc: "2.0",
                      id: req.id,
                      result: {
                        protocolVersion: 1,
                        authMethods: [{ id: "cached_token", name: "Cached" }],
                      },
                    };
                  } else if (req.method === "authenticate") {
                    response = {
                      jsonrpc: "2.0",
                      id: req.id,
                      result: { _meta: { subscription_tier: "Ultra" } },
                    };
                  } else if (req.method === "session/new") {
                    response = {
                      jsonrpc: "2.0",
                      id: req.id,
                      result: {
                        sessionId: "in-memory-session",
                        models: {
                          currentModelId: "grok-build",
                          availableModels: [{ modelId: "grok-build", name: "Grok Build" }],
                        },
                      },
                    };
                  } else if (req.method === "_x.ai/models/list" && hung) {
                    yield* Deferred.succeed(hung, undefined);
                    continue;
                  } else if (req.method === "_x.ai/models/list" && catalog !== undefined) {
                    response = { jsonrpc: "2.0", id: req.id, result: catalog };
                  } else {
                    response = {
                      jsonrpc: "2.0",
                      id: req.id,
                      error: { code: -32601, message: "Method not found" },
                    };
                  }
                  yield* Queue.offer(
                    output,
                    encoder.encode(`${encodeProviderJsonString(response)}\n`),
                  );
                }
              }),
            ),
            stdout: Stream.fromQueue(output),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        });
      });
      return yield* checkGrokProviderStatusLive(
        decodeGrokSettings({ binaryPath: "/test-only/grok" }),
        process.cwd(),
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    }),
  );

describe("Grok ACP qualification deadline", () => {
  it.effect("lets one slow Windows handshake finish and gives authentication its own budget", () =>
    Effect.gen(function* () {
      let starts = 0;
      const check = runGrokAcpProbe("win32", (initialized) =>
        Effect.gen(function* () {
          starts++;
          yield* Effect.sleep("55 seconds");
          yield* initialized;
          yield* Effect.sleep("10 seconds");
          return "ready";
        }),
      );
      const fiber = yield* Effect.forkChild(check, { startImmediately: true });
      yield* TestClock.adjust("65 seconds");
      expect(yield* Fiber.join(fiber)).toEqual(Option.some("ready"));
      expect(starts).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  for (const [platform, initialized, seconds] of [
    ["win32", false, 60],
    ["win32", true, 15],
    ["darwin", false, 15],
    ["linux", false, 15],
  ] as const) {
    it.effect(
      `retires a hung ${platform} probe after ${seconds}s (initialized=${initialized})`,
      () =>
        Effect.gen(function* () {
          let retired = false;
          const check = runGrokAcpProbe(platform, (signal) =>
            (initialized ? signal : Effect.void).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  retired = true;
                }),
              ),
            ),
          );
          const fiber = yield* Effect.forkChild(check, { startImmediately: true });
          yield* TestClock.adjust(seconds * 1_000 - 1);
          expect(retired).toBe(false);
          yield* TestClock.adjust(1);
          expect(yield* Fiber.join(fiber)).toEqual(Option.none());
          expect(retired).toBe(true);
        }).pipe(Effect.provide(TestClock.layer())),
    );
  }
});

it("decodes Grok skills and filters commands owned by Cafe controls", () => {
  expect(
    grokSlashCommandsFromAcp([
      { name: "/compact", description: "Compact context" },
      { name: "model", description: "Switch model" },
      { name: "compact --all" },
      { name: "review", description: "a".repeat(513) },
      { name: "review", input: { hint: "disguised\u202Ename" } },
      { name: "review", input: { hint: "a".repeat(257) } },
      { name: "review\n/always-approve" },
      { name: "review", input: { hint: "focus" } },
      { name: "REVIEW", description: "duplicate" },
    ]),
  ).toEqual([
    { name: "compact", description: "Compact context" },
    { name: "review", input: { hint: "focus" } },
  ]);
  expect(grokSlashCommandsFromAcp(Array.from({ length: 257 }, () => ({ name: "review" })))).toEqual(
    [],
  );
  expect(
    parseGrokInspectSkills(
      JSON.stringify({
        skills: [
          {
            name: "project-review",
            description: "Review this project",
            source: { path: "/workspace/project/.grok/skills/project-review/SKILL.md" },
            userInvocable: true,
          },
          {
            name: "internal-only",
            source: { path: "/tmp/internal/SKILL.md" },
            userInvocable: false,
          },
        ],
      }),
      "/workspace/project",
    ),
  ).toEqual([
    {
      name: "project-review",
      description: "Review this project",
      shortDescription: "Review this project",
      path: "/workspace/project/.grok/skills/project-review/SKILL.md",
      scope: "project",
      enabled: true,
      displayName: "project-review",
    },
  ]);
});

it.layer(NodeServices.layer)("checkGrokProviderStatus", (it) => {
  it.effect("reports a socket sandbox refusal when the child exits immediately", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cafecode-grok-sandbox-" });
        const argvLog = NodePath.join(dir, "argv.jsonl");
        const warning =
          "warning: sandbox could not be applied: socket deny resolution failed: could not resolve runtime-socket deny path /private/secret-token.sock: endpoint is a symlink\n";
        const binaryPath = yield* Effect.promise(() =>
          writeGrokTestShim({
            directory: dir,
            source: `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
if (args.length === 1 && args[0] === "--version") {
  process.stdout.write("grok 1.0.34\\n");
} else {
  const warning = ${JSON.stringify(warning)};
  process.stderr.write(warning.slice(0, 37), () => {
    setTimeout(() => process.stderr.write(warning.slice(37), () => process.exit(1)), 10);
  });
}
`,
          }),
        );
        const logs: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          logs.push(message);
        });
        const snapshot = yield* checkGrokProviderStatus(decodeGrokSettings({ binaryPath })).pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );

        expect(snapshot.installed).toBe(true);
        expect(snapshot.version).toBe("1.0.34");
        expect(snapshot.status).toBe("error");
        // No authentication happened, so neither a login failure nor a
        // successful login may be inferred from this local refusal.
        expect(snapshot.auth.status).toBe("unknown");
        expect(snapshot.sandbox).toEqual({
          status: "unavailable",
          reason: "container-socket-symlink",
        });
        expect(snapshot.message).toContain("socket is a symbolic link");
        expect(snapshot.message).toContain("has not disabled sandbox protection");
        const diagnostics = encodeProviderJsonString({ snapshot, logs });
        expect(diagnostics).toContain("container-socket-symlink");
        expect(diagnostics).not.toContain("secret-token");
        expect(diagnostics).not.toContain("/private/");
        expect(diagnostics).not.toContain(binaryPath);
        const attempts = (yield* fs.readFileString(argvLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        // There must be exactly one protected ACP attempt. Never turn an
        // enforcement failure into an off/workspace retry or run inspect
        // (which can discover user content) after failed qualification.
        expect(attempts).toEqual([
          ["--version"],
          [
            "--no-auto-update",
            "--sandbox",
            "read-only",
            "--permission-mode",
            "default",
            "agent",
            "--no-leader",
            "stdio",
          ],
        ]);
      }),
    ),
  );

  it.effect("reports generic enforcement failure without relaying stderr", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const binaryPath = yield* makeFakeGrok({
          prefix: "cafecode-grok-sandbox-warning-",
          versionResponse: { stdout: "grok 1.0.34\n" },
          environment: { CAFE_CODE_ACP_SANDBOX_FAILURE_WARNING: "1" },
        });
        const snapshot = yield* checkGrokProviderStatus(decodeGrokSettings({ binaryPath }));
        expect(snapshot.status).toBe("error");
        expect(snapshot.auth.status).toBe("unknown");
        expect(snapshot.sandbox).toEqual({
          status: "unavailable",
          reason: "sandbox-unavailable",
        });
        expect(snapshot.message).toContain("could not enforce its read-only sandbox");
        expect(snapshot.message).not.toContain("mock host");
        expect(snapshot.message).not.toContain("socket");
      }),
    ),
  );

  it.effect("reports the binary as missing when the binary path does not resolve", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkGrokProviderStatus(
        decodeGrokSettings({
          enabled: true,
          binaryPath: "/definitely/not/installed/grok-binary",
        }),
      );
      expect(snapshot.enabled).toBe(true);
      expect(snapshot.installed).toBe(false);
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).toMatch(/not installed|not on PATH|Failed to execute/);
    }),
  );

  it.effect("reports an installed CLI as unhealthy when --version exits non-zero", () =>
    Effect.gen(function* () {
      const secretStderr = "broken grok install: secret-token-value";
      const snapshot = yield* Effect.scoped(
        Effect.gen(function* () {
          const grokPath = yield* makeFakeGrok({
            prefix: "cafecode-grok-version-",
            versionResponse: { stderr: `${secretStderr}\n`, exitCode: 2 },
            runAgent: false,
          });

          return yield* checkGrokProviderStatus(
            decodeGrokSettings({ enabled: true, binaryPath: grokPath }),
          );
        }),
      );

      expect(snapshot.enabled).toBe(true);
      expect(snapshot.installed).toBe(true);
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).toBe("Grok CLI is installed but failed to run.");
      expect(snapshot.message).not.toContain(secretStderr);
    }),
  );

  it.effect("reports an error when ACP model discovery is unavailable", () =>
    Effect.gen(function* () {
      const snapshot = yield* Effect.scoped(
        Effect.gen(function* () {
          const grokPath = yield* makeFakeGrok({
            prefix: "cafecode-grok-success-",
            versionResponse: { stdout: "grok 1.0.4\n" },
            runAgent: false,
          });

          return yield* checkGrokProviderStatus(
            decodeGrokSettings({ enabled: true, binaryPath: grokPath }),
          );
        }),
      );

      expect(snapshot.status).toBe("error");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.models.map((model) => model.slug)).toEqual(["grok-build"]);
      expect(snapshot.message).toContain("ACP startup failed");
    }),
  );

  for (const mode of ["initial", "withdraw", "replace"] as const) {
    it.effect(`respects Grok initialize commands and live session ownership (${mode})`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const binaryPath = yield* makeFakeGrok({
            prefix: "cafecode-grok-commands-",
            versionResponse: { stdout: "grok 1.0.116\n" },
            inspectResponse: { stdout: encodeProviderJsonString({ skills: [] }) },
            environment: {
              CAFE_CODE_ACP_INITIAL_GROK_COMMANDS: mode,
              CAFE_CODE_ACP_EMIT_AVAILABLE_COMMANDS: mode === "replace" ? "1" : "0",
            },
          });
          const snapshot = yield* checkGrokProviderStatus(decodeGrokSettings({ binaryPath }));
          expect(snapshot.auth.status).toBe("authenticated");
          if (mode === "initial") {
            expect(snapshot.slashCommands).toEqual([
              { name: "context", description: "Show context" },
              { name: "deep-research", description: "Research", input: { hint: "topic" } },
            ]);
          } else {
            expect(snapshot.slashCommands?.map((command) => command.name) ?? []).toEqual(
              mode === "withdraw" ? [] : ["compact", "review"],
            );
          }
        }),
      ),
    );
  }

  it.effect("reports an authenticated compatible ACP catalog and Grok billing extension", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const binaryPath = yield* makeQualifiedFakeGrok({ exposeBilling: true });
        const snapshot = yield* checkGrokProviderStatus(
          decodeGrokSettings({ binaryPath }),
          process.cwd(),
        );
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.sandbox).toEqual({ status: "available" });
        expect(snapshot.version).toBe("1.0.4");
        expect(snapshot.models.map((model) => model.slug)).toContain("grok-build");
        const grokBuild = snapshot.models.find((model) => model.slug === "grok-build");
        expect(grokBuild?.capabilities?.optionDescriptors).toEqual([
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            currentValue: "high",
            options: [
              { id: "xhigh", label: "Extra High" },
              { id: "high", label: "High", isDefault: true },
              { id: "medium", label: "Medium" },
              { id: "low", label: "Low" },
            ],
          },
        ]);
        expect(snapshot.runtimeCapabilities?.liveSteer).toBe("supported");
        expect(snapshot.slashCommands).toEqual([
          { name: "compact", description: "Compact conversation context" },
          {
            name: "review",
            description: "Review the current changes",
            input: { hint: "optional focus" },
          },
        ]);
        expect(snapshot.skills.map((skill) => skill.name)).toEqual(["repository-review"]);
        expect(snapshot.accountRateLimits).toEqual({
          rateLimits: {
            limitId: "grok",
            limitName: "Grok usage",
            primary: {
              usedPercent: 1,
              windowDurationMins: 10_080,
              resetsAt: Math.floor(Date.parse("2026-08-21T08:49:34.446428+00:00") / 1_000),
            },
          },
          rateLimitsByLimitId: {
            grok: {
              limitId: "grok",
              limitName: "Grok usage",
              primary: {
                usedPercent: 1,
                windowDurationMins: 10_080,
                resetsAt: Math.floor(Date.parse("2026-08-21T08:49:34.446428+00:00") / 1_000),
              },
            },
          },
          checkedAt: snapshot.checkedAt,
        });
        expect(encodeProviderJsonString(snapshot.accountRateLimits)).not.toContain(
          "prepaidBalance",
        );
      }),
    ),
  );

  it.effect("does not advertise live steer when the xAI extension is absent", () =>
    Effect.gen(function* () {
      const snapshot = yield* probeWithCatalog();
      expect(snapshot.status).toBe("ready");
      expect(snapshot.runtimeCapabilities?.liveSteer).toBe("unsupported");
      expect(snapshot.auth.label).toBe("Ultra");
      expect(snapshot.models.map(({ slug }) => slug)).toEqual(["grok-build"]);
    }),
  );

  const betaCatalog = {
    currentModelId: "grok-4.7",
    availableModels: [
      {
        modelId: "grok-5-beta",
        name: "grok-5-beta",
        _meta: { supportsReasoningEffort: true, reasoningEffort: "medium" },
      },
      { modelId: "grok-4.7", name: "Grok 4.7" },
      { modelId: "grok-5-beta", name: "Duplicate" },
    ],
  };

  it.effect(
    "offers Grok 5 Beta from the settled account catalog without changing the default",
    () =>
      Effect.gen(function* () {
        const snapshot = yield* probeWithCatalog({ result: betaCatalog });
        expect(snapshot.status).toBe("ready");
        expect(snapshot.models.map(({ slug }) => slug)).toEqual(["grok-4.7", "grok-5-beta"]);
        expect(snapshot.models[1]).toMatchObject({
          name: "Grok 5 Beta",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                currentValue: "medium",
                options: [
                  { id: "max" },
                  { id: "high" },
                  { id: "medium", isDefault: true },
                  { id: "low" },
                ],
              },
            ],
          },
        });
      }),
  );

  it.effect(
    "falls back to the session catalog on failed, malformed or oversized account responses",
    () =>
      Effect.gen(function* () {
        for (const response of [
          { result: betaCatalog, error: { message: "unavailable" } },
          { result: { ...betaCatalog, availableModels: [{ modelId: "grok-5-beta" }] } },
          {
            result: {
              ...betaCatalog,
              availableModels: Array(257).fill(betaCatalog.availableModels[0]),
            },
          },
        ]) {
          const snapshot = yield* probeWithCatalog(response);
          expect(snapshot.models.map(({ slug }) => slug)).toEqual(["grok-build"]);
        }
      }),
  );

  it.effect("keeps the authenticated session list when optional discovery stalls", () =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(probeWithCatalog(undefined, pending));
      yield* Deferred.await(pending);
      yield* TestClock.adjust("3 seconds");
      const snapshot = yield* Fiber.join(fiber);
      expect(snapshot.status).toBe("ready");
      expect(snapshot.models.map(({ slug }) => slug)).toEqual(["grok-build"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports unusable auth even when unsandboxed qualification consent is enabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const binaryPath = yield* makeQualifiedFakeGrok({ noAuth: true });
        const snapshot = yield* checkGrokProviderStatus(
          decodeGrokSettings({ binaryPath, allowUnsandboxedProbe: true }),
          process.cwd(),
        );
        expect(snapshot.status).toBe("warning");
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.sandbox).toEqual({ status: "not-checked" });
        expect(snapshot.message).toContain("grok login");
      }),
    ),
  );

  it.effect(
    "qualifies Full access only with explicit consent and restores protection on revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cafecode-grok-probe-consent-" });
          const argvLog = NodePath.join(dir, "argv.jsonl");
          const requestLog = NodePath.join(dir, "requests.jsonl");
          const binaryPath = yield* Effect.promise(() =>
            writeGrokTestShim({
              directory: dir,
              source: `
const fs = require("node:fs");
const url = require("node:url");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
if (JSON.stringify(args) === JSON.stringify(["--version"])) {
  process.stdout.write("grok 1.0.34\\n");
} else if (JSON.stringify(args) === JSON.stringify(["--no-auto-update", "inspect", "--json"])) {
  process.stdout.write('{"skills":[]}\\n');
} else if (args[args.indexOf("--sandbox") + 1] === "read-only") {
  process.stderr.write("warning: sandbox could not be applied: mock host enforcement failure\\n", () => process.exit(1));
} else {
  process.env.CAFE_CODE_ACP_REQUEST_LOG_PATH = ${JSON.stringify(requestLog)};
  import(url.pathToFileURL(${JSON.stringify(mockAgentPath)}).href).catch(() => process.exit(12));
}
`,
            }),
          );

          // Bind the same synthetic executable once for the complete consent
          // lifecycle so revocation cannot accidentally reuse a ready snapshot
          // or trigger a second, unsandboxed attempt after protected failure.
          yield* provideGrokTestProcessSpawner(
            binaryPath,
            Effect.gen(function* () {
              const allowed = yield* checkGrokProviderStatusLive(
                decodeGrokSettings({ binaryPath, allowUnsandboxedProbe: true }),
              );
              expect(allowed.status).toBe("ready");
              expect(allowed.auth.status).toBe("authenticated");
              expect(allowed.sandbox).toEqual({ status: "not-checked" });
              expect(allowed.message).toBe(
                "Grok is ready for Full access without a sandbox. Text generation helpers still require a working sandbox.",
              );

              for (const settings of [
                decodeGrokSettings({ binaryPath, allowUnsandboxedProbe: false }),
                decodeGrokSettings({ binaryPath }),
              ]) {
                const protectedResult = yield* checkGrokProviderStatusLive(settings);
                expect(protectedResult.status).toBe("error");
                expect(protectedResult.auth.status).toBe("unknown");
                expect(protectedResult.sandbox).toEqual({
                  status: "unavailable",
                  reason: "sandbox-unavailable",
                });
              }
            }),
          );

          const attempts = (yield* fs.readFileString(argvLog))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          const acpArgs = (sandbox: string) => [
            "--no-auto-update",
            "--sandbox",
            sandbox,
            "--permission-mode",
            "default",
            "agent",
            "--no-leader",
            "stdio",
          ];
          expect(attempts).toEqual([
            ["--version"],
            acpArgs("off"),
            ["--no-auto-update", "inspect", "--json"],
            ["--version"],
            acpArgs("read-only"),
            ["--version"],
            acpArgs("read-only"),
          ]);
          const requests = (yield* fs.readFileString(requestLog))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(requests.map((request) => request.method)).toEqual([
            "process/argv",
            "initialize",
            "authenticate",
            "session/new",
            "x.ai/interject",
          ]);
          expect(
            requests.find((request) => request.method === "session/new")?.params.mcpServers,
          ).toEqual([]);
          // The capability request targets an impossible session and carries no
          // prompt text. No model prompt, provider command, or permission bypass
          // is authorized by the health-check opt-in.
          expect(requests.at(-1)?.params).toEqual({
            sessionId: "cafe-code-capability-probe-no-session",
            text: "",
            interjectionId: "cafe-code-capability-probe",
          });
        }),
      ),
  );
});

describe("makeGrokContinuationGroupKey", () => {
  it("shares the actual default home identity but isolates distinct Grok homes", () => {
    const instanceId = ProviderInstanceId.make("grok-work");
    expect(makeGrokContinuationGroupKey(instanceId, "")).toBe(
      makeGrokContinuationGroupKey(instanceId, "~/.grok"),
    );
    expect(makeGrokContinuationGroupKey(instanceId, "/tmp/grok-a")).not.toBe(
      makeGrokContinuationGroupKey(instanceId, "/tmp/grok-b"),
    );
  });

  it("does not expose the resolved home path in the continuation key", () => {
    const key = makeGrokContinuationGroupKey(
      ProviderInstanceId.make("grok-private"),
      "/private/users/alice/.grok",
    );
    expect(key).not.toContain("/private/users/alice");
  });
});

describe("Grok native update capabilities", () => {
  it("enables native grok update only for default or native install paths", () => {
    expect(isGrokNativeUpdatePath("")).toBe(true);
    expect(isGrokNativeUpdatePath("grok")).toBe(true);
    expect(isGrokNativeUpdatePath("/Users/alice/.local/bin/grok")).toBe(true);
    expect(isGrokNativeUpdatePath("/Users/alice/.grok/bin/grok")).toBe(true);
    expect(isGrokNativeUpdatePath("/opt/custom/bin/grok")).toBe(false);

    const nativeCaps = resolveGrokMaintenanceCapabilities("");
    expect(nativeCaps.update).toEqual({
      command: "grok update",
      executable: "grok",
      args: ["update"],
      lockKey: "grok-native",
    });

    const manualCaps = resolveGrokMaintenanceCapabilities("/opt/custom/bin/grok");
    expect(manualCaps.update).toBeNull();
  });

  it("parses valid semver latestVersion from grok update --check --json", () => {
    expect(
      parseGrokLatestVersionFromUpdateCheck(
        JSON.stringify({
          currentVersion: "1.0.91",
          latestVersion: "1.0.92",
          updateAvailable: true,
        }),
      ),
    ).toBe("1.0.92");
    expect(parseGrokLatestVersionFromUpdateCheck("not json")).toBeNull();
    expect(
      parseGrokLatestVersionFromUpdateCheck(JSON.stringify({ latestVersion: null })),
    ).toBeNull();
  });
});

describe("Grok health check ~/... homePath expansion", () => {
  it.effect(
    "passes the expanded GROK_HOME and expected arguments to version, ACP, and inspect children",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempHome = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-grok-health-home-",
          });
          // os.homedir reads USERPROFILE on Windows, even when HOME is present.
          const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
          const previousHome = process.env[homeKey];
          process.env[homeKey] = tempHome;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (previousHome === undefined) {
                delete process.env[homeKey];
              } else {
                process.env[homeKey] = previousHome;
              }
            }),
          );

          const binaryPath = yield* makeQualifiedFakeGrok();
          const spawned: Array<{
            readonly command: string;
            readonly args: ReadonlyArray<string>;
            readonly grokHome: string | undefined;
          }> = [];
          const expectedHome = NodePath.join(tempHome, "grok-health");
          const checked = yield* provideGrokTestProcessSpawner(
            binaryPath,
            Effect.gen(function* () {
              const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
              const capturingSpawner = ChildProcessSpawner.make((command) => {
                if (command._tag === "StandardCommand") {
                  spawned.push({
                    command: command.command,
                    args: command.args,
                    grokHome: command.options.env?.GROK_HOME,
                  });
                }
                return realSpawner.spawn(command);
              });
              return yield* checkGrokProviderStatusLive(
                decodeGrokSettings({ binaryPath, homePath: "~/grok-health" }),
                tempHome,
                { PATH: process.env.PATH },
              ).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner),
              );
            }),
          );

          expect(checked.status).toBe("ready");
          expect(spawned).toHaveLength(3);
          expect(spawned[0]?.command).toBe(binaryPath);
          expect(spawned[0]?.args).toEqual(["--version"]);
          expect(spawned[1]?.command).toBe(binaryPath);
          expect(spawned[1]?.args).toEqual([
            "--no-auto-update",
            "--sandbox",
            "read-only",
            "--permission-mode",
            "default",
            "agent",
            "--no-leader",
            "stdio",
          ]);
          expect(spawned[2]?.command).toBe(binaryPath);
          expect(spawned[2]?.args).toEqual(["--no-auto-update", "inspect", "--json"]);
          for (const invocation of spawned) {
            expect(invocation.grokHome).toBe(expectedHome);
          }
        }),
      ).pipe(
        Effect.flatMap((result) => Effect.succeed(result)),
        Effect.provide(NodeServices.layer),
      ),
  );
});
