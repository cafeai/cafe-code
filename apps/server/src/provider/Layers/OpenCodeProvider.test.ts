// @effect-diagnostics nodeBuiltinImport:off
import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach } from "vitest";

import { OpenCodeSettings } from "@cafecode/contracts";
import { ServerConfig } from "../../config.ts";
import {
  OpenCodeRuntime,
  OpenCodeRuntimeError,
  OpenCodeRuntimeLive,
  type OpenCodeRuntimeShape,
} from "../opencodeRuntime.ts";
import { checkOpenCodeProviderStatus } from "./OpenCodeProvider.ts";
import type { OpenCodeInventory } from "../opencodeRuntime.ts";
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);

const DEFAULT_VERSION_STDOUT = "opencode 1.14.19\n";

/**
 * The legacy `OpenCodeProviderLive` Layer + `OpenCodeProvider` service tag
 * are deleted. The snapshot-producing logic they wrapped now lives in the
 * standalone `checkOpenCodeProviderStatus(settings, cwd)` Effect, which
 * drivers call directly when building their per-instance snapshot
 * `ServerProviderShape`. Tests mirror that shape: build a settings payload,
 * invoke the check, assert on the returned snapshot.
 */

const runtimeMock = {
  state: {
    runVersionError: null as Error | null,
    runVersionDelay: null as "never" | number | null,
    connectDelayMs: null as number | null,
    versionStdout: DEFAULT_VERSION_STDOUT,
    inventoryError: null as Error | null,
    inventoryDelay: null as "never" | number | null,
    closeCalls: 0,
    inventory: {
      providerList: { connected: [] as string[], all: [] as unknown[], default: {} },
      agents: [] as unknown[],
    } as unknown,
  },
  reset() {
    this.state.runVersionError = null;
    this.state.runVersionDelay = null;
    this.state.connectDelayMs = null;
    this.state.versionStdout = DEFAULT_VERSION_STDOUT;
    this.state.inventoryError = null;
    this.state.inventoryDelay = null;
    this.state.closeCalls = 0;
    this.state.inventory = {
      providerList: { connected: [], all: [] as unknown[], default: {} },
      agents: [] as unknown[],
    };
  },
};

const OpenCodeRuntimeTestDouble: OpenCodeRuntimeShape = {
  startOpenCodeServerProcess: () =>
    Effect.succeed({
      url: "http://127.0.0.1:4301",
      exitCode: Effect.never,
    }),
  connectToOpenCodeServer: ({ serverUrl }) =>
    Effect.gen(function* () {
      if (!serverUrl) {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            runtimeMock.state.closeCalls += 1;
          }),
        );
      }
      if (runtimeMock.state.connectDelayMs !== null) {
        yield* Effect.sleep(runtimeMock.state.connectDelayMs);
      }
      return {
        url: serverUrl ?? "http://127.0.0.1:4301",
        exitCode: null,
        external: Boolean(serverUrl),
      };
    }),
  runOpenCodeCommand: () =>
    Effect.gen(function* () {
      if (runtimeMock.state.runVersionDelay === "never") {
        return yield* Effect.never;
      }
      if (typeof runtimeMock.state.runVersionDelay === "number") {
        yield* Effect.sleep(runtimeMock.state.runVersionDelay);
      }
      if (runtimeMock.state.runVersionError) {
        return yield* Effect.fail(
          new OpenCodeRuntimeError({
            operation: "runOpenCodeCommand",
            detail: runtimeMock.state.runVersionError.message,
            cause: runtimeMock.state.runVersionError,
          }),
        );
      }
      return { stdout: runtimeMock.state.versionStdout, stderr: "", code: 0 };
    }),
  createOpenCodeSdkClient: () =>
    ({}) as unknown as ReturnType<OpenCodeRuntimeShape["createOpenCodeSdkClient"]>,
  loadOpenCodeInventory: () =>
    Effect.gen(function* () {
      if (runtimeMock.state.inventoryDelay === "never") {
        return yield* Effect.never;
      }
      if (typeof runtimeMock.state.inventoryDelay === "number") {
        yield* Effect.sleep(runtimeMock.state.inventoryDelay);
      }
      if (runtimeMock.state.inventoryError) {
        return yield* Effect.fail(
          new OpenCodeRuntimeError({
            operation: "loadOpenCodeInventory",
            detail: runtimeMock.state.inventoryError.message,
            cause: runtimeMock.state.inventoryError,
          }),
        );
      }
      return runtimeMock.state.inventory as OpenCodeInventory;
    }),
};

beforeEach(() => {
  runtimeMock.reset();
});

const testLayer = Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble).pipe(
  // Provider probes retain their workspace cwd, but derived data directories
  // belong to this fixture layer and retire with its existing scope.
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cafe-opencode-provider-" })),
  Layer.provideMerge(NodeServices.layer),
);

const makeOpenCodeSettings = (overrides?: Partial<OpenCodeSettings>): OpenCodeSettings =>
  decodeOpenCodeSettings({
    enabled: true,
    binaryPath: "opencode",
    serverUrl: "",
    serverPassword: "",
    customModels: [],
    ...overrides,
  });

it.layer(testLayer)("checkOpenCodeProviderStatus", (it) => {
  it.effect("shows a codex-style missing binary message", () =>
    Effect.gen(function* () {
      runtimeMock.state.runVersionError = new Error("spawn opencode ENOENT");
      const snapshot = yield* checkOpenCodeProviderStatus(makeOpenCodeSettings(), process.cwd());

      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.installed, false);
      assert.equal(snapshot.message, "OpenCode CLI (`opencode`) is not installed or not on PATH.");
    }),
  );

  it.effect("hides generic Effect.tryPromise text for local CLI probe failures", () =>
    Effect.gen(function* () {
      runtimeMock.state.runVersionError = new Error("An error occurred in Effect.tryPromise");
      const snapshot = yield* checkOpenCodeProviderStatus(makeOpenCodeSettings(), process.cwd());

      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.installed, true);
      assert.equal(snapshot.message, "Failed to execute OpenCode CLI health check.");
    }),
  );

  it.effect("emits OpenCode variant defaults so trait picker can resolve a visible selection", () =>
    Effect.gen(function* () {
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["openai"],
          all: [
            {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5.4": {
                  id: "gpt-5.4",
                  name: "GPT-5.4",
                  variants: {
                    none: {},
                    low: {},
                    medium: {},
                    high: {},
                    xhigh: {},
                  },
                },
              },
            },
          ],
          default: {},
        },
        agents: [
          { name: "build", hidden: false, mode: "primary" },
          { name: "plan", hidden: false, mode: "primary" },
        ],
      };

      const snapshot = yield* checkOpenCodeProviderStatus(makeOpenCodeSettings(), process.cwd());
      const model = snapshot.models.find((entry) => entry.slug === "openai/gpt-5.4");

      assert.ok(model);
      const variantDescriptor = model.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "variant" && descriptor.type === "select",
      );
      assert.ok(variantDescriptor && variantDescriptor.type === "select");
      assert.equal(
        variantDescriptor.options.find((option) => option.isDefault === true)?.id,
        "medium",
      );
      const agentDescriptor = model.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "agent" && descriptor.type === "select",
      );
      assert.ok(agentDescriptor && agentDescriptor.type === "select");
      assert.equal(
        agentDescriptor.options.find((option) => option.isDefault === true)?.id,
        "build",
      );
    }),
  );

  it.effect("closes the local OpenCode server scope after provider refresh", () =>
    Effect.gen(function* () {
      yield* checkOpenCodeProviderStatus(makeOpenCodeSettings(), process.cwd());

      assert.equal(runtimeMock.state.closeCalls, 1);
    }),
  );
});

it.layer(testLayer)("checkOpenCodeProviderStatus with configured server URL", (it) => {
  it.effect("maps configured server failures to friendly errors", () =>
    Effect.gen(function* () {
      const cases = [
        {
          name: "authentication failure",
          error: new Error("401 Unauthorized"),
          message: "OpenCode server rejected authentication. Check the server URL and password.",
        },
        {
          name: "connection failure",
          error: new Error("fetch failed: connect ECONNREFUSED 127.0.0.1:9999"),
          message:
            "Couldn't reach the configured OpenCode server at http://127.0.0.1:9999. Check that the server is running and the URL is correct.",
        },
      ];

      for (const testCase of cases) {
        runtimeMock.state.inventoryError = testCase.error;
        const snapshot = yield* checkOpenCodeProviderStatus(
          makeOpenCodeSettings({
            serverUrl: "http://127.0.0.1:9999",
            serverPassword: "secret-password",
          }),
          process.cwd(),
        );

        assert.equal(snapshot.status, "error", testCase.name);
        assert.equal(snapshot.installed, true, testCase.name);
        assert.equal(snapshot.message, testCase.message, testCase.name);
      }
    }),
  );

  it.effect("times out a hanging opencode --version without reporting OpenCode as missing", () =>
    Effect.gen(function* () {
      runtimeMock.state.runVersionDelay = "never";
      const fiber = yield* checkOpenCodeProviderStatus(makeOpenCodeSettings(), process.cwd()).pipe(
        Effect.forkChild,
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* TestClock.adjust("5 seconds");
          yield* Effect.yieldNow;
          const polled = fiber.pollUnsafe();
          assert.ok(polled !== undefined, "Expected opencode --version check to time out");
          assert.equal(Exit.isSuccess(polled), true);
          if (Exit.isSuccess(polled)) {
            assert.equal(polled.value.installed, true);
            assert.equal(polled.value.status, "error");
            assert.equal(polled.value.version, null);
            assert.match(polled.value.message ?? "", /timed out/i);
            assert.doesNotMatch(polled.value.message ?? "", /not installed/i);
          }
        }),
        Fiber.interrupt(fiber),
      );
    }),
  );

  it.effect(
    "times out a hanging inventory check, closes the local server scope, and preserves version",
    () =>
      Effect.gen(function* () {
        runtimeMock.state.inventoryDelay = "never";
        const fiber = yield* checkOpenCodeProviderStatus(
          makeOpenCodeSettings(),
          process.cwd(),
        ).pipe(Effect.forkChild);

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* TestClock.adjust("10 seconds");
            yield* Effect.yieldNow;
            const polled = fiber.pollUnsafe();
            assert.ok(polled !== undefined, "Expected OpenCode inventory check to time out");
            assert.equal(Exit.isSuccess(polled), true);
            if (Exit.isSuccess(polled)) {
              assert.equal(polled.value.installed, true);
              assert.equal(polled.value.status, "error");
              assert.equal(polled.value.version, "1.14.19");
              assert.match(polled.value.message ?? "", /timed out/i);
              assert.doesNotMatch(polled.value.message ?? "", /not installed/i);
            }
            assert.equal(runtimeMock.state.closeCalls, 1);
          }),
          Fiber.interrupt(fiber),
        );
      }),
  );

  it.effect(
    "times out a hanging external OpenCode inventory check with an unreachable-server message",
    () =>
      Effect.gen(function* () {
        runtimeMock.state.inventoryDelay = "never";
        const fiber = yield* checkOpenCodeProviderStatus(
          makeOpenCodeSettings({
            serverUrl: "http://127.0.0.1:9999",
          }),
          process.cwd(),
        ).pipe(Effect.forkChild);

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* TestClock.adjust("10 seconds");
            yield* Effect.yieldNow;
            const polled = fiber.pollUnsafe();
            assert.ok(
              polled !== undefined,
              "Expected external OpenCode inventory check to time out",
            );
            assert.equal(Exit.isSuccess(polled), true);
            if (Exit.isSuccess(polled)) {
              assert.equal(polled.value.installed, true);
              assert.equal(polled.value.status, "error");
              assert.equal(
                polled.value.message,
                "Couldn't reach the configured OpenCode server at http://127.0.0.1:9999. Check that the server is running and the URL is correct.",
              );
            }
          }),
          Fiber.interrupt(fiber),
        );
      }),
  );

  it.effect("allows a slow first start of opencode serve within its start budget", () =>
    Effect.gen(function* () {
      runtimeMock.state.connectDelayMs = 4_500;
      runtimeMock.state.inventoryDelay = 1_000;
      const fiber = yield* checkOpenCodeProviderStatus(makeOpenCodeSettings(), process.cwd()).pipe(
        Effect.forkChild,
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* TestClock.adjust("4500 millis");
          yield* TestClock.adjust("1000 millis");
          const snapshot = yield* Fiber.join(fiber);
          assert.equal(snapshot.installed, true);
          assert.equal(snapshot.status, "warning");
          assert.equal(snapshot.version, "1.14.19");
          assert.equal(runtimeMock.state.closeCalls, 1);
        }),
        Fiber.interrupt(fiber),
      );
    }),
  );
});

function isTestProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

it.live("runOpenCodeCommand escalates to SIGKILL when a real child ignores SIGTERM", () =>
  Effect.gen(function* () {
    if (process.platform === "win32") return;
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cafe-opencode-cmd-"));
    const pidFile = NodePath.join(tempDir, "child.pid");
    const jsPath = NodePath.join(tempDir, "ignore-sigterm.cjs");
    NodeFS.writeFileSync(
      jsPath,
      [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        "fs.writeFileSync(process.argv[2], String(process.pid));",
        "setTimeout(() => process.exit(0), 4000);",
      ].join("\n"),
      "utf8",
    );

    let recordedPid: number | undefined;
    yield* Effect.gen(function* () {
      const runtime = yield* OpenCodeRuntime;
      const startedAt = yield* Clock.currentTimeMillis;
      const result = yield* runtime
        .runOpenCodeCommand({
          binaryPath: process.execPath,
          args: [jsPath, pidFile],
        })
        .pipe(Effect.timeoutOption("500 millis"));
      const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;

      if (NodeFS.existsSync(pidFile)) {
        recordedPid = Number.parseInt(NodeFS.readFileSync(pidFile, "utf8").trim(), 10);
      }

      assert.equal(Option.isNone(result), true);
      assert.ok(elapsedMs < 2_500, `Expected SIGKILL escalation under 2.5s, took ${elapsedMs}ms`);
      assert.ok(Number.isInteger(recordedPid), "Expected test child to record its PID");
      if (recordedPid !== undefined) {
        assert.equal(isTestProcessAlive(recordedPid), false);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (recordedPid !== undefined && isTestProcessAlive(recordedPid)) {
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
  }).pipe(Effect.provide(OpenCodeRuntimeLive.pipe(Layer.provide(NodeServices.layer)))),
);
