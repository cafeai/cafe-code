// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, type ModelCapabilities } from "@cafecode/contracts";
import { createModelCapabilities } from "@cafecode/shared/model";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  buildServerProvider,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
} from "./providerSnapshot.ts";
import { supportsSubagentConcurrency } from "./Drivers/SubagentConcurrency.ts";

const CUSTOM_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "variant",
      label: "Reasoning",
      type: "select",
      options: [{ id: "medium", label: "Medium", isDefault: true }],
      currentValue: "medium",
    },
    {
      id: "agent",
      label: "Agent",
      type: "select",
      options: [{ id: "build", label: "Build", isDefault: true }],
      currentValue: "build",
    },
  ],
});

describe("parseGenericCliVersion", () => {
  it("preserves stable version output used by every shared provider probe", () => {
    for (const [output, version] of [
      ["codex-cli 0.159.0\n", "0.159.0"],
      ["2.1.217 (Claude Code)\n", "2.1.217"],
      ["opencode 1.17.18\n", "1.17.18"],
      ["opencode v2.6.6\n", "2.6.6"],
      ["v2.6.6\n", "2.6.6"],
      ["Grok CLI 0.9.3\n", "0.9.3"],
      ["version: 0.159.2\n", "0.159.2"],
      ["codex-cli-0.159.0\n", "0.159.0"],
    ] as const) {
      expect(parseGenericCliVersion(output)).toBe(version);
    }
  });

  it("does not turn a native prerelease token into qualified stable support", () => {
    for (const [driver, output, version] of [
      ["codex", "codex-cli 0.159.0-alpha.1\n", "0.159.0-alpha.1"],
      ["codex", "codex-cli 0.160.0-beta-2.1\n", "0.160.0-beta-2.1"],
      ["claudeAgent", "2.1.217-beta.1 (Claude Code)\n", "2.1.217-beta.1"],
      ["claudeAgent", "2.1.288-rc.1 (Claude Code)\n", "2.1.288-rc.1"],
    ] as const) {
      const parsed = parseGenericCliVersion(output);
      expect(parsed).toBe(version);
      expect(supportsSubagentConcurrency(driver, parsed)).toBe(false);
    }
    expect(parseGenericCliVersion("opencode v2.6.6-beta.1\n")).toBe("2.6.6-beta.1");
    expect(supportsSubagentConcurrency("codex", parseGenericCliVersion("codex-cli 0.159.0"))).toBe(
      true,
    );
    expect(
      supportsSubagentConcurrency("claudeAgent", parseGenericCliVersion("2.1.217 (Claude Code)")),
    ).toBe(true);
  });

  it("refuses build metadata unsupported by shared minimum-version comparisons", () => {
    // A complete +build token must not reach shared comparison's lexical
    // fallback or be replaced by a later unrelated stable SDK version.
    for (const output of [
      "codex-cli 0.159.0+build.42\n",
      "2.1.29+build.1 (Claude Code)\n",
      "2.1.288-rc.1+build.4 (Claude Code)\n",
      "opencode 1.17.18-dev.3+local-build\n",
      "Grok CLI 0.9.3+build.1\n",
      "codex-cli 0.159.0+build.42\nunrelated SDK 9.9.9",
    ]) {
      const parsed = parseGenericCliVersion(output);
      expect(parsed).toBeNull();
      expect(supportsSubagentConcurrency("codex", parsed)).toBe(false);
      expect(supportsSubagentConcurrency("claudeAgent", parsed)).toBe(false);
    }
  });

  it("refuses unknown or malformed contiguous tokens instead of qualifying a numeric prefix", () => {
    for (const output of [
      "version unknown",
      "GPT-6.1-Sol",
      "codex-cli 0.159",
      "codex-cli 0.159\nunrelated SDK 9.9.9",
      "2.1 (Claude Code)\nunrelated SDK 9.9.9",
      "codex-cli 00.159.0",
      "codex-cli 0.0159.0",
      "codex-cli 0.159.00",
      "02.1.217 (Claude Code)",
      "codex-cli 0.159.0-",
      "codex-cli 0.159.0+",
      "codex-cli 0.159.0-alpha..1",
      "codex-cli 0.159.0+build..1",
      "codex-cli 0.159.0.1",
      "codex-cli 0.159.0bad",
      "codex-cli 0.159.0_beta",
      "codex-cli x0.159.0",
      "opencode vv2.6.6",
      "opencode v2.6.6+build.1",
      "codex-cli 0.159.0-alpha..1\nunrelated SDK 9.9.9",
      "codex-cli 0.159.0-alpha..1-2.3.4",
    ]) {
      const parsed = parseGenericCliVersion(output);
      expect(parsed).toBeNull();
      expect(supportsSubagentConcurrency("codex", parsed)).toBe(false);
      expect(supportsSubagentConcurrency("claudeAgent", parsed)).toBe(false);
    }
  });
});

describe("providerModelsFromSettings", () => {
  it("applies the provided capabilities to custom models", () => {
    const models = providerModelsFromSettings(
      [],
      ProviderDriverKind.make("codex"),
      ["openai/gpt-5"],
      CUSTOM_MODEL_CAPABILITIES,
    );

    expect(models).toEqual([
      {
        slug: "openai/gpt-5",
        name: "openai/gpt-5",
        isCustom: true,
        capabilities: CUSTOM_MODEL_CAPABILITIES,
      },
    ]);
  });
});

describe("buildServerProvider catalogue provenance", () => {
  const input = {
    driver: ProviderDriverKind.make("codex"),
    presentation: { displayName: "Codex" },
    enabled: true,
    checkedAt: "2026-04-10T00:00:00.000Z",
    models: [],
    probe: {
      installed: true,
      version: "0.162.1",
      status: "ready" as const,
      auth: { status: "authenticated" as const },
    },
  };

  it("forwards explicit finite Codex provenance and does not infer it from successful health", () => {
    expect(buildServerProvider(input)).not.toHaveProperty("codexModelCatalogSource");
    for (const codexModelCatalogSource of ["fallback", "native"] as const) {
      expect(
        buildServerProvider({ ...input, codexModelCatalogSource }).codexModelCatalogSource,
      ).toBe(codexModelCatalogSource);
    }
  });

  it("never grants another driver Codex catalogue provenance", () => {
    expect(
      buildServerProvider({
        ...input,
        driver: ProviderDriverKind.make("claudeAgent"),
        codexModelCatalogSource: "native",
      }),
    ).not.toHaveProperty("codexModelCatalogSource");
    const { driver: _draftDriver, ...draftInput } = input;
    const draft = buildServerProvider({
      ...draftInput,
      codexModelCatalogSource: "native",
    });
    expect(draft.codexModelCatalogSource).toBe("native");
    expect(draft).not.toHaveProperty("versionAdvisory");
    expect(buildServerProvider(draftInput)).not.toHaveProperty("codexModelCatalogSource");
  });

  it("requires an own inert finite origin without invoking its getter", () => {
    const inherited = Object.assign(Object.create({ codexModelCatalogSource: "native" }), input);
    expect(buildServerProvider(inherited)).not.toHaveProperty("codexModelCatalogSource");
    let getterCalls = 0;
    const accessor = Object.defineProperty({ ...input }, "codexModelCatalogSource", {
      get() {
        getterCalls += 1;
        throw new Error("must not inspect producer accessors");
      },
    });
    expect(buildServerProvider(accessor)).not.toHaveProperty("codexModelCatalogSource");
    expect(getterCalls).toBe(0);
    for (const source of [null, "assumed-native", { source: "native" }, 1]) {
      expect(
        buildServerProvider({ ...input, codexModelCatalogSource: source } as unknown as Parameters<
          typeof buildServerProvider
        >[0]),
      ).not.toHaveProperty("codexModelCatalogSource");
    }
  });
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("spawnAndCollect", () => {
  it.live("escalates to SIGKILL by default when a timed-out child ignores SIGTERM", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return;
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cafe-spawn-collect-"));
      const pidFile = NodePath.join(tempDir, "child.pid");
      const scriptPath = NodePath.join(tempDir, "ignore-sigterm.cjs");
      NodeFS.writeFileSync(
        scriptPath,
        [
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          // Safety exit so running this test against unpatched code fails quickly instead of hanging forever.
          "setTimeout(() => process.exit(0), 4000);",
        ].join("\n"),
        "utf8",
      );

      let recordedPid: number | undefined;
      yield* Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const result = yield* spawnAndCollect(
          process.execPath,
          ChildProcess.make(process.execPath, [scriptPath, pidFile]),
        ).pipe(Effect.timeoutOption("500 millis"));
        const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;

        if (NodeFS.existsSync(pidFile)) {
          recordedPid = Number.parseInt(NodeFS.readFileSync(pidFile, "utf8").trim(), 10);
        }

        expect(Option.isNone(result)).toBe(true);
        expect(elapsedMs).toBeLessThan(2_500);
        expect(Number.isInteger(recordedPid)).toBe(true);
        if (recordedPid !== undefined) {
          expect(isProcessAlive(recordedPid)).toBe(false);
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (recordedPid !== undefined && isProcessAlive(recordedPid)) {
              try {
                process.kill(recordedPid, "SIGKILL");
              } catch {
                // Ignore already-exited test child.
              }
            }
            NodeFS.rmSync(tempDir, { recursive: true, force: true });
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not signal an already-exited child and preserves output and exit code", () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      let killCalls = 0;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(42),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            // Simulate a handle whose isRunning still reports true right as exitCode settles.
            isRunning: Effect.succeed(true),
            kill: () =>
              Effect.sync(() => {
                killCalls += 1;
              }),
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode("2.1.300\n")),
            stderr: Stream.make(encoder.encode("warn\n")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const result = yield* spawnAndCollect(
        "/cafecode-fixture/claude",
        ChildProcess.make("/cafecode-fixture/claude", ["--version"]),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      expect(result).toEqual({
        stdout: "2.1.300\n",
        stderr: "warn\n",
        code: 0,
      });
      expect(killCalls).toBe(0);
    }),
  );
});
