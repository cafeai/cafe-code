import * as NodeOS from "node:os";
// Windows path normalization is required when resolving simulated Windows
// provider configuration paths on foreign hosts.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { win32 as win32Path } from "node:path";

import {
  CLAUDE_MAX_CONCURRENT_SUBAGENTS,
  CLAUDE_MAX_OUTPUT_TOKENS,
  type ClaudeSettings,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { expandHomePath } from "../../pathExpansion.ts";
import {
  deletePlatformEnvKey,
  readPlatformEnvValue,
  setPlatformEnvValue,
} from "../ProviderInstanceEnvironment.ts";

const WINDOWS_ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

function resolvePathForPlatform(
  path: Path.Path,
  targetPath: string,
  platform: NodeJS.Platform,
): string {
  return platform === "win32" && WINDOWS_ABSOLUTE_PATH_PATTERN.test(targetPath)
    ? win32Path.resolve(targetPath)
    : path.resolve(targetPath);
}

function joinPathForPlatform(
  path: Path.Path,
  baseDir: string,
  segment: string,
  platform: NodeJS.Platform,
): string {
  return platform === "win32" && WINDOWS_ABSOLUTE_PATH_PATTERN.test(baseDir)
    ? win32Path.join(baseDir, segment)
    : path.join(baseDir, segment);
}

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  platform: NodeJS.Platform = process.platform,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const homePath = config.homePath.trim();
  const target = homePath.length > 0 ? expandHomePath(homePath) : NodeOS.homedir();
  return resolvePathForPlatform(path, target, platform);
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "maxConcurrentSubagents" | "maxOutputTokens">,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const path = yield* Path.Path;
  const resolvedHomePath = yield* resolveClaudeHomePath(config, platform);
  const configuredConfigDir = readPlatformEnvValue(baseEnv, "CLAUDE_CONFIG_DIR", platform)?.trim();
  const maxConcurrentSubagents = config.maxConcurrentSubagents;
  const maxOutputTokens = config.maxOutputTokens;

  // Revalidate at the process boundary as well as in the persisted schema:
  // internal callers and restored settings must not serialize malformed values
  // into the provider environment. Only the fixed public key and decimal
  // integer are passed; no shell command, global environment or config file is
  // modified. Claude Code 2.1.266 reads positive plain digits and defaults to
  // 20 (official env-vars / concurrent-subagent-limit documentation).
  if (
    maxConcurrentSubagents !== undefined &&
    (!Number.isInteger(maxConcurrentSubagents) ||
      maxConcurrentSubagents < 1 ||
      maxConcurrentSubagents > CLAUDE_MAX_CONCURRENT_SUBAGENTS)
  ) {
    return yield* Effect.die(
      new Error(
        `Claude maxConcurrentSubagents must be an integer between 1 and ${CLAUDE_MAX_CONCURRENT_SUBAGENTS}.`,
      ),
    );
  }

  // Keep the public response-budget override a fixed key plus plain digits.
  // The CLI still owns each model's ceiling; this launch check only enforces
  // Cafe's admitted explicit preference and never inspects inherited values.
  if (
    maxOutputTokens !== undefined &&
    (!Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < 1 ||
      maxOutputTokens > CLAUDE_MAX_OUTPUT_TOKENS)
  ) {
    return yield* Effect.die(
      new Error(
        `Claude maxOutputTokens must be an integer between 1 and ${CLAUDE_MAX_OUTPUT_TOKENS}.`,
      ),
    );
  }

  // On macOS, even CLAUDE_CONFIG_DIR=$HOME/.claude selects a different Keychain
  // entry from an ordinary terminal launch with the variable unset. Build the
  // terminal candidate for the default home; the owning driver's shared
  // ClaudeAuthenticationEnvironment resolver preserves Cafe's existing login
  // first and selects this candidate only after conclusive local status checks.
  // Explicit config directories and custom account homes retain their selection.
  // https://code.claude.com/docs/en/authentication#credential-management
  // https://github.com/anthropics/claude-code/issues/92252
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  setPlatformEnvValue(env, "HOME", resolvedHomePath, platform);
  // Omission preserves user-owned inherited configuration. Explicit instance
  // settings win only for newly created environments; they cannot change a
  // running query or a sibling instance that shares the same base object.
  if (maxConcurrentSubagents !== undefined) {
    setPlatformEnvValue(
      env,
      "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS",
      String(maxConcurrentSubagents),
      platform,
    );
  }
  if (maxOutputTokens !== undefined) {
    setPlatformEnvValue(env, "CLAUDE_CODE_MAX_OUTPUT_TOKENS", String(maxOutputTokens), platform);
  }
  if (configuredConfigDir) {
    setPlatformEnvValue(
      env,
      "CLAUDE_CONFIG_DIR",
      resolvePathForPlatform(path, expandHomePath(configuredConfigDir), platform),
      platform,
    );
  } else if (platform === "darwin" && config.homePath.trim().length === 0) {
    deletePlatformEnvKey(env, "CLAUDE_CONFIG_DIR", platform);
  } else {
    setPlatformEnvValue(
      env,
      "CLAUDE_CONFIG_DIR",
      joinPathForPlatform(path, resolvedHomePath, ".claude", platform),
      platform,
    );
  }
  return env;
});

/**
 * Login, metadata and read-only SDK operations share the selected account but
 * do not acquire its user-chat response budget. Centralize this field selection
 * so a full settings object passed by a driver cannot accidentally enlarge
 * unrelated provider requests. Inherited output policy remains untouched.
 */
export const makeClaudeNonChatEnvironment = Effect.fn("makeClaudeNonChatEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "maxConcurrentSubagents">,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  return yield* makeClaudeEnvironment(
    {
      homePath: config.homePath,
      ...(config.maxConcurrentSubagents !== undefined
        ? { maxConcurrentSubagents: config.maxConcurrentSubagents }
        : {}),
    },
    baseEnv,
    platform,
  );
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    baseEnv?: NodeJS.ProcessEnv,
    platform: NodeJS.Platform = process.platform,
  ): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    const resolvedHomePath = yield* resolveClaudeHomePath(config, platform);
    const configuredConfigDir = baseEnv
      ? readPlatformEnvValue(baseEnv, "CLAUDE_CONFIG_DIR", platform)?.trim()
      : undefined;
    if (configuredConfigDir) {
      const resolvedConfigDir = resolvePathForPlatform(
        path,
        expandHomePath(configuredConfigDir),
        platform,
      );
      const defaultConfigDir = joinPathForPlatform(path, resolvedHomePath, ".claude", platform);
      const matchesDefault =
        platform === "win32"
          ? resolvedConfigDir.toLowerCase() === defaultConfigDir.toLowerCase()
          : resolvedConfigDir === defaultConfigDir;
      if (!matchesDefault) {
        // Keep the home prefix: chats saved before overrides were part of the
        // key carry only that prefix, and `isPersistedBindingContinuationMismatch`
        // recognizes them by it.
        return `claude:home:${resolvedHomePath}:config:${resolvedConfigDir}`;
      }
    }
    return `claude:home:${resolvedHomePath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config);
    return `${config.binaryPath}\0${resolvedHomePath}`;
  },
);
