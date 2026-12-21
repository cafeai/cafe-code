import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as RpcMessage from "effect/unstable/rpc/RpcMessage";

import * as AcpClient from "../client.ts";
import * as AcpError from "../errors.ts";
import * as AcpProtocol from "../protocol.ts";
import { makeAcpRequestIdParser } from "./requestIds.ts";
import { makeInMemoryStdio } from "./stdio.ts";

const textEncoder = new TextEncoder();

const encodeWireLine = (value: unknown): Uint8Array =>
  textEncoder.encode(`${JSON.stringify(value)}\n`);

const parseWireLines = (chunk: string): ReadonlyArray<Record<string, unknown>> =>
  chunk
    .trimEnd()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const makeSuccessExit = (
  requestId: string | number,
  value: unknown,
): RpcMessage.ResponseExitEncoded => ({
  _tag: "Exit",
  requestId,
  exit: {
    _tag: "Success",
    value,
  },
});

const makeFailureExit = (
  requestId: string | number,
  code: number,
  message: string,
): RpcMessage.ResponseExitEncoded => ({
  _tag: "Exit",
  requestId,
  exit: {
    _tag: "Failure",
    cause: [{ _tag: "Fail", error: { code, message } }],
  },
});

describe("ACP JSON-RPC batch parser/encoder", () => {
  it("emits the reply immediately for a mixed notification and single request batch across numeric and string IDs", () => {
    const parser = makeAcpRequestIdParser(1);

    for (const wireId of [0, -1, 7, "7", "007", "", "1cf20920-e302-4b0d-992b-5b1426ff4a07"]) {
      const decoded = parser.decode(
        `${JSON.stringify([
          { jsonrpc: "2.0", method: "session/update", params: { seq: 1 } },
          { jsonrpc: "2.0", id: wireId, method: "x/test", params: { wireId } },
          { jsonrpc: "2.0", id: null, method: "x/null_notify", params: { seq: 2 } },
        ])}\n`,
      );

      assert.equal(decoded.length, 3);
      const [first, second, third] = decoded;
      assert.equal(first?._tag, "Request");
      assert.equal(second?._tag, "Request");
      assert.equal(third?._tag, "Request");
      if (first?._tag !== "Request" || second?._tag !== "Request" || third?._tag !== "Request") {
        assert.fail("Expected three decoded Request records");
      }
      assert.equal(first.id, "");
      assert.equal(first.tag, "session/update");
      assert.isNumber(second.id);
      assert.equal(second.tag, "x/test");
      assert.equal(third.id, "");
      assert.equal(third.tag, "x/null_notify");

      const encoded = parser.encode(makeSuccessExit(second.id, { echoed: wireId }));
      assert.isString(encoded);
      if (typeof encoded !== "string") {
        assert.fail("Expected immediate JSONL reply string");
      }
      assert.deepEqual(parseWireLines(encoded), [
        {
          jsonrpc: "2.0",
          id: wireId,
          result: { echoed: wireId },
        },
      ]);
    }
  });

  it("decodes notification-only and empty batches without leaking pending request slots", () => {
    const parser = makeAcpRequestIdParser(1);

    const emptyDecoded = parser.decode("[]\n");
    assert.deepEqual(emptyDecoded, []);

    const notifOnly = parser.decode(
      `${JSON.stringify([
        { jsonrpc: "2.0", method: "x/notify_one", params: { n: 1 } },
        { jsonrpc: "2.0", id: null, method: "x/notify_two", params: { n: 2 } },
      ])}\n`,
    );
    assert.equal(notifOnly.length, 2);
    for (const message of notifOnly) {
      assert.equal(message._tag, "Request");
      if (message._tag === "Request") {
        assert.equal(message.id, "");
      }
    }

    const followUp = parser.decode(
      `${JSON.stringify({ jsonrpc: "2.0", id: "after-notifs", method: "x/check", params: {} })}\n`,
    );
    const request = followUp[0];
    assert.equal(request?._tag, "Request");
    if (request?._tag !== "Request") {
      assert.fail("Expected single request after notification-only batch");
    }
    const encoded = parser.encode(makeSuccessExit(request.id, { ok: true }));
    assert.isString(encoded);
    if (typeof encoded !== "string") {
      assert.fail("Expected encoded reply for follow-up request");
    }
    assert.deepEqual(parseWireLines(encoded), [
      { jsonrpc: "2.0", id: "after-notifs", result: { ok: true } },
    ]);
  });

  it("correlates only non-null request IDs across mixed multi-request batches, out-of-order exits, chunks, and encoding retries", () => {
    const parser = makeAcpRequestIdParser(4);
    const decoded = parser.decode(
      `${JSON.stringify([
        { jsonrpc: "2.0", method: "x/n1", params: {} },
        { jsonrpc: "2.0", id: 7, method: "x/test", params: { choice: 7 } },
        { jsonrpc: "2.0", id: null, method: "x/n2", params: {} },
        { jsonrpc: "2.0", id: "7", method: "x/test", params: { choice: "7" } },
        { jsonrpc: "2.0", id: -1, method: "x/test", params: { choice: -1 } },
        { jsonrpc: "2.0", id: "007", method: "x/test", params: { choice: "007" } },
        { jsonrpc: "2.0", method: "x/n3", params: {} },
      ])}\n`,
    );

    assert.equal(decoded.length, 7);
    const requestMessages = decoded.filter(
      (message): message is RpcMessage.RequestEncoded =>
        message._tag === "Request" && message.id !== "",
    );
    assert.equal(requestMessages.length, 4);
    const [reqNum7, reqStr7, reqNeg1, req007] = requestMessages;
    if (!reqNum7 || !reqStr7 || !reqNeg1 || !req007) {
      assert.fail("Expected four admitted requests");
    }

    // Non-terminal chunk restores wire ID without completing the batch.
    const chunkEncoded = parser.encode({
      _tag: "Chunk",
      requestId: reqStr7.id,
      values: ["partial"],
    });
    assert.isString(chunkEncoded);
    if (typeof chunkEncoded !== "string") {
      assert.fail("Expected encoded chunk");
    }
    assert.deepEqual(parseWireLines(chunkEncoded), [
      { jsonrpc: "2.0", chunk: true, id: "7", result: ["partial"] },
    ]);

    // An encoding error (BigInt) must throw before mutating batch or pending state.
    assert.throws(() => parser.encode(makeSuccessExit(req007.id, 1n)), TypeError);

    // Complete out of order, with a duplicate exit ignored once settled.
    assert.isUndefined(parser.encode(makeFailureExit(req007.id, -32603, "encoding failed")));
    assert.isUndefined(parser.encode(makeSuccessExit(reqNum7.id, { choice: 7 })));
    assert.isUndefined(parser.encode(makeSuccessExit(reqNum7.id, { choice: "duplicate-ignored" })));
    assert.isUndefined(parser.encode(makeSuccessExit(reqNeg1.id, { choice: -1 })));

    const flushed = parser.encode(makeSuccessExit(reqStr7.id, { choice: "7" }));
    assert.isString(flushed);
    if (typeof flushed !== "string") {
      assert.fail("Expected flushed multi-request batch replies");
    }
    const replies = parseWireLines(flushed);
    assert.equal(replies.length, 4);
    assert.deepEqual(replies.slice(0, 3), [
      { jsonrpc: "2.0", id: 7, result: { choice: 7 } },
      { jsonrpc: "2.0", id: "7", result: { choice: "7" } },
      { jsonrpc: "2.0", id: -1, result: { choice: -1 } },
    ]);
    assert.equal(replies[3]?.id, "007");
    assert.property(replies[3], "error");
    assert.notProperty(replies[3], "result");

    // All four slots were released, so all four wire IDs can be admitted again immediately.
    const reused = parser.decode(
      `${JSON.stringify([
        { jsonrpc: "2.0", id: 7, method: "x/reuse", params: {} },
        { jsonrpc: "2.0", id: "7", method: "x/reuse", params: {} },
        { jsonrpc: "2.0", id: -1, method: "x/reuse", params: {} },
        { jsonrpc: "2.0", id: "007", method: "x/reuse", params: {} },
      ])}\n`,
    );
    assert.equal(reused.length, 4);
  });

  it("preserves pending, length, duplicate, and nested-array limits with atomic rollback on failed batches", () => {
    const parser = makeAcpRequestIdParser(2);

    const liveDecoded = parser.decode(
      `${JSON.stringify({ jsonrpc: "2.0", id: "live", method: "x/live", params: {} })}\n`,
    );
    const liveReq = liveDecoded[0];
    assert.equal(liveReq?._tag, "Request");
    if (liveReq?._tag !== "Request") {
      assert.fail("Expected live request");
    }

    // Exceeding maxPendingRequests rolls back newly admitted items without harming pre-existing ones.
    assert.throws(
      () =>
        parser.decode(
          `${JSON.stringify([
            { jsonrpc: "2.0", method: "x/notif", params: {} },
            { jsonrpc: "2.0", id: 1, method: "x/a", params: {} },
            { jsonrpc: "2.0", id: 2, method: "x/b", params: {} },
          ])}\n`,
        ),
      /Too many pending ACP callback requests\./u,
    );

    // Duplicate ID inside a batch fails and rolls back the earlier item.
    assert.throws(
      () =>
        parser.decode(
          `${JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "x/a", params: {} },
            { jsonrpc: "2.0", id: 1, method: "x/b", params: {} },
          ])}\n`,
        ),
      /Duplicate pending ACP request ID\./u,
    );

    // Overlong string ID (> 1024 chars) fails and rolls back.
    assert.throws(
      () =>
        parser.decode(
          `${JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "x/a", params: {} },
            { jsonrpc: "2.0", id: "x".repeat(1025), method: "x/b", params: {} },
          ])}\n`,
        ),
      /Invalid ACP request ID\./u,
    );

    // Nested arrays inside a batch are rejected instead of entering ndJsonRpc's batch path.
    assert.throws(
      () =>
        parser.decode(
          `${JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "x/a", params: {} },
            [{ jsonrpc: "2.0", id: 2, method: "x/nested", params: {} }],
          ])}\n`,
        ),
      /Invalid ACP batch item\./u,
    );

    // Malformed non-string method request inside a batch fails and rolls back.
    assert.throws(
      () =>
        parser.decode(
          `${JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "x/a", params: {} },
            { jsonrpc: "2.0", id: 2, method: 123, params: {} },
          ])}\n`,
        ),
      /Invalid ACP request\./u,
    );

    // Notifications never consume pending slots, and id: 1 is still free because prior failures rolled back.
    const validMixed = parser.decode(
      `${JSON.stringify([
        { jsonrpc: "2.0", method: "x/n1", params: {} },
        { jsonrpc: "2.0", method: "x/n2", params: {} },
        { jsonrpc: "2.0", method: "x/n3", params: {} },
        { jsonrpc: "2.0", id: 1, method: "x/ok", params: {} },
      ])}\n`,
    );
    const okReq = validMixed[3];
    assert.equal(okReq?._tag, "Request");
    if (okReq?._tag !== "Request") {
      assert.fail("Expected admitted request id 1");
    }

    const okReply = parser.encode(makeSuccessExit(okReq.id, { ok: 1 }));
    const liveReply = parser.encode(makeSuccessExit(liveReq.id, { ok: "live" }));
    assert.isString(okReply);
    assert.isString(liveReply);
    if (typeof okReply !== "string" || typeof liveReply !== "string") {
      assert.fail("Expected both replies to encode");
    }
    assert.deepEqual(parseWireLines(okReply), [{ jsonrpc: "2.0", id: 1, result: { ok: 1 } }]);
    assert.deepEqual(parseWireLines(liveReply), [
      { jsonrpc: "2.0", id: "live", result: { ok: "live" } },
    ]);
  });
});

describe("ACP protocol wire batch replies", () => {
  it.effect(
    "runs notifications, correlates native errors, and emits exact replies for mixed protocol batches",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const observedNotifications = yield* Ref.make<ReadonlyArray<string>>([]);
        const notificationsDone = yield* Deferred.make<void>();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
          onNotification: (notification) =>
            Ref.updateAndGet(observedNotifications, (items) => [
              ...items,
              `${notification._tag}:${notification.method}`,
            ]).pipe(
              Effect.flatMap((items) =>
                items.length === 2
                  ? Deferred.succeed(notificationsDone, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          onExtRequest: (_method, params) => {
            if (
              typeof params === "object" &&
              params !== null &&
              "unserializable" in params &&
              params.unserializable === true
            ) {
              return Effect.succeed(1n);
            }
            return Effect.succeed(params);
          },
        });

        // Issue one outgoing extension request so we also verify a native error response inside the same mixed batch.
        const outgoingFiber = yield* transport
          .request("x/outbound", { ping: true })
          .pipe(Effect.forkScoped);
        const outgoingRaw = yield* Queue.take(output);
        const outgoingRequest = parseWireLines(outgoingRaw)[0];
        assert.isNumber(outgoingRequest?.id);
        if (typeof outgoingRequest?.id !== "number") {
          assert.fail("Expected numeric outgoing request ID");
        }

        const uuid = "1cf20920-e302-4b0d-992b-5b1426ff4a07";
        yield* Queue.offer(
          input,
          encodeWireLine([
            {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "session-batch",
                update: { sessionUpdate: "plan", entries: [] },
              },
            },
            {
              jsonrpc: "2.0",
              id: outgoingRequest.id,
              error: { code: -32602, message: "Synthetic private message" },
            },
            { jsonrpc: "2.0", id: 7, method: "x/test", params: { choice: 7 } },
            { jsonrpc: "2.0", id: null, method: "x/notify", params: { step: 2 } },
            { jsonrpc: "2.0", id: "7", method: "x/test", params: { unserializable: true } },
            { jsonrpc: "2.0", id: uuid, method: "x/test", params: { choice: uuid } },
          ]),
        );

        yield* Deferred.await(notificationsDone);
        assert.deepEqual(yield* Ref.get(observedNotifications), [
          "SessionUpdate:session/update",
          "ExtNotification:x/notify",
        ]);

        const outgoingError = yield* Fiber.join(outgoingFiber).pipe(Effect.flip);
        assert.instanceOf(outgoingError, AcpError.AcpRequestError);
        assert.equal((outgoingError as AcpError.AcpRequestError).code, -32602);

        const replies = parseWireLines(yield* Queue.take(output));
        assert.equal(replies.length, 3);
        assert.deepEqual(replies[0], {
          jsonrpc: "2.0",
          id: 7,
          result: { choice: 7 },
        });
        assert.equal(replies[1]?.id, "7");
        assert.property(replies[1], "error");
        assert.notProperty(replies[1], "result");
        assert.deepEqual(replies[2], {
          jsonrpc: "2.0",
          id: uuid,
          result: { choice: uuid },
        });
      }),
  );

  it.effect("runs notification-only batches and emits zero wire replies", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const observed = yield* Ref.make<ReadonlyArray<string>>([]);
      const allNotificationsRan = yield* Deferred.make<void>();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onNotification: (notification) =>
          Ref.updateAndGet(observed, (items) => [...items, notification.method]).pipe(
            Effect.flatMap((items) =>
              items.length === 3
                ? Deferred.succeed(allNotificationsRan, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
        onExtRequest: (_method, params) => Effect.succeed(params),
      });

      yield* Queue.offer(
        input,
        encodeWireLine([
          {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-notif-only",
              update: { sessionUpdate: "plan", entries: [] },
            },
          },
          { jsonrpc: "2.0", method: "x/first", params: { n: 1 } },
          { jsonrpc: "2.0", id: null, method: "x/second", params: { n: 2 } },
        ]),
      );

      yield* Deferred.await(allNotificationsRan);
      assert.deepEqual(yield* Ref.get(observed), ["session/update", "x/first", "x/second"]);

      // A subsequent sentinel request must be the very first frame emitted on stdout.
      yield* Queue.offer(
        input,
        encodeWireLine({
          jsonrpc: "2.0",
          id: "sentinel",
          method: "x/sentinel",
          params: { ok: true },
        }),
      );
      const firstWireOutput = parseWireLines(yield* Queue.take(output));
      assert.deepEqual(firstWireOutput, [{ jsonrpc: "2.0", id: "sentinel", result: { ok: true } }]);
    }),
  );

  it.effect(
    "preserves existing pure-request batch framing, single-line IDs, and id-less outgoing notifications",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
          onExtRequest: (_method, params) => Effect.succeed(params),
        });

        // Outgoing notifications continue to omit the JSON-RPC id field.
        yield* transport.notify("session/cancel", { sessionId: "session-1" });
        const outboundNotification = parseWireLines(yield* Queue.take(output))[0];
        assert.isDefined(outboundNotification);
        assert.notProperty(outboundNotification, "id");
        assert.deepEqual(outboundNotification, {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "session-1" },
          headers: [],
        });

        // Existing pure-request batch emits all JSONL replies in one batched output chunk.
        const pureBatch = [7, "7", -1, "007"].map((id) => ({
          jsonrpc: "2.0",
          id,
          method: "x/test",
          params: { choice: id },
        }));
        yield* Queue.offer(input, encodeWireLine(pureBatch));
        const pureBatchReplies = parseWireLines(yield* Queue.take(output));
        assert.deepEqual(
          pureBatchReplies,
          pureBatch.map(({ id, params }) => ({
            jsonrpc: "2.0",
            id,
            result: params,
          })),
        );

        // Single-line zero and string IDs continue to round-trip cleanly.
        for (const id of [0, "", "single-id"]) {
          yield* Queue.offer(
            input,
            encodeWireLine({ jsonrpc: "2.0", id, method: "x/test", params: { id } }),
          );
          assert.deepEqual(parseWireLines(yield* Queue.take(output)), [
            { jsonrpc: "2.0", id, result: { id } },
          ]);
        }
      }),
  );

  it.effect(
    "handles concurrent overlapping mixed batches and out-of-order core RPC handlers with distinct string and numeric IDs",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const acp = yield* AcpClient.make(stdio);

        const notifications = yield* Ref.make<ReadonlyArray<string>>([]);
        const batch1NotificationsRan = yield* Deferred.make<void>();
        const batch2NotificationRan = yield* Deferred.make<void>();
        const permissionStarted = yield* Deferred.make<void>();
        const releasePermission = yield* Deferred.make<void>();
        const batch1ReadFinished = yield* Deferred.make<void>();

        const recordNotification = (label: string) =>
          Ref.updateAndGet(notifications, (items) => [...items, label]).pipe(
            Effect.flatMap((items) => {
              if (items.length === 2) {
                return Deferred.succeed(batch1NotificationsRan, undefined).pipe(Effect.asVoid);
              }
              if (items.length === 3) {
                return Deferred.succeed(batch2NotificationRan, undefined).pipe(Effect.asVoid);
              }
              return Effect.void;
            }),
          );

        yield* acp.handleSessionUpdate((notification) =>
          recordNotification(`session:${notification.sessionId}`),
        );
        yield* acp.handleExtNotification(
          "x/note",
          Schema.Struct({ tag: Schema.String }),
          (payload) => recordNotification(`ext:${payload.tag}`),
        );
        yield* acp.handleRequestPermission(() =>
          Deferred.succeed(permissionStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releasePermission)),
            Effect.as({
              outcome: {
                outcome: "selected" as const,
                optionId: "allow",
              },
            }),
          ),
        );
        yield* acp.handleReadTextFile((request) =>
          Effect.gen(function* () {
            if (request.path === "/batch-1.txt") {
              yield* Deferred.succeed(batch1ReadFinished, undefined);
            }
            return { content: `read:${request.path}` };
          }),
        );

        // Batch 1 mixes two notifications with two concurrent core RPC requests (string "perm-1" blocked, numeric 7 fast).
        yield* Queue.offer(
          input,
          encodeWireLine([
            {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-1",
                update: { sessionUpdate: "plan", entries: [] },
              },
            },
            {
              jsonrpc: "2.0",
              id: "perm-1",
              method: "session/request_permission",
              params: {
                sessionId: "s-1",
                toolCall: { toolCallId: "tool-1", title: "Allow" },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
              },
            },
            { jsonrpc: "2.0", method: "x/note", params: { tag: "b1" } },
            {
              jsonrpc: "2.0",
              id: 7,
              method: "fs/read_text_file",
              params: { sessionId: "s-1", path: "/batch-1.txt" },
            },
          ]),
        );

        yield* Deferred.await(batch1NotificationsRan);
        yield* Deferred.await(permissionStarted);
        yield* Deferred.await(batch1ReadFinished);

        // While Batch 1 is still waiting on "perm-1", Batch 2 arrives with a notification and string ID "7".
        yield* Queue.offer(
          input,
          encodeWireLine([
            { jsonrpc: "2.0", id: null, method: "x/note", params: { tag: "b2" } },
            {
              jsonrpc: "2.0",
              id: "7",
              method: "fs/read_text_file",
              params: { sessionId: "s-1", path: "/batch-2.txt" },
            },
          ]),
        );

        yield* Deferred.await(batch2NotificationRan);

        // Batch 2 must reply immediately without waiting for Batch 1 or colliding with numeric ID 7.
        const batch2Replies = parseWireLines(yield* Queue.take(output));
        assert.deepEqual(batch2Replies, [
          {
            jsonrpc: "2.0",
            id: "7",
            result: { content: "read:/batch-2.txt" },
          },
        ]);

        // Unblock "perm-1" so Batch 1 completes and emits both of its replies with exact wire IDs.
        yield* Deferred.succeed(releasePermission, undefined);
        const batch1Replies = parseWireLines(yield* Queue.take(output));
        assert.deepEqual(batch1Replies, [
          {
            jsonrpc: "2.0",
            id: "perm-1",
            result: {
              outcome: {
                outcome: "selected",
                optionId: "allow",
              },
            },
          },
          {
            jsonrpc: "2.0",
            id: 7,
            result: { content: "read:/batch-1.txt" },
          },
        ]);

        assert.deepEqual(yield* Ref.get(notifications), ["session:s-1", "ext:b1", "ext:b2"]);
      }),
  );

  it.effect(
    "enforces ACP_MAX_PENDING_EXTENSION_REQUESTS on batches while excluding notifications",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const termination = yield* Deferred.make<AcpError.AcpError>();
        yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(["fs/read_text_file"]),
          onExtRequest: (_method, params) => Effect.succeed(params),
          onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
        });

        // More than ACP_MAX_PENDING_EXTENSION_REQUESTS notifications plus 1 request must still succeed.
        const notificationsPlusOneRequest = [
          ...Array.from(
            { length: AcpProtocol.ACP_MAX_PENDING_EXTENSION_REQUESTS + 5 },
            (_, index) => ({
              jsonrpc: "2.0",
              method: "x/bulk_notify",
              params: { index },
            }),
          ),
          {
            jsonrpc: "2.0",
            id: "within-limit",
            method: "x/ping",
            params: { ok: true },
          },
        ];
        yield* Queue.offer(input, encodeWireLine(notificationsPlusOneRequest));
        assert.deepEqual(parseWireLines(yield* Queue.take(output)), [
          { jsonrpc: "2.0", id: "within-limit", result: { ok: true } },
        ]);

        // Exceeding ACP_MAX_PENDING_EXTENSION_REQUESTS with real requests still terminates with a parse error.
        const tooManyRequests = Array.from(
          { length: AcpProtocol.ACP_MAX_PENDING_EXTENSION_REQUESTS + 1 },
          (_, index) => ({
            jsonrpc: "2.0",
            id: index + 1,
            method: "fs/read_text_file",
            params: { sessionId: "s-limit", path: `/file-${index}.txt` },
          }),
        );
        yield* Queue.offer(input, encodeWireLine(tooManyRequests));

        const error = yield* Deferred.await(termination);
        assert.instanceOf(error, AcpError.AcpProtocolParseError);
        assert.equal((error as AcpError.AcpProtocolParseError).operation, "decode-wire-message");
      }),
  );
});
