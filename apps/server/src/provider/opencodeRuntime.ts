import type { ManagementMcpBinding } from "../mcp/sessionConnection.ts";
import { globalMcpSelection, type GlobalMcpSessionServerBinding } from "../mcp/remoteMcpProxy.ts";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

import type {
  ChatAttachment,
  GlobalMcpSessionSelection,
  ProviderApprovalDecision,
  RuntimeMode,
} from "@cafecode/contracts";
import {
  createOpencodeClient,
  type Agent,
  type FilePartInput,
  type OpencodeClient,
  type PermissionRuleset,
  type ProviderListResponse,
  type QuestionAnswer,
  type QuestionRequest,
} from "@opencode-ai/sdk/v2";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";
import { makeWindowsSafeCommand, WindowsCommandError } from "./windowsCommand.ts";

import { isWindowsCommandNotFound } from "../processRunner.ts";
import {
  collectStreamAsString,
  DEFAULT_PROBE_TERMINATION_GRACE,
  terminateProbeChild,
} from "./providerSnapshot.ts";
import {
  createOpenCodeV2Client,
  probeOpenCodeServerProtocol,
  type OpenCodeProtocolVersion,
} from "./opencodeV2Client.ts";
import * as NetService from "@cafecode/shared/Net";
const encodeUnknownJsonStringExit = Schema.encodeUnknownExit(Schema.fromJsonString(Schema.Unknown));
// Official runtime overrides: https://docs.opencode.ai/docs/config/
// Local stdio shape: https://docs.opencode.ai/docs/mcp-servers/
/**
 * Resolve the launch string and its display-only selection together. An
 * inherited server keeps its own definition even when Cafe has one with
 * the same name, so the supplied set is known only inside this merge.
 */
export function resolveOpenCodeSessionConfig(
  binding?: Pick<ManagementMcpBinding, "name" | "launch">,
  globalMcpServers?: ReadonlyArray<GlobalMcpSessionServerBinding>,
  existingConfigContent?: string,
  protocol?: OpenCodeProtocolVersion,
) {
  let base: Record<string, unknown> = {};
  if (typeof existingConfigContent === "string" && existingConfigContent.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(existingConfigContent);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Malformed inherited OPENCODE_CONFIG_CONTENT is not re-serialized.
    }
  }
  const existingMcp =
    typeof base.mcp === "object" && base.mcp !== null && !Array.isArray(base.mcp)
      ? { ...(base.mcp as Record<string, unknown>) }
      : {};
  const existingV2Servers =
    typeof existingMcp.servers === "object" &&
    existingMcp.servers !== null &&
    !Array.isArray(existingMcp.servers)
      ? { ...(existingMcp.servers as Record<string, unknown>) }
      : undefined;
  const useV2Layout = protocol === "v2" || existingV2Servers !== undefined;

  if (useV2Layout) {
    const servers: Record<string, unknown> = { ...existingV2Servers };
    // Respect inherited V1 direct entries under `mcp` as reserved names too so
    // Cafe never shadows a user-defined server during mixed V1/V2 config load.
    const inheritedNames = new Set<string>(Object.keys(servers));
    for (const [key, value] of Object.entries(existingMcp)) {
      if (
        key !== "servers" &&
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
      ) {
        inheritedNames.add(key);
      }
    }
    if (binding) {
      servers[binding.name] = {
        type: "local",
        command: [binding.launch.command, ...binding.launch.args],
        environment: binding.launch.env,
      };
    }
    const supplied: GlobalMcpSessionServerBinding[] = [];
    for (const server of globalMcpServers ?? []) {
      if (inheritedNames.has(server.name) || server.name in servers) continue;
      if (server.transport === "stdio") {
        servers[server.name] = {
          type: "local",
          command: [server.command, ...server.args],
          ...(Object.keys(server.env).length > 0 ? { environment: { ...server.env } } : {}),
        };
      } else {
        servers[server.name] = {
          type: "remote",
          url: server.url,
          ...(Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
          oauth: false,
        };
      }
      supplied.push(server);
    }
    if (Object.keys(servers).length > 0) {
      base.mcp = { ...existingMcp, servers };
    }
    return { content: JSON.stringify(base), globalMcpSelection: globalMcpSelection(supplied) };
  }

  const mcp: Record<string, unknown> = { ...existingMcp };
  if (binding) {
    mcp[binding.name] = {
      type: "local",
      command: [binding.launch.command, ...binding.launch.args],
      environment: binding.launch.env,
      enabled: true,
    };
  }
  const supplied: GlobalMcpSessionServerBinding[] = [];
  for (const server of globalMcpServers ?? []) {
    if (server.name in mcp) continue;
    if (server.transport === "stdio") {
      mcp[server.name] = {
        type: "local",
        command: [server.command, ...server.args],
        ...(Object.keys(server.env).length > 0 ? { environment: { ...server.env } } : {}),
        enabled: true,
      };
    } else {
      mcp[server.name] = {
        type: "remote",
        url: server.url,
        ...(Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
        oauth: false,
        enabled: true,
      };
    }
    supplied.push(server);
  }
  if (Object.keys(mcp).length > 0) {
    base.mcp = mcp;
  }
  return { content: JSON.stringify(base), globalMcpSelection: globalMcpSelection(supplied) };
}

const OPENCODE_V1_SERVER_READY_PREFIX = "opencode server listening";
const OPENCODE_V2_SERVER_READY_PREFIX = "server listening";
const DEFAULT_OPENCODE_SERVER_TIMEOUT_MS = 5_000;
const DEFAULT_HOSTNAME = "127.0.0.1";
export interface OpenCodeServerProcess {
  readonly globalMcpSelection?: GlobalMcpSessionSelection;
  readonly url: string;
  readonly protocol?: OpenCodeProtocolVersion;
  readonly serverPassword?: string;
  readonly exitCode: Effect.Effect<number, never>;
}

export interface OpenCodeServerConnection {
  /** Present only for a local launch that observed its exact startup bindings. */
  readonly globalMcpSelection?: GlobalMcpSessionSelection;
  readonly url: string;
  readonly protocol?: OpenCodeProtocolVersion;
  readonly serverPassword?: string;
  readonly serverVersion?: string | null;
  readonly exitCode: Effect.Effect<number, never> | null;
  readonly external: boolean;
}

const OPENCODE_RUNTIME_ERROR_TAG = "OpenCodeRuntimeError";
export class OpenCodeRuntimeError extends Data.TaggedError(OPENCODE_RUNTIME_ERROR_TAG)<{
  readonly operation: string;
  readonly cause?: unknown;
  readonly detail: string;
}> {
  static readonly is = (u: unknown): u is OpenCodeRuntimeError =>
    P.isTagged(u, OPENCODE_RUNTIME_ERROR_TAG);
}

function encodeJsonStringForDiagnostics(input: unknown): string | undefined {
  const result = encodeUnknownJsonStringExit(input);
  return Exit.isSuccess(result) ? result.value : undefined;
}

export function openCodeRuntimeErrorDetail(cause: unknown): string {
  if (OpenCodeRuntimeError.is(cause)) return cause.detail;
  if (cause instanceof Error && cause.message.trim().length > 0) return cause.message.trim();
  if (cause && typeof cause === "object") {
    // SDK v2 throws { response, request, error? } shapes — extract what's useful
    const anyCause = cause as Record<string, unknown>;
    const status = (anyCause.response as { status?: number } | undefined)?.status;
    const body = anyCause.error ?? anyCause.data ?? anyCause.body;
    const encodedBody = encodeJsonStringForDiagnostics(body ?? cause);
    if (encodedBody) {
      return `status=${status ?? "?"} body=${encodedBody}`;
    }
  }
  return String(cause);
}

export const runOpenCodeSdk = <A>(
  operation: string,
  fn: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, OpenCodeRuntimeError> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    (controller) =>
      Effect.tryPromise({
        try: () => fn(controller.signal),
        // SDK failures can retain the request, Basic authorization header and raw
        // upstream body. Only a finite HTTP classification crosses this boundary.
        catch: (cause) =>
          new OpenCodeRuntimeError({ operation, detail: openCodeSdkFailureDetail(cause) }),
      }),
    (controller) => Effect.sync(() => controller.abort()),
  ).pipe(Effect.withSpan(`opencode.${operation}`));

export function openCodeSdkFailureDetail(cause: unknown): string {
  let status: unknown;
  try {
    if (typeof cause === "object" && cause !== null) {
      const response = Object.getOwnPropertyDescriptor(cause, "response")?.value;
      if (typeof response === "object" && response !== null) status = response.status;
    }
  } catch {
    // Opaque/proxy errors have no reliable status; never stringify them.
  }
  if (status === 401 || status === 403)
    return "OpenCode server rejected authentication. Check the server URL and password.";
  if (status === 429) return "OpenCode is rate limited. Wait before retrying.";
  if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
    return `OpenCode request failed (HTTP ${status}). Check the provider configuration and server availability.`;
  }
  return "OpenCode request failed. Check the provider configuration and server availability.";
}

export interface OpenCodeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export interface OpenCodeInventory {
  readonly providerList: ProviderListResponse;
  readonly agents: ReadonlyArray<Agent>;
}

export interface ParsedOpenCodeModelSlug {
  readonly providerID: string;
  readonly modelID: string;
}

export interface OpenCodeRuntimeShape {
  /**
   * Spawns a local OpenCode server process. Its lifetime is bound to the caller's
   * `Scope.Scope` — the child is killed automatically when that scope closes.
   * Consumers that want a long-lived server must create and hold a scope explicitly
   * (see {@link Scope.make}) and close it when done.
   */
  readonly startOpenCodeServerProcess: (input: {
    readonly binaryPath: string;
    readonly protocol?: OpenCodeProtocolVersion;
    readonly managementMcp?: Pick<ManagementMcpBinding, "name" | "launch">;
    readonly globalMcpServers?: ReadonlyArray<GlobalMcpSessionServerBinding> | undefined;
    readonly environment?: NodeJS.ProcessEnv;
    readonly port?: number;
    readonly hostname?: string;
    readonly timeoutMs?: number;
  }) => Effect.Effect<OpenCodeServerProcess, OpenCodeRuntimeError, Scope.Scope>;
  /**
   * Returns a handle to either an externally-managed OpenCode server (when
   * `serverUrl` is provided — no lifetime is attached to the caller's scope) or a
   * freshly spawned local server whose lifetime is bound to the caller's scope.
   */
  readonly connectToOpenCodeServer: (input: {
    readonly binaryPath: string;
    readonly serverUrl?: string | null;
    readonly serverPassword?: string | null;
    readonly protocol?: OpenCodeProtocolVersion;
    readonly managementMcp?: Pick<ManagementMcpBinding, "name" | "launch">;
    readonly globalMcpServers?: ReadonlyArray<GlobalMcpSessionServerBinding> | undefined;
    readonly environment?: NodeJS.ProcessEnv;
    readonly port?: number;
    readonly hostname?: string;
    readonly timeoutMs?: number;
  }) => Effect.Effect<OpenCodeServerConnection, OpenCodeRuntimeError, Scope.Scope>;
  readonly runOpenCodeCommand: (input: {
    readonly binaryPath: string;
    readonly args: ReadonlyArray<string>;
    readonly environment?: NodeJS.ProcessEnv;
  }) => Effect.Effect<OpenCodeCommandResult, OpenCodeRuntimeError>;
  readonly createOpenCodeSdkClient: (input: {
    readonly baseUrl: string;
    readonly directory: string;
    readonly serverPassword?: string;
    readonly protocol?: OpenCodeProtocolVersion;
  }) => OpencodeClient;
  readonly loadOpenCodeInventory: (
    client: OpencodeClient,
  ) => Effect.Effect<OpenCodeInventory, OpenCodeRuntimeError>;
}

function parseServerReadyFromOutput(
  output: string,
  expected: URL,
): { readonly url: string; readonly protocol: OpenCodeProtocolVersion } | null {
  // Wait for the complete record: a URL prefix can become a different port,
  // path or query when the next native stdout chunk arrives.
  for (const rawLine of output.split("\n").slice(0, -1)) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const protocol: OpenCodeProtocolVersion | null = line.startsWith(
      OPENCODE_V1_SERVER_READY_PREFIX,
    )
      ? "v1"
      : line.startsWith(OPENCODE_V2_SERVER_READY_PREFIX)
        ? "v2"
        : null;
    if (!protocol) {
      continue;
    }
    const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
    if (!match) continue;
    try {
      const url = new URL(match[1]!);
      if (
        url.origin === expected.origin &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash
      )
        return { url: expected.origin, protocol };
    } catch {
      // Ignore malformed output; it is never an alternate endpoint authority.
    }
  }
  return null;
}

export const OPENCODE_STARTUP_OUTPUT_MAX_CHARS = 64 * 1024;

/** Only the launched listener can establish readiness. Retain a bounded partial
 * line during startup, then keep draining native output without retaining it. */
export function makeOpenCodeStartupOutput(input: {
  readonly hostname: string;
  readonly port: number;
}) {
  const hostname =
    input.hostname.includes(":") && !input.hostname.startsWith("[")
      ? `[${input.hostname}]`
      : input.hostname;
  const expected = new URL(`http://${hostname}:${input.port}`);
  let pending = "";
  let finished = false;
  let observedProtocol: OpenCodeProtocolVersion | null = null;
  return {
    write(chunk: string): string | null {
      if (finished) return null;
      pending = (pending + chunk.slice(-OPENCODE_STARTUP_OUTPUT_MAX_CHARS)).slice(
        -OPENCODE_STARTUP_OUTPUT_MAX_CHARS,
      );
      const candidate = parseServerReadyFromOutput(pending, expected);
      if (!candidate) return null;
      finished = true;
      observedProtocol = candidate.protocol;
      pending = "";
      return candidate.url;
    },
    finish() {
      finished = true;
      pending = "";
    },
    get bufferedChars() {
      return pending.length;
    },
    get protocol(): OpenCodeProtocolVersion | null {
      return observedProtocol;
    },
  };
}

export function parseOpenCodeModelSlug(
  slug: string | null | undefined,
): ParsedOpenCodeModelSlug | null {
  if (typeof slug !== "string") {
    return null;
  }

  const trimmed = slug.trim();
  const separator = trimmed.indexOf("/");
  if (separator <= 0 || separator === trimmed.length - 1) {
    return null;
  }

  return {
    providerID: trimmed.slice(0, separator),
    modelID: trimmed.slice(separator + 1),
  };
}

export function openCodeQuestionId(
  index: number,
  question: QuestionRequest["questions"][number],
): string {
  const header = question.header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  return header.length > 0 ? `question-${index}-${header}` : `question-${index}`;
}

export function toOpenCodeFileParts(input: {
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
}): Array<FilePartInput> {
  const parts: Array<FilePartInput> = [];

  for (const attachment of input.attachments ?? []) {
    const attachmentPath = input.resolveAttachmentPath(attachment);
    if (!attachmentPath) {
      continue;
    }

    parts.push({
      type: "file",
      mime: attachment.mimeType,
      filename: attachment.name,
      url: pathToFileURL(attachmentPath).href,
    });
  }

  return parts;
}

export function buildOpenCodePermissionRules(runtimeMode: RuntimeMode): PermissionRuleset {
  if (runtimeMode === "full-access") {
    return [{ permission: "*", pattern: "*", action: "allow" }];
  }

  return [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "edit", pattern: "*", action: "ask" },
    { permission: "webfetch", pattern: "*", action: "ask" },
    { permission: "websearch", pattern: "*", action: "ask" },
    { permission: "codesearch", pattern: "*", action: "ask" },
    { permission: "external_directory", pattern: "*", action: "ask" },
    { permission: "doom_loop", pattern: "*", action: "ask" },
    { permission: "question", pattern: "*", action: "allow" },
  ];
}

export function toOpenCodePermissionReply(
  decision: ProviderApprovalDecision,
): "once" | "always" | "reject" {
  switch (decision) {
    case "accept":
      return "once";
    case "acceptForSession":
      return "always";
    case "decline":
    case "cancel":
    default:
      return "reject";
  }
}

export function toOpenCodeQuestionAnswers(
  request: QuestionRequest,
  answers: Record<string, unknown>,
): Array<QuestionAnswer> {
  return request.questions.map((question, index) => {
    const raw =
      answers[openCodeQuestionId(index, question)] ??
      answers[question.header] ??
      answers[question.question];
    if (Array.isArray(raw)) {
      return raw.filter((value): value is string => typeof value === "string");
    }
    if (typeof raw === "string") {
      return raw.trim().length > 0 ? [raw] : [];
    }
    return [];
  });
}

function ensureRuntimeError(
  operation: OpenCodeRuntimeError["operation"],
  detail: string,
  cause: unknown,
): OpenCodeRuntimeError {
  return OpenCodeRuntimeError.is(cause)
    ? cause
    : new OpenCodeRuntimeError({ operation, detail, cause });
}

const makeOpenCodeRuntime = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const netService = yield* NetService.NetService;

  const runOpenCodeCommand: OpenCodeRuntimeShape["runOpenCodeCommand"] = (input) =>
    Effect.gen(function* () {
      const command = yield* Effect.try({
        try: () =>
          makeWindowsSafeCommand(input.binaryPath, [...input.args], {
            env: input.environment ?? process.env,
          }),
        catch: (cause) =>
          new OpenCodeRuntimeError({
            operation: "runOpenCodeCommand",
            detail:
              cause instanceof WindowsCommandError && cause.reason === "not-found"
                ? `spawn ${input.binaryPath} ENOENT`
                : openCodeRuntimeErrorDetail(cause),
            cause,
          }),
      });
      const child = yield* spawner.spawn(command);
      let exited = false;
      const [stdout, stderr, code] = yield* Effect.all(
        [
          collectStreamAsString(child.stdout),
          collectStreamAsString(child.stderr),
          child.exitCode.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                exited = true;
              }),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            exited ? Effect.void : terminateProbeChild(child, DEFAULT_PROBE_TERMINATION_GRACE),
          ),
        ),
      );
      const exitCode = Number(code);
      if (isWindowsCommandNotFound(exitCode, stderr)) {
        return yield* new OpenCodeRuntimeError({
          operation: "runOpenCodeCommand",
          detail: `spawn ${input.binaryPath} ENOENT`,
        });
      }
      return {
        stdout,
        stderr,
        code: exitCode,
      } satisfies OpenCodeCommandResult;
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        ensureRuntimeError(
          "runOpenCodeCommand",
          `Failed to execute '${input.binaryPath} ${input.args.join(" ")}': ${openCodeRuntimeErrorDetail(cause)}`,
          cause,
        ),
      ),
    );

  const startOpenCodeServerProcess: OpenCodeRuntimeShape["startOpenCodeServerProcess"] = (input) =>
    Effect.gen(function* () {
      // Bind this server's lifetime to the caller's scope. When the caller's
      // scope closes, the spawned child is killed and all associated fibers
      // are interrupted automatically — no `close()` method needed.
      const runtimeScope = yield* Scope.Scope;

      const hostname = input.hostname ?? DEFAULT_HOSTNAME;
      const port =
        input.port ??
        (yield* netService.findAvailablePort(0).pipe(
          Effect.mapError(
            (cause) =>
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `Failed to find available port: ${openCodeRuntimeErrorDetail(cause)}`,
                cause,
              }),
          ),
        ));
      const timeoutMs = input.timeoutMs ?? DEFAULT_OPENCODE_SERVER_TIMEOUT_MS;
      const args = ["serve", `--hostname=${hostname}`, `--port=${port}`];
      const environment = input.environment ?? process.env;
      const launch = resolveOpenCodeSessionConfig(
        input.managementMcp,
        input.globalMcpServers,
        environment.OPENCODE_CONFIG_CONTENT,
        input.protocol,
      );
      // OpenCode 2's `opencode serve` enforces HTTP Basic auth and reads
      // `OPENCODE_PASSWORD` (OpenCode 1 ignores it). Mint a fresh private
      // per-process password for Cafe-spawned servers so V2 launches are
      // authenticated without parsing secrets from stdout.
      const localV2Password =
        input.protocol === "v1" ? undefined : randomBytes(24).toString("base64url");

      const serverCommand = yield* Effect.try({
        try: () =>
          makeWindowsSafeCommand(input.binaryPath, args, {
            detached: process.platform !== "win32",
            env: {
              ...environment,
              OPENCODE_CONFIG_CONTENT: launch.content,
              ...(localV2Password ? { OPENCODE_PASSWORD: localV2Password } : {}),
            },
          }),
        catch: (cause) =>
          new OpenCodeRuntimeError({
            operation: "startOpenCodeServerProcess",
            detail: `Failed to prepare OpenCode server process: ${openCodeRuntimeErrorDetail(cause)}`,
            cause,
          }),
      });

      const child = yield* spawner.spawn(serverCommand).pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: `Failed to spawn OpenCode server process: ${openCodeRuntimeErrorDetail(cause)}`,
              cause,
            }),
        ),
      );

      const killOpenCodeProcessGroup = (signal: NodeJS.Signals) =>
        process.platform === "win32"
          ? child.kill({ killSignal: signal, forceKillAfter: "1 second" }).pipe(Effect.asVoid)
          : Effect.sync(() => {
              try {
                process.kill(-Number(child.pid), signal);
              } catch {
                // The direct child may already have exited after starting the
                // server; the process group kill is best-effort cleanup for
                // any serve process left in that group.
              }
            });
      const terminateChild = killOpenCodeProcessGroup("SIGTERM").pipe(
        Effect.andThen(Effect.sleep("1 second")),
        Effect.andThen(killOpenCodeProcessGroup("SIGKILL")),
        Effect.ignore,
      );
      yield* Scope.addFinalizer(runtimeScope, terminateChild);

      const startupOutput = makeOpenCodeStartupOutput({ hostname, port });
      const readyDeferred = yield* Deferred.make<string, OpenCodeRuntimeError>();

      const setReadyFromStdoutChunk = (chunk: string) =>
        Effect.sync(() => startupOutput.write(chunk)).pipe(
          Effect.flatMap((parsed) => {
            return parsed
              ? Deferred.succeed(readyDeferred, parsed).pipe(Effect.ignore)
              : Effect.void;
          }),
        );

      const stdoutFiber = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach(setReadyFromStdoutChunk),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );
      const stderrFiber = yield* child.stderr.pipe(
        Stream.runDrain,
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );

      const exitFiber = yield* child.exitCode.pipe(
        Effect.flatMap((code) =>
          Effect.gen(function* () {
            const exitCode = Number(code);
            yield* Deferred.fail(
              readyDeferred,
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `OpenCode server exited before startup completed (code: ${String(exitCode)}).`,
                cause: { exitCode },
              }),
            ).pipe(Effect.ignore);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );

      const readyExit = yield* Effect.exit(
        Deferred.await(readyDeferred).pipe(Effect.timeoutOption(timeoutMs)),
      );

      startupOutput.finish();
      // A live serve process must keep its output pipes drained; interrupting
      // them at readiness can fill native pipes and stall later provider work.
      // No native output is retained or projected into an error after startup.
      if (Exit.isFailure(readyExit) || Option.isNone(readyExit.value)) {
        yield* Fiber.interrupt(stdoutFiber).pipe(Effect.ignore);
        yield* Fiber.interrupt(stderrFiber).pipe(Effect.ignore);
      }

      if (Exit.isFailure(readyExit)) {
        yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
        const squashed = Cause.squash(readyExit.cause);
        return yield* ensureRuntimeError(
          "startOpenCodeServerProcess",
          `Failed while waiting for OpenCode server startup: ${openCodeRuntimeErrorDetail(squashed)}`,
          squashed,
        );
      }

      const readyOption = readyExit.value;
      if (Option.isNone(readyOption)) {
        yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
        return yield* new OpenCodeRuntimeError({
          operation: "startOpenCodeServerProcess",
          detail: `Timed out waiting for OpenCode server start after ${timeoutMs}ms.`,
        });
      }

      const detectedProtocol = startupOutput.protocol ?? input.protocol ?? "v1";
      return {
        url: readyOption.value,
        protocol: detectedProtocol,
        ...(detectedProtocol === "v2" && localV2Password
          ? { serverPassword: localV2Password }
          : {}),
        // Publish only IDs and revisions after this exact server starts.
        globalMcpSelection: launch.globalMcpSelection,
        exitCode: child.exitCode.pipe(
          Effect.map(Number),
          Effect.orElseSucceed(() => 0),
        ),
      } satisfies OpenCodeServerProcess;
    });

  const connectToOpenCodeServer: OpenCodeRuntimeShape["connectToOpenCodeServer"] = (input) => {
    const serverUrl = input.serverUrl?.trim();
    if (serverUrl) {
      // We don't own externally-configured servers — no scope interaction.
      // Probe `/api/info` to distinguish OpenCode 2 from OpenCode 1 servers.
      const serverPassword = input.serverPassword?.trim() || undefined;
      const probeTimeoutMs = input.timeoutMs ?? DEFAULT_OPENCODE_SERVER_TIMEOUT_MS;
      return runOpenCodeSdk("server.info", (signal) =>
        probeOpenCodeServerProtocol({
          baseUrl: serverUrl,
          serverPassword,
          signal,
        }),
      ).pipe(
        Effect.timeoutOption(probeTimeoutMs),
        Effect.flatMap((result) =>
          Option.isSome(result)
            ? Effect.succeed({
                url: serverUrl,
                protocol: result.value.protocol,
                ...(result.value.version ? { serverVersion: result.value.version } : {}),
                exitCode: null,
                external: true,
              } satisfies OpenCodeServerConnection)
            : Effect.fail(
                new OpenCodeRuntimeError({
                  operation: "server.info",
                  detail: `Timed out connecting to OpenCode server after ${probeTimeoutMs}ms.`,
                }),
              ),
        ),
      );
    }

    return startOpenCodeServerProcess({
      binaryPath: input.binaryPath,
      ...(input.protocol ? { protocol: input.protocol } : {}),
      ...(input.managementMcp ? { managementMcp: input.managementMcp } : {}),
      ...(input.globalMcpServers ? { globalMcpServers: input.globalMcpServers } : {}),
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.hostname !== undefined ? { hostname: input.hostname } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    }).pipe(
      Effect.map((server) => ({
        url: server.url,
        ...(server.protocol ? { protocol: server.protocol } : {}),
        ...(server.serverPassword ? { serverPassword: server.serverPassword } : {}),
        exitCode: server.exitCode,
        external: false,
        ...(server.globalMcpSelection ? { globalMcpSelection: server.globalMcpSelection } : {}),
      })),
    );
  };

  const createOpenCodeSdkClient: OpenCodeRuntimeShape["createOpenCodeSdkClient"] = (input) =>
    input.protocol === "v2"
      ? createOpenCodeV2Client({
          baseUrl: input.baseUrl,
          directory: input.directory,
          ...(input.serverPassword ? { serverPassword: input.serverPassword } : {}),
        })
      : createOpencodeClient({
          baseUrl: input.baseUrl,
          directory: input.directory,
          ...(input.serverPassword
            ? {
                headers: {
                  Authorization: `Basic ${Buffer.from(`opencode:${input.serverPassword}`, "utf8").toString("base64")}`,
                },
              }
            : {}),
          throwOnError: true,
        });

  const loadProviders = (client: OpencodeClient) =>
    runOpenCodeSdk("provider.list", (signal) => client.provider.list(undefined, { signal })).pipe(
      Effect.filterMapOrFail(
        (list) =>
          list.data
            ? Result.succeed(list.data)
            : Result.fail(
                new OpenCodeRuntimeError({
                  operation: "provider.list",
                  detail: "OpenCode provider list was empty.",
                }),
              ),
        (result) => result,
      ),
    );

  const loadAgents = (client: OpencodeClient) =>
    runOpenCodeSdk("app.agents", (signal) => client.app.agents(undefined, { signal })).pipe(
      Effect.map((result) => result.data ?? []),
    );

  const loadOpenCodeInventory: OpenCodeRuntimeShape["loadOpenCodeInventory"] = (client) =>
    Effect.all([loadProviders(client), loadAgents(client)], { concurrency: "unbounded" }).pipe(
      Effect.map(([providerList, agents]) => ({ providerList, agents })),
    );

  return {
    startOpenCodeServerProcess,
    connectToOpenCodeServer,
    runOpenCodeCommand,
    createOpenCodeSdkClient,
    loadOpenCodeInventory,
  } satisfies OpenCodeRuntimeShape;
});

export class OpenCodeRuntime extends Context.Service<OpenCodeRuntime, OpenCodeRuntimeShape>()(
  "cafecode/provider/OpenCodeRuntime",
) {}

export const OpenCodeRuntimeLive = Layer.effect(OpenCodeRuntime, makeOpenCodeRuntime).pipe(
  Layer.provide(NetService.layer),
);
