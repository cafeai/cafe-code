// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";

import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/unstable/cli";

export type CafeKillallProcessRole = "desktop-client" | "launcher" | "provider-runtime" | "server";

export interface CafeKillallProcessSnapshot {
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
}

export interface CafeKillallProcessTarget extends CafeKillallProcessSnapshot {
  readonly role: CafeKillallProcessRole;
}

export interface CafeKillallTerminationResult extends CafeKillallProcessTarget {
  readonly signalSent: boolean;
  readonly escalated: boolean;
  readonly stillAlive: boolean;
  readonly error: string | null;
}

class CafeKillallError extends Data.TaggedError("CafeKillallError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

class CafeKillallShutdownIncompleteError extends Data.TaggedError(
  "CafeKillallShutdownIncompleteError",
)<{}> {
  constructor() {
    super();
    this.name = "Error";
  }
  override get message() {
    return "Cafe Code did not finish shutting down; restart was not launched.";
  }
}

const PROCESS_LIST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_TERMINATE_GRACE_MS = 1_500;
const DEFAULT_KILL_GRACE_MS = 1_500;

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function execFileText(command: string, args: ReadonlyArray<string>) {
  return Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        execFile(
          command,
          [...args],
          {
            encoding: "utf8",
            maxBuffer: PROCESS_LIST_MAX_BUFFER_BYTES,
            shell: false,
          },
          (error, stdout, stderr) => {
            if (error) {
              reject(new Error(stderr.trim() || error.message));
              return;
            }
            resolve(stdout);
          },
        );
      }),
    catch: (cause) =>
      new CafeKillallError({
        message: `Failed to query running processes with ${command}.`,
        cause,
      }),
  });
}

export function parsePosixProcessList(output: string): ReadonlyArray<CafeKillallProcessSnapshot> {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      const match = /^(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
      if (match === null) {
        return [];
      }
      return [
        {
          pid: Number.parseInt(match[1] as string, 10),
          ppid: Number.parseInt(match[2] as string, 10),
          command: match[3] as string,
        },
      ];
    });
}

interface WindowsProcessRow {
  readonly ProcessId?: unknown;
  readonly ParentProcessId?: unknown;
  readonly Name?: unknown;
  readonly CommandLine?: unknown;
}

function normalizeWindowsProcessRows(value: unknown): ReadonlyArray<WindowsProcessRow> {
  if (Array.isArray(value)) {
    return value.filter((row): row is WindowsProcessRow => row !== null && typeof row === "object");
  }
  if (value !== null && typeof value === "object") {
    return [value as WindowsProcessRow];
  }
  return [];
}

export function parseWindowsProcessList(output: string): ReadonlyArray<CafeKillallProcessSnapshot> {
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    return [];
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    return [];
  }

  return normalizeWindowsProcessRows(decoded).flatMap((row) => {
    const pid = typeof row.ProcessId === "number" ? row.ProcessId : Number(row.ProcessId);
    const ppid =
      typeof row.ParentProcessId === "number" ? row.ParentProcessId : Number(row.ParentProcessId);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) {
      return [];
    }

    const commandLine =
      typeof row.CommandLine === "string" && row.CommandLine.trim().length > 0
        ? row.CommandLine
        : typeof row.Name === "string"
          ? row.Name
          : "";
    if (commandLine.length === 0) {
      return [];
    }

    return [
      {
        pid,
        ppid,
        command: commandLine,
      },
    ];
  });
}

const listPosixProcesses = execFileText("ps", ["-axo", "pid=,ppid=,command="]).pipe(
  Effect.map(parsePosixProcessList),
);

const windowsProcessQuery = [
  "$ErrorActionPreference = 'Stop';",
  "Get-CimInstance Win32_Process |",
  "Select-Object ProcessId,ParentProcessId,Name,CommandLine |",
  "ConvertTo-Json -Compress -Depth 3",
].join(" ");

const listWindowsProcesses = execFileText("powershell.exe", [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  windowsProcessQuery,
]).pipe(Effect.map(parseWindowsProcessList));

export const listCafeKillallProcesses = (platform: NodeJS.Platform = process.platform) =>
  platform === "win32" ? listWindowsProcesses : listPosixProcesses;

function normalizeCommand(command: string): string {
  return command.replace(/\\/gu, "/");
}

function hasCafeCodeHint(value: string): boolean {
  const lower = normalizeCommand(value).toLowerCase();
  return (
    lower.includes("cafe-code") ||
    lower.includes("cafecode") ||
    lower.includes("cafe code") ||
    lower.includes("@cafeai/cafe-code")
  );
}

const CAFE_CODE_APP_NAME_PATTERN =
  "cafe code(?: (?:alpha|nightly|dev|debug)| \\((?:alpha|nightly|dev|debug)\\))?";

const CAFE_CODE_MAC_APP_EXECUTABLE_RE = new RegExp(
  `(?:^|/)${CAFE_CODE_APP_NAME_PATTERN}\\.app/contents/(?:macos|frameworks)/`,
  "iu",
);
const CAFE_CODE_WINDOWS_APP_BASENAME_RE = new RegExp(`^${CAFE_CODE_APP_NAME_PATTERN}$`, "iu");
const CAFE_CODE_APPIMAGE_BASENAME_RE = /^cafe[- ]code(?:-[^\s/]+)?\.appimage$/iu;
const CAFE_CODE_LINUX_DESKTOP_EXECUTABLE_RE =
  /(?:^|\/)(?:opt\/cafe code[^/]*|\.mount_cafe[^/]*)\/cafe-code$/iu;
const CAFE_CODE_COPIED_ELECTRON_RUNTIME_RE =
  /(?:^|\/)apps\/desktop\/\.electron-runtime\/(?:reduced-v1|debug-runtime-v2)\//iu;
const ELECTRON_HELPER_TYPE_FLAG_RE =
  /(?:^|\s)--type=(?:renderer|gpu-process|utility|zygote|broker|crashpad-handler)(?=\s|$)/iu;

const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-c",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--diagnostic-dir",
  "--redirect-warnings",
  "--heapsnapshot-signal",
  "--title",
  "--user-data-dir",
  "--password-store",
]);

const NODE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

interface ParsedCommandLine {
  readonly executable: string;
  readonly rest: string;
}

interface ParsedRuntimeInvocation {
  readonly script: string | null;
  readonly afterScript: string;
  readonly hasCafeDevRootFlag: boolean;
}

function pathBasename(filePath: string): string {
  return (
    normalizeCommand(filePath)
      .split("/")
      .findLast((part) => part.length > 0)
      ?.toLowerCase() ?? ""
  );
}

// `ps` emits one unquoted string even when Cafe's own app bundle or install path
// contains spaces and parentheses ("Cafe Code (Debug).app"). Resolve the leading
// executable without letting later arguments bleed into it.
function splitCommandExecutable(command: string): ParsedCommandLine {
  const trimmed = normalizeCommand(command).trim();
  if (trimmed.length === 0) {
    return { executable: "", rest: "" };
  }

  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1);
    return end > 0
      ? { executable: trimmed.slice(1, end), rest: trimmed.slice(end + 1).trimStart() }
      : { executable: trimmed.slice(1), rest: "" };
  }

  if (trimmed.startsWith("/")) {
    const macOsMarker = /\/contents\/macos\//iu.exec(trimmed);
    if (macOsMarker !== null) {
      const prefixBeforeMarker = trimmed.slice(0, macOsMarker.index);
      if (
        prefixBeforeMarker.toLowerCase().endsWith(".app") &&
        !/\s(?:-|\/)/u.test(prefixBeforeMarker)
      ) {
        const bundleStart = prefixBeforeMarker.lastIndexOf("/") + 1;
        const bundleName = prefixBeforeMarker.slice(bundleStart, -".app".length);
        const afterMarkerStart = macOsMarker.index + macOsMarker[0].length;
        const afterMarker = trimmed.slice(afterMarkerStart);
        let binaryLength: number;
        if (
          bundleName.length > 0 &&
          afterMarker.toLowerCase().startsWith(bundleName.toLowerCase()) &&
          (afterMarker.length === bundleName.length ||
            /\s/u.test(afterMarker[bundleName.length] ?? ""))
        ) {
          binaryLength = bundleName.length;
        } else {
          const nextSpace = afterMarker.search(/\s/u);
          binaryLength = nextSpace < 0 ? afterMarker.length : nextSpace;
        }
        const execEnd = afterMarkerStart + binaryLength;
        return {
          executable: trimmed.slice(0, execEnd),
          rest: trimmed.slice(execEnd).trimStart(),
        };
      }
    }

    const posixKnown = /(?:\/(?:cafe-code(?:-server)?|electron|node)|\.appimage)(?=$|\s)/iu.exec(
      trimmed,
    );
    if (posixKnown !== null) {
      const execEnd = posixKnown.index + posixKnown[0].length;
      const candidate = trimmed.slice(0, execEnd);
      if (!/\s(?:-|\/)/u.test(candidate)) {
        return {
          executable: candidate,
          rest: trimmed.slice(execEnd).trimStart(),
        };
      }
    }
  } else if (/^(?:[a-z]:\/|\/\/)/iu.test(trimmed)) {
    const winExt = /\.(?:exe|cmd|ps1)(?=$|\s)/iu.exec(trimmed);
    if (winExt !== null) {
      const execEnd = winExt.index + winExt[0].length;
      const candidate = trimmed.slice(0, execEnd);
      if (!/\s(?:-|[a-z]:\/|\/\/)/iu.test(candidate)) {
        return {
          executable: candidate,
          rest: trimmed.slice(execEnd).trimStart(),
        };
      }
    }
  }

  const firstSpace = trimmed.search(/\s/u);
  if (firstSpace < 0) {
    return { executable: trimmed, rest: "" };
  }
  return {
    executable: trimmed.slice(0, firstSpace),
    rest: trimmed.slice(firstSpace).trimStart(),
  };
}

function consumeSimpleToken(input: string): readonly [string, string] {
  const trimmed = input.trimStart();
  if (trimmed.length === 0) {
    return ["", ""];
  }
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1);
    return end > 0
      ? [trimmed.slice(1, end), trimmed.slice(end + 1).trimStart()]
      : [trimmed.slice(1), ""];
  }
  const nextSpace = trimmed.search(/\s/u);
  if (nextSpace < 0) {
    return [trimmed, ""];
  }
  return [trimmed.slice(0, nextSpace), trimmed.slice(nextSpace).trimStart()];
}

function extractRuntimeInvocation(rest: string): ParsedRuntimeInvocation {
  let remaining = rest.trimStart();
  let hasCafeDevRootFlag = false;

  while (remaining.startsWith("-")) {
    if (remaining === "--") {
      return { script: null, afterScript: "", hasCafeDevRootFlag };
    }
    if (remaining.startsWith("-- ")) {
      remaining = remaining.slice(3).trimStart();
      break;
    }

    if (remaining.toLowerCase().startsWith("--cafecode-dev-root=")) {
      hasCafeDevRootFlag = true;
      const nextArg =
        /\s(?=-|dist-electron\/main\.cjs(?=$|\s)|"[^"]*dist-electron\/main\.cjs")/iu.exec(
          remaining,
        );
      if (nextArg !== null) {
        remaining = remaining.slice(nextArg.index).trimStart();
        continue;
      }
    }

    const [flag, afterFlag] = consumeSimpleToken(remaining);
    const flagLower = flag.toLowerCase();
    if (
      NODE_EVAL_FLAGS.has(flagLower) ||
      flagLower.startsWith("--eval=") ||
      flagLower.startsWith("--print=")
    ) {
      return { script: null, afterScript: "", hasCafeDevRootFlag };
    }
    remaining = afterFlag;
    if (NODE_VALUE_FLAGS.has(flagLower)) {
      const [, afterValue] = consumeSimpleToken(remaining);
      remaining = afterValue;
    }
  }

  if (remaining.length === 0) {
    return { script: null, afterScript: "", hasCafeDevRootFlag };
  }

  const quote = remaining[0];
  if (quote === '"' || quote === "'") {
    const [script, afterScript] = consumeSimpleToken(remaining);
    return { script, afterScript, hasCafeDevRootFlag };
  }

  if (remaining.startsWith("/") || /^(?:[a-z]:\/|\/\/)/iu.test(remaining)) {
    const scriptMatch =
      /(?:\.(?:mjs|cjs|js|ts|mts|cts|cmd|ps1|exe)|\/cafe-code(?:-server)?)(?=$|\s)/iu.exec(
        remaining,
      );
    if (scriptMatch !== null) {
      const end = scriptMatch.index + scriptMatch[0].length;
      const candidate = remaining.slice(0, end);
      if (!/\s(?:-|\/|[a-z]:\/|\/\/)/iu.test(candidate)) {
        return {
          script: candidate,
          afterScript: remaining.slice(end).trimStart(),
          hasCafeDevRootFlag,
        };
      }
    }
  }

  const [script, afterScript] = consumeSimpleToken(remaining);
  return { script: script.length > 0 ? script : null, afterScript, hasCafeDevRootFlag };
}

function isNodeExecutable(executable: string): boolean {
  const basename = pathBasename(executable);
  return basename === "node" || basename === "node.exe";
}

function isElectronExecutable(executable: string): boolean {
  const basename = pathBasename(executable);
  return basename === "electron" || basename === "electron.exe";
}

function isCafeCodeServerExecutable(executable: string): boolean {
  const basename = pathBasename(executable);
  return (
    basename === "cafe-code-server" ||
    basename === "cafe-code-server.exe" ||
    basename === "cafe-code-server.cmd" ||
    basename === "cafe-code-server.ps1"
  );
}

function isCafeCodeLauncherExecutable(executable: string): boolean {
  const basename = pathBasename(executable);
  return (
    basename === "cafe-code" ||
    basename === "cafe-code.exe" ||
    basename === "cafe-code.cmd" ||
    basename === "cafe-code.ps1"
  );
}

function isCafeCodeMacAppExecutable(executable: string): boolean {
  return CAFE_CODE_MAC_APP_EXECUTABLE_RE.test(executable);
}

function isCafeCodeWindowsAppExecutable(executable: string): boolean {
  const basename = pathBasename(executable).replace(/\.exe$/iu, "");
  return CAFE_CODE_WINDOWS_APP_BASENAME_RE.test(basename);
}

function isCafeCodeAppImageExecutable(executable: string): boolean {
  return CAFE_CODE_APPIMAGE_BASENAME_RE.test(pathBasename(executable));
}

function isCafeCodeLinuxDesktopExecutable(executable: string, rest: string): boolean {
  if (pathBasename(executable) !== "cafe-code") {
    return false;
  }
  return (
    CAFE_CODE_LINUX_DESKTOP_EXECUTABLE_RE.test(executable) ||
    ELECTRON_HELPER_TYPE_FLAG_RE.test(rest)
  );
}

function isCafeCopiedElectronRuntimeExecutable(executable: string): boolean {
  return isElectronExecutable(executable) && CAFE_CODE_COPIED_ELECTRON_RUNTIME_RE.test(executable);
}

function isCafeDesktopRuntimeExecutable(executable: string, rest: string): boolean {
  return (
    isCafeCodeMacAppExecutable(executable) ||
    isCafeCodeWindowsAppExecutable(executable) ||
    isCafeCodeAppImageExecutable(executable) ||
    isCafeCodeLinuxDesktopExecutable(executable, rest) ||
    isCafeCopiedElectronRuntimeExecutable(executable)
  );
}

function isJsRuntimeExecutable(executable: string, rest: string): boolean {
  return (
    isNodeExecutable(executable) ||
    isElectronExecutable(executable) ||
    isCafeDesktopRuntimeExecutable(executable, rest) ||
    isCafeCodeLauncherExecutable(executable)
  );
}

function matchesServerEntrypointScript(script: string, executable: string, rest: string): boolean {
  const lower = normalizeCommand(script).toLowerCase();
  if (
    lower.endsWith("/@cafeai/cafe-code/dist/bin.mjs") ||
    lower === "apps/server/dist/bin.mjs" ||
    lower === "./apps/server/dist/bin.mjs" ||
    lower === "apps/server/src/bin.ts" ||
    lower === "./apps/server/src/bin.ts"
  ) {
    return true;
  }

  if (lower.endsWith("/app.asar/apps/server/dist/bin.mjs")) {
    return (
      hasCafeCodeHint(script) ||
      hasCafeCodeHint(executable) ||
      isCafeDesktopRuntimeExecutable(executable, rest)
    );
  }

  if (lower.endsWith("/apps/server/dist/bin.mjs") || lower.endsWith("/apps/server/src/bin.ts")) {
    return hasCafeCodeHint(script) || isCafeDesktopRuntimeExecutable(executable, rest);
  }

  return isCafeCodeServerExecutable(script);
}

function matchesProviderRuntimeArgs(afterScript: string): boolean {
  const tokens = afterScript.trim().split(/\s+/u);
  const subcommand = tokens[0]?.toLowerCase();
  if (subcommand !== "provider-daemon" && subcommand !== "provider-supervisor") {
    return false;
  }
  return tokens.some((token) => {
    const lower = token.toLowerCase();
    return lower === "--bootstrap-fd" || lower.startsWith("--bootstrap-fd=");
  });
}

function matchesDesktopEntrypointScript(
  script: string,
  executable: string,
  hasCafeDevRootFlag: boolean,
): boolean {
  if (!isElectronExecutable(executable)) {
    return false;
  }
  const lower = normalizeCommand(script).toLowerCase();
  if (lower === "dist-electron/main.cjs" || lower === "./dist-electron/main.cjs") {
    return hasCafeDevRootFlag || hasCafeCodeHint(executable);
  }
  if (lower.endsWith("/apps/desktop/dist-electron/main.cjs")) {
    return hasCafeDevRootFlag || hasCafeCodeHint(script) || hasCafeCodeHint(executable);
  }
  return false;
}

function matchesLauncherEntrypointScript(script: string): boolean {
  const lower = normalizeCommand(script).toLowerCase();
  if (
    lower.endsWith("/@cafeai/cafe-code/dist/launcher.mjs") ||
    lower === "apps/server/src/launcher.ts" ||
    lower === "./apps/server/src/launcher.ts" ||
    lower === "apps/desktop/scripts/start-electron.mjs" ||
    lower === "./apps/desktop/scripts/start-electron.mjs" ||
    lower === "apps/desktop/scripts/start-electron-launchservices.mjs" ||
    lower === "./apps/desktop/scripts/start-electron-launchservices.mjs" ||
    lower === "apps/desktop/scripts/dev-electron.mjs" ||
    lower === "./apps/desktop/scripts/dev-electron.mjs"
  ) {
    return true;
  }

  if (
    lower.endsWith("/apps/server/src/launcher.ts") ||
    lower.endsWith("/apps/desktop/scripts/start-electron.mjs") ||
    lower.endsWith("/apps/desktop/scripts/start-electron-launchservices.mjs") ||
    lower.endsWith("/apps/desktop/scripts/dev-electron.mjs") ||
    lower.endsWith("/apps/desktop/scripts/dev.mjs") ||
    lower.endsWith("/dist/apps/desktop/scripts/start-electron.mjs")
  ) {
    return hasCafeCodeHint(script);
  }

  return isCafeCodeLauncherExecutable(script);
}

export function classifyCafeKillallProcess(
  processSnapshot: CafeKillallProcessSnapshot,
): CafeKillallProcessRole | null {
  const { executable, rest } = splitCommandExecutable(processSnapshot.command);
  if (executable.length === 0) {
    return null;
  }

  const invocation = isJsRuntimeExecutable(executable, rest)
    ? extractRuntimeInvocation(rest)
    : null;

  if (
    invocation?.script !== null &&
    invocation !== null &&
    matchesServerEntrypointScript(invocation.script, executable, rest)
  ) {
    return matchesProviderRuntimeArgs(invocation.afterScript) ? "provider-runtime" : "server";
  }

  if (isCafeCodeServerExecutable(executable)) {
    return "server";
  }

  if (
    isCafeDesktopRuntimeExecutable(executable, rest) ||
    (invocation?.script !== null &&
      invocation !== null &&
      matchesDesktopEntrypointScript(invocation.script, executable, invocation.hasCafeDevRootFlag))
  ) {
    return "desktop-client";
  }

  if (
    isCafeCodeLauncherExecutable(executable) ||
    (invocation?.script !== null &&
      invocation !== null &&
      isNodeExecutable(executable) &&
      matchesLauncherEntrypointScript(invocation.script))
  ) {
    return "launcher";
  }

  return null;
}

function protectedPidSet(
  processes: ReadonlyArray<CafeKillallProcessSnapshot>,
  currentPid: number,
  currentParentPid: number,
): ReadonlySet<number> {
  const byPid = new Map(processes.map((processSnapshot) => [processSnapshot.pid, processSnapshot]));
  const protectedPids = new Set<number>([currentPid]);
  let cursor = byPid.get(currentPid)?.ppid ?? currentParentPid;

  while (cursor > 0 && !protectedPids.has(cursor)) {
    protectedPids.add(cursor);
    cursor = byPid.get(cursor)?.ppid ?? 0;
  }

  return protectedPids;
}

function processDepth(
  processSnapshot: CafeKillallProcessSnapshot,
  byPid: ReadonlyMap<number, CafeKillallProcessSnapshot>,
): number {
  let depth = 0;
  let cursor = processSnapshot.ppid;
  const visited = new Set<number>([processSnapshot.pid]);
  while (cursor > 0 && !visited.has(cursor)) {
    const parent = byPid.get(cursor);
    if (parent === undefined) {
      break;
    }
    visited.add(cursor);
    depth += 1;
    cursor = parent.ppid;
  }
  return depth;
}

export function selectCafeKillallTargets(
  processes: ReadonlyArray<CafeKillallProcessSnapshot>,
  options: {
    readonly currentPid?: number;
    readonly currentParentPid?: number;
    readonly graceful?: boolean;
  } = {},
): ReadonlyArray<CafeKillallProcessTarget> {
  const currentPid = options.currentPid ?? process.pid;
  const currentParentPid = options.currentParentPid ?? process.ppid;
  const protectedPids = protectedPidSet(processes, currentPid, currentParentPid);
  const byPid = new Map(processes.map((processSnapshot) => [processSnapshot.pid, processSnapshot]));

  return processes
    .flatMap((processSnapshot) => {
      if (processSnapshot.pid <= 0 || protectedPids.has(processSnapshot.pid)) {
        return [];
      }
      const role = classifyCafeKillallProcess(processSnapshot);
      return role === null ? [] : [{ ...processSnapshot, role }];
    })
    .toSorted((left, right) => {
      if (options.graceful) {
        const priority: Record<CafeKillallProcessRole, number> = {
          "desktop-client": 0,
          server: 1,
          "provider-runtime": 2,
          launcher: 4,
        };
        const roleDelta = priority[left.role] - priority[right.role];
        if (roleDelta) return roleDelta;
        const parentDelta = processDepth(left, byPid) - processDepth(right, byPid);
        return parentDelta || left.pid - right.pid;
      }
      const depthDelta = processDepth(right, byPid) - processDepth(left, byPid);
      return depthDelta !== 0 ? depthDelta : left.pid - right.pid;
    });
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const waitForPidExit = (pid: number, timeoutMs: number): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    while ((yield* Clock.currentTimeMillis) - startedAt < timeoutMs) {
      if (!isPidAlive(pid)) {
        return true;
      }
      yield* Effect.sleep(Duration.millis(50));
    }
    return !isPidAlive(pid);
  });

function signalPid(pid: number, signal: NodeJS.Signals): string | null {
  try {
    process.kill(pid, signal);
    return null;
  } catch (cause) {
    return errorMessage(cause);
  }
}

export const terminateCafeKillallTarget = (
  target: CafeKillallProcessTarget,
  options: {
    readonly terminateGraceMs?: number;
    readonly killGraceMs?: number;
  } = {},
): Effect.Effect<CafeKillallTerminationResult> =>
  Effect.gen(function* () {
    const terminateGraceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
    const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    if (target.pid <= 0 || target.pid === process.pid) {
      return {
        ...target,
        signalSent: false,
        escalated: false,
        stillAlive: isPidAlive(target.pid),
        error: null,
      };
    }
    if (!isPidAlive(target.pid)) {
      return {
        ...target,
        signalSent: false,
        escalated: false,
        stillAlive: false,
        error: null,
      };
    }

    const terminateError = signalPid(target.pid, "SIGTERM");
    if (terminateError !== null) {
      return {
        ...target,
        signalSent: false,
        escalated: false,
        stillAlive: isPidAlive(target.pid),
        error: terminateError,
      };
    }
    if (yield* waitForPidExit(target.pid, terminateGraceMs)) {
      return {
        ...target,
        signalSent: true,
        escalated: false,
        stillAlive: false,
        error: null,
      };
    }

    const killError = signalPid(target.pid, "SIGKILL");
    if (killError !== null) {
      return {
        ...target,
        signalSent: true,
        escalated: true,
        stillAlive: isPidAlive(target.pid),
        error: killError,
      };
    }

    return {
      ...target,
      signalSent: true,
      escalated: true,
      stillAlive: !(yield* waitForPidExit(target.pid, killGraceMs)),
      error: null,
    };
  });

function formatTargetLine(target: CafeKillallProcessTarget): string {
  return `pid=${target.pid} ppid=${target.ppid} role=${target.role}`;
}

function formatResultLine(result: CafeKillallTerminationResult): string {
  const status = result.error
    ? `error=${result.error}`
    : result.stillAlive
      ? "still-alive"
      : result.escalated
        ? "killed"
        : result.signalSent
          ? "terminated"
          : "already-exited";
  return `${formatTargetLine(result)} status=${status}`;
}

function formatKillallOutput(input: {
  readonly dryRun: boolean;
  readonly targets: ReadonlyArray<CafeKillallProcessTarget>;
  readonly results: ReadonlyArray<CafeKillallTerminationResult>;
}): string {
  if (input.targets.length === 0) {
    return "No Cafe Code client/server processes found.";
  }

  if (input.dryRun) {
    return [
      `Cafe Code killall dry run: ${input.targets.length} process(es) would be terminated.`,
      ...input.targets.map(formatTargetLine),
    ].join("\n");
  }

  const failedCount = input.results.filter(
    (result) => result.error !== null || result.stillAlive,
  ).length;
  return [
    `Cafe Code killall targeted ${input.results.length} process(es); ${failedCount} failed or remained alive.`,
    ...input.results.map(formatResultLine),
  ].join("\n");
}

export const runKillallCommand = (flags: {
  readonly dryRun: boolean;
  readonly graceful?: boolean;
}) =>
  Effect.gen(function* () {
    const processes = yield* listCafeKillallProcesses();
    const targets = selectCafeKillallTargets(processes, { graceful: flags.graceful ?? false });
    const results = flags.dryRun
      ? []
      : yield* Effect.forEach(
          targets,
          (target) =>
            terminateCafeKillallTarget(target, flags.graceful ? { terminateGraceMs: 15_000 } : {}),
          {
            concurrency: 1,
          },
        );
    yield* Console.log(formatKillallOutput({ dryRun: flags.dryRun, targets, results }));
    if (flags.graceful && results.some((result) => result.error !== null || result.stillAlive)) {
      return yield* Effect.fail(new CafeKillallShutdownIncompleteError());
    }
  });

const dryRunFlag = Flag.boolean("dry-run").pipe(
  Flag.withDescription("Print matching Cafe Code processes without signaling them."),
  Flag.withDefault(false),
);

export const killallCommand = Command.make("killall", {
  dryRun: dryRunFlag,
  graceful: Flag.boolean("graceful").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Allow owners to shut down their runtimes before terminating remaining processes.",
    ),
  ),
}).pipe(
  Command.withDescription("Terminate running Cafe Code desktop, server, and provider processes."),
  Command.withHandler((flags) => runKillallCommand(flags)),
);

// Give downstream declarations a name for the Effect error without exporting its constructor.
export type { CafeKillallError, CafeKillallShutdownIncompleteError };
