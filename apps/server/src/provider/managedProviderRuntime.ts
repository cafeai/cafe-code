// @effect-diagnostics nodeBuiltinImport:off
import type { ProviderCliRuntimeSource, ProviderDriverKind } from "@cafecode/contracts";
import path from "node:path";
import { lstatSync, readFileSync } from "node:fs";

import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type PackageManagedProviderMaintenanceDefinition,
  type ProviderMaintenanceCapabilities,
} from "./providerMaintenance.ts";

export const CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV = "CAFE_CODE_MANAGED_RUNTIME_ROOT";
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
  readonly packageMaintenance: PackageManagedProviderMaintenanceDefinition;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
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
} as const;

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

export function resolveProviderRuntimeEnvironment(
  input: ResolveManagedProviderRuntimeOptions,
): ManagedProviderRuntimeResolution {
  const env = input.baseEnv ?? process.env;
  if (input.runtimeSource === "system") {
    return {
      runtimeSource: "system",
      binaryPath: input.systemBinaryPath,
      env,
      maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
        provider: input.packageMaintenance.provider,
        packageName: input.packageMaintenance.npmPackageName,
      }),
      layout: null,
      unavailableReason: null,
    };
  }

  const platform = input.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      runtimeSource: "bundled",
      binaryPath: unavailableBundledBinaryPath(input.provider, platform),
      env,
      maintenanceCapabilities: makeManagedProviderMaintenanceCapabilities({
        definition: input.packageMaintenance,
        layout: null,
      }),
      layout: null,
      unavailableReason:
        "Cafe Code bundled provider runtimes are currently supported only on Windows.",
    };
  }

  const layout = resolveManagedProviderRuntimeLayout({ provider: input.provider, env });
  if (!layout) {
    return {
      runtimeSource: "bundled",
      binaryPath: unavailableBundledBinaryPath(input.provider, platform),
      env,
      maintenanceCapabilities: makeManagedProviderMaintenanceCapabilities({
        definition: input.packageMaintenance,
        layout: null,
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
