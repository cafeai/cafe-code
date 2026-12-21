import { ProviderDriverKind } from "@cafecode/contracts";
import { parseSemver } from "@cafecode/shared/semver";
import { resolveCommandPath } from "@cafecode/shared/shell";
// Explicit POSIX/Windows path normalizers keep cross-host native layout checks exact.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { posix as posixPath, win32 as win32Path } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";

import { expandHomePath } from "../pathExpansion.ts";
import {
  LATEST_VERSION_TIMEOUT_MS,
  hasPathSeparator,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  normalizePathForComparison,
  resolveBoundUpdaterExecutable,
  withCaseInsensitiveEnvOverrides,
  type ProviderLatestVersionBinding,
  type ProviderMaintenanceCapabilities,
} from "./providerMaintenance.ts";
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

const GEMINI_DRIVER = ProviderDriverKind.make("gemini");

export const GEMINI_RELEASE_MANIFEST_BASE_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
export const GEMINI_HOMEBREW_CASK_API_URL =
  "https://formulae.brew.sh/api/cask/antigravity-cli.json";
export const GEMINI_HOMEBREW_CASK_NAME = "antigravity-cli";
const GEMINI_CLI_DISABLE_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";

const GEMINI_NATIVE_POSIX_PATH_PATTERN = /^\/(?:.+\/)?\.local\/bin\/agy$/u;
const GEMINI_NATIVE_WINDOWS_PATH_PATTERN =
  /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/)(?:.+\/)?agy\/bin\/agy\.exe$/u;

// Homebrew's `antigravity-cli` cask installs a `command_wrapper` symlink at
// `$HOMEBREW_PREFIX/bin/agy` pointing into
// `$HOMEBREW_PREFIX/Caskroom/antigravity-cli/<version>,<build>/.homebrew-command-wrappers/agy`
// alongside the direct binary `$HOMEBREW_PREFIX/Caskroom/antigravity-cli/<version>,<build>/antigravity`.
const GEMINI_DARWIN_CASKROOM_PATTERN =
  /^\/(?:opt\/homebrew|usr\/local)\/Caskroom\/([a-z0-9][a-z0-9@._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9.,+_-]{0,127})\/(?:\.homebrew-command-wrappers\/agy|antigravity)$/u;
const GEMINI_LINUX_CASKROOM_PATTERN =
  /^\/home\/linuxbrew\/\.linuxbrew\/Caskroom\/([a-z0-9][a-z0-9@._-]{0,127})\/([A-Za-z0-9][A-Za-z0-9.,+_-]{0,127})\/(?:\.homebrew-command-wrappers\/agy|antigravity)$/u;

const STRICT_BARE_SEMVER_PATTERN = /^(\d{1,4}\.\d{1,4}\.\d{1,4})$/u;
const HOMEBREW_CASK_VERSION_PATTERN = /^(\d{1,4}\.\d{1,4}\.\d{1,4})(?:,[A-Za-z0-9._-]{1,64})?$/u;

const GeminiManifestResponse = Schema.Struct({
  version: Schema.optional(Schema.String),
});
const GeminiHomebrewCaskResponse = Schema.Struct({
  token: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
});

export type GeminiManifestPlatform =
  | "darwin_arm64"
  | "darwin_amd64"
  | "linux_amd64"
  | "linux_arm64"
  | "linux_amd64_musl"
  | "linux_arm64_musl"
  | "windows_amd64"
  | "windows_arm64";

export interface GeminiMaintenanceResolutionOptions {
  readonly binaryPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly isMusl?: boolean;
  /** Only a successful native realPath observation; null/absence is unknown. */
  readonly realCommandPath?: string | null;
  readonly probeFile?: WindowsFileProbe | undefined;
  readonly readShimFile?: WindowsShimFileReader | undefined;
  readonly resolveRealPath?: WindowsRealPathResolver | undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function resolveGeminiManifestPlatform(options?: {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly isMusl?: boolean;
}): GeminiManifestPlatform | null {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  if (platform === "darwin") {
    if (arch === "arm64") return "darwin_arm64";
    if (arch === "x64") return "darwin_amd64";
    return null;
  }
  if (platform === "win32") {
    if (arch === "x64") return "windows_amd64";
    if (arch === "arm64") return "windows_arm64";
    return null;
  }
  if (platform === "linux") {
    const musl = options?.isMusl === true;
    if (arch === "x64") return musl ? "linux_amd64_musl" : "linux_amd64";
    if (arch === "arm64") return musl ? "linux_arm64_musl" : "linux_arm64";
    return null;
  }
  return null;
}

export function parseGeminiManifestVersion(value: unknown): string | null {
  const trimmed = nonEmptyString(value);
  if (!trimmed) return null;
  const match = STRICT_BARE_SEMVER_PATTERN.exec(trimmed);
  if (!match?.[1] || !parseSemver(match[1])) return null;
  return match[1];
}

export function parseGeminiHomebrewCaskVersion(value: unknown): string | null {
  const trimmed = nonEmptyString(value);
  if (!trimmed) return null;
  const match = HOMEBREW_CASK_VERSION_PATTERN.exec(trimmed);
  if (!match?.[1] || !parseSemver(match[1])) return null;
  return match[1];
}

export const fetchGeminiManifestLatestVersion = Effect.fn("fetchGeminiManifestLatestVersion")(
  function* (manifestPlatform: GeminiManifestPlatform) {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(
      `${GEMINI_RELEASE_MANIFEST_BASE_URL}/${manifestPlatform}.json`,
    ).pipe(HttpClientRequest.setHeader("accept", "application/json"));
    return yield* client.execute(request).pipe(
      Effect.flatMap((response) => {
        if (response.status < 200 || response.status >= 300) {
          return Effect.succeed(null);
        }
        return response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(GeminiManifestResponse)),
          Effect.map((payload) => parseGeminiManifestVersion(payload.version)),
        );
      }),
      Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS),
      Effect.map(Option.getOrNull),
      Effect.catch(() => Effect.succeed(null)),
    );
  },
);

export const fetchGeminiHomebrewCaskLatestVersion = Effect.fn(
  "fetchGeminiHomebrewCaskLatestVersion",
)(function* () {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(GEMINI_HOMEBREW_CASK_API_URL).pipe(
    HttpClientRequest.setHeader("accept", "application/json"),
  );
  return yield* client.execute(request).pipe(
    Effect.flatMap((response) => {
      if (response.status < 200 || response.status >= 300) {
        return Effect.succeed(null);
      }
      return response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(GeminiHomebrewCaskResponse)),
        Effect.map((payload) => {
          if (payload.token !== undefined && payload.token !== GEMINI_HOMEBREW_CASK_NAME) {
            return null;
          }
          return parseGeminiHomebrewCaskVersion(payload.version);
        }),
      );
    }),
    Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS),
    Effect.map(Option.getOrNull),
    Effect.catch(() => Effect.succeed(null)),
  );
});

function makeGeminiManifestLatestVersionBinding(
  options?: Pick<GeminiMaintenanceResolutionOptions, "platform" | "arch" | "isMusl">,
): ProviderLatestVersionBinding | undefined {
  const manifestPlatform = resolveGeminiManifestPlatform(options);
  if (!manifestPlatform) return undefined;
  return {
    cacheKey: `gemini:manifest:${manifestPlatform}`,
    fetchLatestVersion: () => fetchGeminiManifestLatestVersion(manifestPlatform),
  };
}

function makeGeminiHomebrewLatestVersionBinding(): ProviderLatestVersionBinding {
  return {
    cacheKey: `gemini:homebrew:${GEMINI_HOMEBREW_CASK_NAME}`,
    fetchLatestVersion: () => fetchGeminiHomebrewCaskLatestVersion(),
  };
}

function hasControlOrInvalidPathChars(value: string): boolean {
  // oxlint-disable-next-line no-control-regex -- Refuse control bytes and overlong paths before classifying native install ownership.
  return value.length === 0 || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value);
}

function isKnownGeminiHomebrewCaskroomPath(
  observed: string | null | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (typeof observed !== "string" || observed.length === 0) return false;
  if (platform === "darwin") {
    return (
      observed === "/opt/homebrew/Caskroom" ||
      observed.startsWith("/opt/homebrew/Caskroom/") ||
      observed === "/usr/local/Caskroom" ||
      observed.startsWith("/usr/local/Caskroom/")
    );
  }
  if (platform === "linux") {
    return (
      observed === "/home/linuxbrew/.linuxbrew/Caskroom" ||
      observed.startsWith("/home/linuxbrew/.linuxbrew/Caskroom/")
    );
  }
  return false;
}

export function observedGeminiHomebrewCask(
  realCommandPath: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (
    typeof realCommandPath !== "string" ||
    hasControlOrInvalidPathChars(realCommandPath) ||
    realCommandPath.includes("\\")
  ) {
    return null;
  }
  const pattern =
    platform === "darwin"
      ? GEMINI_DARWIN_CASKROOM_PATTERN
      : platform === "linux"
        ? GEMINI_LINUX_CASKROOM_PATTERN
        : null;
  if (!pattern) return null;
  const match = pattern.exec(realCommandPath);
  if (!match || match[1] !== GEMINI_HOMEBREW_CASK_NAME || !match[2] || match[2].includes("..")) {
    return null;
  }
  return GEMINI_HOMEBREW_CASK_NAME;
}

export function isGeminiNativeCommandPath(
  commandPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (hasControlOrInvalidPathChars(commandPath)) {
    return false;
  }
  const canonical =
    platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
  const normalized = normalizeCommandPath(canonical);
  if (
    normalized.includes("/node_modules/") ||
    normalized.includes("/caskroom/") ||
    normalized.includes("/cellar/")
  ) {
    return false;
  }
  return platform === "win32"
    ? GEMINI_NATIVE_WINDOWS_PATH_PATTERN.test(normalized)
    : GEMINI_NATIVE_POSIX_PATH_PATTERN.test(normalized);
}

function resolveGeminiExecutableForPlatform(
  command: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly probeFile?: WindowsFileProbe | undefined;
  },
): string | null {
  if (options.platform === "win32") {
    const windowsEnv = withCaseInsensitiveEnvOverrides(options.env ?? process.env, {
      PATHEXT: ".exe",
    });
    try {
      return resolveWindowsExecutablePath(command, {
        env: windowsEnv,
        probeFile: options.probeFile,
      });
    } catch {
      return null;
    }
  }
  return (
    resolveCommandPath(command, {
      platform: options.platform,
      ...(options.env ? { env: options.env } : {}),
    }) ?? (hasPathSeparator(command) ? command : null)
  );
}

function stripGeminiDisableAutoUpdateEnv(
  env: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv | undefined {
  return withCaseInsensitiveEnvOverrides(env, {}, [GEMINI_CLI_DISABLE_AUTO_UPDATE_ENV]);
}

export function resolveGeminiMaintenanceCapabilities(
  options?: GeminiMaintenanceResolutionOptions,
): ProviderMaintenanceCapabilities {
  const platform = options?.platform ?? process.platform;
  const manifestBinding = makeGeminiManifestLatestVersionBinding({
    platform,
    ...(options?.arch !== undefined ? { arch: options.arch } : {}),
    ...(options?.isMusl !== undefined ? { isMusl: options.isMusl } : {}),
  });
  const binaryPath = nonEmptyString(options?.binaryPath);
  if (!binaryPath) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: GEMINI_DRIVER,
      packageName: null,
      latestVersionBinding: manifestBinding,
    });
  }

  const resolvedCommandPath = resolveGeminiExecutableForPlatform(binaryPath, {
    platform,
    env: options?.env,
    probeFile: options?.probeFile,
  });
  if (!resolvedCommandPath) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: GEMINI_DRIVER,
      packageName: null,
      latestVersionBinding: manifestBinding,
    });
  }

  const probeFile = options?.probeFile ?? defaultWindowsFileProbe;
  const readShimFile = options?.readShimFile ?? defaultWindowsShimFileReader;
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

  // Known Homebrew Caskroom ownership is evaluated before native-looking alias
  // checks. Malformed or unknown casks inside a known Caskroom fail closed to
  // manual-only instead of falling through to `agy update`.
  if (isKnownGeminiHomebrewCaskroomPath(effectiveRealCommandPath, platform)) {
    const cask = observedGeminiHomebrewCask(effectiveRealCommandPath, platform);
    if (!cask) {
      return makeManualOnlyProviderMaintenanceCapabilities({
        provider: GEMINI_DRIVER,
        packageName: null,
        latestVersionBinding: manifestBinding,
      });
    }
    return makeProviderMaintenanceCapabilities({
      provider: GEMINI_DRIVER,
      packageName: null,
      updateExecutable: "brew",
      updateArgs: ["upgrade", "--cask", cask],
      updateLockKey: "homebrew",
      executionExecutable: resolveBoundUpdaterExecutable("brew", platform, options?.env, probeFile),
      executionEnv: options?.env,
      latestVersionBinding: makeGeminiHomebrewLatestVersionBinding(),
    });
  }

  if (platform === "win32") {
    if (
      effectiveRealCommandPath !== null &&
      probeFile(resolvedCommandPath) &&
      probeFile(effectiveRealCommandPath) &&
      isGeminiNativeCommandPath(effectiveRealCommandPath, "win32")
    ) {
      let preparedNativeExecutable: string | null = null;
      try {
        const prepared = resolveWindowsSpawnInvocation(effectiveRealCommandPath, ["update"], {
          platform: "win32",
          env: options?.env,
          probeFile,
          readShimFile,
        });
        if (!prepared.shell) {
          preparedNativeExecutable = prepared.command;
        }
      } catch {
        preparedNativeExecutable = null;
      }
      if (preparedNativeExecutable !== null) {
        return makeProviderMaintenanceCapabilities({
          provider: GEMINI_DRIVER,
          packageName: null,
          updateExecutable: "agy",
          updateArgs: ["update"],
          updateLockKey: "gemini-native",
          executionExecutable: preparedNativeExecutable,
          executionEnv: stripGeminiDisableAutoUpdateEnv(options?.env),
          latestVersionBinding: manifestBinding,
        });
      }
    }
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: GEMINI_DRIVER,
      packageName: null,
      latestVersionBinding: manifestBinding,
    });
  }

  const authoritativeNativePath = effectiveRealCommandPath ?? resolvedCommandPath;
  if (isGeminiNativeCommandPath(authoritativeNativePath, platform)) {
    return makeProviderMaintenanceCapabilities({
      provider: GEMINI_DRIVER,
      packageName: null,
      updateExecutable: "agy",
      updateArgs: ["update"],
      updateLockKey: "gemini-native",
      executionExecutable: authoritativeNativePath,
      executionEnv: stripGeminiDisableAutoUpdateEnv(options?.env),
      latestVersionBinding: manifestBinding,
    });
  }

  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: GEMINI_DRIVER,
    packageName: null,
    latestVersionBinding: manifestBinding,
  });
}

export const resolveGeminiMaintenanceCapabilitiesEffect = Effect.fn(
  "resolveGeminiMaintenanceCapabilitiesEffect",
)(function* (options?: Omit<GeminiMaintenanceResolutionOptions, "realCommandPath">) {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const isMusl =
    options?.isMusl !== undefined
      ? options.isMusl
      : platform === "linux"
        ? yield* fileSystem
            .exists(arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1")
            .pipe(Effect.catch(() => Effect.succeed(false)))
        : false;
  const rawBinaryPath = nonEmptyString(options?.binaryPath);
  const binaryPath = rawBinaryPath ? expandHomePath(rawBinaryPath) : null;
  if (!binaryPath) {
    return resolveGeminiMaintenanceCapabilities({
      ...options,
      binaryPath,
      platform,
      arch,
      isMusl,
    });
  }

  const resolvedCommandPath = resolveGeminiExecutableForPlatform(binaryPath, {
    platform,
    env: options?.env,
    probeFile: options?.probeFile,
  });
  if (!resolvedCommandPath) {
    return resolveGeminiMaintenanceCapabilities({
      ...options,
      binaryPath,
      platform,
      arch,
      isMusl,
    });
  }

  const realCommandPath = yield* fileSystem
    .realPath(resolvedCommandPath)
    .pipe(Effect.catch(() => Effect.succeed(null)));

  let effectiveProbeFile = options?.probeFile;
  if (platform === "win32" && effectiveProbeFile === undefined) {
    const observedTargetFileProbes = new Map<string, boolean>();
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
    if (observedTargetFileProbes.size > 0) {
      effectiveProbeFile = (candidate) => {
        const observed = observedTargetFileProbes.get(
          normalizePathForComparison(candidate, "win32"),
        );
        return observed !== undefined ? observed : defaultWindowsFileProbe(candidate);
      };
    }
  }

  return resolveGeminiMaintenanceCapabilities({
    ...options,
    binaryPath,
    platform,
    arch,
    isMusl,
    realCommandPath,
    ...(effectiveProbeFile ? { probeFile: effectiveProbeFile } : {}),
  });
});
