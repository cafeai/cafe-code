// This synchronous command-construction boundary must choose the native argv
// policy before a caller admits its process. It performs only the bounded
// Windows executable search below, never provider/profile or credential IO.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { statSync } from "node:fs";
// Windows spelling is required even in foreign-host policy tests; the generic
// Effect Path service would describe the test host rather than the child.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { win32 as path } from "node:path";
import { ChildProcess } from "effect/unstable/process";

/**
 * Select the existing Codex command-shell policy without resolving a different
 * executable or changing the caller's arguments. Injecting the platform keeps
 * policy qualification independent of the OS running a test.
 *
 * Node's native Windows launch path quotes structured argv, including empty
 * arguments and embedded quotes. Sending an .exe/.com through cmd.exe instead
 * can split a path under Program Files or interpret argument metacharacters.
 * Batch commands require makeCodexCommand's additional forwarding escaping.
 * This predicate classifies a spelling; extensionless Windows names are resolved
 * by the command builder before selecting native or batch argument handling.
 * POSIX commands always retain their direct, shell-free launch path.
 *
 * Node 24.13.1 documents the Windows batch-file distinction here:
 * https://nodejs.org/download/release/v24.13.1/docs/api/child_process.html#spawning-bat-and-cmd-files-on-windows
 */
export function codexCommandUsesShell(command: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && !/\.(?:exe|com)$/i.test(command);
}

const shellCharacters = /([()\][%!^"`<>&|;, *?])/gu;
const escapeShellCharacters = (value: string) => value.replace(shellCharacters, "^$1");

// The limits bound both parser input and native filesystem work before any
// lookup. Refusing the whole search preserves order; truncating it could select
// a different executable from a later PATH/PATHEXT entry. Explicit supported
// executable paths do not need a PATH search and keep their original behavior.
const MAX_WINDOWS_SEARCH_VALUE_LENGTH = 32_767;
const MAX_WINDOWS_SEARCH_CANDIDATES = 4096;
const WINDOWS_DRIVE_RELATIVE_PATTERN = /^[A-Za-z]:(?:[^\\/]|$)/u;
const WINDOWS_ROOT_RELATIVE_PATTERN = /^(?:\\(?:[^\\]|$)|\/(?:[^/]|$))/u;
const WINDOWS_ABSOLUTE_DIRECTORY_PATTERN = /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/u;
const unsupportedWindowsCommand = (): never => {
  throw new TypeError("Unsupported or unavailable Windows Codex command.");
};

function quoteBatchArgument(value: string): string {
  // Account for native Windows argv quoting, then both cmd.exe's initial
  // parse and the batch shim's %* forwarding parse. Escaping only once keeps
  // TOML quotes but still lets the forwarded command interpret & and %.
  // Scan once instead of backtracking over a long run of backslashes.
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
    .find((key) => key.toUpperCase() === name && environment[key] !== undefined);
  return key === undefined ? undefined : environment[key];
}

function searchEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): string {
  const value = environmentValue(environment, name) ?? fallback;
  if (value.length > MAX_WINDOWS_SEARCH_VALUE_LENGTH || /[\u0000\r\n]/u.test(value)) {
    return unsupportedWindowsCommand();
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
      // A semicolon inside one quoted directory is a filename character. Do
      // not split it before finding the matching quote, and never reinterpret
      // an unmatched quote or trailing command text through a fallback shell.
      const end = value.indexOf('"', start + 1);
      if (end < 0 || (end + 1 < value.length && value[end + 1] !== ";")) {
        return unsupportedWindowsCommand();
      }
      const directory = value.slice(start + 1, end);
      if (directory.length > 0 && WINDOWS_ABSOLUTE_DIRECTORY_PATTERN.test(directory)) {
        directories.push(path.normalize(directory));
      }
      start = end + 2;
      continue;
    }
    const separator = value.indexOf(";", start);
    const end = separator < 0 ? value.length : separator;
    const directory = value.slice(start, end);
    if (directory.includes('"')) return unsupportedWindowsCommand();
    if (directory.length > 0 && WINDOWS_ABSOLUTE_DIRECTORY_PATTERN.test(directory)) {
      directories.push(path.normalize(directory));
    }
    start = end + 1;
  }
  return directories;
}

function resolveExplicitBareWindowsCommand(
  command: string,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  const directories = windowsPathDirectories(searchEnvironmentValue(environment, "PATH", ""));
  if (directories.length > MAX_WINDOWS_SEARCH_CANDIDATES) {
    return unsupportedWindowsCommand();
  }
  for (const directory of directories) {
    const candidate = path.join(directory, command);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue searching remaining PATH entries.
    }
  }
  return undefined;
}

function resolveWindowsCommand(
  command: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  const extensions = searchEnvironmentValue(environment, "PATHEXT", ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  if (extensions.some((extension) => !/^\.[A-Za-z0-9]+$/u.test(extension))) {
    return unsupportedWindowsCommand();
  }
  // Bare extensionless names search only absolute PATH directories so health,
  // app-server, text generation, and maintenance agree on the same executable
  // regardless of project cwd and cannot be shadowed by cwd or relative PATH.
  const directories = /[\\/]/u.test(command)
    ? [cwd]
    : windowsPathDirectories(searchEnvironmentValue(environment, "PATH", ""));
  // Only select Windows-executable extensions in PATHEXT order. npm installs an
  // extensionless POSIX shell script and `.ps1` shim alongside `.cmd`; stopping
  // at either non-executable sibling would reject valid npm installations.
  const supportedExtensions = extensions.filter((extension) =>
    /^\.(?:com|exe|bat|cmd)$/iu.test(extension),
  );
  if (directories.length * supportedExtensions.length > MAX_WINDOWS_SEARCH_CANDIDATES) {
    return unsupportedWindowsCommand();
  }
  for (const directory of directories) {
    const base = path.resolve(cwd, directory, command);
    for (const extension of supportedExtensions) {
      const candidate = `${base}${extension}`;
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Match executable search by continuing past unavailable candidates.
      }
    }
  }
  return undefined;
}

export function mergePlatformEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!overrides) return baseEnv;
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  const isWindows = platform === "win32";
  // Apply undefined removal tombstones before defined overrides so a sibling
  // case-variant tombstone cannot wipe a defined value in the same overlay.
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) continue;
    if (isWindows) {
      const targetUpper = key.toUpperCase();
      for (const existingKey of Object.keys(next)) {
        if (existingKey.toUpperCase() === targetUpper) {
          delete next[existingKey];
        }
      }
    } else {
      delete next[key];
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (isWindows) {
      const targetUpper = key.toUpperCase();
      for (const existingKey of Object.keys(next)) {
        if (existingKey !== key && existingKey.toUpperCase() === targetUpper) {
          delete next[existingKey];
        }
      }
    }
    next[key] = value;
  }
  return next;
}

/** Build all Cafe-owned Codex subprocesses through the same Windows argv boundary. */
export function makeCodexCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions = {},
  platform: NodeJS.Platform = process.platform,
): ChildProcess.StandardCommand {
  if (platform !== "win32") {
    return ChildProcess.make(command, [...args], { ...options, shell: false });
  }
  if (command.includes("\u0000") || command.includes("\r") || command.includes("\n")) {
    throw new TypeError("Invalid Windows Codex command argument.");
  }
  if (
    command.length === 0 ||
    command.length > MAX_WINDOWS_SEARCH_VALUE_LENGTH ||
    WINDOWS_DRIVE_RELATIVE_PATTERN.test(command) ||
    WINDOWS_ROOT_RELATIVE_PATTERN.test(command)
  ) {
    return unsupportedWindowsCommand();
  }
  const environment = options.extendEnv
    ? mergePlatformEnvironment(process.env, options.env, platform)
    : (options.env ?? process.env);

  if (!codexCommandUsesShell(command, platform)) {
    if (args.some((value) => value.includes("\u0000"))) {
      throw new TypeError("Invalid Windows Codex command argument.");
    }
    if (!/[\\/]/u.test(command)) {
      // Bare `.exe`/`.com` must resolve from absolute PATH directories before
      // spawn: libuv runs NeedCurrentDirectoryForExePathW in the parent process,
      // so forwarding an unresolved bare name can still launch a cwd-local file.
      const resolvedBareNative = resolveExplicitBareWindowsCommand(command, environment);
      if (resolvedBareNative === undefined) {
        return unsupportedWindowsCommand();
      }
      return ChildProcess.make(resolvedBareNative, [...args], { ...options, shell: false });
    }
    return ChildProcess.make(command, [...args], { ...options, shell: false });
  }
  if (
    args.some((value) => value.includes("\u0000") || value.includes("\r") || value.includes("\n"))
  ) {
    throw new TypeError("Invalid Windows Codex command argument.");
  }
  // Unsupported explicit extensions cannot become a different executable by
  // appending PATHEXT, nor a shell program merely because resolution failed.
  const extension = path.extname(command);
  if (extension && !/^\.(?:cmd|bat)$/iu.test(extension)) {
    return unsupportedWindowsCommand();
  }
  // Bare `.cmd`/`.bat` must also resolve from absolute PATH directories before
  // cmd.exe admission; forwarding an unresolved bare name lets cmd.exe shadow
  // it from the caller's working directory. Explicit separator-qualified batch
  // paths remain authoritative; extensionless names resolve via PATH + PATHEXT.
  const isExplicitBatch = /\.(?:cmd|bat)$/iu.test(command);
  const resolved = isExplicitBatch
    ? /[\\/]/u.test(command)
      ? command
      : resolveExplicitBareWindowsCommand(command, environment)
    : resolveWindowsCommand(command, options.cwd ?? process.cwd(), environment);
  if (resolved !== undefined && !codexCommandUsesShell(resolved, platform)) {
    return ChildProcess.make(resolved, [...args], { ...options, shell: false });
  }
  if (resolved !== undefined && /\.(?:cmd|bat)$/iu.test(resolved)) {
    return ChildProcess.make(escapeShellCharacters(resolved), args.map(quoteBatchArgument), {
      ...options,
      shell: true,
    });
  }
  // Even a missing provider must never hand raw argv to cmd.exe: shell
  // operators can execute a second command after the first command fails.
  // Keep this error opaque; configured paths, argv and environment are private.
  return unsupportedWindowsCommand();
}
