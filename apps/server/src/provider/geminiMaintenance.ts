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
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/unstable/http";

import { expandHomePath } from "../pathExpansion.ts";
import {
  LATEST_VERSION_TIMEOUT_MS,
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
const GEMINI_METADATA_MAX_BYTES = 64 * 1024;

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

// Both endpoints return small public metadata documents. Bound decoded bytes
// before parsing, even when the server sends a compressed or chunked reply.
const readVersionMetadata = Effect.fn("gemini.readVersionMetadata")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const bytes = new Uint8Array(GEMINI_METADATA_MAX_BYTES);
  let length = 0;
  yield* Stream.runForEach(response.stream, (chunk) => {
    if (chunk.byteLength > bytes.length - length) return Effect.fail("metadata-too-large");
    bytes.set(chunk, length);
    length += chunk.byteLength;
    return Effect.void;
  });
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    catch: () => "invalid-metadata",
  });
});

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
        return readVersionMetadata(response).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(GeminiManifestResponse))),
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
      return readVersionMetadata(response).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(GeminiHomebrewCaskResponse)),
        ),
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
    : (platform === "linux" || platform === "darwin") &&
        canonical === commandPath &&
        !commandPath.includes("\\") &&
        GEMINI_NATIVE_POSIX_PATH_PATTERN.test(commandPath);
}

function installRoot(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (platform === "win32") {
    // Multiple casings with conflicting values cannot identify a unique owner.
    const roots = Object.keys(env).filter((key) => key.toUpperCase() === "LOCALAPPDATA");
    const root = roots.length === 1 ? env[roots[0]!] : undefined;
    return root && win32Path.isAbsolute(root) ? root : null;
  }
  return env.HOME && posixPath.isAbsolute(env.HOME) ? env.HOME : null;
}

// A matching suffix alone would admit another user's installation, or a
// project-local lookalike. Only the observed target under this user's install
// root can own native updates. Aliases into Homebrew are handled separately.
function matchesNativeInstall(
  target: string,
  platform: NodeJS.Platform,
  root: string | null,
): boolean {
  if (!root || hasControlOrInvalidPathChars(root) || !isGeminiNativeCommandPath(target, platform))
    return false;
  return platform === "win32"
    ? normalizeCommandPath(target) ===
        normalizeCommandPath(win32Path.join(root, "agy", "bin", "agy.exe"))
    : target === posixPath.join(root, ".local", "bin", "agy");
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
  return resolveCommandPath(command, {
    platform: options.platform,
    ...(options.env ? { env: options.env } : {}),
  });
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
  const binaryPath = nonEmptyString(options?.binaryPath);
  const resolvedCommandPath = !binaryPath
    ? null
    : platform !== "win32" && options?.realCommandPath && posixPath.isAbsolute(binaryPath)
      ? binaryPath
      : resolveGeminiExecutableForPlatform(binaryPath, {
          platform,
          env: options?.env,
          probeFile: options?.probeFile,
        });
  return classifyGeminiInstallation(
    options,
    platform,
    resolvedCommandPath,
    installRoot(platform, options?.env),
  );
}

function classifyGeminiInstallation(
  options: GeminiMaintenanceResolutionOptions | undefined,
  platform: NodeJS.Platform,
  resolvedCommandPath: string | null,
  root: string | null,
): ProviderMaintenanceCapabilities {
  const manifestBinding = makeGeminiManifestLatestVersionBinding({
    platform,
    ...(options?.arch !== undefined ? { arch: options.arch } : {}),
    ...(options?.isMusl !== undefined ? { isMusl: options.isMusl } : {}),
  });
  const manualOnly = () =>
    makeManualOnlyProviderMaintenanceCapabilities({
      provider: GEMINI_DRIVER,
      packageName: null,
      latestVersionBinding: manifestBinding,
    });
  if (!resolvedCommandPath) return manualOnly();

  const probeFile = options?.probeFile ?? defaultWindowsFileProbe;
  const readShimFile = options?.readShimFile ?? defaultWindowsShimFileReader;
  const observedRealCommandPath =
    options?.realCommandPath !== undefined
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
      return manualOnly();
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

  if (
    !effectiveRealCommandPath ||
    !matchesNativeInstall(effectiveRealCommandPath, platform, root)
  ) {
    return manualOnly();
  }
  let executionExecutable = effectiveRealCommandPath;
  if (platform === "win32") {
    if (!probeFile(resolvedCommandPath) || !probeFile(effectiveRealCommandPath))
      return manualOnly();
    try {
      const prepared = resolveWindowsSpawnInvocation(effectiveRealCommandPath, ["update"], {
        platform: "win32",
        env: options?.env,
        probeFile,
        readShimFile,
      });
      if (prepared.shell) return manualOnly();
      executionExecutable = prepared.command;
    } catch {
      return manualOnly();
    }
  }

  return makeProviderMaintenanceCapabilities({
    provider: GEMINI_DRIVER,
    packageName: null,
    updateExecutable: "agy",
    updateArgs: ["update"],
    updateLockKey: "gemini-native",
    executionExecutable,
    executionEnv: stripGeminiDisableAutoUpdateEnv(options?.env),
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
  // Keep the exact executable lookup that produced this observation. A
  // second PATH lookup after awaiting realPath could select another install.
  const resolvedCommandPath = binaryPath
    ? resolveGeminiExecutableForPlatform(binaryPath, {
        platform,
        env: options?.env,
        probeFile: options?.probeFile,
      })
    : null;
  if (!resolvedCommandPath) {
    return classifyGeminiInstallation({ ...options, arch, isMusl }, platform, null, null);
  }

  const realCommandPath = yield* fileSystem
    .realPath(resolvedCommandPath)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  // Resolve the home itself (e.g. /var -> /private/var on macOS), never
  // follow a redirected .local/bin when constructing the expected target.
  const root = installRoot(platform, options?.env);
  const realInstallRoot =
    root && realCommandPath && isGeminiNativeCommandPath(realCommandPath, platform)
      ? yield* fileSystem.realPath(root).pipe(Effect.catch(() => Effect.succeed(null)))
      : null;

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

  return classifyGeminiInstallation(
    {
      ...options,
      arch,
      isMusl,
      realCommandPath,
      ...(effectiveProbeFile ? { probeFile: effectiveProbeFile } : {}),
    },
    platform,
    resolvedCommandPath,
    realInstallRoot,
  );
});
