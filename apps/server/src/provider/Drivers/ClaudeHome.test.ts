import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CLAUDE_MAX_CONCURRENT_SUBAGENTS,
  CLAUDE_MAX_OUTPUT_TOKENS,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ClaudeSettings,
} from "@cafecode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";

import { resolveClaudeConfigDirectory } from "../Layers/ClaudeAdapter.ts";
import {
  isPersistedBindingContinuationMismatch,
  PROVIDER_CONTINUATION_KEY_REVISION,
} from "../providerContinuation.ts";
import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  makeClaudeNonChatEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";
import { supportsCodexContextWindow } from "./CodexContextWindow.ts";
import {
  resolveConfiguredSubagentLimit,
  supportsSubagentConcurrency,
} from "./SubagentConcurrency.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude response-cap environment", () => {
    it.effect("keeps non-chat operations on their inherited output policy", () =>
      Effect.gen(function* () {
        const config = {
          homePath: "",
          maxOutputTokens: CLAUDE_MAX_OUTPUT_TOKENS,
          maxConcurrentSubagents: 3,
        };
        const unset = yield* makeClaudeNonChatEnvironment(config, {});
        expect(Object.hasOwn(unset, "CLAUDE_CODE_MAX_OUTPUT_TOKENS")).toBe(false);
        expect(unset.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("3");
        const inherited = Object.freeze({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000" });
        const env = yield* makeClaudeNonChatEnvironment(config, inherited);
        expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("32000");
        expect(inherited.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("32000");
      }),
    );

    it.effect("keeps omission and inherited provider parsing authoritative", () =>
      Effect.gen(function* () {
        const unset = yield* makeClaudeEnvironment({ homePath: "" }, {});
        expect(Object.hasOwn(unset, "CLAUDE_CODE_MAX_OUTPUT_TOKENS")).toBe(false);
        // An account reset removes only Cafe's override. An ambient value,
        // even outside Cafe's supported explicit range, still belongs to the
        // configured CLI and is not rewritten into an invented model default.
        for (const inherited of ["32000", "256000", "provider-owned-value"]) {
          const parent = Object.freeze({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: inherited });
          const env = yield* makeClaudeEnvironment({ homePath: "" }, parent);
          expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(inherited);
          expect(parent.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(inherited);
        }
      }),
    );

    it.effect("binds explicit caps to copied account environments and preserves reset", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const parent = Object.freeze({
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000",
          CAFE_TEST_UNRELATED: "preserved",
        });
        const firstHome = path.resolve("synthetic-claude-output-first");
        const secondHome = path.resolve("synthetic-claude-output-second");
        for (const maxOutputTokens of [1, 64_000, CLAUDE_MAX_OUTPUT_TOKENS]) {
          const first = yield* makeClaudeEnvironment(
            { homePath: firstHome, maxOutputTokens },
            parent,
          );
          const second = yield* makeClaudeEnvironment(
            { homePath: secondHome, maxOutputTokens: 42 },
            parent,
          );
          const reset = yield* makeClaudeEnvironment({ homePath: firstHome }, parent);
          expect(first.HOME).toBe(firstHome);
          expect(first.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(String(maxOutputTokens));
          expect(second.HOME).toBe(secondHome);
          expect(second.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("42");
          expect(reset.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("32000");
          expect(first.CAFE_TEST_UNRELATED).toBe("preserved");
          expect(parent.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("32000");
          expect(first).not.toBe(second);
          expect(first).not.toBe(reset);
          // Later sibling/reset construction cannot mutate a query's already
          // captured process environment or the global parent object.
          expect(first.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(String(maxOutputTokens));
        }
      }),
    );

    it.effect("rejects malformed explicit response caps at launch", () =>
      Effect.gen(function* () {
        for (const maxOutputTokens of [
          0,
          -1,
          1.5,
          CLAUDE_MAX_OUTPUT_TOKENS + 1,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          "64000",
          "1; ignored",
          null,
        ]) {
          const result = yield* makeClaudeEnvironment(
            { homePath: "", maxOutputTokens } as unknown as Pick<
              ClaudeSettings,
              "homePath" | "maxOutputTokens"
            >,
            {},
          ).pipe(Effect.exit);
          expect(Exit.isFailure(result)).toBe(true);
          if (Exit.isFailure(result)) {
            expect(Cause.pretty(result.cause)).toContain(
              `Claude maxOutputTokens must be an integer between 1 and ${CLAUDE_MAX_OUTPUT_TOKENS}.`,
            );
          }
        }
      }),
    );
  });

  describe("Claude Agent-tool concurrency environment", () => {
    it.effect("omits the key unless configured and preserves inherited provider policy", () =>
      Effect.gen(function* () {
        const withoutOverride = yield* makeClaudeEnvironment({ homePath: "" }, {});
        expect(Object.hasOwn(withoutOverride, "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS")).toBe(false);

        // An unset Cafe override must not sanitize, replace, or invent a
        // default for an inherited value. The configured CLI owns its parsing.
        for (const inherited of ["12", "128", "invalid-inherited-value"]) {
          const baseEnv = Object.freeze({ CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: inherited });
          const env = yield* makeClaudeEnvironment({ homePath: "" }, baseEnv);
          expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(inherited);
          expect(baseEnv.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(inherited);
        }
      }),
    );

    it.effect("serializes explicit limits without mutating the parent or sibling", () =>
      Effect.gen(function* () {
        const baseEnv = Object.freeze({
          CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "8",
          CAFE_TEST_UNRELATED: "preserved",
        });
        for (const maxConcurrentSubagents of [1, 20, CLAUDE_MAX_CONCURRENT_SUBAGENTS]) {
          const env = yield* makeClaudeEnvironment(
            { homePath: "", maxConcurrentSubagents },
            baseEnv,
          );
          expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(String(maxConcurrentSubagents));
          expect(env.CAFE_TEST_UNRELATED).toBe("preserved");
          expect(baseEnv.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("8");

          // Sharing a home/base environment never leaks one instance's limit
          // into another. Existing session environments remain snapshots too.
          const sibling = yield* makeClaudeEnvironment({ homePath: "" }, baseEnv);
          expect(sibling.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("8");
          expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(String(maxConcurrentSubagents));
        }
      }),
    );

    it.effect("rejects malformed explicit limits at launch", () =>
      Effect.gen(function* () {
        for (const maxConcurrentSubagents of [
          0,
          -1,
          1.5,
          CLAUDE_MAX_CONCURRENT_SUBAGENTS + 1,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          "20",
          "1; ignored",
          null,
        ]) {
          // Intentionally bypass TypeScript to exercise the final boundary for
          // corrupted/restored state; no invalid input may reach a provider.
          const result = yield* makeClaudeEnvironment(
            { homePath: "", maxConcurrentSubagents } as unknown as Pick<
              ClaudeSettings,
              "homePath" | "maxConcurrentSubagents"
            >,
            {},
          ).pipe(Effect.exit);
          expect(Exit.isFailure(result)).toBe(true);
          if (Exit.isFailure(result)) {
            expect(Cause.pretty(result.cause)).toContain(
              `Claude maxConcurrentSubagents must be an integer between 1 and ${CLAUDE_MAX_CONCURRENT_SUBAGENTS}.`,
            );
          }
        }
      }),
    );
  });

  describe("Claude home resolution", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      it.effect(`preserves the default credential-store selection on ${platform}`, () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const resolved = path.resolve(NodeOS.homedir());
          for (const homePath of ["", " \t "]) {
            for (const configDir of [undefined, "", " \t "]) {
              const baseEnv = Object.freeze({
                HOME: resolved,
                ...(configDir !== undefined ? { CLAUDE_CONFIG_DIR: configDir } : {}),
                CAFE_TEST_UNRELATED: "preserved",
              });
              const env = yield* makeClaudeEnvironment({ homePath }, baseEnv, platform);
              expect(env.HOME).toBe(resolved);
              expect(env.CAFE_TEST_UNRELATED).toBe("preserved");
              if (platform === "darwin") {
                expect(Object.hasOwn(env, "CLAUDE_CONFIG_DIR")).toBe(false);
              } else {
                expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(resolved, ".claude"));
              }
              expect(baseEnv.CLAUDE_CONFIG_DIR).toBe(configDir);
              expect(Object.hasOwn(baseEnv, "CLAUDE_CONFIG_DIR")).toBe(configDir !== undefined);
            }
          }
        }),
      );

      it.effect(`retains explicit account-directory selection on ${platform}`, () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const homePath = path.resolve(NodeOS.homedir(), ".claude-work");
          const configDir = path.resolve(NodeOS.homedir(), ".claude-explicit");
          const baseEnv = Object.freeze({ HOME: path.resolve(NodeOS.homedir()) });
          const customHome = yield* makeClaudeEnvironment({ homePath }, baseEnv, platform);
          expect(customHome.HOME).toBe(homePath);
          expect(customHome.CLAUDE_CONFIG_DIR).toBe(path.join(homePath, ".claude"));

          // An explicit directory remains authoritative even when it spells the
          // default path: its scoped Keychain login may belong to another account.
          for (const explicitConfigDir of [configDir, path.join(baseEnv.HOME, ".claude")]) {
            const explicitBaseEnv = Object.freeze({
              ...baseEnv,
              CLAUDE_CONFIG_DIR: explicitConfigDir,
            });
            for (const accountHome of ["", homePath]) {
              const env = yield* makeClaudeEnvironment(
                { homePath: accountHome },
                explicitBaseEnv,
                platform,
              );
              expect(env.CLAUDE_CONFIG_DIR).toBe(explicitConfigDir);
              expect(explicitBaseEnv.CLAUDE_CONFIG_DIR).toBe(explicitConfigDir);
            }
          }
        }),
      );
    }

    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");
        const env = yield* makeClaudeEnvironment({ homePath }, {});

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect(env.HOME).toBe(resolved);
        expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(resolved, ".claude"));
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}`,
        );
      }),
    );

    it.effect("keeps continuation compatible across instances with the same Claude HOME", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolved = path.resolve(NodeOS.homedir());

        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" })).toBe(
          `claude:home:${resolved}`,
        );
      }),
    );

    it.effect(
      "separates continuation keys when CLAUDE_CONFIG_DIR overrides the transcript directory while preserving default keys byte-for-byte",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const homePath = path.resolve(NodeOS.homedir(), ".claude-shared-home");
          const defaultConfigDir = path.join(homePath, ".claude");
          const workConfigDir = path.resolve(NodeOS.homedir(), ".claude-work-config");
          const personalConfigDir = path.resolve(NodeOS.homedir(), ".claude-personal-config");
          const expectedHomeKey = `claude:home:${homePath}`;

          // Without an effective override (unset, blank, or pointing to home's own .claude),
          // the continuation key must remain byte-for-byte identical to claude:home:<resolved>.
          expect(yield* makeClaudeContinuationGroupKey({ homePath }, {})).toBe(expectedHomeKey);
          expect(
            yield* makeClaudeContinuationGroupKey(
              { homePath },
              { CLAUDE_CONFIG_DIR: "   ", ANTHROPIC_API_KEY: "secret-canary" },
            ),
          ).toBe(expectedHomeKey);
          expect(
            yield* makeClaudeContinuationGroupKey(
              { homePath },
              { CLAUDE_CONFIG_DIR: defaultConfigDir, ANTHROPIC_API_KEY: "secret-canary" },
            ),
          ).toBe(expectedHomeKey);
          expect(
            yield* makeClaudeContinuationGroupKey(
              { homePath },
              { CLAUDE_CONFIG_DIR: `${defaultConfigDir}${path.sep}` },
            ),
          ).toBe(expectedHomeKey);

          // Effective CLAUDE_CONFIG_DIR overrides produce distinct keys and never leak other env vars.
          const workKey = yield* makeClaudeContinuationGroupKey(
            { homePath },
            { CLAUDE_CONFIG_DIR: workConfigDir, ANTHROPIC_API_KEY: "secret-canary" },
          );
          const personalKey = yield* makeClaudeContinuationGroupKey(
            { homePath },
            { CLAUDE_CONFIG_DIR: personalConfigDir, ANTHROPIC_API_KEY: "secret-canary" },
          );
          expect(workKey).toBe(`${expectedHomeKey}:config:${workConfigDir}`);
          expect(personalKey).toBe(`${expectedHomeKey}:config:${personalConfigDir}`);
          expect(workKey).not.toBe(personalKey);
          expect(workKey).not.toBe(expectedHomeKey);
          expect(workKey).not.toContain("secret-canary");

          // Equivalent path spellings for the same override match.
          const normalizedWorkKey = yield* makeClaudeContinuationGroupKey(
            { homePath },
            { CLAUDE_CONFIG_DIR: `${workConfigDir}${path.sep}` },
          );
          expect(normalizedWorkKey).toBe(workKey);

          // Windows case-insensitive matching keeps default .claude unchanged and distinguishes overrides.
          expect(
            yield* makeClaudeContinuationGroupKey(
              { homePath: "C:\\Users\\Alice" },
              { claude_config_dir: "c:\\users\\alice\\.claude" },
              "win32",
            ),
          ).toBe("claude:home:C:\\Users\\Alice");
          expect(
            yield* makeClaudeContinuationGroupKey(
              { homePath: "C:\\Users\\Alice" },
              { claude_config_dir: "D:\\WorkClaude" },
              "win32",
            ),
          ).toBe("claude:home:C:\\Users\\Alice:config:D:\\WorkClaude");
        }),
    );

    it.effect(
      "expands leading '~' in CLAUDE_CONFIG_DIR across environment, config directory, and continuation key",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const userHome = path.resolve(NodeOS.homedir());
          const expectedWorkDir = path.resolve(userHome, ".claude-work");
          const expectedDefaultDir = path.join(userHome, ".claude");

          // Both chat and non-chat environments expand `~/...` and `~` instead
          // of resolving them relative to server cwd.
          for (const [rawConfigDir, expectedDir] of [
            ["~/.claude-work", expectedWorkDir],
            ["~\\.claude-work", expectedWorkDir],
            ["~", userHome],
          ] as const) {
            const baseEnv = Object.freeze({ CLAUDE_CONFIG_DIR: rawConfigDir });
            const env = yield* makeClaudeEnvironment({ homePath: "" }, baseEnv);
            const nonChatEnv = yield* makeClaudeNonChatEnvironment({ homePath: "" }, baseEnv);
            expect(env.CLAUDE_CONFIG_DIR).toBe(expectedDir);
            expect(nonChatEnv.CLAUDE_CONFIG_DIR).toBe(expectedDir);
            expect(resolveClaudeConfigDirectory(path, baseEnv)).toBe(expectedDir);
            expect(baseEnv.CLAUDE_CONFIG_DIR).toBe(rawConfigDir);
          }

          // Continuation key for `CLAUDE_CONFIG_DIR=~/.claude-work` matches
          // the explicit absolute path, preserving safely equivalent cursors
          // while refusing mismatched homes (including the old cwd-relative bug).
          const tildeKey = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { CLAUDE_CONFIG_DIR: "~/.claude-work" },
          );
          const absoluteKey = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { CLAUDE_CONFIG_DIR: expectedWorkDir },
          );
          expect(tildeKey).toBe(`claude:home:${userHome}:config:${expectedWorkDir}`);
          expect(tildeKey).toBe(absoluteKey);

          // `CLAUDE_CONFIG_DIR=~/.claude` with default home matches the default key byte-for-byte.
          expect(
            yield* makeClaudeContinuationGroupKey(
              { homePath: "" },
              { CLAUDE_CONFIG_DIR: "~/.claude" },
            ),
          ).toBe(`claude:home:${userHome}`);
          expect(
            (yield* makeClaudeEnvironment({ homePath: "" }, { CLAUDE_CONFIG_DIR: "~/.claude" }))
              .CLAUDE_CONFIG_DIR,
          ).toBe(expectedDefaultDir);

          // `~otheruser/...` is not expanded by expandHomePath.
          const otherUserEnv = yield* makeClaudeEnvironment(
            { homePath: "" },
            { CLAUDE_CONFIG_DIR: "~otheruser/.claude-work" },
          );
          expect(otherUserEnv.CLAUDE_CONFIG_DIR).toBe(path.resolve("~otheruser/.claude-work"));

          // Cursor compatibility: equivalent absolute key and pre-revision home key match;
          // a different home or old buggy `<cwd>/~/.claude-work` key must be refused.
          const baseBinding = {
            threadId: ThreadId.make("5000e971-fc26-4225-8760-ca07e68be098"),
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claude_work"),
            resumeCursor: { resume: "session-1" },
          };
          expect(
            isPersistedBindingContinuationMismatch({
              binding: {
                ...baseBinding,
                runtimePayload: {
                  continuationKey: absoluteKey,
                  continuationKeyRevision: PROVIDER_CONTINUATION_KEY_REVISION,
                },
              },
              desiredContinuationKey: tildeKey,
            }),
          ).toBe(false);
          expect(
            isPersistedBindingContinuationMismatch({
              binding: {
                ...baseBinding,
                runtimePayload: { continuationKey: `claude:home:${userHome}` },
              },
              desiredContinuationKey: tildeKey,
            }),
          ).toBe(false);
          expect(
            isPersistedBindingContinuationMismatch({
              binding: {
                ...baseBinding,
                runtimePayload: {
                  continuationKey: `claude:home:${userHome}:config:${path.resolve("~/.claude-work")}`,
                  continuationKeyRevision: PROVIDER_CONTINUATION_KEY_REVISION,
                },
              },
              desiredContinuationKey: tildeKey,
            }),
          ).toBe(true);
          expect(
            isPersistedBindingContinuationMismatch({
              binding: {
                ...baseBinding,
                runtimePayload: {
                  continuationKey: `claude:home:${userHome}:config:${path.resolve(userHome, ".claude-other")}`,
                  continuationKeyRevision: PROVIDER_CONTINUATION_KEY_REVISION,
                },
              },
              desiredContinuationKey: tildeKey,
            }),
          ).toBe(true);
        }),
    );
  });

  describe("qualified native Codex context-window configuration", () => {
    it("requires the reviewed stable owning CLI version, never a model label", () => {
      for (const version of [
        null,
        undefined,
        "",
        "invalid",
        "GPT-6.1 Sol",
        "0.162.0",
        "0.162.1-alpha.1",
        "0.163.0-alpha.5",
        "x".repeat(65),
      ]) {
        expect(supportsCodexContextWindow(version)).toBe(false);
      }
      expect(supportsCodexContextWindow("0.162.1")).toBe(true);
      expect(supportsCodexContextWindow("0.163.0")).toBe(true);
    });
  });

  describe("qualified native subagent concurrency", () => {
    it("requires an observed stable native version rather than a model name", () => {
      for (const version of [null, undefined, "", "GPT-6.1 Sol", "invalid", "2.1.217-beta.1"]) {
        expect(supportsSubagentConcurrency("claudeAgent", version)).toBe(false);
      }
      expect(supportsSubagentConcurrency("claudeAgent", "2.1.216")).toBe(false);
      expect(supportsSubagentConcurrency("claudeAgent", "2.1.217")).toBe(true);
      expect(supportsSubagentConcurrency("claudeAgent", "2.1.286")).toBe(true);
      expect(supportsSubagentConcurrency("codex", "0.158.0")).toBe(false);
      expect(supportsSubagentConcurrency("codex", "0.159.0")).toBe(true);
      expect(supportsSubagentConcurrency("codex", "0.160.0")).toBe(true);
      expect(supportsSubagentConcurrency("codex", "0.160.0-beta.1")).toBe(false);
    });

    it("resolves chat then instance overrides without inventing native defaults", () => {
      expect(resolveConfiguredSubagentLimit(4, 20)).toBe(4);
      expect(resolveConfiguredSubagentLimit(null, undefined)).toBeNull();
      expect(resolveConfiguredSubagentLimit(undefined, undefined)).toBeNull();
      expect(resolveConfiguredSubagentLimit(1, undefined)).toBe(1);
      expect(resolveConfiguredSubagentLimit(64, undefined)).toBe(64);
    });

    it("keeps explicit native inheritance separate from an omitted legacy override", () => {
      expect(resolveConfiguredSubagentLimit(null, 20)).toBeNull();
      expect(resolveConfiguredSubagentLimit(undefined, 20)).toBe(20);
    });

    it("rejects malformed process overrides rather than serializing them", () => {
      for (const value of [0, 65, -1, 1.5, NaN, Infinity, "4", "4; injected"] as const) {
        expect(() => resolveConfiguredSubagentLimit(value as number, undefined)).toThrow(
          RangeError,
        );
        expect(() => resolveConfiguredSubagentLimit(undefined, value as number)).toThrow(
          RangeError,
        );
      }
    });
  });
});
