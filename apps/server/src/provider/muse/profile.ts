// Native Muse reports the host path of its data directory at initialization.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
// The private account boundary needs lstat, native link counts and owner modes.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, mkdir } from "node:fs/promises";

export const MUSE_SHARED_LOGIN_CONFLICT =
  "Only one Muse Code account can use the existing CLI login. Choose a private profile for each additional account.";

export const isMuseOverride = (name: string) => /^(?:META|MUSE|TBH)_/i.test(name);

// Muse 1.5.1 uses HOME and XDG, but still writes to macOS Keychain unless
// the host also selects file credentials. Match the official isolation
// harness at https://meta-models.github.io/muse-code-sdk/1.4/generated/examples/shared-harness/
export function musePrivateHomeEnvironment(home: string) {
  return {
    TBH_CREDENTIAL_BACKEND: "file",
    HOME: home,
    USERPROFILE: home,
    CFFIXED_USER_HOME: home,
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
    XDG_STATE_HOME: NodePath.join(home, ".local", "state"),
    APPDATA: NodePath.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: NodePath.join(home, "AppData", "Local"),
  };
}

export function museDataDirectory(home: string): string {
  return NodePath.join(musePrivateHomeEnvironment(home).XDG_DATA_HOME, "muse");
}

const privateSelectors = new Set([
  ...Object.keys(musePrivateHomeEnvironment(".")),
  // Do not let a Windows home lookup fall back to the terminal profile.
  "HOMEDRIVE",
  "HOMEPATH",
  "HOMESHARE",
]);
export const isMuseAccountOverride = (name: string) =>
  isMuseOverride(name) || privateSelectors.has(name.toUpperCase());

export function isAbsoluteMuseHome(
  home: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  // Windows isAbsolute also accepts a single leading slash. Its drive
  // depends on the child's cwd and could select a different native account.
  const root = path.parse(home).root;
  return path.isAbsolute(home) && root !== home && (platform !== "win32" || root.length > 1);
}

/**
 * Start from the already admitted account HOME. Check each ancestor before
 * creating its child, including on later launches under the same owner.
 * https://dev.meta.ai/docs/muse-code/cloud-providers documents both XDG roots.
 */
export async function prepareMusePrivateHome(home: string): Promise<void> {
  if (!isAbsoluteMuseHome(home)) throw new Error("Private Muse home must be absolute.");
  const environment = musePrivateHomeEnvironment(home);
  const config = NodePath.join(environment.XDG_CONFIG_HOME, "muse");
  const data = museDataDirectory(home);
  for (const directory of [
    home,
    environment.XDG_CONFIG_HOME,
    config,
    NodePath.dirname(environment.XDG_DATA_HOME),
    environment.XDG_DATA_HOME,
    data,
  ]) {
    if (directory !== home) {
      await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      });
    }
    const state = await lstat(directory);
    if (
      !state.isDirectory() ||
      state.isSymbolicLink() ||
      (process.platform !== "win32" &&
        (state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0))
    ) {
      throw new Error("Unsafe private Muse account directory.");
    }
  }
  const credentials = NodePath.join(config, "auth.json");
  const sessions = NodePath.join(data, "sessions");
  for (const file of [
    credentials,
    NodePath.join(config, ".auth.json.lock"),
    NodePath.join(config, "settings.json"),
    sessions,
  ]) {
    const state = await lstat(file).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!state) continue;
    if (
      state.isSymbolicLink() ||
      (file === sessions ? !state.isDirectory() : !state.isFile() || state.nlink !== 1)
    ) {
      throw new Error("Private Muse account state contains an unsafe alias.");
    }
    if (
      process.platform !== "win32" &&
      (state.uid !== process.getuid?.() || (file === credentials && (state.mode & 0o077) !== 0))
    ) {
      throw new Error(
        "Private Muse account state must be owned by the current user with private credentials.",
      );
    }
  }
}
