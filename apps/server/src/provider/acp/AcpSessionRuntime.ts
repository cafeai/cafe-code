import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import * as EffectAcpSchema from "effect-acp/schema";
import type * as EffectAcpProtocol from "effect-acp/protocol";

import {
  collectSessionConfigOptionValues,
  extractModelConfigId,
  findSessionConfigOption,
  mergeToolCallState,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
  waitForSessionLoadReplayIdle,
  type SessionLoadGate,
  type AcpParsedSessionEvent,
  type AcpAvailableCommand,
  type AcpToolCallState,
} from "./AcpRuntimeModel.ts";

const decodeGroupedPrompt = Schema.decodeUnknownEffect(
  Schema.Struct({
    stopReason: EffectAcpSchema.PromptResponse.fields.stopReason,
    usage: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeGroupedUsage = Schema.decodeUnknownOption(EffectAcpSchema.Usage);

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
}

export type AcpSessionRuntimeEvent =
  | AcpParsedSessionEvent
  | AcpSessionEventStreamBarrier
  | { readonly _tag: "SessionConfigurationChanged"; readonly modeId: string | undefined };

const defaultSessionLoadTimeout = Duration.seconds(90);
const defaultSessionLoadReplayIdleGap = Duration.seconds(2);
// Stdout EOF and stderr EOF are independent notifications. Give an already
// failed startup a short window to drain its final diagnostic, but never wait
// indefinitely for a child (or an inherited pipe) that keeps stderr open.
const startupStderrFailureDrainTimeout = Duration.millis(250);

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** A prepared provider environment must not be merged with process.env. */
  readonly extendEnv?: boolean;
}

export interface AcpSessionRuntimeOptions {
  readonly spawn: AcpSpawnInput;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  /** Acknowledge an advertised resume/load RPC before adopting a native conversation. */
  readonly resumeSessionPolicy?: "acknowledged";
  readonly sessionLoadTimeout?: Duration.Input;
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  /** Accept the standard option snapshot only from this exact ready session. */
  readonly observeSessionConfigUpdates?: boolean;
  /** Preserve exact ACP tool creation and status changes for live work logs. */
  readonly observeToolLifecycle?: boolean;
  /** Some providers send resource descriptors without changing the tool's
   * status, title or text. Admit only explicitly recognized fresh payloads. */
  readonly shouldEmitRawToolOutput?: (output: unknown) => boolean;
  /** Whether updates to existing tools end assistant segments. New tool calls always do. */
  readonly splitAssistantOnToolUpdates?: boolean;
  /** Skip client-side `configOptions` allowlist checking so `local_restore` resume can switch to live catalog values. */
  readonly validateConfigOptionValues?: boolean;
  /** Retain a bounded FIFO of completed tool calls so trailing updates (e.g., diffs/locations) merge and emit. */
  readonly retainCompletedToolCallUpdates?: boolean;
  /** Antigravity joins the results of overlapping prompt requests in one session. */
  readonly allowOverlappingPrompts?: boolean;
  readonly clientInfo: {
    readonly name: string;
    readonly version: string;
  };
  /**
   * Selects authentication only after the agent has advertised its methods.
   * Providers must never guess a private method identifier before initialize.
   */
  readonly authMethodId:
    | string
    | ((
        initializeResult: EffectAcpSchema.InitializeResponse,
      ) => Effect.Effect<string | undefined, EffectAcpErrors.AcpError>);
  /** Optional discovery metadata for providers that advertise commands at
   * initialize. Consult only after successful startup and only in the absence
   * of a session catalogue. A live empty catalogue explicitly withdraws it. */
  readonly initialCommands?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
  ) => ReadonlyArray<AcpAvailableCommand>;
  /** Extension-owned authentication executes before any native conversation is
   * loaded. A native store may resolve a durable resume target only after
   * authentication. It cannot redirect an explicit caller-supplied target. */
  readonly beforeSession?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
    request: (method: string, payload: unknown) => Effect.Effect<unknown, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<
    void | { readonly cwd: string; readonly resumeSessionId?: string },
    EffectAcpErrors.AcpError
  >;
  /** Providers with a native completion fence keep the prompt RPC until cancellation settles. */
  readonly cancelPromptLocally?: boolean;
  readonly mcpServers?:
    | ReadonlyArray<EffectAcpSchema.McpServer>
    | ((
        initializeResult: EffectAcpSchema.InitializeResponse,
      ) => ReadonlyArray<EffectAcpSchema.McpServer>);
  /** Optional provider-specific `_meta` attached to `session/new`, `session/resume`, and `session/load`. */
  readonly sessionMeta?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
  ) => Record<string, unknown> | undefined;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
  /**
   * Classifies bounded stderr emitted while the child is starting. The raw
   * bytes are drained regardless, but are never logged by this runtime. This
   * hook exists for providers such as Grok Build whose CLI can report that a
   * requested security policy failed and then continue in a weaker mode.
   */
  readonly classifyStartupStderr?: (boundedStderr: string) => EffectAcpErrors.AcpError | undefined;
}

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
}

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly authenticateResult?: EffectAcpSchema.AuthenticateResponse | undefined;
  readonly sessionSetupResult:
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse;
  readonly modelConfigId: string | undefined;
}

export class AcpSessionRuntime extends Context.Service<
  AcpSessionRuntime,
  {
    /**
     * Registers a handler for `session/request_permission`.
     * @see https://agentclientprotocol.com/protocol/schema#session/request_permission
     */
    readonly handleRequestPermission: EffectAcpClient.AcpClient["Service"]["handleRequestPermission"];
    /**
     * Registers a handler for `session/elicitation`.
     * @see https://agentclientprotocol.com/protocol/schema#session/elicitation
     */
    readonly handleElicitation: EffectAcpClient.AcpClient["Service"]["handleElicitation"];
    /**
     * Registers a handler for `fs/read_text_file`.
     * @see https://agentclientprotocol.com/protocol/schema#fs/read_text_file
     */
    readonly handleReadTextFile: EffectAcpClient.AcpClient["Service"]["handleReadTextFile"];
    /**
     * Registers a handler for `fs/write_text_file`.
     * @see https://agentclientprotocol.com/protocol/schema#fs/write_text_file
     */
    readonly handleWriteTextFile: EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"];
    /**
     * Registers a handler for `terminal/create`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/create
     */
    readonly handleCreateTerminal: EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"];
    /**
     * Registers a handler for `terminal/output`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/output
     */
    readonly handleTerminalOutput: EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"];
    /**
     * Registers a handler for `terminal/wait_for_exit`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/wait_for_exit
     */
    readonly handleTerminalWaitForExit: EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"];
    /**
     * Registers a handler for `terminal/kill`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/kill
     */
    readonly handleTerminalKill: EffectAcpClient.AcpClient["Service"]["handleTerminalKill"];
    /**
     * Registers a handler for `terminal/release`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/release
     */
    readonly handleTerminalRelease: EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"];
    /**
     * Registers a handler for `session/update`.
     * @see https://agentclientprotocol.com/protocol/schema#session/update
     */
    readonly handleSessionUpdate: EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"];
    /**
     * Registers a handler for `session/elicitation/complete`.
     * @see https://agentclientprotocol.com/protocol/schema#session/elicitation/complete
     */
    readonly handleElicitationComplete: EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"];
    /**
     * Registers a fallback extension request handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleUnknownExtRequest: EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"];
    /**
     * Registers a fallback extension notification handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleUnknownExtNotification: EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"];
    /**
     * Registers a typed extension request handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleExtRequest: EffectAcpClient.AcpClient["Service"]["handleExtRequest"];
    /**
     * Registers a typed extension notification handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleExtNotification: EffectAcpClient.AcpClient["Service"]["handleExtNotification"];
    /**
     * Initializes the ACP connection, authenticates, and loads, resumes, or creates the session.
     * Concurrent calls share the same in-flight startup and a failed startup may be retried.
     */
    /** Observation of this exact owned child, never a PID-based liveness guess. */
    readonly awaitExit?: Effect.Effect<number, EffectAcpErrors.AcpError>;
    readonly start: () => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    /** Stream of parsed ACP session events emitted after startup. */
    readonly getEvents: () => Stream.Stream<AcpSessionRuntimeEvent, never>;
    /** Waits until the current event consumer has processed every queued event. */
    readonly drainEvents: Effect.Effect<void>;
    /** Closes any active assistant segment, then drains through that completion event. */
    readonly finishPromptEvents: Effect.Effect<void>;
    /** Latest configuration options observed from session setup and configuration writes. */
    readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
    /** Latest provider-advertised slash-command catalog. */
    readonly getAvailableCommands: Effect.Effect<ReadonlyArray<AcpAvailableCommand>>;
    /**
     * Sends a prompt turn to the active session.
     * @see https://agentclientprotocol.com/protocol/schema#session/prompt
     */
    readonly prompt: (
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    /** The adapter owns grouped settlement. Each admitted follow-up separates the transcript. */
    readonly promptInGroup?: (
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
      admission: EffectAcpProtocol.AcpRequestQueueAdmission & {
        readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
        readonly isFollowUp: boolean;
        /** A command is valid only while this session still advertises it. */
        readonly requiredCommand?: string;
      },
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    /**
     * Sends a real ACP `session/cancel` notification for the active session.
     * @see https://agentclientprotocol.com/protocol/schema#session/cancel
     */
    readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
    /**
     * Updates a session configuration option and the runtime configuration snapshot.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setConfigOption: (
      configId: string,
      value: string | boolean,
    ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
    /**
     * Selects the base model through the negotiated model configuration option.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    /**
     * Selects the active model through the unstable ACP `session/set_model` capability.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_model
     */
    readonly setSessionModel: (
      modelId: string,
    ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
    /**
     * Sends a generic ACP extension request and records it through the request logger.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly request: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
    /**
     * Sends a generic ACP extension notification.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly notify: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  }
>()("cafecode/provider/acp/AcpSessionRuntime") {}

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
}

interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

export const make = (
  options: AcpSessionRuntimeOptions,
): Effect.Effect<
  AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeScope = yield* Scope.Scope;
    // A provider can emit updates faster than the projection can consume them.
    // Backpressure here bounds memory during long-running or pathological turns.
    const eventQueue = yield* Queue.bounded<AcpSessionRuntimeEvent>(2_048);
    const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallState>());
    const completedToolCallsRef = yield* Ref.make(new Map<string, AcpToolCallState>());
    const assistantItemRuntimeId = yield* nextUUIDv4;
    const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({ nextSegmentIndex: 0 });
    // Grouped prompts share one ACP stream. The transport marks the boundary
    // synchronously, but only the ordered reader should put it between chunks.
    // This also coalesces consecutive steers without output into one break.
    let pendingFollowUpBoundary = false;
    const configOptionsRef = yield* Ref.make(sessionConfigOptionsFromSetup(undefined));
    // session/set_model returns no config snapshot. The previous selectors
    // can still identify the negotiated controls, but their cached values
    // cannot acknowledge a write on another model. Require a full native
    // response before resuming the same-value optimization.
    let modelChangedSinceConfigRead = false;
    // Keep a small number of early announcements separate until session/new
    // identifies the root. A later child cannot overwrite even an empty root list.
    const availableCommandsRef = yield* Ref.make<
      ReadonlyMap<string, ReadonlyArray<AcpAvailableCommand>>
    >(new Map());
    const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
    const promptSerializationSemaphore = yield* Semaphore.make(1);
    const activePromptFiberRef = yield* Ref.make<
      Option.Option<Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>>
    >(Option.none());
    const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());

    const logRequest = (event: AcpSessionRequestLogEvent) =>
      options.requestLogger ? options.requestLogger(event) : Effect.void;

    const runLoggedRequest = <A>(
      method: string,
      payload: unknown,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      logRequest({ method, payload, status: "started" }).pipe(
        Effect.flatMap(() =>
          effect.pipe(
            Effect.tap((result) =>
              logRequest({
                method,
                payload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method,
                payload,
                status: "failed",
                cause,
              }),
            ),
          ),
        ),
      );

    const child = yield* spawner
      .spawn(
        ChildProcess.make(options.spawn.command, options.spawn.args, {
          ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
          ...(options.spawn.env
            ? { env: options.spawn.env, extendEnv: options.spawn.extendEnv ?? true }
            : {}),
          // ACP is a structured stdio protocol. Shell expansion would make
          // custom paths and arguments command-injection surfaces.
          shell: false,
        }),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpSpawnError({
              command: options.spawn.command,
              cause,
            }),
        ),
      );

    // Child stderr is not part of ACP's stdout protocol, but it still has to be
    // consumed for the lifetime of the process or a chatty provider can block
    // once the OS pipe fills. Keep only a small startup tail when a provider
    // needs to detect a fail-open security warning; never expose or log it.
    const startupStderrFailure = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
    const startupStderrDrained = yield* Deferred.make<void>();
    let startupStderrTail = "";
    let inspectStartupStderr = options.classifyStartupStderr !== undefined;
    const maxStartupStderrCharacters = 8 * 1024;
    const inspectStartupStderrChunk = (chunk: string, flushPartialLine = false) =>
      Effect.gen(function* () {
        if (!inspectStartupStderr || !options.classifyStartupStderr) return;
        // Classify complete lines so a warning prefix in one OS read cannot
        // permanently hide a more specific reason arriving in the next read.
        // Process large chunks in bounded pieces, preserving overlap in the
        // rolling tail so a split marker remains recognizable. An oversized
        // unterminated line is still classified at the cap: withholding a
        // newline must not turn a fail-closed warning into a successful start.
        for (let offset = 0; offset < chunk.length; offset += maxStartupStderrCharacters / 2) {
          startupStderrTail =
            `${startupStderrTail}${chunk.slice(offset, offset + maxStartupStderrCharacters / 2)}`.slice(
              -maxStartupStderrCharacters,
            );
          const lastNewline = startupStderrTail.lastIndexOf("\n");
          const completeLines =
            startupStderrTail.length === maxStartupStderrCharacters
              ? startupStderrTail
              : lastNewline >= 0
                ? startupStderrTail.slice(0, lastNewline + 1)
                : "";
          const failure = completeLines && options.classifyStartupStderr(completeLines);
          if (failure) yield* Deferred.fail(startupStderrFailure, failure);
        }
        if (flushPartialLine && startupStderrTail.length > 0) {
          const failure = options.classifyStartupStderr(startupStderrTail);
          if (failure) yield* Deferred.fail(startupStderrFailure, failure);
        }
      });
    const failIfStartupStderrWasClassified = Effect.gen(function* () {
      if (yield* Deferred.isDone(startupStderrFailure)) {
        return yield* Deferred.await(startupStderrFailure);
      }
    });
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) => inspectStartupStderrChunk(chunk)),
      // The ACP transport owns process-exit reporting. A stderr read failure is
      // therefore drained here without creating a second, racing error path.
      Effect.catchCause(() => Effect.void),
      Effect.ensuring(
        inspectStartupStderrChunk("", true).pipe(
          Effect.andThen(Deferred.succeed(startupStderrDrained, undefined)),
        ),
      ),
      Effect.forkIn(runtimeScope),
    );

    const acpContext = yield* Layer.build(
      EffectAcpClient.layerChildProcess(child, {
        ...(options.protocolLogging?.logIncoming !== undefined
          ? { logIncoming: options.protocolLogging.logIncoming }
          : {}),
        ...(options.protocolLogging?.logOutgoing !== undefined
          ? { logOutgoing: options.protocolLogging.logOutgoing }
          : {}),
        ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
      }),
    ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

    const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

    yield* acp.handleSessionUpdate((notification) =>
      Effect.gen(function* () {
        // Some agents publish their command catalog while `session/new` is
        // still resolving. Capture that state before the normal Started gate;
        // streaming content/tool updates remain gated to the bound session.
        if (notification.update.sessionUpdate === "available_commands_update") {
          const commandsEvent = parseSessionUpdateEvent(notification).events.find(
            (event) => event._tag === "AvailableCommandsChanged",
          );
          const owner = yield* Ref.get(startStateRef);
          if (
            commandsEvent?._tag === "AvailableCommandsChanged" &&
            !sessionUpdateIsReplay(notification) &&
            (owner._tag === "Starting" ||
              (owner._tag === "Started" && notification.sessionId === owner.result.sessionId))
          ) {
            // Bind even an early catalogue to the session that sent it.
            // Child/replayed commands must not replace the root's current menu.
            yield* Ref.update(availableCommandsRef, (current) => {
              if (owner._tag === "Started")
                return new Map([[notification.sessionId, commandsEvent.commands]]);
              if (current.size >= 8 && !current.has(notification.sessionId)) return current;
              return new Map(current).set(notification.sessionId, commandsEvent.commands);
            });
          }
        }
        const gate = yield* Ref.get(sessionLoadGateRef);
        if (Option.isSome(gate) && gate.value.active) {
          const lastActivityAtMillis = yield* Clock.currentTimeMillis;
          yield* Ref.set(
            sessionLoadGateRef,
            Option.some({
              ...gate.value,
              lastActivityAtMillis,
            }),
          );
          return;
        }
        if (sessionUpdateIsReplay(notification)) {
          return;
        }
        const startState = yield* Ref.get(startStateRef);
        // One runtime projects one root ACP session. Child-session updates need
        // explicit lineage routing and must never be flattened into this stream.
        if (
          startState._tag !== "Started" ||
          notification.sessionId !== startState.result.sessionId
        ) {
          return;
        }
        if (options.observeSessionConfigUpdates) {
          const update = notification.update;
          if (update.sessionUpdate === "config_option_update") {
            yield* Ref.set(configOptionsRef, update.configOptions);
            const modes = update.configOptions.filter((option) => option.category === "mode");
            const mode = modes.length === 1 ? modes[0] : undefined;
            yield* Queue.offer(eventQueue, {
              _tag: "SessionConfigurationChanged",
              modeId: mode?.type === "select" ? mode.currentValue : undefined,
            });
          } else if (update.sessionUpdate === "current_mode_update") {
            // The mode notification is live session evidence even on peers
            // that also expose mode through their configuration selector.
            yield* Ref.update(configOptionsRef, (current) =>
              current.map((option) =>
                option.category === "mode" && option.type === "select"
                  ? { ...option, currentValue: update.currentModeId }
                  : option,
              ),
            );
            yield* Queue.offer(eventQueue, {
              _tag: "SessionConfigurationChanged",
              modeId: update.currentModeId,
            });
          }
        }
        if (pendingFollowUpBoundary) {
          // Leave already queued deltas on the old item, even under backpressure.
          // A replay or child update cannot consume this flag. If there is no
          // further output, finishPromptEvents closes the item as usual.
          pendingFollowUpBoundary = false;
          yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
        }
        yield* handleSessionUpdate({
          queue: eventQueue,
          toolCallsRef,
          completedToolCallsRef,
          assistantSegmentRef,
          assistantItemRuntimeId,
          observeToolLifecycle: options.observeToolLifecycle === true,
          shouldEmitRawToolOutput: options.shouldEmitRawToolOutput,
          splitAssistantOnToolUpdates: options.splitAssistantOnToolUpdates !== false,
          retainCompletedToolCallUpdates: options.retainCompletedToolCallUpdates === true,
          params: notification,
        });
      }),
    );
    const initializeClientCapabilities = {
      fs: {
        readTextFile: false,
        writeTextFile: false,
        ...options.clientCapabilities?.fs,
      },
      terminal: options.clientCapabilities?.terminal ?? false,
      ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
      ...(options.clientCapabilities?.elicitation
        ? { elicitation: options.clientCapabilities.elicitation }
        : {}),
      ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
    } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

    const getStartedState = Effect.gen(function* () {
      const state = yield* Ref.get(startStateRef);
      if (state._tag === "Started") {
        return state.result;
      }
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP session runtime has not been started",
        cause: "ACP session runtime has not been started",
      });
    });

    const validateConfigOptionValue = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const configOption = findSessionConfigOption(yield* Ref.get(configOptionsRef), configId);
        if (!configOption) {
          return;
        }
        if (configOption.type === "boolean") {
          if (typeof value === "boolean") {
            return;
          }
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
            data: {
              configId: configOption.id,
              expectedType: "boolean",
              receivedValue: value,
            },
          });
        }
        if (typeof value !== "string") {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
            data: {
              configId: configOption.id,
              expectedType: "string",
              receivedValue: value,
            },
          });
        }
        if (options.validateConfigOptionValues === false) {
          return;
        }
        const allowedValues = collectSessionConfigOptionValues(configOption);
        if (allowedValues.includes(value)) {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
          data: {
            configId: configOption.id,
            allowedValues,
            receivedValue: value,
          },
        });
      });

    const updateConfigOptions = (
      response:
        | EffectAcpSchema.SetSessionConfigOptionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ): Effect.Effect<void> => Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(response));

    const setConfigOption = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
      validateConfigOptionValue(configId, value).pipe(
        Effect.flatMap(() => getStartedState),
        Effect.flatMap((started) =>
          Ref.get(configOptionsRef).pipe(
            Effect.flatMap((configOptions) => {
              const existing = findSessionConfigOption(configOptions, configId);
              if (
                !modelChangedSinceConfigRead &&
                existing &&
                configOptionCurrentValueMatches(existing, value)
              ) {
                return Effect.succeed({
                  configOptions,
                } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
              }
              const requestPayload =
                typeof value === "boolean"
                  ? ({
                      sessionId: started.sessionId,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: started.sessionId,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              return runLoggedRequest(
                "session/set_config_option",
                requestPayload,
                acp.agent.setSessionConfigOption(requestPayload),
              ).pipe(
                Effect.tap((response) => updateConfigOptions(response)),
                Effect.tap(() =>
                  Effect.sync(() => {
                    modelChangedSinceConfigRead = false;
                  }),
                ),
              );
            }),
          ),
        ),
      );

    const startOnceBase = Effect.gen(function* () {
      const initializePayload = {
        protocolVersion: 1,
        clientCapabilities: initializeClientCapabilities,
        clientInfo: options.clientInfo,
      } satisfies EffectAcpSchema.InitializeRequest;

      const initializeResult = yield* runLoggedRequest(
        "initialize",
        initializePayload,
        acp.agent.initialize(initializePayload),
      );

      const authMethodId =
        typeof options.authMethodId === "string"
          ? options.authMethodId
          : yield* options.authMethodId(initializeResult);

      let authenticateResult: EffectAcpSchema.AuthenticateResponse | undefined;
      if (authMethodId !== undefined) {
        const authenticatePayload = {
          methodId: authMethodId,
        } satisfies EffectAcpSchema.AuthenticateRequest;

        authenticateResult = yield* runLoggedRequest(
          "authenticate",
          authenticatePayload,
          acp.agent.authenticate(authenticatePayload),
        );
      }
      const target = options.beforeSession
        ? yield* options.beforeSession(initializeResult, acp.raw.request)
        : undefined;
      const sessionCwd = target?.cwd ?? options.cwd;
      const resolved = target?.resumeSessionId;
      if (
        resolved !== undefined &&
        (!resolved ||
          options.resumeSessionPolicy !== "acknowledged" ||
          (options.resumeSessionId !== undefined && options.resumeSessionId !== resolved))
      ) {
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          "The resolved ACP conversation does not match the requested session.",
        );
      }
      const acknowledgedId = resolved ?? options.resumeSessionId;
      const sessionMeta = options.sessionMeta?.(initializeResult);
      const resolvedMcpServers =
        typeof options.mcpServers === "function"
          ? options.mcpServers(initializeResult)
          : (options.mcpServers ?? []);

      let sessionId: string;
      let sessionSetupResult:
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse;
      if (acknowledgedId && options.resumeSessionPolicy === "acknowledged") {
        const capabilities = initializeResult.agentCapabilities;
        sessionId = acknowledgedId;
        const payload = {
          sessionId,
          cwd: sessionCwd,
          mcpServers: resolvedMcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        } satisfies EffectAcpSchema.ResumeSessionRequest;
        // Resume avoids history replay. When only load is supported, updates
        // received while the runtime is Starting are never projected as new
        // content. Neither silence after replay nor a failed RPC proves that
        // the requested conversation was adopted.
        if (capabilities?.sessionCapabilities?.resume != null) {
          sessionSetupResult = yield* runLoggedRequest(
            "session/resume",
            payload,
            acp.agent.resumeSession(payload),
          );
        } else if (capabilities?.loadSession === true) {
          sessionSetupResult = yield* runLoggedRequest(
            "session/load",
            payload,
            acp.agent.loadSession(payload),
          );
        } else {
          return yield* EffectAcpErrors.AcpRequestError.invalidParams(
            "The ACP provider cannot resume this conversation.",
          );
        }
      } else if (
        options.resumeSessionId &&
        initializeResult.agentCapabilities?.sessionCapabilities?.resume != null
      ) {
        sessionId = options.resumeSessionId;
        const resumePayload = {
          sessionId,
          cwd: sessionCwd,
          mcpServers: resolvedMcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        } satisfies EffectAcpSchema.ResumeSessionRequest;
        sessionSetupResult = yield* runLoggedRequest(
          "session/resume",
          resumePayload,
          acp.agent.resumeSession(resumePayload),
        );
      } else if (options.resumeSessionId) {
        const loadPayload = {
          sessionId: options.resumeSessionId,
          cwd: sessionCwd,
          mcpServers: resolvedMcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        } satisfies EffectAcpSchema.LoadSessionRequest;
        const sessionLoadTimeout = Duration.fromInputUnsafe(
          options.sessionLoadTimeout ?? defaultSessionLoadTimeout,
        );
        const sessionLoadReplayIdleGap = Duration.fromInputUnsafe(
          options.sessionLoadReplayIdleGap ?? defaultSessionLoadReplayIdleGap,
        );

        yield* Ref.set(
          sessionLoadGateRef,
          Option.some({
            active: true,
            lastActivityAtMillis: undefined,
            idleGap: sessionLoadReplayIdleGap,
            initializeResult,
          }),
        );

        sessionId = options.resumeSessionId;
        sessionSetupResult = yield* Effect.gen(function* () {
          yield* logRequest({
            method: "session/load",
            payload: loadPayload,
            status: "started",
          });

          const idleFiber = yield* waitForSessionLoadReplayIdle({
            gateRef: sessionLoadGateRef,
          }).pipe(Effect.forkIn(runtimeScope));
          const loaded = yield* Effect.raceFirst(
            acp.agent.loadSession(loadPayload),
            Fiber.join(idleFiber),
          ).pipe(
            Effect.ensuring(Fiber.interrupt(idleFiber).pipe(Effect.ignore)),
            Effect.timeoutOption(sessionLoadTimeout),
            Effect.flatMap((result) =>
              Option.match(result, {
                onNone: () =>
                  Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      operation: "call-rpc",
                      method: "session/load",
                      detail: "session/load timed out waiting for RPC response or replay idle gap",
                      cause: undefined,
                    }),
                  ),
                onSome: Effect.succeed,
              }),
            ),
            Effect.tap((result) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "failed",
                cause,
              }),
            ),
          );

          return loaded;
        }).pipe(Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none())));
      } else {
        const createPayload = {
          cwd: sessionCwd,
          mcpServers: resolvedMcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        } satisfies EffectAcpSchema.NewSessionRequest;
        const created = yield* runLoggedRequest(
          "session/new",
          createPayload,
          acp.agent.createSession(createPayload),
        );
        sessionId = created.sessionId;
        sessionSetupResult = created;
      }

      yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

      const nextState = {
        sessionId,
        initializeResult,
        ...(authenticateResult !== undefined ? { authenticateResult } : {}),
        sessionSetupResult,
        modelConfigId: extractModelConfigId(sessionSetupResult),
      } satisfies AcpStartedState;
      return nextState;
    });

    const startOnce = options.classifyStartupStderr
      ? Effect.raceFirst(
          startOnceBase.pipe(
            Effect.catchCause((cause) => {
              // Cancellation and conclusive RPC failures remain immediate.
              // Otherwise stdout/process exit can win the race while a security warning is still buffered
              // on stderr; prefer its classified, provider-safe failure once
              // the drain completes or its short deadline expires.
              const transportFailure = cause.reasons.some(
                (reason) =>
                  Cause.isFailReason(reason) &&
                  (reason.error._tag === "AcpTransportError" ||
                    reason.error._tag === "AcpProcessExitedError" ||
                    reason.error._tag === "AcpInputStreamEndedError"),
              );
              if (Cause.hasInterrupts(cause) || !transportFailure) {
                return Effect.failCause(cause);
              }
              return Deferred.await(startupStderrDrained).pipe(
                Effect.timeoutOption(startupStderrFailureDrainTimeout),
                Effect.andThen(inspectStartupStderrChunk("", true)),
                Effect.andThen(failIfStartupStderrWasClassified),
                Effect.andThen(Effect.failCause(cause)),
              );
            }),
            // The warning is emitted before Grok starts its ACP loop. Yield a
            // few scheduler turns after session setup so the independent
            // stderr drain can observe bytes already in its OS pipe without
            // introducing a test-clock or wall-clock startup delay.
            Effect.tap(() =>
              Effect.gen(function* () {
                for (let attempt = 0; attempt < 8; attempt += 1) {
                  yield* Effect.yieldNow;
                }
              }),
            ),
            // A provider need not terminate its last stderr line. Flush that
            // bounded tail before success, without waiting for stderr EOF or
            // adding a timer to the normal successful startup path.
            Effect.tap(() => inspectStartupStderrChunk("", true)),
            Effect.tap(() => failIfStartupStderrWasClassified),
            Effect.tap(() =>
              Effect.sync(() => {
                inspectStartupStderr = false;
                startupStderrTail = "";
              }),
            ),
          ),
          Deferred.await(startupStderrFailure),
        )
      : startOnceBase;

    const start = Effect.gen(function* () {
      const deferred = yield* Deferred.make<
        AcpSessionRuntimeStartResult,
        EffectAcpErrors.AcpError
      >();
      const effect = yield* Ref.modify(startStateRef, (state) => {
        switch (state._tag) {
          case "Started":
            return [Effect.succeed(state.result), state] as const;
          case "Starting":
            return [Deferred.await(state.deferred), state] as const;
          case "NotStarted":
            return [
              Ref.set(availableCommandsRef, new Map()).pipe(
                Effect.andThen(startOnce),
                Effect.tap((result) =>
                  Ref.set(startStateRef, { _tag: "Started", result }).pipe(
                    Effect.andThen(Deferred.succeed(deferred, result)),
                  ),
                ),
                Effect.onError((cause) =>
                  Deferred.failCause(deferred, cause).pipe(
                    Effect.andThen(Ref.set(startStateRef, { _tag: "NotStarted" })),
                  ),
                ),
              ),
              { _tag: "Starting", deferred } satisfies AcpStartState,
            ] as const;
        }
      });
      return yield* effect;
    });

    const drainEvents = Effect.gen(function* () {
      const acknowledge = yield* Deferred.make<void>();
      yield* Queue.offer(eventQueue, {
        _tag: "EventStreamBarrier",
        acknowledge,
      });
      yield* Deferred.await(acknowledge);
    });

    return {
      handleRequestPermission: acp.handleRequestPermission,
      handleElicitation: acp.handleElicitation,
      handleReadTextFile: acp.handleReadTextFile,
      handleWriteTextFile: acp.handleWriteTextFile,
      handleCreateTerminal: acp.handleCreateTerminal,
      handleTerminalOutput: acp.handleTerminalOutput,
      handleTerminalWaitForExit: acp.handleTerminalWaitForExit,
      handleTerminalKill: acp.handleTerminalKill,
      handleTerminalRelease: acp.handleTerminalRelease,
      handleSessionUpdate: acp.handleSessionUpdate,
      handleElicitationComplete: acp.handleElicitationComplete,
      handleUnknownExtRequest: acp.handleUnknownExtRequest,
      handleUnknownExtNotification: acp.handleUnknownExtNotification,
      handleExtRequest: acp.handleExtRequest,
      handleExtNotification: acp.handleExtNotification,
      start: () => start,
      getEvents: () => Stream.fromQueue(eventQueue),
      drainEvents,
      finishPromptEvents: closeActiveAssistantSegment({
        queue: eventQueue,
        assistantSegmentRef,
      }).pipe(Effect.andThen(drainEvents)),
      getConfigOptions: Ref.get(configOptionsRef),
      ...(options.allowOverlappingPrompts === true
        ? {
            promptInGroup: (payload, admission) =>
              Effect.gen(function* () {
                const started = yield* getStartedState;
                const request = { ...payload, sessionId: started.sessionId };
                return yield* acp.raw
                  .request("session/prompt", request, {
                    onQueued: () => {
                      // Only a successful transport offer can split an open
                      // reply. The RPC can settle before or after the next
                      // delta, and neither event proves provider consumption.
                      pendingFollowUpBoundary = admission.isFollowUp;
                      return admission.onQueued();
                    },
                    // Native mode notifications update this ref ahead of the
                    // adapter's event consumer. Fence that gap at queue admission.
                    isCurrent: () =>
                      admission.configOptions === Ref.getUnsafe(configOptionsRef) &&
                      (admission.requiredCommand === undefined ||
                        Ref.getUnsafe(availableCommandsRef)
                          .get(started.sessionId)
                          ?.some((command) => command.name === admission.requiredCommand) ===
                          true) &&
                      admission.isCurrent(),
                  })
                  .pipe(
                    Effect.flatMap((value) =>
                      decodeGroupedPrompt(value).pipe(
                        Effect.mapError((cause) =>
                          EffectAcpErrors.AcpProtocolParseError.fromSchemaError(
                            "decode-wire-message",
                            "session/prompt",
                            cause,
                          ),
                        ),
                        Effect.map(({ stopReason, usage }) => {
                          // Optional usage is telemetry. A malformed sample must
                          // not turn a successful prompt into a delivery failure.
                          const tokens = decodeGroupedUsage(usage);
                          return Option.isSome(tokens)
                            ? { stopReason, usage: tokens.value }
                            : { stopReason };
                        }),
                      ),
                    ),
                  );
              }),
          }
        : {}),
      getAvailableCommands: Effect.gen(function* () {
        const state = yield* Ref.get(startStateRef);
        if (state._tag !== "Started") return [];
        const updates = yield* Ref.get(availableCommandsRef);
        return (
          updates.get(state.result.sessionId) ??
          options.initialCommands?.(state.result.initializeResult) ??
          []
        );
      }),
      prompt: (payload) =>
        promptSerializationSemaphore.withPermit(
          Effect.gen(function* () {
            const started = yield* getStartedState;
            yield* closeActiveAssistantSegment({
              queue: eventQueue,
              assistantSegmentRef,
            });
            const requestPayload = {
              sessionId: started.sessionId,
              ...payload,
            } satisfies EffectAcpSchema.PromptRequest;
            const cancelledResponse = {
              stopReason: "cancelled",
            } satisfies EffectAcpSchema.PromptResponse;
            const promptRpcFiber = yield* runLoggedRequest(
              "session/prompt",
              requestPayload,
              acp.agent.prompt(requestPayload),
            ).pipe(Effect.forkIn(runtimeScope));
            yield* Ref.set(activePromptFiberRef, Option.some(promptRpcFiber));
            return yield* Fiber.join(promptRpcFiber).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.succeed(cancelledResponse)
                  : Effect.failCause(cause),
              ),
              Effect.ensuring(
                Effect.gen(function* () {
                  yield* Fiber.interrupt(promptRpcFiber).pipe(Effect.ignore);
                  yield* Ref.set(activePromptFiberRef, Option.none());
                }),
              ),
              Effect.tap(() =>
                closeActiveAssistantSegment({
                  queue: eventQueue,
                  assistantSegmentRef,
                }),
              ),
            );
          }),
        ),
      cancel: getStartedState.pipe(
        Effect.flatMap((started) =>
          Effect.gen(function* () {
            // ACP cancellation is a notification, so the only delivery
            // boundary available to the client is completion of the transport
            // write. Send it before interrupting the local prompt RPC fiber.
            // Interrupting first can remove the pending prompt and let callers
            // close the owned process before `session/cancel` ever reaches the
            // agent, which leaves provider-side tools running after Cafe has
            // reported the turn as stopped.
            yield* acp.agent.cancel({ sessionId: started.sessionId });
            const activePromptFiber = yield* Ref.get(activePromptFiberRef);
            if (options.cancelPromptLocally !== false && Option.isSome(activePromptFiber)) {
              yield* Fiber.interrupt(activePromptFiber.value).pipe(Effect.ignore);
            }
          }),
        ),
      ),
      awaitExit: child.exitCode.pipe(
        Effect.map((code) => Number(code)),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpTransportError({
              detail: "Could not observe the owned ACP child.",
              cause,
            }),
        ),
      ),
      setConfigOption,
      setModel: (model) =>
        getStartedState.pipe(
          Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
          Effect.asVoid,
        ),
      setSessionModel: (modelId) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId: started.sessionId,
              modelId,
            } satisfies EffectAcpSchema.SetSessionModelRequest;
            return runLoggedRequest(
              "session/set_model",
              requestPayload,
              acp.agent.setSessionModel(requestPayload),
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  modelChangedSinceConfigRead = true;
                }),
              ),
            );
          }),
        ),
      request: (method, payload) =>
        runLoggedRequest(method, payload, acp.raw.request(method, payload)),
      notify: acp.raw.notify,
    } satisfies AcpSessionRuntime["Service"];
  });

export const layer = (
  options: AcpSessionRuntimeOptions,
): Layer.Layer<
  AcpSessionRuntime,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner
> => Layer.effect(AcpSessionRuntime, make(options));

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

const COMPLETED_TOOL_CALL_CACHE_LIMIT = 128;

function recordCompletedToolCall(
  map: Map<string, AcpToolCallState>,
  toolCall: AcpToolCallState,
): Map<string, AcpToolCallState> {
  const next = new Map(map);
  next.delete(toolCall.toolCallId);
  while (next.size >= COMPLETED_TOOL_CALL_CACHE_LIMIT) {
    const oldestKey = next.keys().next().value;
    if (oldestKey === undefined) break;
    next.delete(oldestKey);
  }
  next.set(toolCall.toolCallId, toolCall);
  return next;
}

const handleSessionUpdate = ({
  queue,
  toolCallsRef,
  completedToolCallsRef,
  assistantSegmentRef,
  assistantItemRuntimeId,
  observeToolLifecycle,
  shouldEmitRawToolOutput,
  splitAssistantOnToolUpdates,
  retainCompletedToolCallUpdates,
  params,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly toolCallsRef: Ref.Ref<Map<string, AcpToolCallState>>;
  readonly completedToolCallsRef: Ref.Ref<Map<string, AcpToolCallState>>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly assistantItemRuntimeId: string;
  readonly observeToolLifecycle: boolean;
  readonly shouldEmitRawToolOutput: AcpSessionRuntimeOptions["shouldEmitRawToolOutput"];
  readonly splitAssistantOnToolUpdates: boolean;
  readonly retainCompletedToolCallUpdates: boolean;
  readonly params: EffectAcpSchema.SessionNotification;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const parsed = parseSessionUpdateEvent(params);
    for (const event of parsed.events) {
      if (event._tag === "ToolCallUpdated") {
        const isUpdateNotification = params.update.sessionUpdate === "tool_call_update";
        const previousCompleted = retainCompletedToolCallUpdates
          ? (yield* Ref.get(completedToolCallsRef)).get(event.toolCall.toolCallId)
          : undefined;
        const activePrevious = (yield* Ref.get(toolCallsRef)).get(event.toolCall.toolCallId);
        if (
          retainCompletedToolCallUpdates &&
          isUpdateNotification &&
          !activePrevious &&
          previousCompleted
        ) {
          const hasTrailingPayload =
            event.toolCall.data.content !== undefined ||
            event.toolCall.data.locations !== undefined ||
            event.toolCall.data.rawOutput !== undefined;
          if (!hasTrailingPayload) {
            continue;
          }
          const mergedCompleted = mergeToolCallState(previousCompleted, event.toolCall, {
            appendContent: true,
          });
          yield* Ref.update(completedToolCallsRef, (completed) =>
            recordCompletedToolCall(completed, mergedCompleted),
          );
          if (splitAssistantOnToolUpdates) {
            yield* closeActiveAssistantSegment({ queue, assistantSegmentRef });
          }
          yield* Queue.offer(queue, {
            _tag: "ToolCallUpdated",
            toolCall: mergedCompleted,
            rawPayload: event.rawPayload,
          });
          continue;
        }
        const { previous, merged } = yield* Ref.modify(toolCallsRef, (current) => {
          const previous = current.get(event.toolCall.toolCallId);
          const nextToolCall = mergeToolCallState(previous, event.toolCall);
          const next = new Map(current);
          if (nextToolCall.status === "completed" || nextToolCall.status === "failed") {
            next.delete(nextToolCall.toolCallId);
          } else {
            next.set(nextToolCall.toolCallId, nextToolCall);
          }
          return [{ previous, merged: nextToolCall }, next] as const;
        });
        if (retainCompletedToolCallUpdates) {
          if (merged.status === "completed" || merged.status === "failed") {
            yield* Ref.update(completedToolCallsRef, (completed) =>
              recordCompletedToolCall(completed, merged),
            );
          } else if (params.update.sessionUpdate === "tool_call") {
            yield* Ref.update(completedToolCallsRef, (completed) => {
              if (!completed.has(merged.toolCallId)) return completed;
              const next = new Map(completed);
              next.delete(merged.toolCallId);
              return next;
            });
          }
        }
        const newToolCall = params.update.sessionUpdate === "tool_call" && previous === undefined;
        if (splitAssistantOnToolUpdates || newToolCall) {
          yield* closeActiveAssistantSegment({ queue, assistantSegmentRef });
        }
        const started = observeToolLifecycle && newToolCall;
        if (
          !started &&
          !(observeToolLifecycle && merged.status !== previous?.status) &&
          !shouldEmitRawToolOutput?.(event.toolCall.data.rawOutput) &&
          !shouldEmitToolCallUpdate(previous, merged)
        ) {
          continue;
        }
        yield* Queue.offer(queue, {
          _tag: "ToolCallUpdated",
          toolCall: merged,
          rawPayload: event.rawPayload,
          ...(started ? { started: true } : {}),
        });
        continue;
      }
      if (event._tag === "ContentDelta") {
        if (event.text.trim().length === 0) {
          const assistantSegmentState = yield* Ref.get(assistantSegmentRef);
          if (!assistantSegmentState.activeItemId) {
            continue;
          }
        }
        const itemId = yield* ensureActiveAssistantSegment({
          queue,
          assistantSegmentRef,
          sessionId: params.sessionId,
          assistantItemRuntimeId,
        });
        yield* Queue.offer(queue, {
          ...event,
          itemId,
        });
        continue;
      }
      yield* Queue.offer(queue, event);
    }
  });

function shouldEmitToolCallUpdate(
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
): boolean {
  if (next.status === "completed" || next.status === "failed") {
    return true;
  }
  if (!next.detail) {
    return false;
  }
  return previous === undefined || previous.title !== next.title || previous.detail !== next.detail;
}

const assistantItemId = (sessionId: string, runtimeId: string, segmentIndex: number) =>
  `assistant:${sessionId}:runtime:${runtimeId}:segment:${segmentIndex}`;

const ensureActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
  sessionId,
  assistantItemRuntimeId,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly sessionId: string;
  readonly assistantItemRuntimeId: string;
}) =>
  Ref.modify<AcpAssistantSegmentState, EnsureActiveAssistantSegmentResult>(
    assistantSegmentRef,
    (current) => {
      if (current.activeItemId) {
        return [{ itemId: current.activeItemId }, current] as const;
      }
      const itemId = assistantItemId(sessionId, assistantItemRuntimeId, current.nextSegmentIndex);
      return [
        {
          itemId,
          startedEvent: {
            _tag: "AssistantItemStarted",
            itemId,
          } satisfies Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>,
        },
        {
          nextSegmentIndex: current.nextSegmentIndex + 1,
          activeItemId: itemId,
        } satisfies AcpAssistantSegmentState,
      ] as const;
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.startedEvent
        ? Queue.offer(queue, result.startedEvent).pipe(Effect.as(result.itemId))
        : Effect.succeed(result.itemId),
    ),
  );

const closeActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
}) =>
  Ref.modify(assistantSegmentRef, (current) => {
    if (!current.activeItemId) {
      return [undefined, current] as const;
    }
    return [
      {
        _tag: "AssistantItemCompleted",
        itemId: current.activeItemId,
      } satisfies AcpParsedSessionEvent,
      {
        nextSegmentIndex: current.nextSegmentIndex,
      } satisfies AcpAssistantSegmentState,
    ] as const;
  }).pipe(Effect.flatMap((event) => (event ? Queue.offer(queue, event) : Effect.void)));
