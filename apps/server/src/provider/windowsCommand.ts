// This synchronous command-construction boundary must choose the native argv
// policy before a caller admits its process. It performs only the bounded
// Windows executable search and bounded shim verification below, never
// provider/profile or credential IO.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
// Windows spelling is required even in foreign-host policy tests; the generic
// Effect Path service would describe the test host rather than the child.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { win32 as path } from "node:path";
import { ChildProcess } from "effect/unstable/process";

const MAX_WINDOWS_SEARCH_VALUE_LENGTH = 32_767;
const MAX_WINDOWS_SEARCH_CANDIDATES = 4096;
const MAX_WINDOWS_SHIM_BYTES = 4096;
const SUPPORTED_WINDOWS_EXTENSIONS = /^\.(?:com|exe|bat|cmd)$/iu;
const DIRECT_WINDOWS_EXTENSIONS = /\.(?:exe|com)$/iu;
const BATCH_WINDOWS_EXTENSIONS = /\.(?:cmd|bat)$/iu;
const SHELL_CHARACTERS = /([()\][%!^"`<>&|;, *?])/gu;
const WINDOWS_DRIVE_RELATIVE_PATTERN = /^[A-Za-z]:(?:[^\\/]|$)/u;
const WINDOWS_ROOT_RELATIVE_PATTERN = /^(?:\\(?:[^\\]|$)|\/(?:[^/]|$))/u;
const WINDOWS_ABSOLUTE_DIRECTORY_PATTERN = /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/u;

const CAFE_CLAUDE_SHIM_FORWARD_PATTERN =
  /^"%~dp0(\.\.\\@anthropic-ai\\claude-code\\bin\\claude\.exe|node_modules\\@anthropic-ai\\claude-code\\bin\\claude\.exe)"[ \t]+%\*$/iu;
const NPM_CLAUDE_SHIM_PREFIX_LINES = [
  "@echo off",
  "goto start",
  ":find_dp0",
  "set dp0=%~dp0",
  "exit /b",
  ":start",
  "setlocal",
  "call :find_dp0",
] as const;
const NPM_CLAUDE_SHIM_FORWARD_PATTERN =
  /^"%dp0%\\(\.\.\\@anthropic-ai\\claude-code\\bin\\claude\.exe|node_modules\\@anthropic-ai\\claude-code\\bin\\claude\.exe)"[ \t]+%\*$/iu;

export type WindowsCommandErrorReason = "invalid" | "not-found";

/**
 * Opaque Windows command-resolution error. Configured paths, arguments and
 * environment values stay out of the message while preserving a distinct
 * missing-command classification (`ENOENT`) for provider availability probes.
 */
export class WindowsCommandError extends Error {
  readonly reason: WindowsCommandErrorReason;

  constructor(reason: WindowsCommandErrorReason, message?: string) {
    super(
      message ??
        (reason === "not-found"
          ? "Windows command executable not found (ENOENT)."
          : "Unsupported Windows command or argument."),
    );
    this.name = "WindowsCommandError";
    this.reason = reason;
  }
}

export type WindowsFileProbe = (candidate: string) => boolean;
export type WindowsShimFileReader = (candidate: string) => string | null;
export type WindowsRealPathResolver = (candidate: string) => string | null;

export const defaultWindowsFileProbe: WindowsFileProbe = (candidate) => {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

export const defaultWindowsRealPath: WindowsRealPathResolver = (candidate) => {
  try {
    return realpathSync.native(candidate);
  } catch {
    return null;
  }
};

const defaultWindowsRegularFileProbe: WindowsFileProbe = (candidate) => {
  try {
    const metadata = lstatSync(candidate);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch {
    return false;
  }
};

export const defaultWindowsShimFileReader: WindowsShimFileReader = (candidate) => {
  try {
    const metadata = lstatSync(candidate);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_WINDOWS_SHIM_BYTES) {
      return null;
    }
    return readFileSync(candidate, "utf8");
  } catch {
    return null;
  }
};

const escapeShellCharacters = (value: string) => value.replace(SHELL_CHARACTERS, "^$1");

function quoteBatchArgument(value: string): string {
  // Account for native Windows argv quoting, then both cmd.exe's initial
  // parse and the batch shim's %* forwarding parse. Scan once instead of
  // backtracking over a long run of backslashes.
  let quoted = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    quoted += "\\".repeat(character === '"' ? backslashes * 2 + 1 : backslashes);
    quoted += character;
    backslashes = 0;
  }
  quoted += `${"\\".repeat(backslashes * 2)}"`;
  return escapeShellCharacters(escapeShellCharacters(quoted));
}

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  // Select the first defined case-insensitive key in lexicographic order; callers
  // should normalize Windows case variants before child_process serialization.
  const key = Object.keys(environment)
    .toSorted()
    .find((entry) => entry.toUpperCase() === name && environment[entry] !== undefined);
  return key === undefined ? undefined : environment[key];
}

function searchEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): string {
  const value = environmentValue(environment, name) ?? fallback;
  if (
    value.length > MAX_WINDOWS_SEARCH_VALUE_LENGTH ||
    value.includes("\u0000") ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    throw new WindowsCommandError("invalid");
  }
  return value;
}

function windowsPathDirectories(value: string): Array<string> {
  const directories: Array<string> = [];
  let start = 0;
  while (start < value.length) {
    if (value[start] === ";") {
      start += 1;
      continue;
    }
    if (value[start] === '"') {
      const end = value.indexOf('"', start + 1);
      if (end < 0 || (end + 1 < value.length && value[end + 1] !== ";")) {
        throw new WindowsCommandError("invalid");
      }
      const directory = value.slice(start + 1, end);
      // Skip empty quoted entries (`""`) and relative PATH entries so bare
      // command resolution never depends on a caller's working directory.
      // Normalize separators so valid forward-slash UNC entries (`//host/share/bin`)
      // resolve identically to `\\host\share\bin`.
      if (directory.length > 0 && WINDOWS_ABSOLUTE_DIRECTORY_PATTERN.test(directory)) {
        directories.push(path.normalize(directory));
      }
      start = end + 2;
      continue;
    }
    const separator = value.indexOf(";", start);
    const end = separator < 0 ? value.length : separator;
    const directory = value.slice(start, end);
    if (directory.includes('"')) throw new WindowsCommandError("invalid");
    if (directory.length > 0 && WINDOWS_ABSOLUTE_DIRECTORY_PATTERN.test(directory)) {
      directories.push(path.normalize(directory));
    }
    start = end + 1;
  }
  return directories;
}

function searchDirectoriesForCommand(
  command: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Array<string> {
  // Bare command names search only absolute directories in the instance's
  // admitted PATH so health, login, quota, chat, text-generation and
  // maintenance callers agree on the same executable regardless of project
  // working directory, and neither cwd nor relative PATH entries can shadow it.
  return /[\\/]/u.test(command)
    ? [cwd]
    : windowsPathDirectories(searchEnvironmentValue(environment, "PATH", ""));
}

function resolveExtensionlessWindowsCommand(
  command: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  probeFile: WindowsFileProbe,
): string | undefined {
  const extensions = searchEnvironmentValue(environment, "PATHEXT", ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  if (extensions.some((extension) => !/^\.[A-Za-z0-9]+$/u.test(extension))) {
    throw new WindowsCommandError("invalid");
  }
  const directories = searchDirectoriesForCommand(command, cwd, environment);
  // Only select Windows-executable extensions in PATHEXT order. npm installs an
  // extensionless POSIX shell script and `.ps1` shim alongside `.cmd`; stopping
  // at either non-executable sibling would reject valid npm installations.
  const supportedExtensions = extensions.filter((extension) =>
    SUPPORTED_WINDOWS_EXTENSIONS.test(extension),
  );
  if (directories.length * supportedExtensions.length > MAX_WINDOWS_SEARCH_CANDIDATES) {
    throw new WindowsCommandError("invalid");
  }
  for (const directory of directories) {
    const base = path.resolve(cwd, directory, command);
    for (const extension of supportedExtensions) {
      const candidate = `${base}${extension}`;
      if (probeFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveExplicitBareFile(
  command: string,
  environment: NodeJS.ProcessEnv,
  probeFile: WindowsFileProbe,
): string | undefined {
  const directories = windowsPathDirectories(searchEnvironmentValue(environment, "PATH", ""));
  if (directories.length > MAX_WINDOWS_SEARCH_CANDIDATES) {
    throw new WindowsCommandError("invalid");
  }
  for (const directory of directories) {
    const candidate = path.join(directory, command);
    if (probeFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Verify that `claude.cmd` strictly matches one of the complete, ordered
 * single-target forwarding templates generated by Cafe's managed runtime
 * bundler (`scripts/lib/managed-provider-bundle.ts`) or Node/npm `cmd-shim`.
 * Reordered control flow, early exits, missing initialization, or extra
 * instructions return `null` so custom wrappers always retain batch execution.
 */
function parseVerifiedClaudeShimTarget(shimContent: string): string | null {
  if (shimContent.length > MAX_WINDOWS_SHIM_BYTES || shimContent.includes("\u0000")) {
    return null;
  }
  // Preserve exact line text (never trim trailing spaces/tabs from `SET dp0=%~dp0`,
  // which Windows batch assigns verbatim into `%dp0%`). Only drop empty lines
  // produced by trailing CRLF/LF line endings.
  const lines = shimContent
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line.length > 0);

  if (lines.length === 2 && lines[0]!.toLowerCase() === "@echo off") {
    const match = CAFE_CLAUDE_SHIM_FORWARD_PATTERN.exec(lines[1]!);
    return match?.[1] ?? null;
  }

  const prefixLength = NPM_CLAUDE_SHIM_PREFIX_LINES.length;
  if (
    (lines.length === prefixLength + 1 ||
      (lines.length === prefixLength + 2 &&
        lines[prefixLength + 1]!.toLowerCase() === "endlocal")) &&
    NPM_CLAUDE_SHIM_PREFIX_LINES.every(
      (expected, index) => lines[index]!.toLowerCase() === expected,
    )
  ) {
    const match = NPM_CLAUDE_SHIM_FORWARD_PATTERN.exec(lines[prefixLength]!);
    return match?.[1] ?? null;
  }

  return null;
}

function resolveDirectClaudeExecutableInvocation(
  batchPath: string,
  args: ReadonlyArray<string>,
  cwd: string,
  readShimFile: WindowsShimFileReader,
  probeTargetFile: WindowsFileProbe,
): ResolvedWindowsSpawnInvocation | undefined {
  const fullBatchPath = path.resolve(cwd, batchPath);
  if (path.basename(fullBatchPath).toLowerCase() !== "claude.cmd") {
    return undefined;
  }
  const shimContent = readShimFile(fullBatchPath);
  if (shimContent === null) {
    return undefined;
  }
  const relativeTarget = parseVerifiedClaudeShimTarget(shimContent);
  if (relativeTarget === null) {
    return undefined;
  }
  const dir = path.dirname(fullBatchPath);
  const targetExe = path.resolve(dir, relativeTarget);
  if (probeTargetFile(targetExe)) {
    return {
      command: targetExe,
      args: [...args],
      shell: false,
    };
  }
  return undefined;
}

export interface ResolveWindowsExecutableOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly probeFile?: WindowsFileProbe | undefined;
}

export interface ResolveWindowsSpawnOptions extends ResolveWindowsExecutableOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly readShimFile?: WindowsShimFileReader | undefined;
}

export interface ResolvedWindowsSpawnInvocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
}

/**
 * Single authoritative Windows executable-selection boundary shared by
 * provider availability probes, interactive launches, text generation, and
 * provider maintenance classification/binding.
 *
 * Returns the unescaped filesystem path of the selected `.exe`/`.com`/`.cmd`/`.bat`
 * executable, or throws `WindowsCommandError("invalid" | "not-found")`.
 */
function mergeWindowsEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  if (!overrides) return baseEnv;
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  // Apply undefined removal tombstones first, then defined overrides, so a
  // sibling tombstone (e.g. `Path: undefined`) never deletes a defined value
  // (`PATH: "..."`) from the same overlay object.
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) continue;
    const targetUpper = key.toUpperCase();
    for (const existingKey of Object.keys(next)) {
      if (existingKey.toUpperCase() === targetUpper) {
        delete next[existingKey];
      }
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    const targetUpper = key.toUpperCase();
    for (const existingKey of Object.keys(next)) {
      if (existingKey !== key && existingKey.toUpperCase() === targetUpper) {
        delete next[existingKey];
      }
    }
    next[key] = value;
  }
  return next;
}

export function resolveWindowsExecutablePath(
  command: string,
  options: ResolveWindowsExecutableOptions = {},
): string {
  if (
    command.length === 0 ||
    command.length > MAX_WINDOWS_SEARCH_VALUE_LENGTH ||
    command.includes("\u0000") ||
    command.includes("\r") ||
    command.includes("\n") ||
    WINDOWS_DRIVE_RELATIVE_PATTERN.test(command) ||
    WINDOWS_ROOT_RELATIVE_PATTERN.test(command)
  ) {
    throw new WindowsCommandError("invalid");
  }

  const extension = path.extname(command);
  if (extension && !SUPPORTED_WINDOWS_EXTENSIONS.test(extension)) {
    throw new WindowsCommandError("invalid");
  }

  const hasSeparator = /[\\/]/u.test(command);
  const environment = options.extendEnv
    ? mergeWindowsEnvironment(process.env, options.env)
    : (options.env ?? process.env);
  const cwd = options.cwd ?? process.cwd();
  const probeFile = options.probeFile ?? defaultWindowsFileProbe;

  if (DIRECT_WINDOWS_EXTENSIONS.test(command)) {
    if (hasSeparator) {
      return command;
    }
    const resolvedBareNative = resolveExplicitBareFile(command, environment, probeFile);
    if (resolvedBareNative === undefined) {
      throw new WindowsCommandError("not-found");
    }
    return resolvedBareNative;
  }

  if (BATCH_WINDOWS_EXTENSIONS.test(command)) {
    const resolvedBatch = hasSeparator
      ? probeFile(path.resolve(cwd, command))
        ? command
        : undefined
      : resolveExplicitBareFile(command, environment, probeFile);
    if (resolvedBatch === undefined) {
      throw new WindowsCommandError("not-found");
    }
    return resolvedBatch;
  }

  const resolvedExtensionless = resolveExtensionlessWindowsCommand(
    command,
    cwd,
    environment,
    probeFile,
  );
  if (resolvedExtensionless === undefined) {
    throw new WindowsCommandError("not-found");
  }
  return resolvedExtensionless;
}

/**
 * Resolve and prepare a subprocess command across POSIX and Windows.
 *
 * - POSIX always launches directly (`shell: false`) with literal argv.
 * - Windows executable selection delegates to `resolveWindowsExecutablePath`
 *   so bare `.exe`/`.com`/`.cmd`/`.bat` and extensionless names always resolve
 *   from absolute admitted `PATH` directories (never `cwd` or relative PATH).
 * - Windows native executables (`.exe`, `.com`) launch directly (`shell: false`)
 *   so spaces, `&`, multiline args, and JSON quotes bypass `cmd.exe`.
 * - Verified complete-template Cafe/npm `claude.cmd` shims unwrap to their
 *   exact target `claude.exe` (`shell: false`).
 * - Other Windows batch files (including `npm.cmd` and custom wrappers) require
 *   an existing batch file and escape both the executable path and every
 *   argument for `cmd.exe` + batch `%*` forwarding (`shell: true`).
 */
export function resolveWindowsSpawnInvocation(
  command: string,
  args: ReadonlyArray<string>,
  options: ResolveWindowsSpawnOptions = {},
): ResolvedWindowsSpawnInvocation {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args: [...args], shell: false };
  }

  if (args.some((value) => value.includes("\u0000"))) {
    throw new WindowsCommandError("invalid");
  }

  const cwd = options.cwd ?? process.cwd();
  const probeTargetFile = options.probeFile ?? defaultWindowsRegularFileProbe;
  const readShimFile = options.readShimFile ?? defaultWindowsShimFileReader;
  const resolved = resolveWindowsExecutablePath(command, options);

  if (DIRECT_WINDOWS_EXTENSIONS.test(resolved)) {
    return { command: resolved, args: [...args], shell: false };
  }

  if (BATCH_WINDOWS_EXTENSIONS.test(resolved)) {
    const directClaude = resolveDirectClaudeExecutableInvocation(
      resolved,
      args,
      cwd,
      readShimFile,
      probeTargetFile,
    );
    if (directClaude) {
      return directClaude;
    }
    if (args.some((value) => value.includes("\r") || value.includes("\n"))) {
      throw new WindowsCommandError("invalid");
    }
    return {
      command: escapeShellCharacters(resolved),
      args: args.map(quoteBatchArgument),
      shell: true,
    };
  }

  throw new WindowsCommandError("invalid");
}

export function makeWindowsSafeCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions = {},
  platform: NodeJS.Platform = process.platform,
  probeFile?: WindowsFileProbe,
  readShimFile?: WindowsShimFileReader,
): ChildProcess.StandardCommand {
  const resolved = resolveWindowsSpawnInvocation(command, args, {
    cwd: options.cwd,
    env: options.env,
    extendEnv: options.extendEnv,
    platform,
    probeFile,
    readShimFile,
  });
  return ChildProcess.make(resolved.command, [...resolved.args], {
    ...options,
    shell: resolved.shell,
  });
}
