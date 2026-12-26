// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  query as claudeQuery,
  type AccountInfo,
  type Options as ClaudeQueryOptions,
  type Query as ClaudeQuery,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSettings } from "@cafecode/contracts";
import { assert, beforeEach, describe, it } from "@effect/vitest";
import { vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(),
}));

import { probeClaudeCapabilities } from "./ClaudeProvider.ts";

const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const mockClaudeSettings: ClaudeSettings = {
  ...defaultClaudeSettings,
  binaryPath:
    process.platform === "win32"
      ? "C:\\cafecode-fixture-missing\\claude.exe"
      : "/cafecode-fixture-missing/claude.exe",
};

const claudeQueryMock = vi.mocked(claudeQuery);

describe("probeClaudeCapabilities", () => {
  beforeEach(() => {
    claudeQueryMock.mockReset();
  });

  it.effect(
    "isolates hooks, MCP servers, project/local settings, and cwd while keeping user settings",
    () =>
      Effect.gen(function* () {
        let capturedOptions: ClaudeQueryOptions | undefined;
        let cwdExistedDuringProbe = false;
        let cwdRealPathDuringProbe: string | undefined;
        let cwdEntriesDuringProbe: ReadonlyArray<string> | undefined;
        let closed = false;

        claudeQueryMock.mockImplementation(
          (input: {
            prompt: string | AsyncIterable<SDKUserMessage>;
            options?: ClaudeQueryOptions;
          }) => {
            capturedOptions = input.options;
            if (typeof input.options?.cwd === "string") {
              cwdExistedDuringProbe =
                NodeFS.existsSync(input.options.cwd) &&
                NodeFS.statSync(input.options.cwd).isDirectory();
              if (cwdExistedDuringProbe) {
                cwdRealPathDuringProbe = NodeFS.realpathSync(input.options.cwd);
                cwdEntriesDuringProbe = NodeFS.readdirSync(input.options.cwd);
              }
            }
            return {
              initializationResult: async () => ({
                commands: [{ name: "review", description: "Review code", argumentHint: "" }],
                output_style: "default",
                available_output_styles: ["default"],
                models: [
                  {
                    value: "claude-sonnet-5",
                    displayName: "Claude Sonnet 5",
                    description: "Sonnet",
                  },
                ],
                account: {
                  email: "user@example.com",
                  apiKeySource: "apiKeyHelper",
                  apiProvider: "firstParty",
                } satisfies AccountInfo,
              }),
              close: () => {
                closed = true;
              },
            } as unknown as ClaudeQuery;
          },
        );

        const result = yield* probeClaudeCapabilities(mockClaudeSettings, {}).pipe(
          Effect.provide(Path.layer),
        );

        assert.isDefined(capturedOptions);
        assert.deepStrictEqual(capturedOptions.settingSources, ["user"]);
        assert.deepStrictEqual(capturedOptions.settings, { disableAllHooks: true });
        assert.strictEqual(capturedOptions.settingsDelivery, "argv");
        assert.strictEqual(capturedOptions.strictMcpConfig, true);
        assert.deepStrictEqual(capturedOptions.mcpServers, {});

        if (typeof capturedOptions.cwd !== "string" || typeof cwdRealPathDuringProbe !== "string") {
          assert.fail("Expected probeClaudeCapabilities to pass an existing directory cwd.");
        }
        const probeCwd = capturedOptions.cwd;
        assert.isTrue(cwdExistedDuringProbe);
        assert.deepStrictEqual(cwdEntriesDuringProbe, []);
        const relativeToTmp = NodePath.relative(
          NodeFS.realpathSync(NodeOS.tmpdir()),
          cwdRealPathDuringProbe,
        );
        assert.isFalse(relativeToTmp.startsWith("..") || NodePath.isAbsolute(relativeToTmp));
        const relativeToRepo = NodePath.relative(
          NodeFS.realpathSync(process.cwd()),
          cwdRealPathDuringProbe,
        );
        assert.isTrue(relativeToRepo.startsWith("..") || NodePath.isAbsolute(relativeToRepo));
        assert.isFalse(NodeFS.existsSync(probeCwd));

        assert.isTrue(closed);
        if (result.kind !== "success") assert.fail("Expected a completed Claude initialization");
        assert.deepStrictEqual(result.capabilities, {
          email: "user@example.com",
          subscriptionType: undefined,
          tokenSource: undefined,
          apiKeySource: "apiKeyHelper",
          apiProvider: "firstParty",
          slashCommands: [{ name: "review", description: "Review code" }],
          models: [
            {
              value: "claude-sonnet-5",
              displayName: "Claude Sonnet 5",
            },
          ],
        });
      }),
  );

  it.effect("cleans up the temporary probe directory when initialization fails", () =>
    Effect.gen(function* () {
      let capturedCwd: string | undefined;

      claudeQueryMock.mockImplementation(
        (input: {
          prompt: string | AsyncIterable<SDKUserMessage>;
          options?: ClaudeQueryOptions;
        }) => {
          capturedCwd = input.options?.cwd;
          return {
            initializationResult: async () => {
              throw new Error("init failed");
            },
            close: () => {},
          } as unknown as ClaudeQuery;
        },
      );

      const result = yield* probeClaudeCapabilities(mockClaudeSettings, {}).pipe(
        Effect.provide(Path.layer),
      );

      assert.deepStrictEqual(result, { kind: "error" });
      if (typeof capturedCwd !== "string") {
        assert.fail("Expected probeClaudeCapabilities to pass a cwd before failing.");
      }
      assert.isFalse(NodeFS.existsSync(capturedCwd));
    }),
  );

  it.effect(
    "reports the SDK deadline separately and closes the hung query without sending input",
    () =>
      Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        let captured: ClaudeQueryOptions | undefined;
        const close = vi.fn();
        claudeQueryMock.mockImplementation(({ options }) => {
          captured = options;
          return {
            initializationResult: () => {
              started.resolve();
              return new Promise<never>(() => {});
            },
            close,
          } as unknown as ClaudeQuery;
        });
        const fiber = yield* probeClaudeCapabilities(mockClaudeSettings, {}).pipe(
          Effect.provide(Path.layer),
          Effect.forkChild,
        );
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust(7_999);
        assert.strictEqual(close.mock.calls.length, 0);
        yield* TestClock.adjust(1);
        assert.deepStrictEqual(yield* Fiber.join(fiber), { kind: "timeout" });
        assert.strictEqual(close.mock.calls.length, 1);
        assert.isTrue(captured?.abortController?.signal.aborted);
        if (typeof captured?.cwd !== "string") assert.fail("Expected an isolated probe directory");
        assert.isFalse(NodeFS.existsSync(captured.cwd));
      }),
  );
});
