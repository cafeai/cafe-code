/**
 * Observe the exact process handle through the SDK's supported spawn hook.
 * Query.close() requests shutdown but is not an exit acknowledgement. Rewind
 * uses this separate promise; ordinary query controls retain their SDK owner.
 */
// Native provider child boundary: preserve the exact child handle, structured argv and exit/signal ownership.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";

export type ClaudeMcpControlCancelHandler = (
  serverName: string,
  messageId: string | number,
) => void;

export type ClaudeMcpControlForgetHandler = (
  serverName: string,
  messageId: string | number,
  options?: { readonly latestOnly?: boolean },
) => void;

const MAX_OBSERVED_CONTROL_LINE_CHARS = 64 * 1024;
const MAX_TRACKED_MCP_CONTROL_REQUESTS = 256;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractOversizedMcpControlMeta(prefix: string): {
  readonly requestId: string;
  readonly serverName: string;
  readonly messageId: string | number;
} | null {
  if (!prefix.includes('"control_request"') || !prefix.includes('"mcp_message"')) return null;
  const reqIdMatch = /"request_id"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(prefix);
  const serverMatch = /"server_name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(prefix);
  const messageIdx = prefix.indexOf('"message"');
  if (!reqIdMatch || !serverMatch || messageIdx < 0) return null;
  const msgSlice = prefix.slice(messageIdx, messageIdx + 2048);
  const idMatch =
    /"id"\s*:\s*(?:"((?:[^"\\]|\\.)*)"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?))/.exec(
      msgSlice,
    );
  if (!idMatch) return null;
  try {
    const requestId = JSON.parse(`"${reqIdMatch[1]}"`) as string;
    const serverName = JSON.parse(`"${serverMatch[1]}"`) as string;
    const messageId =
      idMatch[1] !== undefined ? (JSON.parse(`"${idMatch[1]}"`) as string) : Number(idMatch[2]);
    if (
      !requestId ||
      !serverName ||
      (typeof messageId === "number" && !Number.isFinite(messageId))
    ) {
      return null;
    }
    return { requestId, serverName, messageId };
  } catch {
    return null;
  }
}

/**
 * Passively observe NDJSON control frames on Claude CLI's stdout without
 * replacing the ChildProcess handle or entering flowing mode before the SDK's
 * readline attaches. Bridges outer `control_cancel_request` cancellations into
 * Cafe's in-process MCP relays (which the pinned SDK does not propagate to
 * `mcp_message` transports).
 */
export function attachClaudeMcpControlCancelObserver(
  stdout: Readable,
  onMcpControlCancel: ClaudeMcpControlCancelHandler,
  options?: {
    readonly isTrackedServer?: (serverName: string) => boolean;
    readonly onRegisterForget?: (forget: ClaudeMcpControlForgetHandler) => void;
  },
): () => void {
  const decoder = new StringDecoder("utf8");
  const tracked = new Map<
    string,
    { readonly serverName: string; readonly messageId: string | number; sameTurn: boolean }
  >();
  const deferredTimers = new Set<ReturnType<typeof setImmediate>>();
  let lineBuffer = "";
  let discardingLine = false;
  let disposed = false;

  const forgetControlRequest: ClaudeMcpControlForgetHandler = (
    serverName,
    messageId,
    forgetOptions,
  ) => {
    if (disposed || tracked.size === 0) return;
    let matchedKey: string | undefined;
    for (const [key, entry] of tracked) {
      if (entry.serverName === serverName && entry.messageId === messageId) {
        matchedKey = key;
        if (!forgetOptions?.latestOnly) break;
      }
    }
    if (matchedKey !== undefined) {
      tracked.delete(matchedKey);
    }
  };
  options?.onRegisterForget?.(forgetControlRequest);

  const trackControlRequest = (
    controlRequestId: string,
    serverName: string,
    messageId: string | number,
  ) => {
    if (options?.isTrackedServer && !options.isTrackedServer(serverName)) return;
    if (tracked.size >= MAX_TRACKED_MCP_CONTROL_REQUESTS && !tracked.has(controlRequestId)) {
      const oldest = tracked.keys().next().value;
      if (oldest !== undefined) tracked.delete(oldest);
    }
    const entry = { serverName, messageId, sameTurn: true };
    tracked.set(controlRequestId, entry);
    const timer = setImmediate(() => {
      deferredTimers.delete(timer);
      entry.sameTurn = false;
    });
    timer.unref?.();
    deferredTimers.add(timer);
  };

  const inspectLine = (line: string) => {
    if (!line.includes('"control_cancel_request"') && !line.includes('"mcp_message"')) return;
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!parsed) return;
    if (parsed.type === "control_request" && typeof parsed.request_id === "string") {
      const request = asRecord(parsed.request);
      if (request?.subtype !== "mcp_message" || typeof request.server_name !== "string") return;
      const message = asRecord(request.message);
      const id = message?.id;
      if (typeof id === "string" || (typeof id === "number" && Number.isFinite(id))) {
        trackControlRequest(parsed.request_id, request.server_name, id);
      }
      return;
    }
    if (parsed.type === "control_cancel_request" && typeof parsed.request_id === "string") {
      const entry = tracked.get(parsed.request_id);
      if (!entry) return;
      tracked.delete(parsed.request_id);
      if (entry.sameTurn) {
        // Defer one turn when control_request and control_cancel_request arrive
        // in the same chunk so readline delivers the request to the relay first.
        const timer = setImmediate(() => {
          deferredTimers.delete(timer);
          if (!disposed) onMcpControlCancel(entry.serverName, entry.messageId);
        });
        timer.unref?.();
        deferredTimers.add(timer);
      } else {
        onMcpControlCancel(entry.serverName, entry.messageId);
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (disposed) return;
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let offset = 0;
    while (offset < text.length) {
      const nl = text.indexOf("\n", offset);
      if (nl < 0) {
        if (!discardingLine) {
          const piece = text.slice(offset);
          if (lineBuffer.length + piece.length > MAX_OBSERVED_CONTROL_LINE_CHARS) {
            const prefix =
              lineBuffer + piece.slice(0, MAX_OBSERVED_CONTROL_LINE_CHARS - lineBuffer.length);
            const meta = extractOversizedMcpControlMeta(prefix);
            if (meta) trackControlRequest(meta.requestId, meta.serverName, meta.messageId);
            lineBuffer = "";
            discardingLine = true;
          } else {
            lineBuffer += piece;
          }
        }
        break;
      }
      if (discardingLine) {
        discardingLine = false;
      } else {
        const piece = text.slice(offset, nl);
        if (lineBuffer.length + piece.length > MAX_OBSERVED_CONTROL_LINE_CHARS) {
          const prefix =
            lineBuffer + piece.slice(0, MAX_OBSERVED_CONTROL_LINE_CHARS - lineBuffer.length);
          const meta = extractOversizedMcpControlMeta(prefix);
          if (meta) trackControlRequest(meta.requestId, meta.serverName, meta.messageId);
        } else {
          inspectLine(lineBuffer.length > 0 ? lineBuffer + piece : piece);
        }
        lineBuffer = "";
      }
      offset = nl + 1;
    }
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    stdout.off("newListener", onNewListener);
    stdout.off("data", onData);
    stdout.off("close", cleanup);
    stdout.off("end", cleanup);
    for (const timer of deferredTimers) clearImmediate(timer);
    deferredTimers.clear();
    tracked.clear();
    lineBuffer = "";
    discardingLine = false;
  };

  const onNewListener = (event: string | symbol) => {
    if (event !== "data" || disposed) return;
    stdout.off("newListener", onNewListener);
    stdout.on("data", onData);
  };

  if (stdout.listenerCount("data") > 0) {
    stdout.on("data", onData);
  } else {
    stdout.on("newListener", onNewListener);
  }
  stdout.once("close", cleanup);
  stdout.once("end", cleanup);
  return cleanup;
}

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
  return compareSemverVersions(nativeVersion, "2.1.326") >= 0 ? "initialize" : "argv";
}

export function makeClaudeQueryProcessObserver(
  stderr: Options["stderr"],
  onMcpControlCancel?: ClaudeMcpControlCancelHandler,
  isTrackedMcpServer?: (serverName: string) => boolean,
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
  let spawned = false;
  let observedChild: ChildProcess | undefined;
  let detachCancelObserver: (() => void) | undefined;
  let forgetObservedMcpControlRequest: ClaudeMcpControlForgetHandler | undefined;
  const spawnClaudeCodeProcess: NonNullable<Options["spawnClaudeCodeProcess"]> = ({
    command,
    args,
    cwd,
    env,
    signal,
  }) => {
    if (spawned) throw new Error("Claude query attempted to replace its bound process.");
    spawned = true;
    // Match the qualified SDK's default local spawn exactly. In
    // particular, retain its delayed/forwarded abort signal, shell-free
    // structured arguments, and native Windows no-console behavior.
    const child = spawn(command, args, {
      cwd,
      env,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    observedChild = child;
    if (onMcpControlCancel) {
      detachCancelObserver = attachClaudeMcpControlCancelObserver(
        child.stdout,
        onMcpControlCancel,
        {
          ...(isTrackedMcpServer ? { isTrackedServer: isTrackedMcpServer } : {}),
          onRegisterForget: (forget) => {
            forgetObservedMcpControlRequest = forget;
          },
        },
      );
    }
    child.once("exit", () => {
      detachCancelObserver?.();
      detachCancelObserver = undefined;
      forgetObservedMcpControlRequest = undefined;
      resolveExit();
    });
    child.on("error", (cause) => {
      // AbortError from the SDK's forwarded grace signal is not exit.
      // Keep waiting for this same handle; only an unsuccessful spawn
      // with no process identity can reject the observation immediately.
      if (child.pid === undefined) {
        detachCancelObserver?.();
        detachCancelObserver = undefined;
        forgetObservedMcpControlRequest = undefined;
        rejectExit(cause);
      }
    });
    // The custom-spawn contract assigns stderr handling to the host.
    // Keep the existing redacted Cafe callback, using stream decoding to
    // preserve UTF-8 split across chunks. Never retain another raw tail.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderr?.(chunk));
    child.stderr.on("error", () => undefined);
    return child;
  };
  const forgetMcpControlRequest: ClaudeMcpControlForgetHandler = (
    serverName,
    messageId,
    forgetOptions,
  ) => {
    forgetObservedMcpControlRequest?.(serverName, messageId, forgetOptions);
  };
  return {
    spawnClaudeCodeProcess,
    waitForExit: () => exited,
    getStdinQueuedBytes: () => observedChild?.stdin?.writableLength ?? 0,
    forgetMcpControlRequest,
  };
}

export function createObservedClaudeQuery(input: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: Options;
  readonly onMcpControlCancel?: ClaudeMcpControlCancelHandler;
  readonly isTrackedMcpServer?: (serverName: string) => boolean;
}) {
  const observer = makeClaudeQueryProcessObserver(
    input.options.stderr,
    input.onMcpControlCancel,
    input.isTrackedMcpServer,
  );
  const runtime = query({
    prompt: input.prompt,
    options: { ...input.options, spawnClaudeCodeProcess: observer.spawnClaudeCodeProcess },
  });
  return Object.assign(runtime, {
    waitForExit: observer.waitForExit,
    getStdinQueuedBytes: observer.getStdinQueuedBytes,
    forgetMcpControlRequest: observer.forgetMcpControlRequest,
  });
}
