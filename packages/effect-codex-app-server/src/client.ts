import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";

import * as CodexRpc from "./_generated/meta.gen.ts";
import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";
import { normalizeCodexAccountPlanPayload } from "./compatibility.ts";
import { makeCodexCommand, mergePlatformEnvironment } from "./command.ts";
import {
  decodeNotificationPayload,
  decodeOptionalPayload,
  encodeOptionalPayload,
  runHandler,
} from "./_internal/shared.ts";
import { makeChildStdio, makeTerminationError } from "./_internal/stdio.ts";

const DEFAULT_APP_SERVER_FORCE_KILL_AFTER = "2 seconds" as const;
const MAX_NOTIFICATION_DISPATCH_DIAGNOSTIC_LENGTH = 8_000;

function truncateDiagnostic(input: string): string {
  if (input.length <= MAX_NOTIFICATION_DISPATCH_DIAGNOSTIC_LENGTH) {
    return input;
  }
  return `${input.slice(0, MAX_NOTIFICATION_DISPATCH_DIAGNOSTIC_LENGTH)}...<truncated>`;
}

export interface CodexAppServerClientOptions {
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  /**
   * Maximum UTF-8 byte length of one newline-delimited app-server message.
   * The protocol always applies a finite default when this is omitted.
   */
  readonly maxIncomingLineBytes?: number;
  /** Optional lifetime raw-byte budget for bounded readers, including framing/notifications. */
  readonly maxIncomingBytes?: number;
  readonly logger?: (
    event: CodexProtocol.CodexAppServerProtocolLogEvent,
  ) => Effect.Effect<void, never>;
  /**
   * Observe terminal transport failures even when no request is currently
   * awaiting a response. Long-lived notification streams otherwise collapse
   * an oversized or malformed provider message into a later generic process
   * exit, which hides the actionable protocol boundary from diagnostics.
   */
  readonly onTermination?: (error: CodexError.CodexAppServerError) => Effect.Effect<void, never>;
  /** Content-free synchronous native receipt accounting before stream queues. */
  readonly onNotificationReceived?: () => void;
  /** Paired bounded ingress accounting, including pulled batches/partial frames. */
  readonly onIncomingDataReceived?: () => void;
  readonly onIncomingDataProcessed?: (hasIncompleteFrame: boolean) => void;
}

interface CodexAppServerClientRaw {
  readonly notifications: CodexProtocol.CodexAppServerPatchedProtocol["incomingNotifications"];
  readonly requests: CodexProtocol.CodexAppServerPatchedProtocol["incomingRequests"];
  readonly request: CodexProtocol.CodexAppServerPatchedProtocol["request"];
  readonly notify: CodexProtocol.CodexAppServerPatchedProtocol["notify"];
  readonly respond: CodexProtocol.CodexAppServerPatchedProtocol["respond"];
  readonly respondError: CodexProtocol.CodexAppServerPatchedProtocol["respondError"];
}

export interface CodexAppServerClientShape {
  readonly raw: CodexAppServerClientRaw;
  readonly request: <M extends CodexRpc.ClientRequestMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError>;
  readonly notify: <M extends CodexRpc.ClientNotificationMethod>(
    method: M,
    payload: CodexRpc.ClientNotificationParamsByMethod[M],
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly handleServerRequest: <M extends CodexRpc.ServerRequestMethod>(
    method: M,
    handler: (
      payload: CodexRpc.ServerRequestParamsByMethod[M],
      context?: { readonly requestId: string | number },
    ) => Effect.Effect<CodexRpc.ServerRequestResponsesByMethod[M], CodexError.CodexAppServerError>,
  ) => Effect.Effect<void>;
  readonly handleServerNotification: <M extends CodexRpc.ServerNotificationMethod>(
    method: M,
    handler: (
      payload: CodexRpc.ServerNotificationParamsByMethod[M],
    ) => Effect.Effect<void, CodexError.CodexAppServerError>,
  ) => Effect.Effect<void>;
  readonly handleUnknownServerRequest: (
    handler: (
      method: string,
      params: unknown,
    ) => Effect.Effect<unknown, CodexError.CodexAppServerError>,
  ) => Effect.Effect<void>;
  readonly handleUnknownServerNotification: (
    handler: (
      method: string,
      params: unknown,
    ) => Effect.Effect<void, CodexError.CodexAppServerError>,
  ) => Effect.Effect<void>;
}

export class CodexAppServerClient extends Context.Service<
  CodexAppServerClient,
  CodexAppServerClientShape
>()("effect-codex-app-server/CodexAppServerClient") {}

type ServerRequestHandler = (
  payload: unknown,
  context?: { readonly requestId: string | number },
) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
type ServerNotificationHandler = (
  payload: unknown,
) => Effect.Effect<void, CodexError.CodexAppServerError>;

export const make = Effect.fn("effect-codex-app-server/CodexAppServerClient.make")(function* (
  stdio: Stdio.Stdio,
  options: CodexAppServerClientOptions = {},
  terminationError?: Effect.Effect<CodexError.CodexAppServerError>,
): Effect.fn.Return<CodexAppServerClientShape, never, Scope.Scope> {
  const requestHandlers = new Map<string, ServerRequestHandler>();
  const notificationHandlers = new Map<string, Array<ServerNotificationHandler>>();
  let unknownRequestHandler:
    | ((method: string, params: unknown) => Effect.Effect<unknown, CodexError.CodexAppServerError>)
    | undefined;
  let unknownNotificationHandler:
    | ((method: string, params: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>)
    | undefined;

  const logNotificationDispatchIssue = (input: {
    readonly method: string;
    readonly phase: "decode" | "handler" | "unknown-handler";
    readonly message: string;
  }) =>
    options.logger?.({
      direction: "incoming",
      stage: "decode_failed",
      payload: {
        detail: `Codex App Server notification ${input.phase} failed`,
        method: input.method,
        message: input.message,
      },
    }) ?? Effect.void;

  const runNotificationHandlers = (
    method: string,
    handlers: ReadonlyArray<ServerNotificationHandler>,
    payload: unknown,
  ): Effect.Effect<void> =>
    Effect.forEach(
      handlers,
      (handler) =>
        handler(payload).pipe(
          Effect.catchCause((cause) =>
            logNotificationDispatchIssue({
              method,
              phase: "handler",
              message: truncateDiagnostic(Cause.pretty(cause)),
            }),
          ),
        ),
      { discard: true },
    );

  const getServerRequestParamSchema = <M extends CodexRpc.ServerRequestMethod>(
    method: M,
  ):
    | Schema.Codec<CodexRpc.ServerRequestParamsByMethod[M], CodexRpc.ServerRequestParamsByMethod[M]>
    | undefined => CodexRpc.SERVER_REQUEST_PARAMS[method] as never;

  const getServerRequestResponseSchema = <M extends CodexRpc.ServerRequestMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ServerRequestResponsesByMethod[M],
        CodexRpc.ServerRequestResponsesByMethod[M]
      >
    | undefined => CodexRpc.SERVER_REQUEST_RESPONSES[method] as never;

  const getClientRequestParamSchema = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
  ):
    | Schema.Codec<CodexRpc.ClientRequestParamsByMethod[M], CodexRpc.ClientRequestParamsByMethod[M]>
    | undefined => CodexRpc.CLIENT_REQUEST_PARAMS[method] as never;

  const getClientRequestResponseSchema = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ClientRequestResponsesByMethod[M],
        CodexRpc.ClientRequestResponsesByMethod[M]
      >
    | undefined => CodexRpc.CLIENT_REQUEST_RESPONSES[method] as never;

  const getClientNotificationParamSchema = <M extends CodexRpc.ClientNotificationMethod>(
    method: M,
  ):
    | Schema.Codec<
        CodexRpc.ClientNotificationParamsByMethod[M],
        CodexRpc.ClientNotificationParamsByMethod[M]
      >
    | undefined => CodexRpc.CLIENT_NOTIFICATION_PARAMS[method] as never;

  const dispatchNotification = (
    notification: CodexProtocol.CodexAppServerIncomingNotification,
  ): Effect.Effect<void, never> => {
    const schema =
      notification.method in CodexRpc.SERVER_NOTIFICATION_PARAMS
        ? CodexRpc.SERVER_NOTIFICATION_PARAMS[
            notification.method as CodexRpc.ServerNotificationMethod
          ]
        : undefined;
    const handlers = notificationHandlers.get(notification.method) ?? [];
    const params = normalizeCodexAccountPlanPayload(notification.method, notification.params);

    if (schema) {
      return decodeNotificationPayload(notification.method, schema, params).pipe(
        Effect.matchEffect({
          onFailure: (error) =>
            logNotificationDispatchIssue({
              method: notification.method,
              phase: "decode",
              message: error.message,
            }).pipe(
              Effect.andThen(
                // Generated schemas can lag Codex app-server releases. Keep
                // notification flow alive by giving registered handlers the raw
                // params instead of dropping the event silently.
                runNotificationHandlers(notification.method, handlers, params),
              ),
            ),
          onSuccess: (decoded) => runNotificationHandlers(notification.method, handlers, decoded),
        }),
      );
    }

    return unknownNotificationHandler
      ? unknownNotificationHandler(notification.method, notification.params).pipe(
          Effect.catchCause((cause) =>
            logNotificationDispatchIssue({
              method: notification.method,
              phase: "unknown-handler",
              message: truncateDiagnostic(Cause.pretty(cause)),
            }),
          ),
        )
      : Effect.void;
  };

  const dispatchRequest = (
    request: CodexProtocol.CodexAppServerIncomingRequest,
  ): Effect.Effect<unknown, CodexError.CodexAppServerError> => {
    if (request.method in CodexRpc.SERVER_REQUEST_PARAMS) {
      const method = request.method as CodexRpc.ServerRequestMethod;
      const payloadSchema = getServerRequestParamSchema(method);
      const responseSchema = getServerRequestResponseSchema(method);
      const handler = requestHandlers.get(method);

      return decodeOptionalPayload(method, payloadSchema, request.params).pipe(
        // Keep the actual JSON-RPC identity available for unsolicited request
        // resolution. MCP elicitations have no item id, and guessing one would
        // let a stale resolution close a different live user prompt.
        Effect.flatMap((decoded) =>
          runHandler(
            handler ? (payload) => handler(payload, { requestId: request.id }) : undefined,
            decoded,
            method,
          ),
        ),
        Effect.flatMap((result) => encodeOptionalPayload(method, responseSchema, result)),
      );
    }

    return unknownRequestHandler
      ? unknownRequestHandler(request.method, request.params)
      : Effect.fail(CodexError.CodexAppServerRequestError.methodNotFound(request.method));
  };

  const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
    stdio,
    ...(terminationError ? { terminationError } : {}),
    ...(options.logIncoming !== undefined ? { logIncoming: options.logIncoming } : {}),
    ...(options.logOutgoing !== undefined ? { logOutgoing: options.logOutgoing } : {}),
    ...(options.maxIncomingLineBytes !== undefined
      ? { maxIncomingLineBytes: options.maxIncomingLineBytes }
      : {}),
    ...(options.maxIncomingBytes !== undefined
      ? { maxIncomingBytes: options.maxIncomingBytes }
      : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.onNotificationReceived
      ? { onNotificationReceived: options.onNotificationReceived }
      : {}),
    ...(options.onIncomingDataReceived
      ? { onIncomingDataReceived: options.onIncomingDataReceived }
      : {}),
    ...(options.onIncomingDataProcessed
      ? { onIncomingDataProcessed: options.onIncomingDataProcessed }
      : {}),
    onNotification: dispatchNotification,
    onRequest: dispatchRequest,
    ...(options.onTermination ? { onTermination: options.onTermination } : {}),
  });

  const request = <M extends CodexRpc.ClientRequestMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ): Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError> =>
    encodeOptionalPayload(method, getClientRequestParamSchema(method), payload).pipe(
      Effect.flatMap((encoded) => transport.request(method, encoded)),
      Effect.flatMap(
        (
          raw,
        ): Effect.Effect<
          CodexRpc.ClientRequestResponsesByMethod[M],
          CodexError.CodexAppServerError
        > =>
          decodeOptionalPayload(
            method,
            getClientRequestResponseSchema(method),
            normalizeCodexAccountPlanPayload(method, raw),
          ),
      ),
    );

  const notify = <M extends CodexRpc.ClientNotificationMethod>(
    method: M,
    payload: CodexRpc.ClientNotificationParamsByMethod[M],
  ) =>
    encodeOptionalPayload(method, getClientNotificationParamSchema(method), payload).pipe(
      Effect.flatMap((encoded) => transport.notify(method, encoded)),
    );

  return CodexAppServerClient.of({
    raw: {
      // Cafe's long-lived runtime consumes the raw stream independently of
      // typed handlers. Apply the same narrow metadata adaptation here, or a
      // future plan would still fail the adapter's downstream strict decoder.
      notifications: transport.incomingNotifications.pipe(
        // The transport also dispatches this envelope to typed handlers; do
        // not mutate their shared input. Clone only changed plan metadata.
        // oxlint-disable-next-line no-map-spread
        Stream.map((notification) => {
          const params = normalizeCodexAccountPlanPayload(notification.method, notification.params);
          return params === notification.params ? notification : { ...notification, params };
        }),
      ),
      requests: transport.incomingRequests,
      request: transport.request,
      notify: transport.notify,
      respond: transport.respond,
      respondError: transport.respondError,
    },
    request,
    notify,
    handleServerRequest: (method, handler) =>
      Effect.sync(() => {
        requestHandlers.set(method, handler as ServerRequestHandler);
      }),
    handleServerNotification: (method, handler) =>
      Effect.sync(() => {
        const current = notificationHandlers.get(method) ?? [];
        current.push(handler as ServerNotificationHandler);
        notificationHandlers.set(method, current);
      }),
    handleUnknownServerRequest: (handler) =>
      Effect.sync(() => {
        unknownRequestHandler = handler;
      }),
    handleUnknownServerNotification: (handler) =>
      Effect.sync(() => {
        unknownNotificationHandler = handler;
      }),
  });
});

export const layerChildProcess = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  options: CodexAppServerClientOptions = {},
): Layer.Layer<CodexAppServerClient> => {
  const stdio = makeChildStdio(handle);
  const terminationError = makeTerminationError(handle);
  return Layer.effect(CodexAppServerClient, make(stdio, options, terminationError));
};

export interface CodexAppServerCommandLayerOptions extends CodexAppServerClientOptions {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
}

export const layerCommand = (
  options: CodexAppServerCommandLayerOptions,
): Layer.Layer<
  CodexAppServerClient,
  CodexError.CodexAppServerSpawnError,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  Layer.effect(
    CodexAppServerClient,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = yield* Effect.try({
        try: () =>
          makeCodexCommand(options.command, [...(options.args ?? [])], {
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.env ? { env: mergePlatformEnvironment(process.env, options.env) } : {}),
            forceKillAfter: DEFAULT_APP_SERVER_FORCE_KILL_AFTER,
          }),
        // Preparation admits no process and must not echo private argv in the
        // failure channel. Actual native spawn errors retain their old policy.
        catch: (cause) => new CodexError.CodexAppServerSpawnError({ cause }),
      });
      return yield* spawner.spawn(command).pipe(
        Effect.mapError(
          (cause) =>
            new CodexError.CodexAppServerSpawnError({
              command: [options.command, ...(options.args ?? [])].join(" "),
              cause,
            }),
        ),
      );
    }).pipe(
      Effect.flatMap((handle) =>
        make(makeChildStdio(handle), options, makeTerminationError(handle)),
      ),
    ),
  );
