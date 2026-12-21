import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as CodexError from "./errors.ts";
import { JsonRpcId, JsonRpcResponseEnvelope } from "./_internal/shared.ts";
const isJsonRpcId = Schema.is(JsonRpcId);
const isJsonRpcResponseEnvelope = Schema.is(JsonRpcResponseEnvelope);
const isCodexAppServerError = Schema.is(CodexError.CodexAppServerError);

const RAW_INCOMING_NOTIFICATION_QUEUE_CAPACITY = 2_048;
const RAW_INCOMING_REQUEST_QUEUE_CAPACITY = 256;
const MAX_PROTOCOL_DIAGNOSTIC_LENGTH = 8_000;
/**
 * A 16-hour provider session can legitimately produce a large snapshot, but a
 * newline-delimited protocol cannot leave one line unbounded: the prior reader
 * concatenated forever before JSON decoding could apply any schema limit. Keep
 * a generous finite ceiling while allowing callers with a stricter boundary
 * (such as a read-only history client) to lower it.
 */
export const DEFAULT_CODEX_APP_SERVER_MAX_INCOMING_LINE_BYTES = 64 * 1024 * 1024;

export interface CodexAppServerProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface CodexAppServerIncomingNotification {
  readonly method: string;
  readonly params?: unknown;
  /**
   * Unix timestamp supplied by Codex app-server when it emitted the
   * notification. Codex added this optional envelope field after stable 0.144.5 so
   * clients can distinguish provider latency from transport/consumer lag.
   * Keeping it optional preserves compatibility with older app-server builds.
   */
  readonly emittedAtMs?: number;
}

export interface CodexAppServerIncomingRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: unknown;
}

export interface CodexAppServerPatchedProtocolOptions {
  readonly stdio: Stdio.Stdio;
  readonly maxIncomingLineBytes?: number;
  /** Raw bytes over this protocol scope, checked before decoding or logging. */
  readonly maxIncomingBytes?: number;
  readonly terminationError?: Effect.Effect<CodexError.CodexAppServerError>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: CodexAppServerProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onNotification?: (
    notification: CodexAppServerIncomingNotification,
  ) => Effect.Effect<void, never>;
  /**
   * Content-free synchronous receipt hook, after wire admission and before
   * decoded logging/queue publication. The paired data hooks cover earlier raw
   * logging and unparsed lines. It must only update bounded in-memory state;
   * never perform I/O or dispatch user/provider work on the response reader.
   */
  readonly onNotificationReceived?: () => void;
  /**
   * Paired, content-free synchronous ingress hooks. Receipt covers an entire
   * pulled byte batch before decoder/logging awaits; processed reports whether
   * an incomplete frame remains. Callbacks only update bounded local state.
   */
  readonly onIncomingDataReceived?: () => void;
  readonly onIncomingDataProcessed?: (hasIncompleteFrame: boolean) => void;
  readonly onRequest?: (
    request: CodexAppServerIncomingRequest,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly onTermination?: (error: CodexError.CodexAppServerError) => Effect.Effect<void, never>;
}

export interface CodexAppServerPatchedProtocol {
  readonly incomingNotifications: Stream.Stream<CodexAppServerIncomingNotification>;
  readonly incomingRequests: Stream.Stream<CodexAppServerIncomingRequest>;
  readonly request: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly notify: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respond: (
    requestId: string | number,
    result: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respondError: (
    requestId: string | number,
    error: CodexError.CodexAppServerRequestError,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isIncomingRequest(value: unknown): value is CodexAppServerIncomingRequest {
  if (!isObject(value) || typeof value.method !== "string") {
    return false;
  }
  return isJsonRpcId(value.id);
}

function isIncomingNotification(value: unknown): value is CodexAppServerIncomingNotification {
  return isObject(value) && typeof value.method === "string" && !("id" in value);
}

function isIncomingResponse(value: unknown): value is typeof JsonRpcResponseEnvelope.Type {
  return isJsonRpcResponseEnvelope(value);
}

function summarizeUnknownProtocolMessage(value: unknown): Record<string, unknown> {
  if (!isObject(value)) {
    return {
      valueType: typeof value,
    };
  }

  const keys = Object.keys(value).toSorted();
  return {
    keys,
    hasId: "id" in value,
    hasMethod: "method" in value,
    method: typeof value.method === "string" ? value.method : null,
    idType: "id" in value ? typeof value.id : null,
  };
}

function truncateDiagnostic(input: string): string {
  if (input.length <= MAX_PROTOCOL_DIAGNOSTIC_LENGTH) {
    return input;
  }
  return `${input.slice(0, MAX_PROTOCOL_DIAGNOSTIC_LENGTH)}...<truncated>`;
}

const encodeJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const encodeWireMessage = (
  message: Record<string, unknown>,
): Effect.Effect<string, CodexError.CodexAppServerProtocolParseError> =>
  encodeJsonString(message).pipe(
    Effect.map((encoded) => `${encoded}\n`),
    Effect.mapError(
      (cause) =>
        new CodexError.CodexAppServerProtocolParseError({
          detail: "Failed to encode Codex App Server message",
          cause,
        }),
    ),
  );

const decodeWireMessage = (
  line: string,
): Effect.Effect<unknown, CodexError.CodexAppServerProtocolParseError> =>
  decodeJsonString(line).pipe(
    Effect.mapError(
      (cause) =>
        new CodexError.CodexAppServerProtocolParseError({
          detail: "Failed to decode Codex App Server wire message",
          cause,
        }),
    ),
  );

const normalizeTransportError = (error: unknown, detail: string): CodexError.CodexAppServerError =>
  isCodexAppServerError(error)
    ? error
    : new CodexError.CodexAppServerTransportError({
        detail,
        cause: error,
      });

interface IncomingLineRemainder {
  readonly text: string;
  readonly utf8Bytes: number;
}

type IncomingChunkSplit =
  | {
      readonly ok: true;
      readonly lines: ReadonlyArray<string>;
      readonly remainder: IncomingLineRemainder;
    }
  | {
      readonly ok: false;
      readonly error: CodexError.CodexAppServerIncomingMessageTooLargeError;
    };

const incomingLineLimitError = (
  maxBytes: number,
): CodexError.CodexAppServerIncomingMessageTooLargeError =>
  new CodexError.CodexAppServerIncomingMessageTooLargeError({ maxBytes });

/**
 * Split one decoded stdout chunk without ever concatenating an over-limit
 * remainder. UTF-8 is measured after streaming decode; invalid source bytes are
 * represented as U+FFFD and therefore counted conservatively.
 */
function splitIncomingChunk(
  current: IncomingLineRemainder,
  chunk: string,
  maxBytes: number,
): IncomingChunkSplit {
  const segments = chunk.split("\n");
  const firstSegment = segments[0] ?? "";
  const firstSegmentBytes = Buffer.byteLength(firstSegment, "utf8");
  if (current.utf8Bytes + firstSegmentBytes > maxBytes) {
    return { ok: false, error: incomingLineLimitError(maxBytes) };
  }

  if (segments.length === 1) {
    return {
      ok: true,
      lines: [],
      remainder: {
        text: current.text + firstSegment,
        utf8Bytes: current.utf8Bytes + firstSegmentBytes,
      },
    };
  }

  const lines: string[] = [(current.text + firstSegment).replace(/\r$/, "")];
  for (let index = 1; index < segments.length - 1; index += 1) {
    const segment = segments[index] ?? "";
    if (Buffer.byteLength(segment, "utf8") > maxBytes) {
      return { ok: false, error: incomingLineLimitError(maxBytes) };
    }
    lines.push(segment.replace(/\r$/, ""));
  }

  const finalSegment = segments.at(-1) ?? "";
  const finalSegmentBytes = Buffer.byteLength(finalSegment, "utf8");
  if (finalSegmentBytes > maxBytes) {
    return { ok: false, error: incomingLineLimitError(maxBytes) };
  }
  return {
    ok: true,
    lines,
    remainder: { text: finalSegment, utf8Bytes: finalSegmentBytes },
  };
}

const toProtocolMessage = (
  requestId: string | number,
  fields: {
    readonly result?: unknown;
    readonly error?: CodexError.CodexAppServerProtocolErrorShape;
  },
): { readonly [key: string]: unknown } => ({
  id: requestId,
  ...(fields.result !== undefined ? { result: fields.result } : {}),
  ...(fields.error !== undefined ? { error: fields.error } : {}),
});

export const makeCodexAppServerPatchedProtocol = Effect.fn("makeCodexAppServerPatchedProtocol")(
  function* (
    options: CodexAppServerPatchedProtocolOptions,
  ): Effect.fn.Return<CodexAppServerPatchedProtocol, never, Scope.Scope> {
    const protocolScope = yield* Scope.Scope;
    const outgoing = yield* Queue.unbounded<string, Cause.Done<void>>();
    const incomingNotifications = yield* Queue.sliding<CodexAppServerIncomingNotification>(
      RAW_INCOMING_NOTIFICATION_QUEUE_CAPACITY,
    );
    const incomingRequests = yield* Queue.sliding<CodexAppServerIncomingRequest>(
      RAW_INCOMING_REQUEST_QUEUE_CAPACITY,
    );
    const pending = yield* Ref.make(
      new Map<string, Deferred.Deferred<unknown, CodexError.CodexAppServerError>>(),
    );
    const nextRequestId = yield* Ref.make(1);
    const configuredMaxIncomingLineBytes = options.maxIncomingLineBytes;
    const maxIncomingLineBytes =
      configuredMaxIncomingLineBytes !== undefined &&
      Number.isSafeInteger(configuredMaxIncomingLineBytes) &&
      configuredMaxIncomingLineBytes >= 1
        ? configuredMaxIncomingLineBytes
        : DEFAULT_CODEX_APP_SERVER_MAX_INCOMING_LINE_BYTES;
    // Long-lived clients intentionally omit this budget. A caller that supplies
    // an invalid value must not accidentally disable a bounded reader's guard.
    const maxIncomingBytes =
      options.maxIncomingBytes === undefined
        ? undefined
        : Number.isSafeInteger(options.maxIncomingBytes) && options.maxIncomingBytes >= 1
          ? options.maxIncomingBytes
          : 1;
    let incomingBytes = 0;
    const remainder = yield* Ref.make<IncomingLineRemainder>({ text: "", utf8Bytes: 0 });
    const terminationHandled = yield* Ref.make(false);
    // A request can arrive between history pages after the transport failed.
    // Closed queues reject offers without throwing, so retain the terminal
    // error for future requests as well as the pending set present at failure.
    const terminalFailure = yield* Deferred.make<never, CodexError.CodexAppServerError>();

    const logProtocol = (event: CodexAppServerProtocolLogEvent) => {
      if (
        event.direction === "incoming" &&
        !options.logIncoming &&
        event.stage !== "decode_failed"
      ) {
        return Effect.void;
      }
      if (event.direction === "outgoing" && !options.logOutgoing) {
        return Effect.void;
      }
      return (
        options.logger?.(event) ??
        Effect.logDebug("Codex App Server protocol event").pipe(Effect.annotateLogs({ event }))
      );
    };

    const failAllPending = (error: CodexError.CodexAppServerError) =>
      Ref.getAndSet(pending, new Map()).pipe(
        Effect.flatMap((current) =>
          Effect.forEach([...current.values()], (deferred) => Deferred.fail(deferred, error), {
            discard: true,
          }),
        ),
      );

    const handleTermination = (
      classify: () => Effect.Effect<CodexError.CodexAppServerError>,
    ): Effect.Effect<void> =>
      Effect.uninterruptibleMask((restore) =>
        Ref.modify(terminationHandled, (handled) =>
          handled ? ([false, true] as const) : ([true, true] as const),
        ).pipe(
          Effect.flatMap((shouldHandle) => {
            if (!shouldHandle) {
              return Effect.void;
            }
            return Effect.gen(function* () {
              // End the outgoing queue before awaiting classification so no send
              // admitted after termination starts can observe an open queue.
              yield* Queue.end(outgoing);
              const error = yield* restore(classify()).pipe(
                Effect.onExit((exit) => {
                  if (Exit.isSuccess(exit)) {
                    return Effect.void;
                  }
                  const fallback = Cause.hasInterruptsOnly(exit.cause)
                    ? new CodexError.CodexAppServerTransportError({
                        detail: "Codex App Server protocol closed",
                        cause: new Error("Codex App Server protocol closed"),
                      })
                    : normalizeTransportError(
                        Cause.squash(exit.cause),
                        "Failed to determine Codex App Server termination error",
                      );
                  return Deferred.fail(terminalFailure, fallback).pipe(
                    Effect.andThen(failAllPending(fallback)),
                  );
                }),
              );
              yield* Deferred.fail(terminalFailure, error);
              yield* failAllPending(error);
              if (options.onTermination) {
                yield* restore(options.onTermination(error));
              }
            });
          }),
        ),
      );

    const sendOutgoing = (
      message: Record<string, unknown>,
    ): Effect.Effect<void, CodexError.CodexAppServerError> =>
      Effect.gen(function* () {
        if (yield* Ref.get(terminationHandled)) {
          return yield* Deferred.await(terminalFailure);
        }
        yield* logProtocol({
          direction: "outgoing",
          stage: "decoded",
          payload: message,
        });
        const encoded = yield* encodeWireMessage(message);
        yield* logProtocol({
          direction: "outgoing",
          stage: "raw",
          payload: encoded,
        });
        const offered = yield* Queue.offer(outgoing, encoded);
        if (!offered) {
          return yield* Deferred.await(terminalFailure);
        }
      });

    const offerOutgoing = (
      message: Record<string, unknown>,
    ): Effect.Effect<void, CodexError.CodexAppServerError> =>
      Deferred.await(terminalFailure).pipe(Effect.raceFirst(sendOutgoing(message)));

    const removePending = (requestId: string) =>
      Ref.update(pending, (current) => {
        if (!current.has(requestId)) {
          return current;
        }
        const next = new Map(current);
        next.delete(requestId);
        return next;
      });

    const resolvePending = (
      requestId: string,
      handler: (
        deferred: Deferred.Deferred<unknown, CodexError.CodexAppServerError>,
      ) => Effect.Effect<void>,
    ) =>
      Ref.modify(pending, (current) => {
        const deferred = current.get(requestId);
        if (!deferred) {
          return [Effect.void, current] as const;
        }
        const next = new Map(current);
        next.delete(requestId);
        return [handler(deferred), next] as const;
      }).pipe(Effect.flatten);

    const respond = (requestId: string | number, result: unknown) =>
      offerOutgoing(toProtocolMessage(requestId, { result }));

    const respondError = (
      requestId: string | number,
      error: CodexError.CodexAppServerRequestError,
    ) => offerOutgoing(toProtocolMessage(requestId, { error: error.toProtocolError() }));

    const handleResponse = (response: typeof JsonRpcResponseEnvelope.Type) => {
      const requestId = String(response.id);
      const protocolError = response.error;
      if (protocolError !== undefined) {
        return resolvePending(requestId, (deferred) =>
          Deferred.fail(
            deferred,
            CodexError.CodexAppServerRequestError.fromProtocolError(protocolError),
          ),
        );
      }
      return resolvePending(requestId, (deferred) => Deferred.succeed(deferred, response.result));
    };

    const runRequestHandler = (request: CodexAppServerIncomingRequest) => {
      if (!options.onRequest) {
        return Effect.void;
      }

      // Codex can send approval/user-input requests while it continues to emit
      // notifications. The official client detaches request waits from its
      // event loop; doing the same here prevents a pending UI decision from
      // blocking all later stdout JSON-RPC messages.
      return options.onRequest(request).pipe(
        Effect.matchEffect({
          onFailure: (error) => respondError(request.id, CodexError.normalizeToRequestError(error)),
          onSuccess: (result) => respond(request.id, result),
        }),
        Effect.catchCause((cause) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: {
              detail: "Codex App Server request dispatch failed",
              method: request.method,
              idType: typeof request.id,
              cause: truncateDiagnostic(Cause.pretty(cause)),
            },
          }).pipe(
            Effect.andThen(
              respondError(
                request.id,
                CodexError.CodexAppServerRequestError.internalError(
                  "Codex App Server request handler failed",
                ),
              ).pipe(
                Effect.catchCause((respondCause) =>
                  logProtocol({
                    direction: "outgoing",
                    stage: "decode_failed",
                    payload: {
                      detail: "Codex App Server request error response failed",
                      method: request.method,
                      idType: typeof request.id,
                      cause: truncateDiagnostic(Cause.pretty(respondCause)),
                    },
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    };

    const handleRequest = (request: CodexAppServerIncomingRequest) =>
      Queue.offer(incomingRequests, request).pipe(
        Effect.andThen(
          options.onRequest
            ? runRequestHandler(request).pipe(Effect.forkIn(protocolScope), Effect.asVoid)
            : Effect.void,
        ),
        Effect.asVoid,
      );

    const runNotificationHandler = (notification: CodexAppServerIncomingNotification) =>
      options.onNotification
        ? options.onNotification(notification).pipe(
            Effect.catchCause((cause) =>
              logProtocol({
                direction: "incoming",
                stage: "decode_failed",
                payload: {
                  detail: "Codex App Server notification dispatch failed",
                  method: notification.method,
                  cause: truncateDiagnostic(Cause.pretty(cause)),
                },
              }),
            ),
          )
        : Effect.void;

    const handleNotification = (notification: CodexAppServerIncomingNotification) =>
      Queue.offer(incomingNotifications, notification).pipe(
        Effect.andThen(
          // Notifications can trigger renderer projection, disk writes, and
          // schema fallback handling. The JSON-RPC stdin reader must keep
          // draining responses even if one notification handler is slow or
          // waiting on the UI; otherwise a later response to `turn/start` or
          // `thread/read` can be trapped behind unrelated notification work.
          options.onNotification
            ? runNotificationHandler(notification).pipe(Effect.forkIn(protocolScope), Effect.asVoid)
            : Effect.void,
        ),
        Effect.asVoid,
      );

    const routeMessage = (
      message: unknown,
    ): Effect.Effect<void, CodexError.CodexAppServerError> => {
      if (isIncomingRequest(message)) {
        return handleRequest(message);
      }
      if (isIncomingNotification(message)) {
        return handleNotification(message);
      }
      if (isIncomingResponse(message)) {
        return handleResponse(message);
      }
      return Effect.fail(
        new CodexError.CodexAppServerProtocolParseError({
          detail: "Received protocol message in an unknown shape",
          cause: summarizeUnknownProtocolMessage(message),
        }),
      );
    };

    const handleLine = (line: string): Effect.Effect<void, CodexError.CodexAppServerError> => {
      if (line.trim().length === 0) {
        return Effect.void;
      }
      return logProtocol({
        direction: "incoming",
        stage: "raw",
        payload: line,
      }).pipe(
        Effect.flatMap(() => decodeWireMessage(line)),
        Effect.tap((decoded) =>
          Effect.sync(() => {
            if (isIncomingNotification(decoded)) options.onNotificationReceived?.();
          }),
        ),
        Effect.tap((decoded) =>
          logProtocol({
            direction: "incoming",
            stage: "decoded",
            payload: decoded,
          }),
        ),
        Effect.flatMap(routeMessage),
        Effect.catchTag("CodexAppServerProtocolParseError", (error) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: {
              detail: error.detail,
              cause: error.cause,
              lineByteLength: Buffer.byteLength(line, "utf8"),
            },
          }),
        ),
      );
    };

    const incomingDecoder = new TextDecoder();
    let lastIncomingByte: number | undefined;
    const handleIncomingBuffer = (buffer: Uint8Array) =>
      Effect.suspend(() => {
        // Count source bytes, including delimiters, whitespace, malformed UTF-8,
        // metadata and unsolicited envelopes. Re-encoding decoded JSON would
        // miss those costs. Subtraction avoids overflowing the safe counter;
        // never allocate a decoded string for an over-budget input chunk.
        if (maxIncomingBytes !== undefined) {
          if (buffer.byteLength > maxIncomingBytes - incomingBytes) {
            return Ref.set(remainder, { text: "", utf8Bytes: 0 }).pipe(
              Effect.andThen(
                Effect.fail(
                  new CodexError.CodexAppServerIncomingBudgetExceededError({
                    maxBytes: maxIncomingBytes,
                  }),
                ),
              ),
            );
          }
          incomingBytes += buffer.byteLength;
        }
        if (buffer.length > 0) lastIncomingByte = buffer[buffer.length - 1];
        const chunk = incomingDecoder.decode(buffer, { stream: true });
        return Ref.modify<IncomingLineRemainder, IncomingChunkSplit>(
          remainder,
          (current): readonly [IncomingChunkSplit, IncomingLineRemainder] => {
            const split = splitIncomingChunk(current, chunk, maxIncomingLineBytes);
            return split.ok
              ? [split, split.remainder]
              : [
                  split,
                  // Release the retained prefix immediately. The stream is about
                  // to terminate, but keeping attacker-controlled text until the
                  // enclosing scope closes would defeat the early memory bound.
                  { text: "", utf8Bytes: 0 },
                ];
          },
        ).pipe(
          Effect.flatMap((split) =>
            split.ok
              ? Effect.forEach(split.lines, handleLine, { discard: true })
              : Effect.fail(split.error),
          ),
        );
      });
    yield* options.stdio.stdin.pipe(
      // runForEach handles a pulled batch sequentially. A later child-start
      // chunk in that already-observed batch must not hide behind an earlier
      // raw logger await. Account the complete batch synchronously, then keep
      // one processed-callback owner until every buffer has been handled.
      // Decode and bound each buffer in turn: joining the entire batch first
      // would allocate a combined string before the existing line-size guard.
      Stream.mapArray((buffers) => {
        options.onIncomingDataReceived?.();
        return buffers;
      }),
      Stream.runForEachArray((buffers) =>
        Effect.forEach(buffers, handleIncomingBuffer, { discard: true }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              // A trailing partial UTF-8 sequence may yield no decoded text.
              // The last byte boundary keeps that unresolved frame fail-closed
              // until a later complete newline, without exposing its contents.
              options.onIncomingDataProcessed?.(
                Ref.getUnsafe(remainder).text.length > 0 ||
                  (lastIncomingByte !== undefined && lastIncomingByte !== 0x0a),
              );
            }),
          ),
        ),
      ),
      Effect.matchEffect({
        onFailure: (error) =>
          handleTermination(() =>
            Effect.succeed(normalizeTransportError(error, "Codex App Server input stream failed")),
          ),
        onSuccess: () =>
          Ref.get(remainder).pipe(
            Effect.flatMap(({ text }) =>
              text.trim().length === 0 ? Effect.void : handleLine(text),
            ),
            Effect.matchEffect({
              onFailure: (error) => handleTermination(() => Effect.succeed(error)),
              onSuccess: () =>
                handleTermination(
                  () =>
                    options.terminationError ??
                    Effect.succeed(
                      new CodexError.CodexAppServerTransportError({
                        detail: "Codex App Server input stream ended",
                        cause: new Error("Codex App Server input stream ended"),
                      }),
                    ),
                ),
            }),
          ),
      }),
      Effect.forkScoped,
    );

    yield* Effect.suspend(() =>
      Stream.fromQueue(outgoing).pipe(Stream.run(options.stdio.stdout())),
    ).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : handleTermination(() =>
                Effect.succeed(
                  normalizeTransportError(
                    Cause.squash(cause),
                    "Codex App Server output stream failed",
                  ),
                ),
              ),
        onSuccess: () =>
          handleTermination(() =>
            Effect.succeed(
              new CodexError.CodexAppServerTransportError({
                detail: "Codex App Server output stream ended",
                cause: new Error("Codex App Server output stream ended"),
              }),
            ),
          ),
      }),
      Effect.forkScoped,
    );

    const request = (method: string, payload?: unknown) =>
      Effect.gen(function* () {
        const requestId = yield* Ref.modify(
          nextRequestId,
          (current) => [current, current + 1] as const,
        );
        const deferred = yield* Deferred.make<unknown, CodexError.CodexAppServerError>();
        yield* Ref.update(pending, (current) => new Map(current).set(String(requestId), deferred));
        const sendAndWait = Effect.gen(function* () {
          yield* sendOutgoing({
            id: requestId,
            method,
            ...(payload !== undefined ? { params: payload } : {}),
          });
          return yield* Deferred.await(deferred);
        });
        return yield* Deferred.await(terminalFailure).pipe(
          // A response that already completed remains authoritative even if
          // stdout closes in the same pulled batch. Otherwise the terminal
          // error wins immediately, including before send-side work begins.
          Effect.catch((error) =>
            Deferred.isDone(deferred).pipe(
              Effect.flatMap((done) => (done ? Deferred.await(deferred) : Effect.fail(error))),
            ),
          ),
          // Race the whole send/wait, not only the response wait: termination
          // can also happen while asynchronous outgoing logging is held. The
          // shared deferred is sticky, covering requests registered after the
          // original pending-map drain without resubmitting any provider work.
          Effect.raceFirst(sendAndWait),
          Effect.ensuring(removePending(String(requestId))),
        );
      });

    const notify = (method: string, payload?: unknown) =>
      offerOutgoing({
        method,
        ...(payload !== undefined ? { params: payload } : {}),
      });

    return {
      incomingNotifications: Stream.fromQueue(incomingNotifications),
      incomingRequests: Stream.fromQueue(incomingRequests),
      request,
      notify,
      respond,
      respondError,
    } satisfies CodexAppServerPatchedProtocol;
  },
);
