import type { ProviderInstanceEnvironment } from "@cafecode/contracts";

export function readPlatformEnvValue(
  env: NodeJS.ProcessEnv | undefined,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!env) {
    return undefined;
  }
  if (platform !== "win32") {
    return env[name];
  }
  if (typeof env[name] === "string") {
    return env[name];
  }
  const targetUpper = name.toUpperCase();
  const key = Object.keys(env)
    .toSorted()
    .find((entry) => entry.toUpperCase() === targetUpper && typeof env[entry] === "string");
  return key === undefined ? undefined : env[key];
}

export function setPlatformEnvValue(
  target: NodeJS.ProcessEnv,
  key: string,
  value: string | undefined,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32") {
    const targetUpper = key.toUpperCase();
    for (const existingKey of Object.keys(target)) {
      if (existingKey === key || existingKey.toUpperCase() !== targetUpper) {
        continue;
      }
      // Remove every case-variant key when writing a defined value so Windows
      // child processes receive one canonical spelling. When recording an
      // undefined removal tombstone, clear defined case variants while keeping
      // inherited undefined tombstones intact for extendEnv callers.
      if (value !== undefined || target[existingKey] !== undefined) {
        delete target[existingKey];
      }
    }
  }
  target[key] = value;
}

export function deletePlatformEnvKey(
  target: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32") {
    const targetUpper = key.toUpperCase();
    for (const existingKey of Object.keys(target)) {
      if (existingKey.toUpperCase() === targetUpper) {
        delete target[existingKey];
      }
    }
    return;
  }
  delete target[key];
}

export function withPlatformEnvOverrides(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(overrides)) {
    setPlatformEnvValue(next, key, value, platform);
  }
  return next;
}

export function mergeProviderInstanceEnvironment(
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!environment || environment.length === 0) {
    return baseEnv;
  }

  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const variable of environment) {
    setPlatformEnvValue(next, variable.name, variable.value, platform);
  }
  return next;
}
