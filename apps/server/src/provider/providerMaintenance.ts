import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderVersionAdvisory,
} from "@cafecode/contracts";
import { compareSemverVersions } from "@cafecode/shared/semver";
import { resolveCommandPath } from "@cafecode/shared/shell";
// Explicit POSIX/Windows normalizers are needed for cross-host maintenance
// destination checks where the host OS may differ from the target platform.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { posix as posixPath, win32 as win32Path } from "node:path";
import {
  defaultWindowsFileProbe,
  defaultWindowsRealPath,
  defaultWindowsShimFileReader,
  resolveWindowsExecutablePath,
  resolveWindowsSpawnInvocation,
  type WindowsFileProbe,
  type WindowsRealPathResolver,
  type WindowsShimFileReader,
} from "./windowsCommand.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";

const LATEST_VERSION_CACHE_TTL_MS = 60 * 60 * 1_000;
export const LATEST_VERSION_TIMEOUT_MS = 4_000;
const PROVIDER_UPDATE_ACTION_TOAST_MESSAGE = "Install the update now or review provider settings.";

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly update: ProviderMaintenanceCommandAction | null;
}

export interface ProviderMaintenanceCommandAction {
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
}

export interface ProviderMaintenanceExecutionBinding {
  readonly executable: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /**
   * When a pnpm-global update targets a specific versioned layout directory
   * (`.../global/<layout>/node_modules`), preflight verifies `pnpm root -g`
   * matches this exact directory before executing `pnpm add -g`.
   */
  readonly expectedPnpmGlobalRoot?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /**
   * When set, `ProviderMaintenanceRunner.updateProvider` executes Cafe's
   * cross-platform managed provider installer (atomic generation swap)
   * instead of spawning an external package manager process.
   */
  readonly managedInstallDriver?: ProviderDriverKind | undefined;
}

export interface ProviderLatestVersionBinding {
  readonly cacheKey: string;
  readonly fetchLatestVersion: () => Effect.Effect<string | null, never, HttpClient.HttpClient>;
}

// Keep execution and latest-version bindings out of the public/serializable
// capability shape so private instance environments, absolute install paths,
// and custom version-check closures never leak into wire snapshots or logs
// while still pinning the exact updater target and release-channel source.
const maintenanceExecutionBindings = new WeakMap<
  ProviderMaintenanceCommandAction,
  ProviderMaintenanceExecutionBinding
>();
const maintenanceLatestVersionBindings = new WeakMap<
  ProviderMaintenanceCapabilities,
  ProviderLatestVersionBinding
>();

export function getProviderMaintenanceExecutionBinding(
  action: ProviderMaintenanceCommandAction,
): ProviderMaintenanceExecutionBinding | undefined {
  return maintenanceExecutionBindings.get(action);
}

export interface ProviderMaintenanceCapabilityResolutionOptions {
  readonly binaryPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Only a successful native realPath observation; null/absence is unknown. */
  readonly realCommandPath?: string | null;
  /** Optional Windows file probe for deterministic cross-host qualification tests. */
  readonly probeFile?: WindowsFileProbe | undefined;
  /** Optional bounded Windows `.cmd` shim reader for deterministic cross-host tests. */
  readonly readShimFile?: WindowsShimFileReader | undefined;
  /** Optional canonical path resolver for verifying forwarded Windows shim targets. */
  readonly resolveRealPath?: WindowsRealPathResolver | undefined;
  /** Optional observed `pnpm root -g` output qualifying a direct layout installation. */
  readonly observedPnpmGlobalRoot?: string | null | undefined;
}

export interface ProviderMaintenanceCapabilitiesResolver {
  readonly resolve: (
    options?: ProviderMaintenanceCapabilityResolutionOptions,
  ) => ProviderMaintenanceCapabilities;
}

export interface PackageManagedProviderMaintenanceDefinition {
  readonly provider: ProviderDriverKind;
  readonly npmPackageName: string;
  /** Source-owned executable names installed by this package (e.g. `["claude"]`). */
  readonly binaryNames?: ReadonlyArray<string>;
  /**
   * Optional source-owned allowlist of package-relative terminal entry points
   * (e.g. `["bin/claude.exe", "cli.js"]`). Refuses secondary batch wrappers or
   * arbitrary files inside `node_modules/<packageName>/...`.
   */
  readonly packageEntryPoints?: ReadonlyArray<string>;
  readonly homebrewFormula: string | null;
  /** Source-owned cask allowlist, never provider settings or received argv. */
  readonly homebrewCasks?: {
    readonly binaryName: string;
    readonly names: ReadonlyArray<string>;
  };
  readonly nativeUpdate: {
    readonly executable: string;
    readonly args: ReadonlyArray<string>;
    readonly lockKey: string;
    readonly isCommandPath: (commandPath: string, platform?: NodeJS.Platform) => boolean;
  } | null;
}

interface LatestVersionCacheEntry {
  readonly expiresAt: number;
  readonly version: string | null;
}

const latestVersionCache = new Map<string, LatestVersionCacheEntry>();
const NpmLatestVersionResponse = Schema.Struct({
  version: Schema.optional(Schema.String),
});

export function clearLatestProviderVersionCacheForTests(): void {
  latestVersionCache.clear();
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readAllEnvValuesCaseInsensitive(
  env: NodeJS.ProcessEnv | undefined,
  name: string,
): ReadonlyArray<string> {
  if (!env) return [];
  const target = name.toUpperCase();
  const values: string[] = [];
  for (const key of Object.keys(env).toSorted()) {
    if (key.toUpperCase() !== target) continue;
    const value = nonEmptyString(env[key]);
    if (value !== null) {
      values.push(value);
    }
  }
  return values;
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv | undefined, name: string): string | null {
  if (!env) return null;
  const direct = nonEmptyString(env[name]);
  if (direct !== null) return direct;
  const values = readAllEnvValuesCaseInsensitive(env, name);
  return values[0] ?? null;
}

function resolveExecutableForPlatform(
  command: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly probeFile?: WindowsFileProbe | undefined;
  },
): string | null {
  if (options.platform === "win32") {
    try {
      return resolveWindowsExecutablePath(command, {
        env: options.env,
        probeFile: options.probeFile,
      });
    } catch {
      return null;
    }
  }
  return resolveCommandPath(command, {
    platform: options.platform,
    ...(options.env ? { env: options.env } : {}),
  });
}

export function resolveBoundUpdaterExecutable(
  executable: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
  probeFile?: WindowsFileProbe,
): string {
  if (!env) return executable;
  return resolveExecutableForPlatform(executable, { platform, env, probeFile }) ?? executable;
}

export function makeProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly updateExecutable: string | null;
  readonly updateArgs: ReadonlyArray<string>;
  readonly updateLockKey: string | null;
  readonly executionExecutable?: string | null;
  readonly executionEnv?: NodeJS.ProcessEnv | undefined;
  readonly expectedPnpmGlobalRoot?: string | undefined;
  readonly executionPlatform?: NodeJS.Platform | undefined;
  readonly managedInstallDriver?: ProviderDriverKind | undefined;
  readonly latestVersionBinding?: ProviderLatestVersionBinding | undefined;
}): ProviderMaintenanceCapabilities {
  const update =
    input.updateExecutable === null || input.updateLockKey === null
      ? null
      : {
          command: [input.updateExecutable, ...input.updateArgs].join(" "),
          executable: input.updateExecutable,
          args: input.updateArgs,
          lockKey: input.updateLockKey,
        };
  if (
    update !== null &&
    (input.executionExecutable ||
      input.executionEnv ||
      input.expectedPnpmGlobalRoot ||
      input.managedInstallDriver)
  ) {
    maintenanceExecutionBindings.set(update, {
      executable: input.executionExecutable ?? update.executable,
      ...(input.executionEnv ? { env: input.executionEnv } : {}),
      ...(input.expectedPnpmGlobalRoot
        ? { expectedPnpmGlobalRoot: input.expectedPnpmGlobalRoot }
        : {}),
      ...(input.executionPlatform ? { platform: input.executionPlatform } : {}),
      ...(input.managedInstallDriver ? { managedInstallDriver: input.managedInstallDriver } : {}),
    });
  }
  const capabilities: ProviderMaintenanceCapabilities = {
    provider: input.provider,
    packageName: input.packageName,
    update,
  };
  if (input.latestVersionBinding) {
    maintenanceLatestVersionBindings.set(capabilities, input.latestVersionBinding);
  }
  return capabilities;
}

export function makeManualOnlyProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly latestVersionBinding?: ProviderLatestVersionBinding | undefined;
}): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: input.provider,
    packageName: input.packageName,
    updateExecutable: null,
    updateArgs: [],
    updateLockKey: null,
    latestVersionBinding: input.latestVersionBinding,
  });
}

function resolveNpmGlobalUpdateExecutable(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "npm.cmd" : "npm";
}

export function withCaseInsensitiveEnvOverrides(
  env: NodeJS.ProcessEnv | undefined,
  overrides: Readonly<Record<string, string>>,
  stripKeys: ReadonlyArray<string> = [],
): NodeJS.ProcessEnv | undefined {
  if (!env) return undefined;
  const blocked = new Set([
    ...Object.keys(overrides).map((key) => key.toUpperCase()),
    ...stripKeys.map((key) => key.toUpperCase()),
  ]);
  const next: NodeJS.ProcessEnv = {};
  for (const [key, entryValue] of Object.entries(env)) {
    if (!blocked.has(key.toUpperCase())) {
      next[key] = entryValue;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    next[key] = value;
  }
  return next;
}

function makeNpmGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
  pinnedPrefix?: string,
): ProviderMaintenanceCapabilities {
  const platform = options?.platform ?? process.platform;
  const updateExecutable = resolveNpmGlobalUpdateExecutable(platform);
  const executionEnv =
    pinnedPrefix !== undefined
      ? withCaseInsensitiveEnvOverrides(options?.env, { npm_config_prefix: pinnedPrefix })
      : options?.env;
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable,
    updateArgs: ["install", "-g", `${definition.npmPackageName}@latest`],
    updateLockKey: "npm-global",
    executionExecutable: resolveBoundUpdaterExecutable(
      updateExecutable,
      platform,
      options?.env,
      options?.probeFile,
    ),
    executionEnv,
  });
}

function makePnpmGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
  pinnedDestination?: ObservedPnpmDestination,
): ProviderMaintenanceCapabilities {
  const platform = options?.platform ?? process.platform;
  const executionEnv =
    pinnedDestination !== undefined
      ? withCaseInsensitiveEnvOverrides(
          options?.env,
          {
            ...(pinnedDestination.binDirRaw !== undefined
              ? {
                  PNPM_HOME: pinnedDestination.binDirRaw,
                  npm_config_global_bin_dir: pinnedDestination.binDirRaw,
                }
              : {}),
            npm_config_global_dir: pinnedDestination.globalDirRaw,
          },
          pinnedDestination.binDirRaw !== undefined
            ? ["pnpm_config_global_bin_dir", "pnpm_config_global_dir"]
            : ["pnpm_config_global_dir"],
        )
      : options?.env;
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "pnpm",
    updateArgs: ["add", "-g", `${definition.npmPackageName}@latest`],
    updateLockKey: "pnpm-global",
    executionExecutable: resolveBoundUpdaterExecutable(
      "pnpm",
      platform,
      options?.env,
      options?.probeFile,
    ),
    executionEnv,
    expectedPnpmGlobalRoot: pinnedDestination?.expectedGlobalRootRaw,
    executionPlatform: platform,
  });
}

function makeVitePlusGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
  pinnedHome?: string,
): ProviderMaintenanceCapabilities {
  const platform = options?.platform ?? process.platform;
  const executionEnv =
    pinnedHome !== undefined
      ? withCaseInsensitiveEnvOverrides(options?.env, { VP_HOME: pinnedHome })
      : options?.env;
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "vp",
    updateArgs: ["i", "-g", definition.npmPackageName],
    updateLockKey: "vite-plus-global",
    executionExecutable: resolveBoundUpdaterExecutable(
      "vp",
      platform,
      options?.env,
      options?.probeFile,
    ),
    executionEnv,
  });
}

function hasObservedKnownHomebrewCaskroom(
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): boolean {
  const observed = options?.realCommandPath;
  return (
    typeof observed === "string" &&
    (observed === "/opt/homebrew/Caskroom" ||
      observed.startsWith("/opt/homebrew/Caskroom/") ||
      observed === "/usr/local/Caskroom" ||
      observed.startsWith("/usr/local/Caskroom/"))
  );
}

function observedHomebrewTarget(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): string | null {
  const casks = definition.homebrewCasks;
  // Other source-owned definitions retain their existing fixed formula policy.
  if (casks === undefined) return definition.homebrewFormula;
  const observed = options?.realCommandPath;
  if (
    (options?.platform ?? process.platform) !== "darwin" ||
    typeof observed !== "string" ||
    observed.length === 0 ||
    observed.length > 4096 ||
    /[\\\u0000-\u001f\u007f]/u.test(observed)
  )
    return null;
  // Require the actual canonical Caskroom target, one finite version component
  // and exact executable. Missing/unknown/custom-prefix paths never guess a
  // stable/latest channel. Path text is evidence only, never a command argument.
  const match =
    /^\/(?:opt\/homebrew|usr\/local)\/Caskroom\/([a-z0-9][a-z0-9@._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9.+_-]{0,127})\/([a-z0-9][a-z0-9._-]{0,127})$/u.exec(
      observed,
    );
  if (!match || match[3] !== casks.binaryName) return null;
  return casks.names.find((allowed) => allowed === match[1]) ?? null;
}

function makeHomebrewProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): ProviderMaintenanceCapabilities {
  const target = observedHomebrewTarget(definition, options);
  if (!target) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: definition.npmPackageName,
    });
  }

  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "brew",
    updateArgs: ["upgrade", target],
    updateLockKey: "homebrew",
    executionExecutable: resolveBoundUpdaterExecutable(
      "brew",
      options?.platform ?? process.platform,
      options?.env,
      options?.probeFile,
    ),
    executionEnv: options?.env,
  });
}

function makeNativeProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  resolvedCommandPath: string,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): ProviderMaintenanceCapabilities | null {
  if (!definition.nativeUpdate) {
    return null;
  }

  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: definition.nativeUpdate.executable,
    updateArgs: definition.nativeUpdate.args,
    updateLockKey: definition.nativeUpdate.lockKey,
    executionExecutable: resolvedCommandPath,
    executionEnv: options?.env,
  });
}

export function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

export function normalizeCommandPath(commandPath: string): string {
  return commandPath.replaceAll("\\", "/").toLowerCase();
}

function isVitePlusGlobalCommandPath(commandPath: string): boolean {
  return normalizeCommandPath(commandPath).includes("/.vite-plus/bin/");
}

interface ObservedInstallDestination {
  readonly raw: string;
  readonly normalized: string;
}

interface ObservedPnpmDestination {
  readonly normalized: string;
  readonly binDirRaw?: string | undefined;
  readonly binDirNormalized?: string | undefined;
  readonly globalDirRaw: string;
  readonly globalDirNormalized: string;
  /**
   * Observed versioned pnpm layout root (`.../<globalDir>/<layout>/node_modules`)
   * from either a directly configured layout executable or a qualified Windows
   * pnpm `.cmd` shim target, bound into preflight before `pnpm add -g`.
   */
  readonly expectedGlobalRootRaw?: string | undefined;
  readonly expectedGlobalRootNormalized?: string | undefined;
  readonly directLayoutTarget: boolean;
}

const MAX_PACKAGE_MANAGER_SHIM_BYTES = 4096;
const MAX_CMD_SHIM_ENV_SET_LINES = 16;
const NPM_CMD_SHIM_HEADER_LINES = [
  "@echo off",
  "goto start",
  ":find_dp0",
  "set dp0=%~dp0",
  "exit /b",
  ":start",
  "setlocal",
  "call :find_dp0",
] as const;
const SAFE_CMD_SHIM_TARGET_CHARS = /^[^"\r\n%!&|<>^]+$/u;
const WINDOWS_ABSOLUTE_SHIM_TARGET_PATTERN =
  /^(?:[A-Za-z]:\\|\\\\[^\\/"\r\n%!&|<>^]+\\[^\\/"\r\n%!&|<>^]+\\)[^"\r\n%!&|<>^]+$/u;
const NPM_CMD_SHIM_DIRECT_TARGET_PATTERN = /^"%dp0%\\([^"\r\n%!&|<>^]+)"[ \t]+%\*$/iu;
const NPM_CMD_SHIM_ENV_SET_PATTERN = /^set "([a-z_][a-z0-9_]*)=([^"\r\n%!&|<>^]*)"$/iu;
const NPM_CMD_SHIM_FORBIDDEN_ENV_KEYS = new Set([
  "dp0",
  "_prog",
  "pathext",
  "comspec",
  "path",
  "node_options",
  "node_path",
  "npm_config_prefix",
  "pnpm_home",
  "npm_config_global_dir",
  "npm_config_global_bin_dir",
  "pnpm_config_global_dir",
  "pnpm_config_global_bin_dir",
]);
const SAFE_NODE_SHIM_FLAG_PATTERN =
  /^--(?:no-[a-z0-9-]+|enable-source-maps|expose-gc|harmony|preserve-symlinks|preserve-symlinks-main|experimental-(?:vm-modules|modules|strip-types|sqlite|fetch|websocket)|max-old-space-size=[0-9]+|disable-warning=[a-z0-9._-]+|dns-result-order=(?:ipv4first|verbatim)|unhandled-rejections=(?:strict|warn|throw|none)|trace-(?:deprecation|warnings))$/iu;
const NPM_CMD_SHIM_NODE_FORWARD_PATTERN =
  /^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & "%_prog%"([ \t]+[^"\r\n]*)?[ \t]+"%dp0%\\([^"\r\n%!&|<>^]+)"[ \t]+%\*$/iu;

const PNPM_CMD_SHIM_PATH_SET_PATTERN = /^@set "path=([^"\r\n!&|<>^]+)[:;]%path%"$/iu;
const PNPM_CMD_SHIM_NODE_PATH_SET_PATTERN = /^  @set "node_path=([^"\r\n!&|<>^]+)"$/iu;
const PNPM_CMD_SHIM_NODE_PATH_APPEND_PATTERN =
  /^  @set "node_path=([^"\r\n!&|<>^]+);%node_path%"$/iu;
const PNPM_CMD_SHIM_DIRECT_TARGET_PATTERN = /^@"([^"\r\n]+)"[ \t]+%\*$/iu;
const PNPM_CMD_SHIM_PINNED_NODE_PATTERN =
  /^@"([A-Za-z]:\\[^"\r\n%!&|<>^]+\\node\.exe)"([ \t]+[^"\r\n]*)?[ \t]+"([^"\r\n]+)"[ \t]+%\*$/iu;
const PNPM_CMD_SHIM_LOCAL_NODE_CALL_PATTERN =
  /^  "%~dp0\\node\.exe"([ \t]+[^"\r\n]*)?[ \t]+"([^"\r\n]+)"[ \t]+%\*$/iu;
const PNPM_CMD_SHIM_PATH_NODE_CALL_PATTERN =
  /^  node([ \t]+[^"\r\n]*)?[ \t]+"([^"\r\n]+)"[ \t]+%\*$/iu;

function resolveAllowedBinaryNames(
  definition: PackageManagedProviderMaintenanceDefinition,
): ReadonlyArray<string> {
  if (definition.binaryNames && definition.binaryNames.length > 0) {
    return definition.binaryNames.map((name) => name.toLowerCase());
  }
  const slashIndex = definition.npmPackageName.lastIndexOf("/");
  const unscoped =
    slashIndex >= 0 ? definition.npmPackageName.slice(slashIndex + 1) : definition.npmPackageName;
  return [unscoped.toLowerCase()];
}

function matchesExactWindowsCmdShimName(
  relativeFileLowered: string,
  allowedBinaryNames: ReadonlyArray<string>,
): boolean {
  return allowedBinaryNames.some((binName) => relativeFileLowered === `${binName}.cmd`);
}

function matchesExactPackageManagerBinName(
  relativeFileLowered: string,
  allowedBinaryNames: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  allowExe = false,
): boolean {
  if (platform === "win32") {
    return allowedBinaryNames.some(
      (binName) =>
        relativeFileLowered === `${binName}.cmd` ||
        (allowExe && relativeFileLowered === `${binName}.exe`),
    );
  }
  return allowedBinaryNames.some((binName) => relativeFileLowered === binName);
}

function areSafeNodeShimArgs(rawArgs: string): boolean {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return trimmed.split(/[ \t]+/u).every((token) => SAFE_NODE_SHIM_FLAG_PATTERN.test(token));
}

function hasOnlySafeDp0Expansion(value: string): boolean {
  return !value.replaceAll(/%~dp0\\/giu, "").includes("%");
}

function extractPnpmQuotedTarget(quoted: string): string | null {
  if (/^%~dp0\\/iu.test(quoted)) {
    const relative = quoted.slice("%~dp0\\".length);
    return relative.length > 0 && SAFE_CMD_SHIM_TARGET_CHARS.test(relative) ? relative : null;
  }
  return WINDOWS_ABSOLUTE_SHIM_TARGET_PATTERN.test(quoted) ? quoted : null;
}

interface ParsedCmdShimTarget {
  readonly kind: "native" | "node";
  readonly target: string;
}

/**
 * Parse the exact relative forwarding target from an official npm `cmd-shim`
 * `.cmd` wrapper (both direct-binary and Node shebang forms). Preserves exact
 * line text, rejects variable reassignments that can redirect `%dp0%` or Node
 * execution, and requires safe interpreter/flag semantics.
 */
function parseVerifiedNpmCmdShimTarget(shimContent: string): ParsedCmdShimTarget | null {
  if (shimContent.length > MAX_PACKAGE_MANAGER_SHIM_BYTES || shimContent.includes("\u0000")) {
    return null;
  }
  const lines = shimContent
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line.length > 0);
  const headerLength = NPM_CMD_SHIM_HEADER_LINES.length;
  if (
    lines.length <= headerLength ||
    !NPM_CMD_SHIM_HEADER_LINES.every((expected, index) => lines[index]!.toLowerCase() === expected)
  ) {
    return null;
  }

  // Direct binary cmd-shim (e.g. native `.exe` package bin).
  if (
    lines.length === headerLength + 1 ||
    (lines.length === headerLength + 2 && lines[headerLength + 1]!.toLowerCase() === "endlocal")
  ) {
    const match = NPM_CMD_SHIM_DIRECT_TARGET_PATTERN.exec(lines[headerLength]!);
    return match?.[1] ? { kind: "native", target: match[1] } : null;
  }

  // Shebang / Node cmd-shim (optional bounded non-redirecting SET lines,
  // exact node IF EXIST block, endLocal forwarder).
  let cursor = headerLength;
  let envSetCount = 0;
  while (cursor < lines.length && envSetCount < MAX_CMD_SHIM_ENV_SET_LINES) {
    const setMatch = NPM_CMD_SHIM_ENV_SET_PATTERN.exec(lines[cursor]!);
    if (!setMatch || NPM_CMD_SHIM_FORBIDDEN_ENV_KEYS.has(setMatch[1]!.toLowerCase())) {
      break;
    }
    cursor += 1;
    envSetCount += 1;
  }
  if (cursor + 7 !== lines.length) {
    return null;
  }
  if (
    lines[cursor]!.toLowerCase() !== 'if exist "%dp0%\\node.exe" (' ||
    lines[cursor + 1]!.toLowerCase() !== '  set "_prog=%dp0%\\node.exe"' ||
    lines[cursor + 2]!.toLowerCase() !== ") else (" ||
    lines[cursor + 3]!.toLowerCase() !== '  set "_prog=node"' ||
    lines[cursor + 4]!.toLowerCase() !== "  set pathext=%pathext:;.js;=;%" ||
    lines[cursor + 5]! !== ")"
  ) {
    return null;
  }
  const forwardMatch = NPM_CMD_SHIM_NODE_FORWARD_PATTERN.exec(lines[cursor + 6]!);
  if (!forwardMatch || !areSafeNodeShimArgs(forwardMatch[1] ?? "")) {
    return null;
  }
  return forwardMatch[2] ? { kind: "node", target: forwardMatch[2] } : null;
}

/**
 * Parse the exact forwarding target from an official pnpm `@zkochan/cmd-shim`
 * `.cmd` wrapper (native executable, local/PATH Node `IF EXIST` wrapper, or
 * pinned `nodeExecPath` wrapper).
 */
function parseVerifiedPnpmCmdShimTarget(shimContent: string): ParsedCmdShimTarget | null {
  if (shimContent.length > MAX_PACKAGE_MANAGER_SHIM_BYTES || shimContent.includes("\u0000")) {
    return null;
  }
  const lines = shimContent
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line.length > 0);
  if (lines.length < 2 || lines[0]!.toLowerCase() !== "@setlocal") {
    return null;
  }
  let cursor = 1;

  // Optional @SET "PATH=<prepend>:%PATH%" emitted when prependToPath is configured.
  if (cursor < lines.length) {
    const pathMatch = PNPM_CMD_SHIM_PATH_SET_PATTERN.exec(lines[cursor]!);
    if (pathMatch) {
      if (!hasOnlySafeDp0Expansion(pathMatch[1]!)) {
        return null;
      }
      cursor += 1;
    }
  }

  // Optional 5-line @IF NOT DEFINED NODE_PATH block emitted for pnpm Node shims.
  if (cursor < lines.length && lines[cursor]!.toLowerCase() === "@if not defined node_path (") {
    if (cursor + 5 >= lines.length) {
      return null;
    }
    const setMatch = PNPM_CMD_SHIM_NODE_PATH_SET_PATTERN.exec(lines[cursor + 1]!);
    const appendMatch = PNPM_CMD_SHIM_NODE_PATH_APPEND_PATTERN.exec(lines[cursor + 3]!);
    if (
      !setMatch ||
      lines[cursor + 2]!.toLowerCase() !== ") else (" ||
      !appendMatch ||
      lines[cursor + 4]! !== ")" ||
      setMatch[1]!.toLowerCase() !== appendMatch[1]!.toLowerCase() ||
      !hasOnlySafeDp0Expansion(setMatch[1]!)
    ) {
      return null;
    }
    cursor += 5;
  }

  const remaining = lines.slice(cursor);
  if (remaining.length === 1) {
    const directMatch = PNPM_CMD_SHIM_DIRECT_TARGET_PATTERN.exec(remaining[0]!);
    if (directMatch) {
      const target = extractPnpmQuotedTarget(directMatch[1]!);
      return target === null ? null : { kind: "native", target };
    }
    const pinnedNodeMatch = PNPM_CMD_SHIM_PINNED_NODE_PATTERN.exec(remaining[0]!);
    if (pinnedNodeMatch && areSafeNodeShimArgs(pinnedNodeMatch[2] ?? "")) {
      const target = extractPnpmQuotedTarget(pinnedNodeMatch[3]!);
      return target === null ? null : { kind: "node", target };
    }
    return null;
  }

  if (remaining.length === 6) {
    if (
      remaining[0]!.toLowerCase() !== '@if exist "%~dp0\\node.exe" (' ||
      remaining[2]!.toLowerCase() !== ") else (" ||
      remaining[3]!.toLowerCase() !== "  @set pathext=%pathext:;.js;=;%" ||
      remaining[5]! !== ")"
    ) {
      return null;
    }
    const localCall = PNPM_CMD_SHIM_LOCAL_NODE_CALL_PATTERN.exec(remaining[1]!);
    const pathCall = PNPM_CMD_SHIM_PATH_NODE_CALL_PATTERN.exec(remaining[4]!);
    if (!localCall || !pathCall) {
      return null;
    }
    const localArgs = (localCall[1] ?? "").trim();
    const pathArgs = (pathCall[1] ?? "").trim();
    if (localArgs !== pathArgs || !areSafeNodeShimArgs(localArgs) || localCall[2] !== pathCall[2]) {
      return null;
    }
    const target = extractPnpmQuotedTarget(localCall[2]!);
    return target === null ? null : { kind: "node", target };
  }

  return null;
}

export function normalizePathForComparison(targetPath: string, platform: NodeJS.Platform): string {
  const canonical =
    platform === "win32" ? win32Path.normalize(targetPath) : posixPath.normalize(targetPath);
  const slashed = canonical.replaceAll("\\", "/");
  const trimmed = /^([A-Za-z]:\/|\/)$/u.test(slashed) ? slashed : slashed.replace(/\/+$/u, "");
  return trimmed.toLowerCase();
}

function extractTopLevelWithinPackagePath(
  afterNodeModulesLowered: string,
  packageNameLowered: string,
): string | null {
  const prefix = `${packageNameLowered}/`;
  if (!afterNodeModulesLowered.startsWith(prefix)) {
    return null;
  }
  const withinPackage = afterNodeModulesLowered.slice(prefix.length);
  if (withinPackage.length === 0 || withinPackage.split("/").includes("node_modules")) {
    return null;
  }
  return withinPackage;
}

function isQualifiedWindowsPackageEntryPoint(
  withinPackageLowered: string,
  kind: "native" | "node",
  definition: PackageManagedProviderMaintenanceDefinition,
): boolean {
  const filename = withinPackageLowered.slice(withinPackageLowered.lastIndexOf("/") + 1);
  if (kind === "native") {
    // Reject secondary batch/script wrappers (`.cmd`, `.bat`, `.ps1`, etc.) so
    // an outer shim cannot delegate through an unverified inner wrapper.
    if (!/\.(?:exe|com)$/u.test(filename)) {
      return false;
    }
    const stem = filename.slice(0, -4);
    const allowedBinaryNames = resolveAllowedBinaryNames(definition);
    if (!allowedBinaryNames.includes(stem)) {
      return false;
    }
  } else {
    if (!/\.(?:js|mjs|cjs)$/u.test(filename)) {
      return false;
    }
  }
  if (definition.packageEntryPoints && definition.packageEntryPoints.length > 0) {
    const allowedEntryPoints = definition.packageEntryPoints.map((entry) =>
      entry.replaceAll("\\", "/").toLowerCase(),
    );
    if (!allowedEntryPoints.includes(withinPackageLowered)) {
      return false;
    }
  }
  return true;
}

function directoryPrefixWithSingleSlash(normalizedDir: string): string {
  return normalizedDir.endsWith("/") ? normalizedDir : `${normalizedDir}/`;
}

function extractRelativePathWithinDirectory(
  normalizedPath: string,
  normalizedDir: string,
): string | null {
  const prefix = directoryPrefixWithSingleSlash(normalizedDir);
  if (!normalizedPath.startsWith(prefix)) {
    return null;
  }
  const relative = normalizedPath.slice(prefix.length);
  return relative.length > 0 ? relative : null;
}

function extractDirectChildFilename(loweredPath: string, normalizedDir: string): string | null {
  const relative = extractRelativePathWithinDirectory(loweredPath, normalizedDir);
  return relative !== null && !relative.includes("/") ? relative : null;
}

function extractNodeModulesNpmPrefix(
  commandPath: string,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  windowsTargetKind?: "native" | "node",
): ObservedInstallDestination | null {
  const canonical =
    platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
  const lowered = canonical.replaceAll("\\", "/").toLowerCase();
  const packageNameLowered = definition.npmPackageName.toLowerCase();

  const firstNodeModulesIndex = lowered.indexOf("/node_modules/");
  if (firstNodeModulesIndex <= 0) {
    return null;
  }
  const afterNodeModules = lowered.slice(firstNodeModulesIndex + "/node_modules/".length);
  const withinPackage = extractTopLevelWithinPackagePath(afterNodeModules, packageNameLowered);
  if (withinPackage === null) {
    return null;
  }
  if (
    platform === "win32" &&
    windowsTargetKind !== undefined &&
    !isQualifiedWindowsPackageEntryPoint(withinPackage, windowsTargetKind, definition)
  ) {
    return null;
  }
  const beforeNodeModulesRaw = canonical.slice(0, firstNodeModulesIndex);
  const beforeNodeModulesLowered = lowered.slice(0, firstNodeModulesIndex);
  if (platform !== "win32") {
    if (!beforeNodeModulesLowered.endsWith("/lib")) {
      return null;
    }
    const raw = beforeNodeModulesRaw.slice(0, -"/lib".length);
    if (raw.length === 0) return null;
    return { raw, normalized: normalizePathForComparison(raw, platform) };
  }
  if (beforeNodeModulesRaw.length === 0) return null;
  const raw = /^[A-Za-z]:$/u.test(beforeNodeModulesRaw)
    ? `${beforeNodeModulesRaw}\\`
    : beforeNodeModulesRaw;
  return {
    raw,
    normalized: normalizePathForComparison(raw, platform),
  };
}

function extractSingleNpmGlobalPrefix(
  commandPath: string,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
  readShimFile: WindowsShimFileReader,
  probeFile: WindowsFileProbe,
  resolveRealPath: WindowsRealPathResolver,
): ObservedInstallDestination | null {
  const canonical =
    platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
  const lowered = canonical.replaceAll("\\", "/").toLowerCase();

  if (lowered.includes("/node_modules/")) {
    const lexical = extractNodeModulesNpmPrefix(
      commandPath,
      definition,
      platform,
      platform === "win32" ? "native" : undefined,
    );
    if (lexical === null) {
      return null;
    }
    if (platform === "win32") {
      if (!probeFile(canonical)) {
        return null;
      }
      const canonicalPath = resolveRealPath(canonical);
      if (canonicalPath === null) {
        return null;
      }
      const canonicalPrefix = extractNodeModulesNpmPrefix(
        canonicalPath,
        definition,
        "win32",
        "native",
      );
      if (canonicalPrefix === null || canonicalPrefix.normalized !== lexical.normalized) {
        return null;
      }
    }
    return lexical;
  }

  if (platform === "win32") {
    const allowedBinaryNames = resolveAllowedBinaryNames(definition);
    const candidatePrefixes: Array<{ readonly raw: string; readonly normalized: string }> = [];
    const appData = readEnvCaseInsensitive(env, "APPDATA");
    if (appData !== null) {
      const appDataNpmRaw = win32Path.join(appData, "npm");
      candidatePrefixes.push({
        raw: appDataNpmRaw,
        normalized: normalizePathForComparison(appDataNpmRaw, "win32"),
      });
    }
    const configuredPrefix = readEnvCaseInsensitive(env, "npm_config_prefix");
    if (configuredPrefix !== null) {
      const configuredRaw = win32Path.normalize(configuredPrefix);
      candidatePrefixes.push({
        raw: configuredRaw,
        normalized: normalizePathForComparison(configuredRaw, "win32"),
      });
    }

    for (const candidatePrefix of candidatePrefixes) {
      const childFile = extractDirectChildFilename(lowered, candidatePrefix.normalized);
      if (childFile === null || !matchesExactWindowsCmdShimName(childFile, allowedBinaryNames)) {
        continue;
      }
      // Directory membership alone does not prove npm package ownership:
      // verify that the `.cmd` shim matches an official npm cmd-shim template,
      // that the forwarded target is a terminal native executable or Node script
      // (never a secondary `.cmd`/`.bat` wrapper), that it exists on disk, and
      // that both its lexical and canonical realPath belong to `<prefix>\node_modules\<packageName>\...`.
      const shimContent = readShimFile(canonical);
      if (shimContent === null) {
        return null;
      }
      const parsedTarget = parseVerifiedNpmCmdShimTarget(shimContent);
      if (parsedTarget === null) {
        return null;
      }
      const resolvedTarget = win32Path.resolve(win32Path.dirname(canonical), parsedTarget.target);
      if (!probeFile(resolvedTarget)) {
        return null;
      }
      const canonicalTarget = resolveRealPath(resolvedTarget);
      if (canonicalTarget === null) {
        return null;
      }
      const lexicalTargetPrefix = extractNodeModulesNpmPrefix(
        resolvedTarget,
        definition,
        "win32",
        parsedTarget.kind,
      );
      const canonicalTargetPrefix = extractNodeModulesNpmPrefix(
        canonicalTarget,
        definition,
        "win32",
        parsedTarget.kind,
      );
      if (
        lexicalTargetPrefix === null ||
        canonicalTargetPrefix === null ||
        lexicalTargetPrefix.normalized !== candidatePrefix.normalized ||
        canonicalTargetPrefix.normalized !== candidatePrefix.normalized
      ) {
        return null;
      }
      return candidatePrefix;
    }
  }
  return null;
}

/**
 * When a canonical `realCommandPath` was observed, it is authoritative: an
 * unrecognized or contradictory canonical target fails closed instead of being
 * silently discarded in favor of a lexical alias path.
 */
function resolveQualifiedDestination<T extends { readonly normalized: string }>(
  resolvedCommandPath: string,
  realCommandPath: string | null | undefined,
  extractor: (commandPath: string) => T | null,
): T | null {
  const resolved = extractor(resolvedCommandPath);
  if (typeof realCommandPath === "string" && realCommandPath.length > 0) {
    const canonical = extractor(realCommandPath);
    if (canonical === null) {
      return null;
    }
    if (resolved !== null && resolved.normalized !== canonical.normalized) {
      return null;
    }
    return canonical;
  }
  return resolved;
}

function qualifyNpmGlobalDestination(
  resolvedCommandPath: string,
  realCommandPath: string | null | undefined,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
  readShimFile: WindowsShimFileReader,
  probeFile: WindowsFileProbe,
  resolveRealPath: WindowsRealPathResolver,
): ObservedInstallDestination | null {
  const observed = resolveQualifiedDestination(resolvedCommandPath, realCommandPath, (candidate) =>
    extractSingleNpmGlobalPrefix(
      candidate,
      definition,
      platform,
      env,
      readShimFile,
      probeFile,
      resolveRealPath,
    ),
  );
  if (observed === null) {
    return null;
  }
  const configuredPrefix = readConsistentEnvDestination(env, ["npm_config_prefix"], platform);
  if (configuredPrefix.kind === "conflict") {
    return null;
  }
  if (configuredPrefix.kind === "set") {
    if (configuredPrefix.destination.normalized !== observed.normalized) {
      return null;
    }
    return observed;
  }
  if (platform === "win32") {
    const appData = readEnvCaseInsensitive(env, "APPDATA");
    if (appData === null) {
      return null;
    }
    const defaultAppDataNpm = normalizePathForComparison(win32Path.join(appData, "npm"), "win32");
    if (observed.normalized !== defaultAppDataNpm) {
      return null;
    }
  }
  return observed;
}

const PNPM_HOME_MARKERS = [
  { needle: "/appdata/local/pnpm/", keepLength: "/appdata/local/pnpm".length },
  { needle: "/.local/share/pnpm/", keepLength: "/.local/share/pnpm".length },
  { needle: "/library/pnpm/", keepLength: "/library/pnpm".length },
  { needle: "/local/share/pnpm/", keepLength: "/local/share/pnpm".length },
  { needle: "/pnpm/global/", keepLength: "/pnpm".length },
] as const;

interface EffectivePnpmDirectories {
  readonly binDir: ObservedInstallDestination | null;
  readonly globalDir: ObservedInstallDestination | null;
  /**
   * Every valid candidate pnpm bin/global directory observed across explicit
   * and fallback configuration before consistency filtering. Evidence
   * discovery uses these sets so contradictory settings can never erase a
   * recognized pnpm layout and authorize another package manager.
   */
  readonly observedBinDirs: ReadonlyArray<ObservedInstallDestination>;
  readonly observedGlobalDirs: ReadonlyArray<ObservedInstallDestination>;
  readonly hasContradiction: boolean;
}

const PNPM_NUMERIC_NODE_MODULES_PREFIX_PATTERN = /^[1-9][0-9]*\/node_modules\//u;

function makeObservedInstallDestination(
  rawInput: string,
  platform: NodeJS.Platform,
): ObservedInstallDestination | null {
  const normalizePath = platform === "win32" ? win32Path.normalize : posixPath.normalize;
  const raw = normalizePath(rawInput);
  const normalized = normalizePathForComparison(raw, platform);
  return normalized.length > 0 ? { raw, normalized } : null;
}

function appendUniqueDestination(
  list: Array<ObservedInstallDestination>,
  seen: Set<string>,
  destination: ObservedInstallDestination | null,
): void {
  if (destination === null || seen.has(destination.normalized)) {
    return;
  }
  seen.add(destination.normalized);
  list.push(destination);
}

type ConsistentEnvDestinationResult =
  | { readonly kind: "unset"; readonly candidates: ReadonlyArray<ObservedInstallDestination> }
  | {
      readonly kind: "set";
      readonly destination: ObservedInstallDestination;
      readonly candidates: ReadonlyArray<ObservedInstallDestination>;
    }
  | { readonly kind: "conflict"; readonly candidates: ReadonlyArray<ObservedInstallDestination> };

function readConsistentEnvDestination(
  env: NodeJS.ProcessEnv | undefined,
  keys: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): ConsistentEnvDestinationResult {
  let observed: ObservedInstallDestination | null = null;
  let hasConflict = false;
  const candidates: Array<ObservedInstallDestination> = [];
  const seen = new Set<string>();
  for (const key of keys) {
    for (const rawValue of readAllEnvValuesCaseInsensitive(env, key)) {
      const dest = makeObservedInstallDestination(rawValue, platform);
      if (dest === null) {
        hasConflict = true;
        continue;
      }
      appendUniqueDestination(candidates, seen, dest);
      if (observed !== null && observed.normalized !== dest.normalized) {
        hasConflict = true;
        continue;
      }
      observed = dest;
    }
  }
  if (hasConflict) {
    return { kind: "conflict", candidates };
  }
  return observed === null
    ? { kind: "unset", candidates }
    : { kind: "set", destination: observed, candidates };
}

/**
 * Resolve pnpm's global executable directory (`global-bin-dir`) and global
 * package directory (`global-dir`) independently, following pnpm's own config
 * precedence: explicit `npm_config_*` / `pnpm_config_*` overrides take priority
 * over `PNPM_HOME`, which takes priority over `XDG_DATA_HOME` / `LOCALAPPDATA`.
 *
 * Evidence discovery (`observedBinDirs`, `observedGlobalDirs`) is kept separate
 * from destination eligibility (`binDir`, `globalDir`, `hasContradiction`) so
 * introducing contradictory pnpm configuration preserves every independently
 * observed pnpm global directory and never turns a blocked installation into an
 * absent one.
 */
function resolveEffectivePnpmDirectories(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
): EffectivePnpmDirectories {
  const joinPath = platform === "win32" ? win32Path.join : posixPath.join;
  const explicitBin = readConsistentEnvDestination(
    env,
    ["npm_config_global_bin_dir", "pnpm_config_global_bin_dir"],
    platform,
  );
  const explicitGlobal = readConsistentEnvDestination(
    env,
    ["npm_config_global_dir", "pnpm_config_global_dir"],
    platform,
  );
  const configuredHome = readConsistentEnvDestination(env, ["PNPM_HOME"], platform);

  const xdgHomes: Array<ObservedInstallDestination> = [];
  const seenXdgHomes = new Set<string>();
  for (const xdgDataHome of readAllEnvValuesCaseInsensitive(env, "XDG_DATA_HOME")) {
    appendUniqueDestination(
      xdgHomes,
      seenXdgHomes,
      makeObservedInstallDestination(joinPath(xdgDataHome, "pnpm"), platform),
    );
  }
  const localAppDataHomes: Array<ObservedInstallDestination> = [];
  const seenLocalAppDataHomes = new Set<string>();
  if (platform === "win32") {
    for (const localAppData of readAllEnvValuesCaseInsensitive(env, "LOCALAPPDATA")) {
      appendUniqueDestination(
        localAppDataHomes,
        seenLocalAppDataHomes,
        makeObservedInstallDestination(win32Path.join(localAppData, "pnpm"), "win32"),
      );
    }
  }

  let fallbackHome: ObservedInstallDestination | null = null;
  if (configuredHome.kind === "set") {
    fallbackHome = configuredHome.destination;
  } else if (configuredHome.kind === "unset") {
    const xdgDataHome = readEnvCaseInsensitive(env, "XDG_DATA_HOME");
    if (xdgDataHome !== null) {
      fallbackHome = makeObservedInstallDestination(joinPath(xdgDataHome, "pnpm"), platform);
    } else if (platform === "win32") {
      const localAppData = readEnvCaseInsensitive(env, "LOCALAPPDATA");
      if (localAppData !== null) {
        fallbackHome = makeObservedInstallDestination(
          win32Path.join(localAppData, "pnpm"),
          "win32",
        );
      }
    }
  }

  // Always retain every independently observed pnpm home/bin/global candidate
  // for ownership recognition, regardless of which higher-precedence setting
  // wins destination eligibility. Adding an explicit global override (such as
  // `npm_config_global_dir=E:\OtherStore`) must never erase evidence of a
  // previously recognized `<PNPM_HOME>\global\<n>\node_modules\...` layout and
  // authorize an overlapping npm fallback.
  const allObservedHomes: Array<ObservedInstallDestination> = [];
  const seenAllHomes = new Set<string>();
  for (const home of configuredHome.candidates) {
    appendUniqueDestination(allObservedHomes, seenAllHomes, home);
  }
  for (const home of xdgHomes) {
    appendUniqueDestination(allObservedHomes, seenAllHomes, home);
  }
  for (const home of localAppDataHomes) {
    appendUniqueDestination(allObservedHomes, seenAllHomes, home);
  }

  const observedBinDirs: Array<ObservedInstallDestination> = [];
  const seenObservedBins = new Set<string>();
  for (const candidate of explicitBin.candidates) {
    appendUniqueDestination(observedBinDirs, seenObservedBins, candidate);
  }
  if (explicitBin.kind !== "set") {
    for (const home of allObservedHomes) {
      appendUniqueDestination(observedBinDirs, seenObservedBins, home);
    }
  }

  const observedGlobalDirs: Array<ObservedInstallDestination> = [];
  const seenObservedGlobals = new Set<string>();
  for (const candidate of explicitGlobal.candidates) {
    appendUniqueDestination(observedGlobalDirs, seenObservedGlobals, candidate);
  }
  for (const home of allObservedHomes) {
    appendUniqueDestination(
      observedGlobalDirs,
      seenObservedGlobals,
      makeObservedInstallDestination(joinPath(home.raw, "global"), platform),
    );
  }
  for (const binDir of explicitBin.candidates) {
    appendUniqueDestination(
      observedGlobalDirs,
      seenObservedGlobals,
      makeObservedInstallDestination(joinPath(binDir.raw, "global"), platform),
    );
  }

  const binConflict =
    explicitBin.kind === "conflict" ||
    (explicitBin.kind === "unset" && configuredHome.kind === "conflict");
  const globalConflict =
    explicitGlobal.kind === "conflict" ||
    (explicitGlobal.kind === "unset" && configuredHome.kind === "conflict");
  const hasContradiction = binConflict || globalConflict || configuredHome.kind === "conflict";

  const binDir = binConflict
    ? null
    : explicitBin.kind === "set"
      ? explicitBin.destination
      : fallbackHome;
  const globalDir = globalConflict
    ? null
    : explicitGlobal.kind === "set"
      ? explicitGlobal.destination
      : fallbackHome !== null
        ? makeObservedInstallDestination(joinPath(fallbackHome.raw, "global"), platform)
        : null;

  return {
    binDir: hasContradiction ? null : binDir,
    globalDir: hasContradiction ? null : globalDir,
    observedBinDirs,
    observedGlobalDirs,
    hasContradiction,
  };
}

function resolveMarkerPnpmHomes(
  commandPath: string,
  platform: NodeJS.Platform,
): ReadonlyArray<ObservedInstallDestination> {
  const canonical =
    platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
  const lowered = canonical.replaceAll("\\", "/").toLowerCase();
  const seen = new Set<string>();
  const homes: Array<ObservedInstallDestination> = [];
  for (const marker of PNPM_HOME_MARKERS) {
    const index = lowered.indexOf(marker.needle);
    if (index <= 0) continue;
    const raw = canonical.slice(0, index + marker.keepLength);
    const normalized = normalizePathForComparison(raw, platform);
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    homes.push({ raw, normalized });
  }
  return homes;
}

function isPnpmGlobalCommandPathForEnv(
  commandPath: string,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
): boolean {
  const normalizedCommand = normalizePathForComparison(commandPath, platform);
  const joinPath = platform === "win32" ? win32Path.join : posixPath.join;
  const allowedBinaryNames = resolveAllowedBinaryNames(definition);
  const effective = resolveEffectivePnpmDirectories(platform, env);
  const markerHomes = resolveMarkerPnpmHomes(commandPath, platform);

  // Require manager-specific structural evidence for preliminary pnpm
  // classification: either an exact supported bin spelling directly inside a
  // candidate pnpm bin directory (never `.exe` aliases on Windows), or a
  // versioned `<numericLayoutVersion>/node_modules/...` package path inside a
  // candidate pnpm global package directory (never unrelated dirs like
  // `D:\Tools\global\npm`).
  const candidateBinDirs: Array<ObservedInstallDestination> = [];
  const seenBinDirs = new Set<string>();
  const addBinDir = (dest: ObservedInstallDestination | null) => {
    if (dest === null || seenBinDirs.has(dest.normalized)) return;
    seenBinDirs.add(dest.normalized);
    candidateBinDirs.push(dest);
  };
  addBinDir(effective.binDir);
  for (const binDir of effective.observedBinDirs) {
    addBinDir(binDir);
  }
  for (const markerHome of markerHomes) {
    addBinDir(markerHome);
  }
  for (const binDir of candidateBinDirs) {
    const childFile = extractDirectChildFilename(normalizedCommand, binDir.normalized);
    if (
      childFile !== null &&
      matchesExactPackageManagerBinName(childFile, allowedBinaryNames, platform)
    ) {
      return true;
    }
  }

  const candidateGlobalDirs: Array<ObservedInstallDestination> = [];
  const seenGlobalDirs = new Set<string>();
  const addGlobalDir = (dest: ObservedInstallDestination | null) => {
    if (dest === null || seenGlobalDirs.has(dest.normalized)) return;
    seenGlobalDirs.add(dest.normalized);
    candidateGlobalDirs.push(dest);
  };
  addGlobalDir(effective.globalDir);
  for (const globalDir of effective.observedGlobalDirs) {
    addGlobalDir(globalDir);
  }
  for (const markerHome of markerHomes) {
    addGlobalDir(makeObservedInstallDestination(joinPath(markerHome.raw, "global"), platform));
  }
  for (const globalDir of candidateGlobalDirs) {
    const afterGlobal = extractRelativePathWithinDirectory(normalizedCommand, globalDir.normalized);
    if (afterGlobal !== null && PNPM_NUMERIC_NODE_MODULES_PREFIX_PATTERN.test(afterGlobal)) {
      return true;
    }
  }
  return false;
}

interface ParsedPnpmPackageLayout {
  readonly layoutVersion: string;
  readonly withinPackageLowered: string;
}

function parsePnpmTopLevelPackageLayout(
  afterGlobalLowered: string,
  packageNameLowered: string,
): ParsedPnpmPackageLayout | null {
  // pnpm global store layout is either:
  //   <numericLayoutVersion>/node_modules/<packageName>/...
  // or resolved through pnpm's virtual store symlink:
  //   <numericLayoutVersion>/node_modules/.pnpm/<escapedPkg>@<ver>/node_modules/<packageName>/...
  const slashIndex = afterGlobalLowered.indexOf("/");
  if (slashIndex <= 0) {
    return null;
  }
  const layoutVersion = afterGlobalLowered.slice(0, slashIndex);
  if (!/^[1-9][0-9]*$/u.test(layoutVersion)) {
    return null;
  }
  const rest = afterGlobalLowered.slice(slashIndex + 1);
  if (!rest.startsWith("node_modules/")) {
    return null;
  }
  const afterNodeModules = rest.slice("node_modules/".length);
  const directWithin = extractTopLevelWithinPackagePath(afterNodeModules, packageNameLowered);
  if (directWithin !== null) {
    return { layoutVersion, withinPackageLowered: directWithin };
  }
  if (afterNodeModules.startsWith(".pnpm/")) {
    const afterVirtualRoot = afterNodeModules.slice(".pnpm/".length);
    const storeSlashIndex = afterVirtualRoot.indexOf("/");
    if (storeSlashIndex <= 0) {
      return null;
    }
    const storeDir = afterVirtualRoot.slice(0, storeSlashIndex);
    const escapedPackagePrefix = `${packageNameLowered.replace("/", "+")}@`;
    if (!storeDir.startsWith(escapedPackagePrefix)) {
      return null;
    }
    const afterStoreDir = afterVirtualRoot.slice(storeSlashIndex + 1);
    if (!afterStoreDir.startsWith("node_modules/")) {
      return null;
    }
    const virtualWithin = extractTopLevelWithinPackagePath(
      afterStoreDir.slice("node_modules/".length),
      packageNameLowered,
    );
    return virtualWithin !== null ? { layoutVersion, withinPackageLowered: virtualWithin } : null;
  }
  return null;
}

function makeObservedPnpmDestinationKey(
  binDirNormalized: string | undefined,
  globalDirNormalized: string,
): string {
  return `${binDirNormalized ?? ""}|${globalDirNormalized}`;
}

function extractPnpmPackageDestinationForGlobalDir(
  commandPath: string,
  globalDir: ObservedInstallDestination,
  binDir: ObservedInstallDestination | null,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  windowsTargetKind?: "native" | "node",
): ObservedPnpmDestination | null {
  const canonical =
    platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
  const lowered = canonical.replaceAll("\\", "/").toLowerCase();
  const afterGlobal = extractRelativePathWithinDirectory(lowered, globalDir.normalized);
  if (afterGlobal === null) {
    return null;
  }
  const packageNameLowered = definition.npmPackageName.toLowerCase();
  const joinPath = platform === "win32" ? win32Path.join : posixPath.join;
  const parsedLayout = parsePnpmTopLevelPackageLayout(afterGlobal, packageNameLowered);
  if (parsedLayout === null) {
    return null;
  }
  if (
    platform === "win32" &&
    windowsTargetKind !== undefined &&
    !isQualifiedWindowsPackageEntryPoint(
      parsedLayout.withinPackageLowered,
      windowsTargetKind,
      definition,
    )
  ) {
    return null;
  }
  const expectedGlobalRootRaw = joinPath(globalDir.raw, parsedLayout.layoutVersion, "node_modules");
  return {
    normalized: makeObservedPnpmDestinationKey(binDir?.normalized, globalDir.normalized),
    binDirRaw: binDir?.raw,
    binDirNormalized: binDir?.normalized,
    globalDirRaw: globalDir.raw,
    globalDirNormalized: globalDir.normalized,
    expectedGlobalRootRaw,
    expectedGlobalRootNormalized: normalizePathForComparison(expectedGlobalRootRaw, platform),
    directLayoutTarget: true,
  };
}

function extractPnpmPackageDestination(
  commandPath: string,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  effective: EffectivePnpmDirectories,
  windowsTargetKind?: "native" | "node",
): ObservedPnpmDestination | null {
  if (effective.hasContradiction) {
    return null;
  }
  if (effective.globalDir !== null) {
    return extractPnpmPackageDestinationForGlobalDir(
      commandPath,
      effective.globalDir,
      effective.binDir,
      definition,
      platform,
      windowsTargetKind,
    );
  }
  const joinPath = platform === "win32" ? win32Path.join : posixPath.join;
  for (const markerHome of resolveMarkerPnpmHomes(commandPath, platform)) {
    const markerGlobalDir = makeObservedInstallDestination(
      joinPath(markerHome.raw, "global"),
      platform,
    );
    if (markerGlobalDir === null) continue;
    const matched = extractPnpmPackageDestinationForGlobalDir(
      commandPath,
      markerGlobalDir,
      effective.binDir ?? markerHome,
      definition,
      platform,
      windowsTargetKind,
    );
    if (matched !== null) {
      return matched;
    }
  }
  return null;
}

function extractSinglePnpmGlobalDestination(
  commandPath: string,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  effective: EffectivePnpmDirectories,
  readShimFile: WindowsShimFileReader,
  probeFile: WindowsFileProbe,
  resolveRealPath: WindowsRealPathResolver,
): ObservedPnpmDestination | null {
  if (effective.hasContradiction) {
    return null;
  }
  const canonical =
    platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
  const lowered = canonical.replaceAll("\\", "/").toLowerCase();
  const joinPath = platform === "win32" ? win32Path.join : posixPath.join;
  const allowedBinaryNames = resolveAllowedBinaryNames(definition);

  // Branch 1: direct executable inside the effective pnpm global package dir
  // (`<globalDir>/<layout>/node_modules/<pkg>/...`).
  const directPackage = extractPnpmPackageDestination(
    commandPath,
    definition,
    platform,
    effective,
    platform === "win32" ? "native" : undefined,
  );
  if (directPackage !== null) {
    if (platform === "win32") {
      if (!probeFile(canonical)) {
        return null;
      }
      const canonicalPath = resolveRealPath(canonical);
      if (canonicalPath === null) {
        return null;
      }
      const canonicalDest = extractPnpmPackageDestination(
        canonicalPath,
        definition,
        "win32",
        effective,
        "native",
      );
      if (
        canonicalDest === null ||
        canonicalDest.normalized !== directPackage.normalized ||
        canonicalDest.expectedGlobalRootNormalized !== directPackage.expectedGlobalRootNormalized
      ) {
        return null;
      }
    }
    return directPackage;
  }

  // Branch 2: direct bin shim inside the effective pnpm bin dir (or a
  // well-known pnpm home marker when no env bin dir is configured).
  const candidateBinDirs =
    effective.binDir !== null ? [effective.binDir] : resolveMarkerPnpmHomes(commandPath, platform);
  for (const binDir of candidateBinDirs) {
    const childFile = extractDirectChildFilename(lowered, binDir.normalized);
    if (
      childFile === null ||
      !matchesExactPackageManagerBinName(childFile, allowedBinaryNames, platform)
    ) {
      continue;
    }
    const targetGlobalDir =
      effective.globalDir ??
      makeObservedInstallDestination(joinPath(binDir.raw, "global"), platform);
    if (targetGlobalDir === null) {
      return null;
    }
    if (platform === "win32") {
      // Verify that the pnpm `.cmd` shim matches `@zkochan/cmd-shim`, that its
      // forwarded target is a terminal native executable or Node script (never
      // a secondary batch wrapper), that it exists on disk, and that both
      // lexical and canonical targets belong to `<globalDir>\<n>\node_modules\<pkg>`.
      const shimContent = readShimFile(canonical);
      if (shimContent === null) {
        return null;
      }
      const parsedTarget = parseVerifiedPnpmCmdShimTarget(shimContent);
      if (parsedTarget === null) {
        return null;
      }
      const resolvedTarget = win32Path.resolve(win32Path.dirname(canonical), parsedTarget.target);
      if (!probeFile(resolvedTarget)) {
        return null;
      }
      const canonicalTarget = resolveRealPath(resolvedTarget);
      if (canonicalTarget === null) {
        return null;
      }
      const lexicalTargetDest = extractPnpmPackageDestinationForGlobalDir(
        resolvedTarget,
        targetGlobalDir,
        binDir,
        definition,
        "win32",
        parsedTarget.kind,
      );
      const canonicalTargetDest = extractPnpmPackageDestinationForGlobalDir(
        canonicalTarget,
        targetGlobalDir,
        binDir,
        definition,
        "win32",
        parsedTarget.kind,
      );
      if (
        lexicalTargetDest === null ||
        canonicalTargetDest === null ||
        lexicalTargetDest.expectedGlobalRootNormalized !==
          canonicalTargetDest.expectedGlobalRootNormalized
      ) {
        return null;
      }
      return {
        normalized: makeObservedPnpmDestinationKey(binDir.normalized, targetGlobalDir.normalized),
        binDirRaw: binDir.raw,
        binDirNormalized: binDir.normalized,
        globalDirRaw: targetGlobalDir.raw,
        globalDirNormalized: targetGlobalDir.normalized,
        expectedGlobalRootRaw: canonicalTargetDest.expectedGlobalRootRaw,
        expectedGlobalRootNormalized: canonicalTargetDest.expectedGlobalRootNormalized,
        directLayoutTarget: false,
      };
    }
    return {
      normalized: makeObservedPnpmDestinationKey(binDir.normalized, targetGlobalDir.normalized),
      binDirRaw: binDir.raw,
      binDirNormalized: binDir.normalized,
      globalDirRaw: targetGlobalDir.raw,
      globalDirNormalized: targetGlobalDir.normalized,
      directLayoutTarget: false,
    };
  }
  return null;
}

type PnpmQualificationResult =
  | { readonly kind: "absent" }
  | { readonly kind: "blocked" }
  | { readonly kind: "qualified"; readonly destination: ObservedPnpmDestination };

function extractPnpmGlobalDirFromObservedRoot(
  observedPnpmGlobalRoot: string | null | undefined,
  platform: NodeJS.Platform,
): ObservedInstallDestination | null {
  if (typeof observedPnpmGlobalRoot !== "string" || observedPnpmGlobalRoot.trim().length === 0) {
    return null;
  }
  const pathApi = platform === "win32" ? win32Path : posixPath;
  const normalizedRaw = pathApi.normalize(observedPnpmGlobalRoot.trim());
  const trimmed =
    normalizedRaw.length > 1 && /[\\/]$/u.test(normalizedRaw)
      ? normalizedRaw.replace(/[\\/]+$/u, "")
      : normalizedRaw;
  if (pathApi.basename(trimmed).toLowerCase() !== "node_modules") {
    return null;
  }
  const layoutDir = pathApi.dirname(trimmed);
  if (!/^[1-9][0-9]*$/u.test(pathApi.basename(layoutDir))) {
    return null;
  }
  const globalDirRaw = pathApi.dirname(layoutDir);
  return globalDirRaw.length > 0 ? makeObservedInstallDestination(globalDirRaw, platform) : null;
}

function hasRecognizedWindowsPnpmEvidence(
  commandPaths: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  effective: EffectivePnpmDirectories,
  readShimFile: WindowsShimFileReader,
  observedPnpmGlobalRoot: string | null | undefined,
): boolean {
  const joinPath = platform === "win32" ? win32Path.join : posixPath.join;
  const observedRootGlobalDir = extractPnpmGlobalDirFromObservedRoot(
    observedPnpmGlobalRoot,
    platform,
  );
  for (const commandPath of commandPaths) {
    const normalizedCommand = normalizePathForComparison(commandPath, platform);
    const candidateGlobalDirs: Array<ObservedInstallDestination> = [];
    const seen = new Set<string>();
    const addGlobalDir = (dest: ObservedInstallDestination | null) => {
      appendUniqueDestination(candidateGlobalDirs, seen, dest);
    };
    addGlobalDir(effective.globalDir);
    for (const globalDir of effective.observedGlobalDirs) {
      addGlobalDir(globalDir);
    }
    addGlobalDir(observedRootGlobalDir);
    for (const markerHome of resolveMarkerPnpmHomes(commandPath, platform)) {
      addGlobalDir(makeObservedInstallDestination(joinPath(markerHome.raw, "global"), platform));
    }
    for (const globalDir of candidateGlobalDirs) {
      const afterGlobal = extractRelativePathWithinDirectory(
        normalizedCommand,
        globalDir.normalized,
      );
      if (afterGlobal !== null && PNPM_NUMERIC_NODE_MODULES_PREFIX_PATTERN.test(afterGlobal)) {
        return true;
      }
    }
    if (platform === "win32" && /\.cmd$/iu.test(commandPath)) {
      const shimContent = readShimFile(win32Path.normalize(commandPath));
      if (shimContent !== null && parseVerifiedPnpmCmdShimTarget(shimContent) !== null) {
        return true;
      }
    }
  }
  return false;
}

function qualifyPnpmGlobalDestinationResult(
  resolvedCommandPath: string,
  realCommandPath: string | null | undefined,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
  readShimFile: WindowsShimFileReader,
  probeFile: WindowsFileProbe,
  resolveRealPath: WindowsRealPathResolver,
  observedPnpmGlobalRoot: string | null | undefined,
): PnpmQualificationResult {
  const effective = resolveEffectivePnpmDirectories(platform, env);
  const candidatePaths = [
    resolvedCommandPath,
    ...(typeof realCommandPath === "string" && realCommandPath.length > 0 ? [realCommandPath] : []),
  ];
  const recognizedEvidence = () =>
    hasRecognizedWindowsPnpmEvidence(
      candidatePaths,
      platform,
      effective,
      readShimFile,
      observedPnpmGlobalRoot,
    );

  if (effective.hasContradiction) {
    return recognizedEvidence() ? { kind: "blocked" } : { kind: "absent" };
  }
  const observed = resolveQualifiedDestination(resolvedCommandPath, realCommandPath, (candidate) =>
    extractSinglePnpmGlobalDestination(
      candidate,
      definition,
      platform,
      effective,
      readShimFile,
      probeFile,
      resolveRealPath,
    ),
  );
  if (observed === null) {
    return recognizedEvidence() ? { kind: "blocked" } : { kind: "absent" };
  }

  // Verify the observed versioned layout (`.../<globalDir>/<n>/node_modules`)
  // both for directly configured layout executables and for qualified Windows
  // pnpm `.cmd` shims. When `observedPnpmGlobalRoot` is supplied, require an
  // exact match; for direct layout targets without an observed root on Windows,
  // refuse safely as `blocked` (never `absent`) so an overlapping npm prefix
  // cannot hijack a recognized pnpm layout when root evidence is missing or
  // contradictory; for shims, bind `expectedGlobalRootRaw` into runner preflight.
  const resolvedIsDirectLayout =
    extractPnpmPackageDestination(
      resolvedCommandPath,
      definition,
      platform,
      effective,
      platform === "win32" ? "native" : undefined,
    ) !== null;
  if (observed.expectedGlobalRootNormalized !== undefined) {
    const normalizedObservedRoot =
      typeof observedPnpmGlobalRoot === "string" && observedPnpmGlobalRoot.trim().length > 0
        ? normalizePathForComparison(observedPnpmGlobalRoot.trim(), platform)
        : null;
    if (normalizedObservedRoot !== null) {
      if (normalizedObservedRoot !== observed.expectedGlobalRootNormalized) {
        return { kind: "blocked" };
      }
    } else if (observed.directLayoutTarget && (platform === "win32" || resolvedIsDirectLayout)) {
      return { kind: "blocked" };
    }
  }

  return { kind: "qualified", destination: observed };
}

function qualifyPnpmGlobalDestination(
  resolvedCommandPath: string,
  realCommandPath: string | null | undefined,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
  readShimFile: WindowsShimFileReader,
  probeFile: WindowsFileProbe,
  resolveRealPath: WindowsRealPathResolver,
  observedPnpmGlobalRoot: string | null | undefined,
): ObservedPnpmDestination | null {
  const result = qualifyPnpmGlobalDestinationResult(
    resolvedCommandPath,
    realCommandPath,
    definition,
    platform,
    env,
    readShimFile,
    probeFile,
    resolveRealPath,
    observedPnpmGlobalRoot,
  );
  return result.kind === "qualified" ? result.destination : null;
}

function extractSingleVitePlusHome(
  commandPath: string,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
): ObservedInstallDestination | null {
  // On Windows, directory/filename membership inside `.vite-plus\bin\` cannot
  // distinguish a Vite+-managed installation from a custom wrapper forwarding
  // elsewhere. Fail closed to manual-only until affirmative Windows Vite+
  // launcher/metadata ownership is qualified.
  if (platform === "win32") {
    return null;
  }
  const canonical = posixPath.normalize(commandPath);
  const lowered = canonical.replaceAll("\\", "/").toLowerCase();
  const index = lowered.indexOf("/.vite-plus/bin/");
  if (index <= 0) {
    return null;
  }
  const relative = lowered.slice(index + "/.vite-plus/bin/".length);
  const allowedBinaryNames = resolveAllowedBinaryNames(definition);
  if (
    relative.length === 0 ||
    relative.includes("/") ||
    !matchesExactPackageManagerBinName(relative, allowedBinaryNames, platform, true)
  ) {
    return null;
  }
  const raw = canonical.slice(0, index + "/.vite-plus".length);
  return { raw, normalized: normalizePathForComparison(raw, platform) };
}

function qualifyVitePlusGlobalDestination(
  resolvedCommandPath: string,
  realCommandPath: string | null | undefined,
  definition: PackageManagedProviderMaintenanceDefinition,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
): ObservedInstallDestination | null {
  const observed = resolveQualifiedDestination(resolvedCommandPath, realCommandPath, (candidate) =>
    extractSingleVitePlusHome(candidate, definition, platform),
  );
  if (observed === null) {
    return null;
  }
  const configuredHome = readEnvCaseInsensitive(env, "VP_HOME");
  if (
    configuredHome !== null &&
    normalizePathForComparison(configuredHome, platform) !== observed.normalized
  ) {
    return null;
  }
  return observed;
}

function isNpmGlobalCommandPath(
  commandPath: string,
  definition: PackageManagedProviderMaintenanceDefinition,
  options: ProviderMaintenanceCapabilityResolutionOptions | undefined,
  probeFile: WindowsFileProbe,
  resolveRealPath: WindowsRealPathResolver,
): boolean {
  const platform = options?.platform ?? process.platform;
  const readShimFile = options?.readShimFile ?? defaultWindowsShimFileReader;
  return (
    extractSingleNpmGlobalPrefix(
      commandPath,
      definition,
      platform,
      options?.env,
      readShimFile,
      probeFile,
      resolveRealPath,
    ) !== null
  );
}

function isHomebrewCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/opt/homebrew/cellar/") ||
    normalized.includes("/usr/local/cellar/") ||
    normalized.includes("/homebrew/cellar/") ||
    normalized.includes("/opt/homebrew/caskroom/") ||
    normalized.includes("/usr/local/caskroom/") ||
    normalized.includes("/homebrew/caskroom/") ||
    normalized.startsWith("/opt/homebrew/bin/") ||
    normalized.startsWith("/usr/local/bin/")
  );
}

export function resolvePackageManagedProviderMaintenance(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): ProviderMaintenanceCapabilities {
  const binaryPath = nonEmptyString(options?.binaryPath);
  if (!binaryPath) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: definition.npmPackageName,
    });
  }

  const platform = options?.platform ?? process.platform;
  const normalizedOptions: ProviderMaintenanceCapabilityResolutionOptions = {
    ...options,
    platform,
  };
  const resolvedCommandPath =
    resolveExecutableForPlatform(binaryPath, {
      platform,
      env: options?.env,
      probeFile: options?.probeFile,
    }) ?? (platform !== "win32" && hasPathSeparator(binaryPath) ? binaryPath : null);

  if (resolvedCommandPath) {
    const readShimFile = options?.readShimFile ?? defaultWindowsShimFileReader;
    const probeFile = options?.probeFile ?? defaultWindowsFileProbe;
    const observedRealCommandPath =
      typeof options?.realCommandPath === "string" && options.realCommandPath.length > 0
        ? options.realCommandPath
        : options?.resolveRealPath !== undefined
          ? options.resolveRealPath(resolvedCommandPath)
          : platform === "win32" && options?.probeFile === undefined
            ? defaultWindowsRealPath(resolvedCommandPath)
            : null;
    const effectiveRealCommandPath =
      typeof observedRealCommandPath === "string" && observedRealCommandPath.length > 0
        ? observedRealCommandPath
        : null;
    const resolveRealPath: WindowsRealPathResolver =
      options?.resolveRealPath ??
      ((candidate) => {
        const candidateNormalized = normalizePathForComparison(candidate, "win32");
        if (
          effectiveRealCommandPath !== null &&
          (candidateNormalized === normalizePathForComparison(resolvedCommandPath, "win32") ||
            candidateNormalized === normalizePathForComparison(effectiveRealCommandPath, "win32"))
        ) {
          return effectiveRealCommandPath;
        }
        return defaultWindowsRealPath(candidate);
      });
    const commandPaths = [
      resolvedCommandPath,
      ...(effectiveRealCommandPath ? [effectiveRealCommandPath] : []),
    ];

    // A successful canonical Caskroom observation owns this installation even
    // when the configured alias looks native or package-manager-owned. Process
    // this namespace before lexical heuristics; malformed/unknown known casks
    // must remain manual rather than falling through to another updater.
    if (
      definition.homebrewCasks !== undefined &&
      hasObservedKnownHomebrewCaskroom(normalizedOptions)
    ) {
      return makeHomebrewProviderMaintenanceCapabilities(definition, normalizedOptions);
    }

    // When a canonical realPath observation exists, it is authoritative over a
    // lexical native-looking alias (e.g. `.local\bin\claude.exe` linking into
    // `AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`).
    // On Windows, native self-update ownership requires positive file and
    // canonical-path observations, a platform-qualified native layout, and a
    // direct non-shell executable accepted by the exact Windows spawn boundary.
    const nativeUpdate = definition.nativeUpdate;
    if (nativeUpdate) {
      if (platform === "win32") {
        if (
          effectiveRealCommandPath !== null &&
          probeFile(resolvedCommandPath) &&
          probeFile(effectiveRealCommandPath) &&
          nativeUpdate.isCommandPath(effectiveRealCommandPath, platform)
        ) {
          let preparedNativeExecutable: string | null = null;
          try {
            const prepared = resolveWindowsSpawnInvocation(
              effectiveRealCommandPath,
              nativeUpdate.args,
              {
                platform: "win32",
                env: options?.env,
                probeFile,
                readShimFile,
              },
            );
            if (!prepared.shell) {
              preparedNativeExecutable = prepared.command;
            }
          } catch {
            preparedNativeExecutable = null;
          }
          if (preparedNativeExecutable !== null) {
            return (
              makeNativeProviderMaintenanceCapabilities(
                definition,
                preparedNativeExecutable,
                normalizedOptions,
              ) ??
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: definition.provider,
                packageName: definition.npmPackageName,
              })
            );
          }
        }
      } else {
        const authoritativeNativePath = effectiveRealCommandPath ?? resolvedCommandPath;
        if (nativeUpdate.isCommandPath(authoritativeNativePath, platform)) {
          return (
            makeNativeProviderMaintenanceCapabilities(
              definition,
              authoritativeNativePath,
              normalizedOptions,
            ) ?? makeNpmGlobalProviderMaintenanceCapabilities(definition, normalizedOptions)
          );
        }
      }
    }
    if (commandPaths.some(isVitePlusGlobalCommandPath)) {
      const destination = qualifyVitePlusGlobalDestination(
        resolvedCommandPath,
        effectiveRealCommandPath,
        definition,
        platform,
        options?.env,
      );
      if (destination === null) {
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: definition.provider,
          packageName: definition.npmPackageName,
        });
      }
      return makeVitePlusGlobalProviderMaintenanceCapabilities(
        definition,
        normalizedOptions,
        destination.raw,
      );
    }
    if (platform === "win32") {
      // On Windows, evaluate verified pnpm and npm installation evidence
      // directly before granting exclusivity to either manager. Distinguish
      // absent pnpm evidence from recognized-but-unqualified (`blocked`) pnpm
      // layouts so missing or contradictory active-root evidence can never fall
      // back to an overlapping npm prefix, while shared bin directories resolve
      // cleanly by actual verified shim/target ownership.
      const pnpmResult = qualifyPnpmGlobalDestinationResult(
        resolvedCommandPath,
        effectiveRealCommandPath,
        definition,
        "win32",
        options?.env,
        readShimFile,
        probeFile,
        resolveRealPath,
        options?.observedPnpmGlobalRoot,
      );
      if (pnpmResult.kind === "blocked") {
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: definition.provider,
          packageName: definition.npmPackageName,
        });
      }
      const npmDestination = qualifyNpmGlobalDestination(
        resolvedCommandPath,
        effectiveRealCommandPath,
        definition,
        "win32",
        options?.env,
        readShimFile,
        probeFile,
        resolveRealPath,
      );
      if (pnpmResult.kind === "qualified" && npmDestination !== null) {
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: definition.provider,
          packageName: definition.npmPackageName,
        });
      }
      if (pnpmResult.kind === "qualified") {
        return makePnpmGlobalProviderMaintenanceCapabilities(
          definition,
          normalizedOptions,
          pnpmResult.destination,
        );
      }
      if (npmDestination !== null) {
        return makeNpmGlobalProviderMaintenanceCapabilities(
          definition,
          normalizedOptions,
          npmDestination.raw,
        );
      }
      return makeManualOnlyProviderMaintenanceCapabilities({
        provider: definition.provider,
        packageName: definition.npmPackageName,
      });
    }
    if (
      commandPaths.some((commandPath) =>
        isPnpmGlobalCommandPathForEnv(commandPath, definition, platform, options?.env),
      )
    ) {
      const destination = qualifyPnpmGlobalDestination(
        resolvedCommandPath,
        effectiveRealCommandPath,
        definition,
        platform,
        options?.env,
        readShimFile,
        probeFile,
        resolveRealPath,
        options?.observedPnpmGlobalRoot,
      );
      if (destination === null) {
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: definition.provider,
          packageName: definition.npmPackageName,
        });
      }
      return makePnpmGlobalProviderMaintenanceCapabilities(
        definition,
        normalizedOptions,
        destination,
      );
    }
    if (
      commandPaths.some((commandPath) =>
        isNpmGlobalCommandPath(
          commandPath,
          definition,
          normalizedOptions,
          probeFile,
          resolveRealPath,
        ),
      )
    ) {
      const destination = qualifyNpmGlobalDestination(
        resolvedCommandPath,
        effectiveRealCommandPath,
        definition,
        platform,
        options?.env,
        readShimFile,
        probeFile,
        resolveRealPath,
      );
      if (destination === null) {
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: definition.provider,
          packageName: definition.npmPackageName,
        });
      }
      return makeNpmGlobalProviderMaintenanceCapabilities(
        definition,
        normalizedOptions,
        destination.raw,
      );
    }
    if (commandPaths.some(isHomebrewCommandPath)) {
      return makeHomebrewProviderMaintenanceCapabilities(definition, normalizedOptions);
    }
  }

  if (!hasPathSeparator(binaryPath)) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: definition.npmPackageName,
    });
  }

  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
  });
}

export function makePackageManagedProviderMaintenanceResolver(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilitiesResolver {
  return {
    resolve: (options) => resolvePackageManagedProviderMaintenance(definition, options),
  };
}

function makeManualProviderMaintenanceCapabilities(
  provider: ProviderDriverKind,
): ProviderMaintenanceCapabilities {
  return makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });
}

export const resolveProviderMaintenanceCapabilitiesEffect = Effect.fn(
  "resolveProviderMaintenanceCapabilitiesEffect",
)(function* (
  resolver: ProviderMaintenanceCapabilitiesResolver,
  options?: Omit<ProviderMaintenanceCapabilityResolutionOptions, "realCommandPath">,
) {
  const binaryPath = nonEmptyString(options?.binaryPath);
  if (!binaryPath) {
    return resolver.resolve(options);
  }

  const platform = options?.platform ?? process.platform;
  const resolvedCommandPath =
    resolveExecutableForPlatform(binaryPath, {
      platform,
      env: options?.env,
      probeFile: options?.probeFile,
    }) ?? (platform !== "win32" && hasPathSeparator(binaryPath) ? binaryPath : null);
  if (!resolvedCommandPath) {
    return resolver.resolve(options);
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const realCommandPath = yield* fileSystem
    .realPath(resolvedCommandPath)
    // A lexical fallback is useful for legacy manager classification, but is
    // not a successful observation of an installed cask/channel. Keep failure
    // explicitly unknown; the lexical resolved path is already considered by
    // the generic resolver and all of its existing manager precedence remains.
    .pipe(Effect.catch(() => Effect.succeed(null)));

  let readShimFile = options?.readShimFile;
  let effectiveProbeFile = options?.probeFile;
  let effectiveResolveRealPath = options?.resolveRealPath;
  if (platform === "win32") {
    const observedShimContents = new Map<string, string | null>();
    const observedTargetRealPaths = new Map<string, string | null>();
    const observedTargetFileProbes = new Map<string, boolean>();
    observedTargetRealPaths.set(
      normalizePathForComparison(resolvedCommandPath, "win32"),
      realCommandPath,
    );
    if (realCommandPath !== null) {
      observedTargetRealPaths.set(
        normalizePathForComparison(realCommandPath, "win32"),
        realCommandPath,
      );
    }
    if (effectiveProbeFile === undefined) {
      const probeTargets = [
        resolvedCommandPath,
        ...(realCommandPath !== null &&
        normalizePathForComparison(realCommandPath, "win32") !==
          normalizePathForComparison(resolvedCommandPath, "win32")
          ? [realCommandPath]
          : []),
      ];
      for (const probeTarget of probeTargets) {
        const probeKey = normalizePathForComparison(probeTarget, "win32");
        if (!observedTargetFileProbes.has(probeKey)) {
          const exists = yield* fileSystem.stat(probeTarget).pipe(
            Effect.map((info) => info.type === "File"),
            Effect.catch(() => Effect.succeed(false)),
          );
          observedTargetFileProbes.set(probeKey, exists);
        }
      }
    }

    const candidateCmdPaths = [
      resolvedCommandPath,
      ...(realCommandPath !== null &&
      normalizePathForComparison(realCommandPath, "win32") !==
        normalizePathForComparison(resolvedCommandPath, "win32")
        ? [realCommandPath]
        : []),
    ].filter((candidate) => /\.cmd$/iu.test(candidate));

    for (const cmdPath of candidateCmdPaths) {
      const cmdKey = normalizePathForComparison(cmdPath, "win32");
      let shimContent: string | null;
      if (readShimFile !== undefined) {
        shimContent = readShimFile(cmdPath);
      } else {
        shimContent = yield* fileSystem.stat(cmdPath).pipe(
          Effect.flatMap((info) =>
            info.type === "File" && Number(info.size) <= MAX_PACKAGE_MANAGER_SHIM_BYTES
              ? fileSystem.readFileString(cmdPath)
              : Effect.succeed(null),
          ),
          Effect.catch(() => Effect.succeed(null)),
        );
        observedShimContents.set(cmdKey, shimContent);
      }
      if (shimContent === null) {
        continue;
      }
      const parsedTarget =
        parseVerifiedNpmCmdShimTarget(shimContent) ?? parseVerifiedPnpmCmdShimTarget(shimContent);
      if (parsedTarget === null) {
        continue;
      }
      const resolvedTarget = win32Path.resolve(win32Path.dirname(cmdPath), parsedTarget.target);
      const targetKey = normalizePathForComparison(resolvedTarget, "win32");
      if (!observedTargetRealPaths.has(targetKey)) {
        const canonicalTarget = yield* fileSystem
          .realPath(resolvedTarget)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        observedTargetRealPaths.set(targetKey, canonicalTarget);
      }
      if (effectiveProbeFile === undefined && !observedTargetFileProbes.has(targetKey)) {
        const targetExists = yield* fileSystem.stat(resolvedTarget).pipe(
          Effect.map((info) => info.type === "File"),
          Effect.catch(() => Effect.succeed(false)),
        );
        observedTargetFileProbes.set(targetKey, targetExists);
      }
    }

    if (readShimFile === undefined && candidateCmdPaths.length > 0) {
      readShimFile = (candidate) =>
        observedShimContents.get(normalizePathForComparison(candidate, "win32")) ?? null;
    }
    if (effectiveProbeFile === undefined && observedTargetFileProbes.size > 0) {
      effectiveProbeFile = (candidate) => {
        const observed = observedTargetFileProbes.get(
          normalizePathForComparison(candidate, "win32"),
        );
        return observed !== undefined ? observed : defaultWindowsFileProbe(candidate);
      };
    }
    if (effectiveResolveRealPath === undefined) {
      effectiveResolveRealPath = (candidate) =>
        observedTargetRealPaths.get(normalizePathForComparison(candidate, "win32")) ?? null;
    }
  }

  return resolver.resolve({
    ...options,
    realCommandPath,
    ...(readShimFile ? { readShimFile } : {}),
    ...(effectiveProbeFile ? { probeFile: effectiveProbeFile } : {}),
    ...(effectiveResolveRealPath ? { resolveRealPath: effectiveResolveRealPath } : {}),
  });
});

function deriveVersionAdvisory(input: {
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
}): Pick<ServerProviderVersionAdvisory, "status" | "message"> {
  if (!input.currentVersion) {
    return { status: "unknown", message: null };
  }
  if (!input.latestVersion) {
    return { status: "unknown", message: null };
  }
  if (compareSemverVersions(input.currentVersion, input.latestVersion) < 0) {
    return {
      status: "behind_latest",
      message: PROVIDER_UPDATE_ACTION_TOAST_MESSAGE,
    };
  }
  return { status: "current", message: null };
}

export function createProviderVersionAdvisory(input: {
  readonly driver: ProviderDriverKind;
  readonly currentVersion: string | null;
  readonly latestVersion?: string | null;
  readonly checkedAt?: string | null;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
}): ServerProviderVersionAdvisory {
  const capabilities =
    input.maintenanceCapabilities ?? makeManualProviderMaintenanceCapabilities(input.driver);
  const latestVersion = input.latestVersion ?? null;
  const advisory = deriveVersionAdvisory({
    currentVersion: input.currentVersion,
    latestVersion,
  });

  return {
    status: advisory.status,
    currentVersion: input.currentVersion,
    latestVersion,
    updateCommand: capabilities.update?.command ?? null,
    canUpdate: capabilities.update !== null,
    checkedAt: input.checkedAt ?? null,
    message: advisory.message,
  };
}

const fetchNpmLatestVersion = Effect.fn("fetchNpmLatestVersion")(function* (packageName: string) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(
    `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
  ).pipe(HttpClientRequest.setHeader("accept", "application/json"));
  return yield* client.execute(request).pipe(
    Effect.flatMap((response) => {
      if (response.status < 200 || response.status >= 300) {
        return Effect.succeed(null);
      }
      return response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(NpmLatestVersionResponse)),
        Effect.map((payload) => nonEmptyString(payload.version)),
      );
    }),
    // The same deadline must include headers and the complete response body.
    // A registry can send headers promptly and then stall JSON indefinitely;
    // post-update verification would otherwise retain the maintenance lock.
    // Preserve the existing null result and cache policy for every failure.
    Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS),
    Effect.map(Option.getOrNull),
    Effect.catch(() => Effect.succeed(null)),
  );
});

export const resolveLatestProviderVersion = Effect.fn("resolveLatestProviderVersion")(function* (
  maintenanceCapabilities: ProviderMaintenanceCapabilities,
) {
  const customBinding = maintenanceLatestVersionBindings.get(maintenanceCapabilities);
  const cacheKey = customBinding?.cacheKey ?? maintenanceCapabilities.packageName;
  if (!cacheKey) {
    return null;
  }

  const cached = latestVersionCache.get(cacheKey);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (cached && cached.expiresAt > now) {
    return cached.version;
  }

  const version = customBinding
    ? yield* customBinding
        .fetchLatestVersion()
        .pipe(Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS), Effect.map(Option.getOrNull))
    : yield* fetchNpmLatestVersion(cacheKey);
  latestVersionCache.set(cacheKey, {
    expiresAt: now + LATEST_VERSION_CACHE_TTL_MS,
    version,
  });
  return version;
});

export const enrichProviderSnapshotWithVersionAdvisory = Effect.fn(
  "enrichProviderSnapshotWithVersionAdvisory",
)(function* (snapshot: ServerProvider, maintenanceCapabilities?: ProviderMaintenanceCapabilities) {
  const capabilities =
    maintenanceCapabilities ?? makeManualProviderMaintenanceCapabilities(snapshot.driver);
  if (!snapshot.enabled || !snapshot.installed || !snapshot.version) {
    return {
      ...snapshot,
      versionAdvisory: createProviderVersionAdvisory({
        driver: snapshot.driver,
        currentVersion: snapshot.version,
        checkedAt: snapshot.checkedAt,
        maintenanceCapabilities: capabilities,
      }),
    };
  }

  const latestVersion = yield* resolveLatestProviderVersion(capabilities);
  return {
    ...snapshot,
    versionAdvisory: createProviderVersionAdvisory({
      driver: snapshot.driver,
      currentVersion: snapshot.version,
      latestVersion,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      maintenanceCapabilities: capabilities,
    }),
  };
});
