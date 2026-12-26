import * as ProviderJsonSchema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as AcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

const decodeProviderJsonString = ProviderJsonSchema.decodeUnknownSync(
  ProviderJsonSchema.fromJsonString(ProviderJsonSchema.Unknown),
);
const encodeProviderJsonString = ProviderJsonSchema.encodeUnknownSync(
  ProviderJsonSchema.fromJsonString(ProviderJsonSchema.Unknown),
);

const warningPrefix = "warning: sandbox could not be applied:";
const privateDiagnostic = " /private/provider-secret-path: endpoint is a symlink";
const genericFailure = AcpErrors.AcpRequestError.internalError("Sandbox unavailable.");
const specificFailure = AcpErrors.AcpRequestError.internalError("Sandbox socket alias refused.");

// Keep these tests independent of Grok's classifier vocabulary: the shared
// runtime must preserve complete provider-owned diagnostic records, regardless
// of which provider maps them into safe errors. Raw fixture text never becomes
// the returned error, even when stdout closes before its final stderr arrives.
const classifyStartupStderr = (stderr: string) =>
  !stderr.includes(warningPrefix)
    ? undefined
    : stderr.includes("endpoint is a symlink")
      ? specificFailure
      : genericFailure;

const makeRuntime = (input: {
  readonly stderr: Stream.Stream<Uint8Array>;
  readonly stdout?: Stream.Stream<Uint8Array>;
  readonly stdin?: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly running?: boolean;
  readonly requestLogger?: AcpSessionRuntime.AcpSessionRuntimeOptions["requestLogger"];
}) =>
  Effect.gen(function* () {
    const requestObserved = yield* Deferred.make<void>();
    return yield* AcpSessionRuntime.make({
      spawn: { command: "mock-acp-agent", args: [] },
      cwd: process.cwd(),
      authMethodId: "cached-token",
      clientInfo: { name: "acp-startup-test", version: "0.0.0" },
      classifyStartupStderr,
      ...(input.requestLogger ? { requestLogger: input.requestLogger } : {}),
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(7_002),
              exitCode: input.running
                ? Effect.never
                : Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(input.running ?? false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin:
                input.stdin ?? Sink.forEach(() => Deferred.succeed(requestObserved, undefined)),
              // Close stdout while initialize is awaiting its response. This
              // models immediate provider exit without depending on OS pipe
              // callback ordering or accidentally closing before admission.
              stdout:
                input.stdout ??
                Stream.fromEffect(Deferred.await(requestObserved)).pipe(Stream.drain),
              stderr: input.stderr,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      ),
    );
  });

describe("AcpSessionRuntime startup stderr", () => {
  it.effect("preserves a split warning when stdout closes before stderr finishes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stderr = Stream.make(warningPrefix).pipe(
          Stream.concat(
            Stream.fromEffect(Effect.sleep("10 millis").pipe(Effect.as(privateDiagnostic))),
          ),
          Stream.encodeText,
        );
        const runtime = yield* makeRuntime({ stderr });
        const startup = yield* runtime.start().pipe(Effect.flip, Effect.forkScoped);

        yield* TestClock.adjust("20 millis");
        const failure = yield* Fiber.join(startup);
        expect(failure).toBe(specificFailure);
        expect(encodeProviderJsonString(failure)).not.toContain("provider-secret-path");
      }),
    ),
  );

  it.effect("classifies a completed warning without waiting for an open stderr pipe", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stderr = Stream.make(warningPrefix).pipe(
          Stream.concat(
            Stream.fromEffect(Effect.sleep("10 millis").pipe(Effect.as(`${privateDiagnostic}\n`))),
          ),
          Stream.concat(Stream.never),
          Stream.encodeText,
        );
        const runtime = yield* makeRuntime({ stderr });
        const startup = yield* runtime.start().pipe(Effect.flip, Effect.forkScoped);

        yield* TestClock.adjust("20 millis");
        expect(startup.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(startup)).toBe(specificFailure);
      }),
    ),
  );

  it.effect(
    "preserves the original process failure when stderr contains no recognized warning",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let originalFailure: unknown;
          const runtime = yield* makeRuntime({
            stderr: Stream.make("unclassified private provider diagnostic\n").pipe(
              Stream.encodeText,
            ),
            requestLogger: (event) =>
              Effect.sync(() => {
                if (event.cause) originalFailure = Cause.squash(event.cause);
              }),
          });
          const failure = yield* runtime.start().pipe(Effect.flip);

          expect(failure).toBe(originalFailure);
          expect(failure).toMatchObject({ _tag: "AcpTransportError", operation: "call-rpc" });
          expect(encodeProviderJsonString(failure)).not.toContain("private provider diagnostic");
        }),
      ),
  );

  it.effect("bounds failure draining when the provider leaves stderr open", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requestFailed = yield* Deferred.make<void>();
        const runtime = yield* makeRuntime({
          stderr: Stream.never,
          requestLogger: (event) =>
            event.status === "failed"
              ? Deferred.succeed(requestFailed, undefined).pipe(Effect.asVoid)
              : Effect.void,
        });
        const startup = yield* runtime.start().pipe(Effect.flip, Effect.forkScoped);

        yield* Deferred.await(requestFailed);
        yield* TestClock.adjust("1 second");
        // Poll before joining: a missing bound must produce an assertion
        // failure, rather than hanging until the suite's wall-clock timeout.
        expect(startup.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(startup)).toMatchObject({
          _tag: "AcpTransportError",
          operation: "call-rpc",
        });
      }),
    ),
  );

  it.effect("fails closed on an oversized unterminated warning after an unrelated line", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* makeRuntime({
          stderr: Stream.make(
            `unrelated diagnostic\n${warningPrefix}${"x".repeat(12 * 1024)}`,
          ).pipe(Stream.concat(Stream.never), Stream.encodeText),
          stdout: Stream.never,
          running: true,
        });
        const startup = yield* runtime.start().pipe(Effect.flip, Effect.forkScoped);

        yield* TestClock.adjust("1 second");
        expect(startup.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(startup)).toBe(genericFailure);
      }),
    ),
  );

  for (const unterminatedWarning of [false, true]) {
    it.effect(
      unterminatedWarning
        ? "refuses an otherwise successful startup with an unterminated sandbox warning"
        : "does not wait for stderr completion on successful startup",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const replies = yield* Queue.unbounded<Uint8Array>();
            const encoder = new TextEncoder();
            const decoder = new TextDecoder();
            const runtime = yield* makeRuntime({
              stderr: unterminatedWarning
                ? Stream.make(warningPrefix).pipe(Stream.concat(Stream.never), Stream.encodeText)
                : Stream.never,
              stdout: Stream.fromQueue(replies),
              running: true,
              stdin: Sink.forEach((chunk: Uint8Array) =>
                Effect.gen(function* () {
                  for (const line of decoder.decode(chunk).trim().split("\n")) {
                    const request = decodeProviderJsonString(line) as {
                      readonly id: number;
                      readonly method: string;
                    };
                    const result =
                      request.method === "initialize"
                        ? { protocolVersion: 1 }
                        : request.method === "session/new"
                          ? { sessionId: "mock-startup-session" }
                          : {};
                    yield* Queue.offer(
                      replies,
                      encoder.encode(
                        `${encodeProviderJsonString({ jsonrpc: "2.0", id: request.id, result })}\n`,
                      ),
                    );
                  }
                }),
              ),
            });

            // The test clock is deliberately never advanced. Adding a drain
            // deadline to success would stall this otherwise immediate handshake.
            if (unterminatedWarning) {
              expect(yield* runtime.start().pipe(Effect.flip)).toBe(genericFailure);
            } else {
              expect((yield* runtime.start()).sessionId).toBe("mock-startup-session");
            }
          }),
        ),
    );
  }
});

const makeInteractiveMockRuntime = (options: {
  readonly beforeSession?: AcpSessionRuntime.AcpSessionRuntimeOptions["beforeSession"];
  readonly validateConfigOptionValues?: boolean;
  readonly retainCompletedToolCallUpdates?: boolean;
  readonly resumeSessionId?: string;
  readonly onRequest: (
    request: { readonly id: number; readonly method: string; readonly params?: unknown },
    send: (msg: unknown) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<Uint8Array>();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const send = (msg: unknown) =>
      Queue.offer(replies, encoder.encode(`${encodeProviderJsonString(msg)}\n`)).pipe(
        Effect.asVoid,
      );

    const runtime = yield* AcpSessionRuntime.make({
      spawn: { command: "mock-acp-agent", args: [] },
      cwd: process.cwd(),
      authMethodId: () => Effect.succeed(undefined),
      clientInfo: { name: "acp-optin-test", version: "0.0.0" },
      ...(options.beforeSession ? { beforeSession: options.beforeSession } : {}),
      ...(options.resumeSessionId
        ? { resumeSessionId: options.resumeSessionId, resumeSessionPolicy: "acknowledged" as const }
        : {}),
      ...(options.validateConfigOptionValues !== undefined
        ? { validateConfigOptionValues: options.validateConfigOptionValues }
        : {}),
      ...(options.retainCompletedToolCallUpdates !== undefined
        ? { retainCompletedToolCallUpdates: options.retainCompletedToolCallUpdates }
        : {}),
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(7_003),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.forEach((chunk: Uint8Array) =>
                Effect.gen(function* () {
                  for (const line of decoder.decode(chunk).trim().split("\n")) {
                    if (!line) continue;
                    const msg = decodeProviderJsonString(line) as {
                      readonly id?: number;
                      readonly method: string;
                      readonly params?: unknown;
                    };
                    if (msg.id !== undefined) {
                      yield* options.onRequest(
                        { id: msg.id, method: msg.method, params: msg.params },
                        send,
                      );
                    }
                  }
                }),
              ),
              stdout: Stream.fromQueue(replies),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      ),
    );
    return { runtime, send };
  });

describe("AcpSessionRuntime opt-in resume config & completed tool updates", () => {
  const singleOptionLoadConfig = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "saved-model",
      options: [{ value: "saved-model", name: "Saved" }],
    },
    {
      id: "thinking",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [{ value: "medium", name: "Medium" }],
    },
  ];

  const handleLoadConfig = (
    request: { readonly id: number; readonly method: string; readonly params?: unknown },
    send: (msg: unknown) => Effect.Effect<void>,
  ) => {
    if (request.method === "initialize") {
      return send({
        jsonrpc: "2.0",
        id: request.id,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      });
    }
    if (request.method === "session/load") {
      return send({
        jsonrpc: "2.0",
        id: request.id,
        result: { configOptions: singleOptionLoadConfig },
      });
    }
    if (request.method === "session/set_config_option") {
      const p = (request.params ?? {}) as { configId?: string; value?: string };
      return send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: p.configId === "model" ? p.value : "saved-model",
              options: [
                { value: "saved-model", name: "Saved" },
                { value: "other-model", name: "Other" },
              ],
            },
            {
              id: "thinking",
              name: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: p.configId === "thinking" ? p.value : "high",
              options: [
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          ],
        },
      });
    }
    return send({ jsonrpc: "2.0", id: request.id, result: {} });
  };

  it.effect("rejects a substituted or unacknowledged preflight target before any session RPC", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const policy of [{ resumeSessionId: "explicit" }, {}]) {
          const methods: string[] = [];
          const { runtime } = yield* makeInteractiveMockRuntime({
            ...policy,
            beforeSession: () => Effect.succeed({ cwd: process.cwd(), resumeSessionId: "other" }),
            onRequest: (request, send) => {
              methods.push(request.method);
              return handleLoadConfig(request, send);
            },
          });
          expect(yield* runtime.start().pipe(Effect.flip)).toMatchObject({
            _tag: "AcpRequestError",
            code: -32602,
          });
          expect(methods).toEqual(["initialize"]);
        }
      }),
    ),
  );

  it.effect(
    "skips client-side config option allowlist check only when validateConfigOptionValues is false",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { runtime: strictRuntime } = yield* makeInteractiveMockRuntime({
            resumeSessionId: "s-1",
            onRequest: handleLoadConfig,
          });
          yield* strictRuntime.start();
          const strictError = yield* strictRuntime.setModel("other-model").pipe(Effect.flip);
          expect(strictError).toMatchObject({ _tag: "AcpRequestError", code: -32602 });

          const { runtime: liveCatalogRuntime } = yield* makeInteractiveMockRuntime({
            resumeSessionId: "s-1",
            validateConfigOptionValues: false,
            onRequest: handleLoadConfig,
          });
          yield* liveCatalogRuntime.start();
          yield* liveCatalogRuntime.setModel("other-model");
          yield* liveCatalogRuntime.setConfigOption("thinking", "high");
          const updated = yield* liveCatalogRuntime.getConfigOptions;
          expect(updated.find((o) => o.id === "model")?.currentValue).toBe("other-model");
          expect(updated.find((o) => o.id === "thinking")?.currentValue).toBe("high");

          const typeError = yield* liveCatalogRuntime
            .setConfigOption("thinking", true)
            .pipe(Effect.flip);
          expect(typeError).toMatchObject({ _tag: "AcpRequestError", code: -32602 });
        }),
      ),
  );

  it.effect(
    "retains completed tool calls for trailing diff updates under a bounded 128-entry FIFO",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const events: AcpSessionRuntime.AcpSessionRuntimeEvent[] = [];
          const { runtime } = yield* makeInteractiveMockRuntime({
            retainCompletedToolCallUpdates: true,
            onRequest: (request, reply) =>
              Effect.gen(function* () {
                if (request.method === "initialize") {
                  yield* reply({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } });
                  return;
                }
                if (request.method === "session/new") {
                  yield* reply({
                    jsonrpc: "2.0",
                    id: request.id,
                    result: { sessionId: "sess-1" },
                  });
                  return;
                }
                if (request.method === "session/prompt") {
                  // Complete 129 tool calls so the oldest entry (edit-0) is evicted by FIFO limit 128.
                  for (let i = 0; i < 129; i++) {
                    const toolCallId = `edit-${i}`;
                    yield* reply({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        sessionId: "sess-1",
                        update: {
                          sessionUpdate: "tool_call",
                          toolCallId,
                          kind: "edit",
                          status: "pending",
                          title: `Editing file-${i}.ts: replace_text`,
                          rawInput: { path: `file-${i}.ts` },
                        },
                      },
                    });
                    yield* reply({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        sessionId: "sess-1",
                        update: {
                          sessionUpdate: "tool_call_update",
                          toolCallId,
                          status: "completed",
                          content: [
                            { type: "content", content: { type: "text", text: `done-${i}` } },
                          ],
                        },
                      },
                    });
                  }

                  // Trailing diff for retained edit-128 merges and emits completed state with diff + locations.
                  yield* reply({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: "sess-1",
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "edit-128",
                        content: [
                          {
                            type: "diff",
                            path: "/repo/file-128.ts",
                            oldText: "old",
                            newText: "new",
                          },
                        ],
                        locations: [{ path: "/repo/file-128.ts" }],
                      },
                    },
                  });
                  // Empty trailing update for retained edit-128 should be ignored without duplicate emission.
                  yield* reply({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: "sess-1",
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "edit-128",
                      },
                    },
                  });
                  // Trailing diff for evicted edit-0 has no retained entry and no status/detail, so it is dropped.
                  yield* reply({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: "sess-1",
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "edit-0",
                        content: [
                          { type: "diff", path: "/repo/file-0.ts", oldText: "a", newText: "b" },
                        ],
                        locations: [{ path: "/repo/file-0.ts" }],
                      },
                    },
                  });

                  yield* reply({
                    jsonrpc: "2.0",
                    id: request.id,
                    result: { stopReason: "end_turn" },
                  });
                  return;
                }
                yield* reply({ jsonrpc: "2.0", id: request.id, result: {} });
              }),
          });
          yield* Stream.runForEach(runtime.getEvents(), (event) =>
            event._tag === "EventStreamBarrier"
              ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
              : Effect.sync(() => {
                  events.push(event);
                }),
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          yield* runtime.start();
          yield* runtime.prompt({ prompt: [{ type: "text", text: "edit" }] });

          yield* runtime.finishPromptEvents;
          const trailing128 = events.filter(
            (event): event is Extract<typeof event, { _tag: "ToolCallUpdated" }> =>
              event._tag === "ToolCallUpdated" && event.toolCall.toolCallId === "edit-128",
          );
          expect(trailing128).toHaveLength(3);
          expect(trailing128[2]?.toolCall).toMatchObject({
            toolCallId: "edit-128",
            kind: "edit",
            status: "completed",
            data: {
              locations: [{ path: "/repo/file-128.ts" }],
              content: [
                { type: "content", content: { type: "text", text: "done-128" } },
                { type: "diff", path: "/repo/file-128.ts", oldText: "old", newText: "new" },
              ],
            },
          });

          const events0 = events.filter(
            (event): event is Extract<typeof event, { _tag: "ToolCallUpdated" }> =>
              event._tag === "ToolCallUpdated" && event.toolCall.toolCallId === "edit-0",
          );
          expect(events0).toHaveLength(2);
        }),
      ),
  );
});
