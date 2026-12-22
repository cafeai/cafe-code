import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as AcpError from "./errors.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { it, assert } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as AcpSchema from "./_generated/schema.gen.ts";
import * as AcpProtocol from "./protocol.ts";
import {
  encodeJsonl,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResponse,
} from "./_internal/shared.ts";
import { makeInMemoryStdio, makeTerminationError, makeChildStdio } from "./_internal/stdio.ts";

const SessionCancelNotification = jsonRpcNotification(
  "session/cancel",
  AcpSchema.CancelNotification,
);
const SessionUpdateNotification = jsonRpcNotification(
  "session/update",
  AcpSchema.SessionNotification,
);
const ElicitationCompleteNotification = jsonRpcNotification(
  "session/elicitation/complete",
  AcpSchema.ElicitationCompleteNotification,
);
const RequestPermissionRequest = jsonRpcRequest(
  "session/request_permission",
  AcpSchema.RequestPermissionRequest,
);
const RequestPermissionResponse = jsonRpcResponse(AcpSchema.RequestPermissionResponse);
const ExtRequest = jsonRpcRequest("x/test", Schema.Struct({ hello: Schema.String }));
const ExtResponse = jsonRpcResponse(Schema.Struct({ ok: Schema.Boolean }));
const decodeSessionCancelNotification = Schema.decodeEffect(
  Schema.fromJsonString(SessionCancelNotification),
);
const decodeExtRequest = Schema.decodeEffect(Schema.fromJsonString(ExtRequest));
const decodeExtResponse = Schema.decodeEffect(Schema.fromJsonString(ExtResponse));
const decodeRequestPermissionResponse = Schema.decodeEffect(
  Schema.fromJsonString(RequestPermissionResponse),
);
const encodeUnknownJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encoder = new TextEncoder();
const mockPeerPath = Effect.map(Effect.service(Path.Path), (path) =>
  path.join(import.meta.dirname, "../test/fixtures/acp-mock-peer.ts"),
);
const mockPeerArgs = (path: string) => [path];

// A process-backed assertion includes cold Node/TypeScript/Effect startup. Under
// the repository's parallel Turbo CI load that startup can exceed Vitest's
// 5-second default without indicating a protocol deadlock. In-memory transport
// tests retain the default; only child-process tests opt into this bounded budget.
const CHILD_PROCESS_TEST_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 15_000;

const makeHandle = (env?: Record<string, string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const command = ChildProcess.make(process.execPath, mockPeerArgs(yield* mockPeerPath), {
      cwd: path.join(import.meta.dirname, ".."),
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    return yield* spawner.spawn(command);
  });

it.layer(NodeServices.layer)("effect-acp protocol", (it) => {
  const childProcessTest = (name: string, self: Parameters<typeof it.effect>[1]): void =>
    it.effect(name, self, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it.effect(
    "emits exact JSON-RPC notifications and decodes inbound session/update and elicitation completion",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
        });

        const notifications =
          yield* Deferred.make<ReadonlyArray<AcpProtocol.AcpIncomingNotification>>();
        yield* transport.incoming.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.flatMap((notificationChunk) => Deferred.succeed(notifications, notificationChunk)),
          Effect.forkScoped,
        );

        yield* transport.notify("session/cancel", { sessionId: "session-1" });
        const outbound = yield* Queue.take(output);
        assert.notProperty(JSON.parse(outbound), "id");
        assert.deepEqual(yield* decodeSessionCancelNotification(outbound), {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: {
            sessionId: "session-1",
          },
        });

        yield* Queue.offer(
          input,
          yield* encodeJsonl(SessionUpdateNotification, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: {
                sessionUpdate: "plan",
                entries: [
                  {
                    content: "Inspect repository",
                    priority: "high",
                    status: "in_progress",
                  },
                ],
              },
            },
          }),
        );

        yield* Queue.offer(
          input,
          yield* encodeJsonl(ElicitationCompleteNotification, {
            jsonrpc: "2.0",
            method: "session/elicitation/complete",
            params: {
              elicitationId: "elicitation-1",
            },
          }),
        );

        const [update, completion] = yield* Deferred.await(notifications);
        assert.equal(update?._tag, "SessionUpdate");
        assert.equal(completion?._tag, "ElicitationComplete");
      }),
  );

  it.effect("keeps canonical handlers live beyond the bounded raw-notification replay", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const notificationCount = AcpProtocol.ACP_NOTIFICATION_REPLAY_CAPACITY + 1;
      const handledCount = yield* Ref.make(0);
      const allHandled = yield* Deferred.make<void>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onNotification: () =>
          Ref.updateAndGet(handledCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === notificationCount
                ? Deferred.succeed(allHandled, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
      });

      const wire = Array.from(
        { length: notificationCount },
        (_, sequence) =>
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: {
                sessionUpdate: "plan",
                entries: [
                  {
                    content: String(sequence),
                    priority: "high",
                    status: "in_progress",
                  },
                ],
              },
            },
          })}\n`,
      ).join("");

      // No raw-stream consumer exists while the handler processes more than
      // the replay capacity. This is the production shape that previously
      // suspended the stdin reader before the final handler invocation.
      yield* Queue.offer(input, encoder.encode(wire));
      yield* Deferred.await(allHandled);
      assert.equal(yield* Ref.get(handledCount), notificationCount);

      const replayed = yield* transport.incoming.pipe(
        Stream.take(AcpProtocol.ACP_NOTIFICATION_REPLAY_CAPACITY),
        Stream.runCollect,
      );
      assert.equal(replayed.length, AcpProtocol.ACP_NOTIFICATION_REPLAY_CAPACITY);

      const first = replayed[0];
      const last = replayed[replayed.length - 1];
      assert.equal(first?._tag, "SessionUpdate");
      assert.equal(last?._tag, "SessionUpdate");
      if (first?._tag !== "SessionUpdate" || last?._tag !== "SessionUpdate") {
        return assert.fail("Expected session updates in raw replay");
      }
      assert.equal(first.params.update.sessionUpdate, "plan");
      assert.equal(last.params.update.sessionUpdate, "plan");
      if (
        first.params.update.sessionUpdate !== "plan" ||
        last.params.update.sessionUpdate !== "plan"
      ) {
        return assert.fail("Expected plan updates in raw replay");
      }
      assert.equal(first.params.update.entries[0]?.content, "1");
      assert.equal(last.params.update.entries[0]?.content, String(notificationCount - 1));
    }),
  );

  it.effect("keeps invalid core notification values only in the schema cause", () =>
    Effect.gen(function* () {
      const secret = "acp-core-notification-secret-sentinel";
      const { stdio, input } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* Queue.offer(
        input,
        encoder.encode(
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: { secret },
              update: {
                sessionUpdate: "plan",
                entries: [],
              },
            },
          })}\n`,
        ),
      );

      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, AcpError.AcpProtocolParseError);
      const parseError = error as AcpError.AcpProtocolParseError;
      const { cause, ...directDiagnostics } = parseError;
      assert.equal(parseError.operation, "decode-notification-payload");
      assert.equal(parseError.method, "session/update");
      assert.isAbove(parseError.issueCount ?? 0, 0);
      assert.include(parseError.issueKinds ?? [], "Pointer");
      assert.isAbove(parseError.maximumPathDepth ?? 0, 0);
      assert.isTrue(Schema.isSchemaError(cause));
      assert.notInclude(parseError.message, secret);
      assert.notInclude(encodeUnknownJsonString(directDiagnostics), secret);
    }),
  );

  it.effect("logs outgoing notifications when logOutgoing is enabled", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const events: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logOutgoing: true,
        logger: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      });

      yield* transport.notify("session/cancel", { sessionId: "session-1" });

      assert.deepEqual(events, [
        {
          direction: "outgoing",
          stage: "decoded",
          payload: {
            messageCount: 1,
            messages: [{ tag: "Request", method: "session/cancel" }],
            omittedMessages: 0,
          },
        },
        {
          direction: "outgoing",
          stage: "raw",
          payload: { byteLength: 92 },
        },
      ]);
    }),
  );

  it.effect("logs decode failures without copying the cause or wire payload", () =>
    Effect.gen(function* () {
      const secret = "acp-wire-secret-sentinel";
      const { stdio, input } = yield* makeInMemoryStdio();
      const events: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const termination = yield* Deferred.make<AcpError.AcpError>();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logIncoming: true,
        logger: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* Queue.offer(input, encoder.encode(`{"secret":"${secret}"\n`));
      yield* Deferred.await(termination);

      const event = events.find(({ stage }) => stage === "decode_failed");
      assert.deepEqual(event, {
        direction: "incoming",
        stage: "decode_failed",
        payload: {
          operation: "decode-wire-message",
        },
      });
      assert.notInclude(encodeUnknownJsonString(event), secret);
    }),
  );

  it.effect("fails notification encoding through the declared ACP error channel", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      const bigintError = yield* transport.notify("x/test", 1n).pipe(Effect.flip);
      assert.instanceOf(bigintError, AcpError.AcpProtocolParseError);
      assert.equal(bigintError.operation, "encode-message");
      assert.equal(bigintError.method, "x/test");
      assert.instanceOf(bigintError.cause, TypeError);
      assert.equal(
        bigintError.message,
        "ACP protocol operation 'encode-message' failed for method 'x/test'.",
      );

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const circularError = yield* transport.notify("x/test", circular).pipe(Effect.flip);
      assert.instanceOf(circularError, AcpError.AcpProtocolParseError);
      assert.equal(circularError.operation, "encode-message");
      assert.equal(circularError.method, "x/test");
      assert.instanceOf(circularError.cause, TypeError);

      const requestError = yield* transport.request("x/request", 1n).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected request encoding to fail"),
        }),
      );
      assert.instanceOf(requestError, AcpError.AcpProtocolParseError);
      assert.deepInclude(requestError, {
        operation: "encode-message",
        method: "x/request",
        requestId: 1,
      });
    }),
  );

  it.effect("supports generic extension requests over the patched transport", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      const response = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.forkScoped);
      const outbound = yield* Queue.take(output);
      assert.deepEqual(yield* decodeExtRequest(outbound), {
        jsonrpc: "2.0",
        id: 1,
        method: "x/test",
        params: {
          hello: "world",
        },
        headers: [],
      });

      yield* Queue.offer(
        input,
        yield* encodeJsonl(ExtResponse, {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ok: true,
          },
        }),
      );

      const resolved = yield* Fiber.join(response);
      assert.deepEqual(resolved, { ok: true });
    }),
  );

  for (const wireFormat of ["native", "native batch", "Effect cause"] as const) {
    it.effect(`correlates ${wireFormat} extension errors with the originating request`, () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
        });

        const response = yield* transport
          .request("x/private", { hello: "world" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(output);
        const nativeError = {
          code: -32602,
          message: "Synthetic private message",
          data: { field: "hello" },
        };
        const wireResponse = {
          jsonrpc: "2.0",
          id: 1,
          error:
            wireFormat === "Effect cause"
              ? {
                  ...nativeError,
                  _tag: "Cause",
                  data: [{ _tag: "Fail", error: nativeError }],
                }
              : nativeError,
        };
        yield* Queue.offer(
          input,
          encoder.encode(
            `${encodeUnknownJsonString(wireFormat === "native batch" ? [wireResponse] : wireResponse)}\n`,
          ),
        );

        const error = yield* Fiber.join(response).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Expected extension request to fail"),
          }),
        );
        assert.instanceOf(error, AcpError.AcpRequestError);
        assert.deepInclude(error, {
          code: -32602,
          errorMessage: "ACP method 'x/private' failed with code -32602.",
          method: "x/private",
          requestId: 1,
          operation: "receive-response",
        });
        assert.notProperty(error, "data");
      }),
    );
  }

  for (const wireId of [7, "7", "007", "1cf20920-e302-4b0d-992b-5b1426ff4a07"]) {
    it.effect(`preserves exact ${typeof wireId} ID ${wireId} for inbound extension replies`, () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
          onExtRequest: () => Effect.succeed({ ok: true }),
        });

        yield* Queue.offer(
          input,
          yield* encodeJsonl(ExtRequest, {
            jsonrpc: "2.0",
            id: wireId,
            method: "x/test",
            params: {
              hello: "world",
            },
            headers: [],
          }),
        );

        const outbound = yield* Queue.take(output);
        assert.deepEqual(yield* decodeExtResponse(outbound), {
          jsonrpc: "2.0",
          id: wireId,
          result: {
            ok: true,
          },
        });
      }),
    );
  }

  it.effect("preserves the UUID on an extension error reply", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onExtRequest: () => Effect.fail(AcpError.AcpRequestError.invalidParams("Fixture refusal")),
      });
      const replies: Array<{ error: unknown }> = [];
      for (const id of [9, "28ba1cb4-bc49-4df8-b5fd-0be2a6b34de5"]) {
        yield* Queue.offer(
          input,
          encoder.encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "x/test",
              params: {},
            }) + "\n",
          ),
        );
        const reply = JSON.parse(yield* Queue.take(output));
        assert.equal(reply.id, id);
        assert.property(reply, "error");
        assert.notProperty(reply, "result");
        replies.push(reply);
      }
      assert.deepEqual(replies[1]!.error, replies[0]!.error);
    }),
  );

  it.effect("keeps numeric and string identities distinct in one callback batch", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onExtRequest: (_method, params) => Effect.succeed(params),
      });
      const requests = [7, "7", -1, "007"].map((id) => ({
        jsonrpc: "2.0",
        id,
        method: "x/test",
        params: { choice: id },
      }));
      yield* Queue.offer(input, encoder.encode(JSON.stringify(requests) + "\n"));
      const replies = (yield* Queue.take(output))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        replies,
        requests.map(({ id, params }) => ({
          jsonrpc: "2.0",
          id,
          result: params,
        })),
      );
    }),
  );

  it.effect("preserves zero-valued ids for inbound core client requests", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(["session/request_permission"]),
      });
      const inboundRequest = yield* Deferred.make<unknown>();

      yield* transport.serverProtocol
        .run((_clientId, message) => Deferred.succeed(inboundRequest, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      yield* Queue.offer(
        input,
        yield* encodeJsonl(RequestPermissionRequest, {
          jsonrpc: "2.0",
          id: 0,
          method: "session/request_permission",
          params: {
            sessionId: "session-1",
            toolCall: {
              toolCallId: "tool-1",
              title: "Allow mock action",
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
          headers: [],
        }),
      );

      const message = yield* Deferred.await(inboundRequest);
      assert.deepEqual(message, {
        _tag: "Request",
        id: 0,
        tag: "session/request_permission",
        payload: {
          sessionId: "session-1",
          toolCall: {
            toolCallId: "tool-1",
            title: "Allow mock action",
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        headers: [],
      });

      yield* transport.serverProtocol.send(0, {
        _tag: "Exit",
        requestId: 0,
        exit: {
          _tag: "Success",
          value: {
            outcome: {
              outcome: "selected",
              optionId: "allow",
            },
          },
        },
      });

      const outbound = yield* Queue.take(output);
      assert.deepEqual(yield* decodeRequestPermissionResponse(outbound), {
        jsonrpc: "2.0",
        id: 0,
        result: {
          outcome: {
            outcome: "selected",
            optionId: "allow",
          },
        },
      });
    }),
  );

  it.effect("cleans up interrupted extension requests before a late response arrives", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });
      const lateResponse = yield* Deferred.make<unknown>();

      yield* transport.clientProtocol
        .run(0, (message) => Deferred.succeed(lateResponse, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      const response = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.forkScoped);
      const outbound = yield* Queue.take(output);
      assert.deepEqual(yield* decodeExtRequest(outbound), {
        jsonrpc: "2.0",
        id: 1,
        method: "x/test",
        params: {
          hello: "world",
        },
        headers: [],
      });

      yield* Fiber.interrupt(response);
      yield* Queue.offer(
        input,
        yield* encodeJsonl(ExtResponse, {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ok: true,
          },
        }),
      );

      const message = yield* Deferred.await(lateResponse);
      assert.deepEqual(message, {
        _tag: "Exit",
        requestId: 1,
        exit: {
          _tag: "Success",
          value: {
            ok: true,
          },
        },
      });
    }),
  );

  childProcessTest("propagates the real child exit code when the input stream ends", () =>
    Effect.gen(function* () {
      const handle = yield* makeHandle({ ACP_MOCK_EXIT_IMMEDIATELY_CODE: "7" });
      const firstMessage = yield* Deferred.make<unknown>();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio: makeChildStdio(handle),
        terminationError: makeTerminationError(handle),
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* transport.clientProtocol
        .run(0, (message) => Deferred.succeed(firstMessage, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      const message = yield* Deferred.await(firstMessage);
      const exitError = yield* Deferred.await(termination);
      assert.instanceOf(exitError, AcpError.AcpProcessExitedError);
      assert.equal((exitError as AcpError.AcpProcessExitedError).code, 7);
      assert.equal((message as { readonly _tag?: string })._tag, "ClientProtocolError");
      const defect = (message as { readonly error: { readonly reason: unknown } }).error.reason as {
        readonly _tag: string;
        readonly message: string;
        readonly cause: unknown;
      };
      assert.equal(defect._tag, "RpcClientDefect");
      assert.equal(defect.message, "ACP protocol terminated.");
      assert.instanceOf(defect.cause, AcpError.AcpProcessExitedError);
      assert.equal((defect.cause as AcpError.AcpProcessExitedError).code, 7);
    }),
  );

  it.effect("classifies an input stream ending without inventing a cause", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* Queue.end(input);

      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, AcpError.AcpInputStreamEndedError);
      assert.equal(error.message, "ACP input stream ended.");
      assert.equal("cause" in error, false);
    }),
  );

  childProcessTest("does not emit a second process-exit error after a decode failure", () =>
    Effect.gen(function* () {
      const handle = yield* makeHandle({
        ACP_MOCK_MALFORMED_OUTPUT: "1",
        ACP_MOCK_MALFORMED_OUTPUT_EXIT_CODE: "23",
      });
      const terminationCalls = yield* Ref.make(0);
      const firstMessage = yield* Deferred.make<unknown>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio: makeChildStdio(handle),
        terminationError: makeTerminationError(handle),
        serverRequestMethods: new Set(),
        onTermination: () => Ref.update(terminationCalls, (count) => count + 1),
      });

      yield* transport.clientProtocol
        .run(0, (message) => Deferred.succeed(firstMessage, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      const message = yield* Deferred.await(firstMessage);
      assert.equal(yield* Ref.get(terminationCalls), 1);
      assert.equal((message as { readonly _tag?: string })._tag, "ClientProtocolError");
      const defect = (message as { readonly error: { readonly reason: unknown } }).error.reason as {
        readonly _tag: string;
        readonly message: string;
        readonly cause: unknown;
      };
      assert.equal(defect._tag, "RpcClientDefect");
      assert.equal(defect.message, "ACP protocol terminated.");
      assert.instanceOf(defect.cause, AcpError.AcpProtocolParseError);
    }),
  );

  it.effect("keeps client send failure messages independent from the cause", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      const failure = yield* transport.clientProtocol
        .send(0, {
          _tag: "Request",
          id: "request-1",
          tag: "x/test",
          payload: 1n,
          headers: [],
        })
        .pipe(Effect.flip);
      const defect = failure.reason as {
        readonly _tag: string;
        readonly message: string;
        readonly cause: unknown;
      };

      assert.equal(defect._tag, "RpcClientDefect");
      assert.equal(defect.message, "Failed to send ACP protocol message.");
      assert.instanceOf(defect.cause, AcpError.AcpProtocolParseError);
    }),
  );

  it.effect("fails pending extension requests with the propagated exit code", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        terminationError: Effect.succeed(new AcpError.AcpProcessExitedError({ code: 0 })),
        serverRequestMethods: new Set(),
      });

      const response = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.end(input);

      const error = yield* Fiber.join(response).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected request to fail after process exit"),
        }),
      );
      assert.instanceOf(error, AcpError.AcpProcessExitedError);
      assert.equal(error.code, 0);
    }),
  );

  it.effect("fails post-termination requests and skips queue admission callbacks", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const expectedTermination = new AcpError.AcpProcessExitedError({ code: 19 });
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        terminationError: Effect.succeed(expectedTermination),
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* Queue.end(input);
      assert.strictEqual(yield* Deferred.await(termination), expectedTermination);

      const plainError = yield* transport.request("x/after-exit", { ok: true }).pipe(Effect.flip);
      assert.strictEqual(plainError, expectedTermination);

      let isCurrentCalled = false;
      let onQueuedCalled = false;
      const admittedError = yield* transport
        .request(
          "x/after-exit-admitted",
          { ok: true },
          {
            isCurrent: () => {
              isCurrentCalled = true;
              return true;
            },
            onQueued: () =>
              Effect.sync(() => {
                onQueuedCalled = true;
              }),
          },
        )
        .pipe(Effect.flip);

      assert.strictEqual(admittedError, expectedTermination);
      assert.isFalse(isCurrentCalled);
      assert.isFalse(onQueuedCalled);
    }),
  );

  it.effect("terminates the protocol when the outgoing stdout sink fails", () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<Uint8Array>();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const brokenPipe = PlatformError.systemError({
        _tag: "Unknown",
        module: "Stdio",
        method: "stdout",
        cause: new Error("broken pipe"),
      });
      const stdio = Stdio.make({
        args: Effect.succeed([]),
        stdin: Stream.fromQueue(input),
        stdout: () => Sink.fail(brokenPipe),
        stderr: () => Sink.drain,
      });
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      const firstError = yield* transport
        .request("x/write-fail", { hello: "world" })
        .pipe(Effect.flip);
      const terminationError = yield* Deferred.await(termination);
      assert.instanceOf(terminationError, AcpError.AcpTransportError);
      assert.strictEqual((terminationError as AcpError.AcpTransportError).cause, brokenPipe);
      assert.strictEqual(firstError, terminationError);

      const secondError = yield* transport.request("x/after-write-fail", {}).pipe(Effect.flip);
      assert.strictEqual(secondError, terminationError);
    }),
  );

  it.effect(
    "keeps reading notifications and outgoing replies while an inbound extension request waits",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const heldEntered = yield* Deferred.make<void>();
        const heldAnswer = yield* Deferred.make<unknown>();
        const notifications: Array<string> = [];
        const bothNotifications = yield* Deferred.make<void>();

        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
          onNotification: (notification) =>
            Effect.gen(function* () {
              notifications.push(notification.method);
              if (notifications.length === 2) {
                yield* Deferred.succeed(bothNotifications, undefined);
              }
            }),
          onExtRequest: (method) => {
            if (method === "elicitation/create") {
              return Deferred.succeed(heldEntered, undefined).pipe(
                Effect.andThen(Deferred.await(heldAnswer)),
              );
            }
            if (method === "x/fail") {
              return Effect.fail(AcpError.AcpRequestError.invalidParams("Rejected by handler"));
            }
            if (method === "x/unencodable") {
              return Effect.succeed({ bad: 1n });
            }
            return Effect.succeed({ method });
          },
        });

        return yield* Effect.gen(function* () {
          // 1. Send an inbound extension request and hold it open.
          yield* Queue.offer(
            input,
            encoder.encode(
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: "ext-hold-1",
                method: "elicitation/create",
                params: { sessionId: "session-1" },
              })}\n`,
            ),
          );
          yield* Deferred.await(heldEntered);

          // 2. While held open, notifications (including $/cancel_request) arrive in order.
          yield* Queue.offer(
            input,
            yield* encodeJsonl(SessionUpdateNotification, {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "session-1",
                update: {
                  sessionUpdate: "plan",
                  entries: [{ content: "Still flowing", priority: "high", status: "in_progress" }],
                },
              },
            }),
          );
          yield* Queue.offer(
            input,
            encoder.encode(
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                method: "$/cancel_request",
                params: { requestId: "ext-hold-1" },
              })}\n`,
            ),
          );

          const notifWait = yield* Deferred.await(bothNotifications).pipe(
            Effect.timeoutOption("1 second"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          assert.isTrue(Option.isSome(yield* Fiber.join(notifWait)));
          assert.deepEqual(notifications, ["session/update", "$/cancel_request"]);

          // 3. While still held open, an outgoing request receives its reply.
          const outgoing = yield* transport
            .request("x/ping", { ok: true })
            .pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
          const pingWire = JSON.parse(yield* Queue.take(output)) as { id: number; method: string };
          assert.equal(pingWire.method, "x/ping");
          yield* Queue.offer(
            input,
            encoder.encode(
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: pingWire.id,
                result: { pong: true },
              })}\n`,
            ),
          );
          yield* TestClock.adjust("1 second");
          const pingReply = yield* Fiber.join(outgoing);
          assert.isTrue(Option.isSome(pingReply));
          if (Option.isSome(pingReply)) {
            assert.deepEqual(pingReply.value, { pong: true });
          }

          // 4. Concurrent failing and unencodable extension handlers each reply once with their exact ids.
          yield* Queue.offer(
            input,
            encoder.encode(
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: "ext-fail-2",
                method: "x/fail",
                params: {},
              })}\n${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: "ext-unencodable-3",
                method: "x/unencodable",
                params: {},
              })}\n`,
            ),
          );
          const concurrentReplies = [
            JSON.parse(yield* Queue.take(output)) as {
              id: string;
              error?: { code: number; message: string };
              result?: unknown;
            },
            JSON.parse(yield* Queue.take(output)) as {
              id: string;
              error?: { code: number; message: string };
              result?: unknown;
            },
          ];
          const failReply = concurrentReplies.find((reply) => reply.id === "ext-fail-2");
          const unencodableReply = concurrentReplies.find(
            (reply) => reply.id === "ext-unencodable-3",
          );
          assert.equal(failReply?.error?.code, -32602);
          assert.isUndefined(failReply?.result);
          assert.equal(unencodableReply?.error?.code, -32603);
          assert.isUndefined(unencodableReply?.result);

          // 5. Finally answer the held extension request and confirm exact-once delivery.
          assert.equal(yield* Queue.size(output), 0);
          yield* Deferred.succeed(heldAnswer, { action: "accept", content: { q1: "yes" } });
          const heldReply = JSON.parse(yield* Queue.take(output)) as {
            jsonrpc: string;
            id: string;
            result?: unknown;
          };
          assert.deepEqual(heldReply, {
            jsonrpc: "2.0",
            id: "ext-hold-1",
            result: { action: "accept", content: { q1: "yes" } },
          });
          yield* Effect.yieldNow;
          assert.equal(yield* Queue.size(output), 0);
        }).pipe(
          Effect.ensuring(Deferred.succeed(heldAnswer, { action: "cancel" }).pipe(Effect.asVoid)),
        );
      }),
  );

  it.effect(
    "interrupts and joins pending inbound extension handlers on scope close without writing after close",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const connScope = yield* Scope.make();
        const entered = yield* Deferred.make<void>();
        const uninterruptibleEntered = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const cleanupGate = yield* Deferred.make<void>();
        let cleanupCompleted = false;

        yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
          onExtRequest: (method) => {
            if (method === "x/uninterruptible") {
              return Deferred.succeed(uninterruptibleEntered, undefined).pipe(
                Effect.andThen(Deferred.await(cleanupGate)),
                Effect.as({ late: true }),
                Effect.uninterruptible,
              );
            }
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(interrupted, undefined).pipe(
                  Effect.andThen(Deferred.await(cleanupGate)),
                  Effect.andThen(
                    Effect.sync(() => {
                      cleanupCompleted = true;
                    }),
                  ),
                ),
              ),
            );
          },
        }).pipe(Scope.provide(connScope));

        return yield* Effect.gen(function* () {
          yield* Queue.offer(
            input,
            encoder.encode(
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: "ext-close-1",
                method: "elicitation/create",
                params: {},
              })}\n${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: "ext-close-2",
                method: "x/uninterruptible",
                params: {},
              })}\n`,
            ),
          );
          yield* Deferred.await(entered);
          yield* Deferred.await(uninterruptibleEntered);

          const closing = yield* Scope.close(connScope, Exit.void).pipe(Effect.forkChild);
          yield* Deferred.await(interrupted);
          yield* Effect.yieldNow;
          // Scope.close must join pending extension handlers before completing.
          assert.isUndefined(closing.pollUnsafe());
          assert.isFalse(cleanupCompleted);

          yield* Deferred.succeed(cleanupGate, undefined);
          yield* Fiber.join(closing);
          assert.isTrue(cleanupCompleted);
          assert.equal(yield* Queue.size(output), 0);
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(cleanupGate, undefined).pipe(
              Effect.andThen(Scope.close(connScope, Exit.void)),
            ),
          ),
        );
      }),
  );

  it.effect("lets a notification handler close its own connection while a request waits", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const connScope = yield* Scope.make();
      const closed = yield* Deferred.make<void>();
      const handlerInterrupted = yield* Deferred.make<void>();

      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onExtRequest: () =>
          Effect.never.pipe(
            Effect.onInterrupt(() => Deferred.succeed(handlerInterrupted, undefined)),
          ),
        // Notifications run on the reader itself, so closing here must not make
        // the reader wait for its own exit.
        onNotification: () =>
          Scope.close(connScope, Exit.void).pipe(
            Effect.andThen(Deferred.succeed(closed, undefined)),
            Effect.asVoid,
          ),
      }).pipe(Scope.provide(connScope));

      yield* Queue.offer(
        input,
        encoder.encode(
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            id: "waiting",
            method: "elicitation/create",
            params: {},
          })}\n${encodeUnknownJsonString({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: "session-1" },
          })}\n`,
        ),
      );
      yield* Deferred.await(handlerInterrupted);
      const outcome = yield* Deferred.await(closed).pipe(
        Effect.timeoutOption("1 second"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(outcome), "closing from the reader never finished");
    }),
  );

  it.effect(
    "bounds concurrent pending inbound extension requests and rejects excess with overloaded error",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const limit = AcpProtocol.ACP_MAX_PENDING_INBOUND_EXTENSION_REQUESTS;
        const releaseAll = yield* Deferred.make<void>();
        const allEntered = yield* Deferred.make<void>();
        let enteredCount = 0;

        yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
          onExtRequest: (_method, params) =>
            Effect.gen(function* () {
              enteredCount += 1;
              if (enteredCount === limit) {
                yield* Deferred.succeed(allEntered, undefined);
              }
              yield* Deferred.await(releaseAll);
              return params;
            }),
        });

        return yield* Effect.gen(function* () {
          const initialBatch = Array.from(
            { length: limit },
            (_, index) =>
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: `ext-slot-${index}`,
                method: "elicitation/create",
                params: { slot: index },
              })}\n`,
          ).join("");
          yield* Queue.offer(input, encoder.encode(initialBatch));

          const enteredWait = yield* Deferred.await(allEntered).pipe(
            Effect.timeoutOption("1 second"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          assert.isTrue(Option.isSome(yield* Fiber.join(enteredWait)));
          assert.equal(enteredCount, limit);

          // One more request above the bound gets an immediate overloaded error.
          yield* Queue.offer(
            input,
            encoder.encode(
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: "ext-overflow",
                method: "elicitation/create",
                params: { slot: limit },
              })}\n`,
            ),
          );
          const overflowReply = JSON.parse(yield* Queue.take(output)) as {
            id: string;
            error?: { code: number; message: string };
            result?: unknown;
          };
          assert.equal(overflowReply.id, "ext-overflow");
          assert.equal(overflowReply.error?.code, -32001);
          assert.isUndefined(overflowReply.result);
          assert.equal(enteredCount, limit);

          // Releasing the pending requests answers all of them and frees capacity.
          yield* Deferred.succeed(releaseAll, undefined);
          const seenIds = new Set<string>();
          for (let index = 0; index < limit; index += 1) {
            const reply = JSON.parse(yield* Queue.take(output)) as {
              id: string;
              result?: { slot: number };
            };
            seenIds.add(reply.id);
            assert.equal(reply.id, `ext-slot-${reply.result?.slot}`);
          }
          assert.equal(seenIds.size, limit);

          yield* Queue.offer(
            input,
            encoder.encode(
              `${encodeUnknownJsonString({
                jsonrpc: "2.0",
                id: "ext-after-release",
                method: "elicitation/create",
                params: { slot: 999 },
              })}\n`,
            ),
          );
          const afterReply = JSON.parse(yield* Queue.take(output)) as {
            jsonrpc: string;
            id: string;
            result?: { slot: number };
          };
          assert.deepEqual(afterReply, {
            jsonrpc: "2.0",
            id: "ext-after-release",
            result: { slot: 999 },
          });
        }).pipe(Effect.ensuring(Deferred.succeed(releaseAll, undefined).pipe(Effect.asVoid)));
      }),
  );
});
