// @effect-diagnostics nodeBuiltinImport:off
import type { ProviderCliRuntimeSource, ProviderDriverKind } from "@cafecode/contracts";
import os from "node:os";
import path from "node:path";
import { existsSync, lstatSync, readFileSync } from "node:fs";

import {
  fetchGeminiLatestManifestVersion,
  managedSlugForDriver,
  readActiveManagedProviderRecordSync,
  resolveGeminiManifestPlatform,
} from "./managedProviderInstaller.ts";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type PackageManagedProviderMaintenanceDefinition,
  type ProviderLatestVersionBinding,
  type ProviderMaintenanceCapabilities,
} from "./providerMaintenance.ts";

export const CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV = "CAFE_CODE_MANAGED_RUNTIME_ROOT";
export const CAFE_CODE_MANAGED_PROVIDERS_ROOT_ENV = "CAFE_CODE_MANAGED_PROVIDERS_ROOT";
export const CAFE_CODE_BUNDLED_NODE_DIR_ENV = "CAFE_CODE_BUNDLED_NODE_DIR";
export const CAFE_CODE_BUNDLED_NPM_PATH_ENV = "CAFE_CODE_BUNDLED_NPM_PATH";

export interface ManagedProviderRuntimeLayout {
  readonly providerRoot: string;
  readonly installRoot: string;
  readonly binaryDir: string;
  readonly binaryPath: string;
  readonly nodeDir: string;
  readonly npmPath: string;
  readonly npmCacheDir: string;
  readonly npmPrefixDir: string;
}

export interface ManagedProviderRuntimeResolution {
  readonly runtimeSource: ProviderCliRuntimeSource;
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly layout: ManagedProviderRuntimeLayout | null;
  readonly unavailableReason: string | null;
}

export interface ResolveManagedProviderRuntimeOptions {
  readonly provider: ProviderDriverKind;
  readonly runtimeSource: ProviderCliRuntimeSource;
  readonly systemBinaryPath: string;
  readonly packageMaintenance?: PackageManagedProviderMaintenanceDefinition | null | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly managedProvidersRoot?: string | undefined;
}

const PROVIDER_RUNTIME_METADATA = {
  codex: {
    slug: "codex",
    binaryName: "codex",
  },
  claudeAgent: {
    slug: "claude",
    binaryName: "claude",
  },
  opencode: {
    slug: "opencode",
    binaryName: "opencode",
  },
  gemini: {
    slug: "gemini",
    binaryName: "agy",
  },
} as const;

export function resolveManagedProvidersRoot(input?: {
  readonly configuredBaseDir?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): string {
  const env = input?.env ?? process.env;
  const explicit = readEnvValue(env, CAFE_CODE_MANAGED_PROVIDERS_ROOT_ENV);
  if (explicit) {
    return explicit;
  }
  const profileBase = input?.configuredBaseDir ?? input?.baseDir;
  if (profileBase) {
    return path.join(profileBase, "managed-providers");
  }
  const platform = input?.platform ?? process.platform;
  if (platform === "win32") {
    const localAppData = readEnvValue(env, "LOCALAPPDATA");
    if (localAppData) {
      return windowsPathFromSegments(localAppData, "CafeCode", "managed-providers");
    }
  }
  return path.join(os.homedir(), ".cafe-code", "managed-providers");
}

function readWindowsEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toUpperCase();
  const key = Object.keys(env)
    .toSorted()
    .find((entry) => entry.toUpperCase() === target && typeof env[entry] === "string");
  return key === undefined ? undefined : env[key];
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | null {
  const direct = env[key];
  if (typeof direct === "string" && direct.trim().length > 0) {
    return direct.trim();
  }
  const value = readWindowsEnvCaseInsensitive(env, key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function windowsPathFromSegments(...segments: ReadonlyArray<string>): string {
  return path.win32.join(...segments);
}

function resolveManagedRuntimeRoot(env: NodeJS.ProcessEnv): string | null {
  const explicitRoot = readEnvValue(env, CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV);
  if (explicitRoot) {
    return explicitRoot;
  }
  const localAppData = readEnvValue(env, "LOCALAPPDATA");
  return localAppData ? windowsPathFromSegments(localAppData, "CafeCode", "managed") : null;
}

function setWindowsEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  updates: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const blocked = new Set(Object.keys(updates).map((key) => key.toUpperCase()));
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!blocked.has(key.toUpperCase())) {
      next[key] = value;
    }
  }
  for (const [key, value] of Object.entries(updates)) {
    next[key] = value;
  }
  return next;
}

function prependWindowsPathEntries(
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<string>,
): NodeJS.ProcessEnv {
  const currentPath = readWindowsEnvCaseInsensitive(env, "PATH") ?? "";
  const nextPath = [...entries.filter((entry) => entry.trim().length > 0), currentPath]
    .filter((entry) => entry.trim().length > 0)
    .join(";");
  return setWindowsEnvCaseInsensitive(env, { PATH: nextPath });
}

function providerRuntimeMetadata(provider: ProviderDriverKind) {
  return (
    PROVIDER_RUNTIME_METADATA[String(provider) as keyof typeof PROVIDER_RUNTIME_METADATA] ?? null
  );
}

function unavailableBundledBinaryPath(
  provider: ProviderDriverKind,
  platform: NodeJS.Platform,
): string {
  const metadata = providerRuntimeMetadata(provider);
  const binaryName = metadata?.binaryName ?? "provider";
  if (platform === "win32") {
    return windowsPathFromSegments(
      "C:\\",
      "__CafeCodeBundledRuntimeUnavailable__",
      `${binaryName}.cmd`,
    );
  }
  return path.posix.join("/", "__cafecode_bundled_runtime_unavailable__", binaryName);
}

export function resolveManagedProviderRuntimeLayout(input: {
  readonly provider: ProviderDriverKind;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): ManagedProviderRuntimeLayout | null {
  if (String(input.provider) !== "codex" && String(input.provider) !== "claudeAgent") {
    return null;
  }
  const metadata = providerRuntimeMetadata(input.provider);
  if (!metadata) {
    return null;
  }
  const env = input.env ?? process.env;
  const managedRoot = resolveManagedRuntimeRoot(env);
  if (!managedRoot) {
    return null;
  }

  let selectedRoot = managedRoot;
  let activeGeneration = false;
  try {
    const activationPath = path.join(managedRoot, "active-runtime.json");
    const entry = lstatSync(activationPath);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 1024) return null;
    const activation = JSON.parse(readFileSync(activationPath, "utf8")) as {
      version?: unknown;
      generation?: unknown;
    };
    if (
      activation.version !== 1 ||
      typeof activation.generation !== "string" ||
      !/^[a-f0-9]{32}$/u.test(activation.generation)
    )
      return null;
    selectedRoot = windowsPathFromSegments(managedRoot, "generations", activation.generation);
    activeGeneration = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  const nodeDir =
    readEnvValue(env, CAFE_CODE_BUNDLED_NODE_DIR_ENV) ??
    windowsPathFromSegments(selectedRoot, "node", ...(activeGeneration ? [] : ["current"]));
  const npmPath =
    readEnvValue(env, CAFE_CODE_BUNDLED_NPM_PATH_ENV) ??
    windowsPathFromSegments(nodeDir, "npm.cmd");
  const providerRoot = windowsPathFromSegments(selectedRoot, "providers", metadata.slug);
  const installRoot = activeGeneration
    ? providerRoot
    : windowsPathFromSegments(providerRoot, "current");
  const binaryDir = windowsPathFromSegments(installRoot, "node_modules", ".bin");
  // Sealed active generations stage Claude's native Windows executable directly
  // at `@anthropic-ai/claude-code/bin/claude.exe`. Launch it natively instead
  // of routing login, quota, health and SDK sessions through `claude.cmd`.
  const binaryPath =
    activeGeneration && input.provider === "claudeAgent"
      ? windowsPathFromSegments(
          installRoot,
          "node_modules",
          "@anthropic-ai",
          "claude-code",
          "bin",
          "claude.exe",
        )
      : windowsPathFromSegments(binaryDir, `${metadata.binaryName}.cmd`);

  return {
    providerRoot,
    installRoot,
    binaryDir,
    binaryPath,
    nodeDir,
    npmPath,
    npmCacheDir: windowsPathFromSegments(managedRoot, "npm-cache"),
    npmPrefixDir: installRoot,
  };
}

export function makeManagedProviderMaintenanceCapabilities(input: {
  readonly definition: PackageManagedProviderMaintenanceDefinition;
  readonly layout: ManagedProviderRuntimeLayout | null;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): ProviderMaintenanceCapabilities {
  if (!input.layout) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: input.definition.provider,
      packageName: input.definition.npmPackageName,
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider: input.definition.provider,
    packageName: input.definition.npmPackageName,
    updateExecutable: input.layout.npmPath,
    updateArgs: [
      "install",
      "--prefix",
      input.layout.npmPrefixDir,
      "--cache",
      input.layout.npmCacheDir,
      `${input.definition.npmPackageName}@latest`,
    ],
    updateLockKey: `managed-npm:${String(input.definition.provider)}`,
    executionExecutable: input.layout.npmPath,
    executionEnv: input.env,
  });
}

function prependPlatformPathEntries(
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (platform === "win32") {
    return prependWindowsPathEntries(env, entries);
  }
  const currentPath = env.PATH ?? "";
  const nextPath = [...entries.filter((entry) => entry.trim().length > 0), currentPath]
    .filter((entry) => entry.trim().length > 0)
    .join(":");
  return {
    ...env,
    PATH: nextPath,
  };
}

function unavailableManagedBinaryPath(
  provider: ProviderDriverKind,
  platform: NodeJS.Platform,
): string {
  const metadata = providerRuntimeMetadata(provider);
  const binaryName = metadata?.binaryName ?? "provider";
  if (platform === "win32") {
    return windowsPathFromSegments(
      "C:\\",
      "__CafeCodeManagedRuntimeUnavailable__",
      `${binaryName}.exe`,
    );
  }
  return path.posix.join("/", "__cafecode_managed_runtime_unavailable__", binaryName);
}

function makeManagedProviderLatestVersionBinding(input: {
  readonly provider: ProviderDriverKind;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}): ProviderLatestVersionBinding | undefined {
  if (String(input.provider) !== "gemini") {
    return undefined;
  }
  const manifestPlatform = resolveGeminiManifestPlatform({
    platform: input.platform,
    arch: input.arch,
  });
  if (!manifestPlatform) return undefined;
  return {
    cacheKey: `gemini:manifest:${manifestPlatform}`,
    fetchLatestVersion: () =>
      fetchGeminiLatestManifestVersion({ platform: input.platform, arch: input.arch }),
  };
}

export function resolveProviderRuntimeEnvironment(
  input: ResolveManagedProviderRuntimeOptions,
): ManagedProviderRuntimeResolution {
  const env = input.baseEnv ?? process.env;
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const packageName = input.packageMaintenance?.npmPackageName ?? null;

  if (input.runtimeSource === "system") {
    return {
      runtimeSource: "system",
      binaryPath: input.systemBinaryPath,
      env,
      maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
        provider: input.provider,
        packageName,
      }),
      layout: null,
      unavailableReason: null,
    };
  }

  if (input.runtimeSource === "managed") {
    const slug = managedSlugForDriver(input.provider);
    const latestVersionBinding = makeManagedProviderLatestVersionBinding({
      provider: input.provider,
      platform,
      arch,
    });
    const managedMaintenanceCapabilities =
      slug === null
        ? makeManualOnlyProviderMaintenanceCapabilities({
            provider: input.provider,
            packageName,
            latestVersionBinding,
          })
        : makeProviderMaintenanceCapabilities({
            provider: input.provider,
            packageName,
            updateExecutable: "cafe-managed",
            updateArgs: ["install", String(input.provider)],
            updateLockKey: `managed-provider:${String(input.provider)}`,
            managedInstallDriver: input.provider,
            latestVersionBinding,
          });
    if (!slug) {
      return {
        runtimeSource: "managed",
        binaryPath: unavailableManagedBinaryPath(input.provider, platform),
        env,
        maintenanceCapabilities: managedMaintenanceCapabilities,
        layout: null,
        unavailableReason: "This provider does not support Cafe-managed automatic installation.",
      };
    }

    const managedRoot =
      input.managedProvidersRoot ?? resolveManagedProvidersRoot({ env, platform });
    const active = readActiveManagedProviderRecordSync({
      managedProvidersRoot: managedRoot,
      driver: input.provider,
      platform,
      arch,
    });
    if (!active) {
      return {
        runtimeSource: "managed",
        binaryPath: unavailableManagedBinaryPath(input.provider, platform),
        env,
        maintenanceCapabilities: managedMaintenanceCapabilities,
        layout: null,
        unavailableReason:
          "Cafe-managed provider runtime is not installed yet. Install it from Onboarding or Settings.",
      };
    }

    const binaryDir = path.dirname(active.binaryPath);
    const extraPathDirs = [binaryDir];
    if (slug === "codex") {
      // Codex native archives place companion ripgrep under vendor/<triple>/codex-path.
      const codexPathDir = path.join(path.dirname(binaryDir), "codex-path");
      try {
        if (existsSync(codexPathDir)) {
          extraPathDirs.push(codexPathDir);
        }
      } catch {
        // Ignore optional helper directory probe failures.
      }
    }
    const managedEnv = prependPlatformPathEntries(env, extraPathDirs, platform);
    return {
      runtimeSource: "managed",
      binaryPath: active.binaryPath,
      env: managedEnv,
      maintenanceCapabilities: managedMaintenanceCapabilities,
      layout: null,
      unavailableReason: null,
    };
  }

  if (platform !== "win32") {
    return {
      runtimeSource: "bundled",
      binaryPath: unavailableBundledBinaryPath(input.provider, platform),
      env,
      maintenanceCapabilities: input.packageMaintenance
        ? makeManagedProviderMaintenanceCapabilities({
            definition: input.packageMaintenance,
            layout: null,
          })
        : makeManualOnlyProviderMaintenanceCapabilities({
            provider: input.provider,
            packageName,
          }),
      layout: null,
      unavailableReason:
        "Cafe Code bundled provider runtimes are currently supported only on Windows.",
    };
  }

  const layout = resolveManagedProviderRuntimeLayout({ provider: input.provider, env });
  if (!layout || !input.packageMaintenance) {
    return {
      runtimeSource: "bundled",
      binaryPath: unavailableBundledBinaryPath(input.provider, platform),
      env,
      maintenanceCapabilities: input.packageMaintenance
        ? makeManagedProviderMaintenanceCapabilities({
            definition: input.packageMaintenance,
            layout: null,
          })
        : makeManualOnlyProviderMaintenanceCapabilities({
            provider: input.provider,
            packageName,
          }),
      layout: null,
      unavailableReason:
        "Cafe Code could not resolve a managed provider runtime root. Set LOCALAPPDATA or CAFE_CODE_MANAGED_RUNTIME_ROOT.",
    };
  }

  const nextEnv = prependWindowsPathEntries(env, [layout.binaryDir, layout.nodeDir]);
  const managedEnv = setWindowsEnvCaseInsensitive(nextEnv, {
    npm_config_prefix: layout.npmPrefixDir,
    npm_config_cache: layout.npmCacheDir,
  });
  return {
    runtimeSource: "bundled",
    binaryPath: layout.binaryPath,
    env: managedEnv,
    maintenanceCapabilities:
      layout.installRoot === layout.providerRoot
        ? makeManualOnlyProviderMaintenanceCapabilities({
            provider: input.packageMaintenance.provider,
            packageName: input.packageMaintenance.npmPackageName,
          })
        : makeManagedProviderMaintenanceCapabilities({
            definition: input.packageMaintenance,
            layout,
            env: managedEnv,
          }),
    layout,
    unavailableReason: null,
  };
}
