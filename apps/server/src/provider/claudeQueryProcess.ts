/**
 * Observe the exact process handle through the SDK's supported spawn hook.
 * Query.close() requests shutdown but is not an exit acknowledgement. Rewind
 * uses this separate promise; ordinary query controls retain their SDK owner.
 */
// Native provider child boundary: preserve the exact child handle, structured argv and exit/signal ownership.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";
import {
  resolveWindowsSpawnInvocation,
  type WindowsFileProbe,
  type WindowsShimFileReader,
} from "./windowsCommand.ts";

/**
 * SDK 0.3.326 can deliver MCP launch configuration in its private initialize
 * exchange instead of exposing server arguments and environment on the native
 * process command line. That protocol belongs to the selected executable, not
 * to the imported SDK: older, unknown and prerelease binaries keep the explicit
 * legacy transport. Do not infer support from the application version, a model
 * label or a stale session's init message.
 *
 * Keep canonical stable versions bounded before parsing. The shared semver
 * parser deliberately accepts shorthand for unrelated callers; none of those
 * normalizations may qualify a new native protocol here.
 */
export function resolveClaudeMcpServersDelivery(
  nativeVersion: string | null | undefined,
): "initialize" | "argv" {
  return resolveClaudeLaunchDelivery(nativeVersion, "2.1.326");
}

/**
 * The SDK now supports private inline settings as a separate handshake.
 * Its minimum native version is one patch newer than MCP's. The SDK rejects
 * mixing this channel with a second --settings source or a detached launch.
 * Preserve those explicit launches on the legacy transport. Cafe's inline
 * settings contain only typed model preferences, never connection secrets.
 */
export function resolveClaudeSettingsDelivery(
  nativeVersion: string | null | undefined,
  flags: Readonly<Record<string, string | null>>,
): "initialize" | "argv" {
  if (
    Object.hasOwn(flags, "settings") ||
    Object.hasOwn(flags, "bg") ||
    Object.hasOwn(flags, "sdk-url") ||
    (Object.hasOwn(flags, "worktree") && Object.hasOwn(flags, "tmux"))
  ) {
    return "argv";
  }
  return resolveClaudeLaunchDelivery(nativeVersion, "2.1.327");
}

function resolveClaudeLaunchDelivery(
  nativeVersion: string | null | undefined,
  minimum: string,
): "initialize" | "argv" {
  if (
    typeof nativeVersion !== "string" ||
    nativeVersion.length > 64 ||
    nativeVersion.trim() !== nativeVersion ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(nativeVersion)
  )
    return "argv";
  const parsed = parseSemver(nativeVersion);
  if (parsed === null || ![parsed.major, parsed.minor, parsed.patch].every(Number.isSafeInteger))
    return "argv";
  return compareSemverVersions(nativeVersion, minimum) >= 0 ? "initialize" : "argv";
}

export interface ClaudeQueryProcessObserverOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly probeFile?: WindowsFileProbe | undefined;
  readonly readShimFile?: WindowsShimFileReader | undefined;
}

export function makeClaudeQueryProcessObserver(
  stderr: Options["stderr"],
  observerOptions?: ClaudeQueryProcessObserverOptions,
) {
  let resolveExit!: () => void;
  let rejectExit!: (cause: unknown) => void;
  const exited = new Promise<void>((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  // A launch failure may precede any rewind request. Observe rejection now;
  // callers still receive the original failure when they await the promise.
  void exited.catch(() => undefined);

  let resolveHandleExit!: () => void;
  const handleExited = new Promise<void>((resolve) => {
    resolveHandleExit = resolve;
  });

  let state: "unstarted" | "spawned" | "failed" = "unstarted";
  const spawnClaudeCodeProcess: NonNullable<Options["spawnClaudeCodeProcess"]> = ({
    command,
    args,
    cwd,
    env,
    signal,
  }) => {
    if (state !== "unstarted")
      throw new Error("Claude query attempted to replace its bound process.");
    let prepared: ReturnType<typeof resolveWindowsSpawnInvocation>;
    let child: ChildProcessWithoutNullStreams;
    try {
      // Match the qualified SDK's default local spawn while keeping Windows
      // batch shims (`.cmd`/`.bat`) and extensionless names safe on Node 24.
      prepared = resolveWindowsSpawnInvocation(command, args, {
        cwd,
        env,
        platform: observerOptions?.platform,
        probeFile: observerOptions?.probeFile,
        readShimFile: observerOptions?.readShimFile,
      });
      child = spawn(prepared.command, [...prepared.args], {
        cwd,
        env,
        signal,
        shell: prepared.shell,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (cause) {
      state = "failed";
      rejectExit(cause);
      resolveHandleExit();
      throw cause;
    }
    state = "spawned";
    if (prepared.shell) {
      // When Node launches a Windows `.cmd`/`.bat` wrapper via `cmd.exe`,
      // immediate-child exit observes only the command interpreter, never the
      // underlying provider process. Refuse exact native exit proof so rewind
      // and idle-reaping preserve their uncertain-retirement fence.
      rejectExit(
        new Error(
          "Cannot confirm exact Claude process retirement through a Windows shell wrapper.",
        ),
      );
      child.once("exit", () => resolveHandleExit());
      child.on("error", () => {
        if (child.pid === undefined) resolveHandleExit();
      });
    } else {
      child.once("exit", () => {
        resolveExit();
        resolveHandleExit();
      });
      child.on("error", (cause) => {
        // AbortError from the SDK's forwarded grace signal is not exit.
        // Keep waiting for this same handle; only an unsuccessful spawn
        // with no process identity can reject the observation immediately.
        if (child.pid === undefined) {
          rejectExit(cause);
          resolveHandleExit();
        }
      });
    }
    // The custom-spawn contract assigns stderr handling to the host.
    // Keep the existing redacted Cafe callback, using stream decoding to
    // preserve UTF-8 split across chunks. Never retain another raw tail.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderr?.(chunk));
    child.stderr.on("error", () => undefined);
    return child;
  };
  return {
    spawnClaudeCodeProcess,
    waitForExit: () => exited,
    waitForSpawnedHandleExit: () => (state === "unstarted" ? Promise.resolve() : handleExited),
  };
}

export function createObservedClaudeQuery(input: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: Options;
}) {
  const observer = makeClaudeQueryProcessObserver(input.options.stderr);
  const runtime = query({
    prompt: input.prompt,
    options: { ...input.options, spawnClaudeCodeProcess: observer.spawnClaudeCodeProcess },
  });
  return Object.assign(runtime, { waitForExit: observer.waitForExit });
}
