// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";
import { describe, expect } from "vitest";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");
const mockAgentCommand = "node";
const mockAgentArgs = [mockAgentPath];

const decodeJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);
const encodeJson = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

const defaultConfigOptions = (currentModel = "default") => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: currentModel,
    options: [
      { value: "default", name: "Auto" },
      { value: "composer-2", name: "Composer 2" },
    ],
  },
];

const defaultSessionState = () => ({
  modes: {
    currentModeId: "ask",
    availableModes: [
      { id: "ask", name: "Ask" },
      { id: "agent", name: "Agent" },
    ],
  },
  configOptions: defaultConfigOptions(),
});

const makeInMemorySpawner = (
  onRequest: (
    request: { readonly id: number; readonly method: string; readonly params?: unknown },
    send: (msg: unknown) => Effect.Effect<void>,
  ) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<Uint8Array>();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const send = (msg: unknown) =>
      Queue.offer(replies, encoder.encode(`${encodeJson(msg)}\n`)).pipe(Effect.asVoid);

    return ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(7_102),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach((chunk: Uint8Array) =>
            Effect.gen(function* () {
              for (const line of decoder.decode(chunk).trim().split("\n")) {
                if (!line) continue;
                const msg = decodeJson(line) as {
                  readonly id?: number;
                  readonly method: string;
                  readonly params?: unknown;
                };
                if (msg.id === undefined) continue;
                if (msg.method === "initialize") {
                  yield* send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
                } else if (msg.method === "authenticate") {
                  yield* send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/new") {
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { sessionId: "mock-session-1", ...defaultSessionState() },
                  });
                } else if (msg.method === "session/set_config_option") {
                  const value = (msg.params as { readonly value?: string } | undefined)?.value;
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { configOptions: defaultConfigOptions(value ?? "default") },
                  });
                } else {
                  yield* onRequest({ id: msg.id, method: msg.method, params: msg.params }, send);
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
    );
  });

const makeInMemoryRuntime = (
  options?: Omit<
    AcpSessionRuntime.AcpSessionRuntimeOptions,
    "spawn" | "cwd" | "clientInfo" | "authMethodId"
  > & {
    readonly onRequest?: (
      request: { readonly id: number; readonly method: string; readonly params?: unknown },
      send: (msg: unknown) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
  },
) =>
  Effect.gen(function* () {
    const spawner = yield* makeInMemorySpawner((request, send) => {
      if (options?.onRequest) {
        return options.onRequest(request, send);
      }
      if (request.method === "session/prompt") {
        return Effect.gen(function* () {
          yield* send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "mock reply" },
              },
            },
          });
          yield* send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
        });
      }
      return send({ jsonrpc: "2.0", id: request.id, result: {} });
    });

    const { onRequest: _, ...runtimeOptions } = options ?? {};
    return yield* AcpSessionRuntime.make({
      spawn: { command: "mock-acp-agent", args: [] },
      cwd: process.cwd(),
      clientInfo: { name: "cafecode-test", version: "0.0.0" },
      authMethodId: "test",
      ...runtimeOptions,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

describe("AcpSessionRuntime", () => {
  it.effect("merges custom initialize client capabilities into the ACP handshake", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        clientCapabilities: {
          _meta: {
            parameterizedModelPicker: true,
          },
        },
        requestLogger: (event) =>
          Effect.sync(() => {
            requestEvents.push(event);
          }),
      });
      yield* runtime.start();

      const initializeStarted = requestEvents.find(
        (event) => event.method === "initialize" && event.status === "started",
      );
      expect(initializeStarted?.payload).toMatchObject({
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          _meta: { parameterizedModelPicker: true },
        },
      });
    }).pipe(Effect.scoped);
  });

  it.effect("starts a session, prompts, and emits normalized events against the mock agent", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const started = yield* runtime.start();

      expect(started.initializeResult).toMatchObject({ protocolVersion: 1 });
      expect(started.sessionId).toBe("mock-session-1");

      const promptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      expect(promptResult).toMatchObject({ stopReason: "end_turn" });

      const notes = Array.from(yield* Stream.runCollect(Stream.take(runtime.getEvents(), 4)));
      expect(notes).toHaveLength(4);
      expect(notes.map((note) => note._tag)).toEqual([
        "PlanUpdated",
        "AssistantItemStarted",
        "ContentDelta",
        "AssistantItemCompleted",
      ]);
      const planUpdate = notes.find((note) => note._tag === "PlanUpdated");
      expect(planUpdate?._tag).toBe("PlanUpdated");
      if (planUpdate?._tag === "PlanUpdated") {
        expect(planUpdate.payload.plan).toHaveLength(2);
      }
      const assistantStart = notes[1];
      const assistantDelta = notes[2];
      if (
        assistantStart?._tag === "AssistantItemStarted" &&
        assistantDelta?._tag === "ContentDelta"
      ) {
        expect(assistantDelta.itemId).toBe(assistantStart.itemId);
      }
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
          },
          cwd: process.cwd(),
          clientInfo: { name: "cafecode-test", version: "0.0.0" },
          authMethodId: "test",
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("keeps assistant item IDs unique when a provider session restarts", () => {
    const collectFirstAssistantItemId = Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* makeInMemoryRuntime();
        const started = yield* runtime.start();
        expect(started.sessionId).toBe("mock-session-1");

        yield* runtime.prompt({
          prompt: [{ type: "text", text: "hi" }],
        });

        const events = Array.from(yield* Stream.runCollect(Stream.take(runtime.getEvents(), 3)));
        const assistantStart = events.find((event) => event._tag === "AssistantItemStarted");
        expect(assistantStart?._tag).toBe("AssistantItemStarted");
        return assistantStart?._tag === "AssistantItemStarted" ? assistantStart.itemId : "";
      }),
    );

    return Effect.gen(function* () {
      const beforeRestart = yield* collectFirstAssistantItemId;
      const afterRestart = yield* collectFirstAssistantItemId;

      expect(afterRestart).not.toBe(beforeRestart);
    });
  });

  it.effect("drops session updates emitted for a child ACP session", () =>
    Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        onRequest: (request, send) =>
          Effect.gen(function* () {
            if (request.method !== "session/prompt") {
              yield* send({ jsonrpc: "2.0", id: request.id, result: {} });
              return;
            }
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "root before child" },
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-child-session-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "child content" },
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-child-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "child-tool-call-1",
                  title: "Child-only tool",
                  kind: "other",
                  status: "pending",
                  rawInput: {},
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: " root after child" },
                },
              },
            });
            yield* send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
          }),
      });
      yield* runtime.start();

      const promptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      expect(promptResult).toMatchObject({ stopReason: "end_turn" });

      const notes = Array.from(yield* Stream.runCollect(Stream.take(runtime.getEvents(), 4)));
      expect(notes.map((note) => note._tag)).toEqual([
        "AssistantItemStarted",
        "ContentDelta",
        "ContentDelta",
        "AssistantItemCompleted",
      ]);
      expect(
        notes
          .filter((note) => note._tag === "ContentDelta")
          .map((note) => note.text)
          .join(""),
      ).toBe("root before child root after child");
      expect(notes.some((note) => note._tag === "ToolCallUpdated")).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("supports successive standard ACP prompts", () =>
    Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime();
      yield* runtime.start();

      const firstPromptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "first" }],
      });
      const secondPromptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "second" }],
      });

      expect(firstPromptResult).toMatchObject({ stopReason: "end_turn" });
      expect(secondPromptResult).toMatchObject({ stopReason: "end_turn" });
    }).pipe(Effect.scoped),
  );

  it.effect("releases a fully silent prompt when session/cancel is requested", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      yield* runtime.start();

      const promptFiber = yield* runtime
        .prompt({
          prompt: [{ type: "text", text: "hang forever" }],
        })
        .pipe(Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("500 millis");
      yield* runtime.cancel;

      const firstPromptResult = yield* Fiber.join(promptFiber);
      expect(firstPromptResult).toMatchObject({ stopReason: "cancelled" });

      const secondPromptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "second" }],
      });
      expect(secondPromptResult).toMatchObject({ stopReason: "end_turn" });
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: {
              CAFE_CODE_ACP_HANG_FIRST_PROMPT_FOREVER: "1",
            },
          },
          cwd: process.cwd(),
          clientInfo: { name: "cafecode-test", version: "0.0.0" },
          authMethodId: "test",
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("segments assistant text around ACP tool calls", () =>
    Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        onRequest: (request, send) =>
          Effect.gen(function* () {
            if (request.method !== "session/prompt") {
              yield* send({ jsonrpc: "2.0", id: request.id, result: {} });
              return;
            }
            const toolCallId = "tool-call-1";
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "before tool" },
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId,
                  title: "Terminal",
                  kind: "execute",
                  status: "pending",
                  rawInput: { command: ["echo", "hello"] },
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId,
                  status: "completed",
                  rawOutput: { exitCode: 0, stdout: "hello\n" },
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "after tool" },
                },
              },
            });
            yield* send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
          }),
      });
      yield* runtime.start();

      const promptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      expect(promptResult).toMatchObject({ stopReason: "end_turn" });

      const notes = Array.from(yield* Stream.runCollect(Stream.take(runtime.getEvents(), 7)));
      expect(notes.map((note) => note._tag)).toEqual([
        "AssistantItemStarted",
        "ContentDelta",
        "AssistantItemCompleted",
        "ToolCallUpdated",
        "ToolCallUpdated",
        "AssistantItemStarted",
        "ContentDelta",
      ]);

      const firstStarted = notes[0];
      const firstDelta = notes[1];
      const firstCompleted = notes[2];
      const secondStarted = notes[5];
      const secondDelta = notes[6];
      expect(firstStarted?._tag).toBe("AssistantItemStarted");
      expect(firstCompleted?._tag).toBe("AssistantItemCompleted");
      expect(secondStarted?._tag).toBe("AssistantItemStarted");
      if (
        firstStarted?._tag === "AssistantItemStarted" &&
        firstDelta?._tag === "ContentDelta" &&
        firstCompleted?._tag === "AssistantItemCompleted" &&
        secondStarted?._tag === "AssistantItemStarted" &&
        secondDelta?._tag === "ContentDelta"
      ) {
        expect(firstDelta.itemId).toBe(firstStarted.itemId);
        expect(firstCompleted.itemId).toBe(firstStarted.itemId);
        expect(secondStarted.itemId).not.toBe(firstStarted.itemId);
        expect(secondDelta.itemId).toBe(secondStarted.itemId);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("suppresses generic placeholder tool updates until completion", () =>
    Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        onRequest: (request, send) =>
          Effect.gen(function* () {
            if (request.method !== "session/prompt") {
              yield* send({ jsonrpc: "2.0", id: request.id, result: {} });
              return;
            }
            const toolCallId = "tool-call-generic-1";
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId,
                  title: "Read File",
                  kind: "read",
                  status: "pending",
                  rawInput: {},
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId,
                  status: "in_progress",
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId,
                  status: "completed",
                  rawOutput: { content: "package.json\n" },
                },
              },
            });
            yield* send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
          }),
      });
      yield* runtime.start();

      const promptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      expect(promptResult).toMatchObject({ stopReason: "end_turn" });

      const notes = Array.from(yield* Stream.runCollect(Stream.take(runtime.getEvents(), 1)));
      expect(notes.map((note) => note._tag)).toEqual(["ToolCallUpdated"]);
      const toolCall = notes[0];
      expect(toolCall?._tag).toBe("ToolCallUpdated");
      if (toolCall?._tag === "ToolCallUpdated") {
        expect(toolCall.toolCall.status).toBe("completed");
        expect(toolCall.toolCall.title).toBe("Read file");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("logs ACP requests and raw/decoded protocol events from the shared runtime", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    const protocolEvents: Array<EffectAcpProtocol.AcpProtocolLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        requestLogger: (event) =>
          Effect.sync(() => {
            requestEvents.push(event);
          }),
        protocolLogging: {
          logIncoming: true,
          logOutgoing: true,
          logger: (event) =>
            Effect.sync(() => {
              protocolEvents.push(event);
            }),
        },
      });
      yield* runtime.start();

      yield* runtime.setModel("composer-2");
      yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });

      expect(
        requestEvents.some(
          (event) => event.method === "session/set_config_option" && event.status === "started",
        ),
      ).toBe(true);
      expect(
        requestEvents.some(
          (event) => event.method === "session/set_config_option" && event.status === "succeeded",
        ),
      ).toBe(true);
      expect(
        requestEvents.some(
          (event) => event.method === "session/prompt" && event.status === "started",
        ),
      ).toBe(true);
      expect(
        requestEvents.some(
          (event) => event.method === "session/prompt" && event.status === "succeeded",
        ),
      ).toBe(true);
      expect(
        protocolEvents.some((event) => event.direction === "outgoing" && event.stage === "raw"),
      ).toBe(true);
      expect(
        protocolEvents.some((event) => event.direction === "outgoing" && event.stage === "decoded"),
      ).toBe(true);
      expect(
        protocolEvents.some((event) => event.direction === "incoming" && event.stage === "raw"),
      ).toBe(true);
      expect(
        protocolEvents.some((event) => event.direction === "incoming" && event.stage === "decoded"),
      ).toBe(true);
    }).pipe(Effect.scoped);
  });

  it.effect("skips no-op session config writes when the requested value is already active", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        requestLogger: (event) =>
          Effect.sync(() => {
            requestEvents.push(event);
          }),
      });
      yield* runtime.start();

      yield* runtime.setConfigOption("model", "default");
      yield* runtime.setMode("ask");

      expect(
        requestEvents.some(
          (event) => event.method === "session/set_config_option" && event.status === "started",
        ),
      ).toBe(false);
    }).pipe(Effect.scoped);
  });

  it.effect("fails session startup when session/load returns an error", () =>
    Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        resumeSessionId: "stale-session-id",
        onRequest: (request, send) =>
          request.method === "session/load"
            ? send({
                jsonrpc: "2.0",
                id: request.id,
                error: { code: -32000, message: "session not found" },
              })
            : send({ jsonrpc: "2.0", id: request.id, result: {} }),
      });
      const error = yield* runtime.start().pipe(Effect.flip);

      expect(error._tag).toBe("AcpRequestError");
    }).pipe(Effect.scoped),
  );

  it.effect("ignores session/update replay notifications during session/load", () =>
    Effect.gen(function* () {
      const runtime = yield* makeInMemoryRuntime({
        resumeSessionId: "mock-session-1",
        onRequest: (request, send) =>
          Effect.gen(function* () {
            if (request.method === "session/load") {
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  _meta: { isReplay: true },
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "replay-tool-1",
                    title: "Replay tool",
                    kind: "search",
                    status: "completed",
                  },
                },
              });
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  _meta: { isReplay: true },
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "replayed assistant text" },
                  },
                },
              });
              yield* send({ jsonrpc: "2.0", id: request.id, result: defaultSessionState() });
              return;
            }
            if (request.method === "session/prompt") {
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "fresh assistant text" },
                  },
                },
              });
              yield* send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
              return;
            }
            yield* send({ jsonrpc: "2.0", id: request.id, result: {} });
          }),
      });
      yield* runtime.start();

      yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      const notes = Array.from(yield* Stream.runCollect(Stream.take(runtime.getEvents(), 3)));
      expect(notes.map((note) => note._tag)).toEqual([
        "AssistantItemStarted",
        "ContentDelta",
        "AssistantItemCompleted",
      ]);
      expect(notes.some((note) => note._tag === "ToolCallUpdated")).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("completes session/load after replay becomes idle while its RPC stays pending", () =>
    Effect.gen(function* () {
      const loadStarted = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
      const runtime = yield* makeInMemoryRuntime({
        resumeSessionId: "mock-session-1",
        sessionLoadReplayIdleGap: "50 millis",
        sessionLoadTimeout: "1 second",
        requestLogger: (event) =>
          event.method === "session/load" && event.status === "started"
            ? Deferred.succeed(loadStarted, undefined).pipe(Effect.asVoid)
            : Effect.void,
        onRequest: (request, send) =>
          Effect.gen(function* () {
            if (request.method === "session/load") {
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  _meta: { isReplay: true },
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "replay-tool-1",
                    title: "Replay tool",
                    kind: "search",
                    status: "completed",
                  },
                },
              });
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "user_message_chunk",
                    content: { type: "text", text: "replay-tail" },
                  },
                },
              });
              return;
            }
            yield* send({ jsonrpc: "2.0", id: request.id, result: {} });
          }),
      });
      const startup = yield* runtime.start().pipe(
        Effect.onError((cause) => Deferred.failCause(loadStarted, cause).pipe(Effect.asVoid)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.await(loadStarted);
      for (let step = 0; step < 10; step += 1) {
        yield* Effect.yieldNow;
        if (startup.pollUnsafe() !== undefined) break;
        yield* TestClock.adjust("25 millis");
      }
      const started = yield* Fiber.join(startup);

      expect(started.sessionId).toBe("mock-session-1");
      expect(started.sessionSetupResult._meta).toMatchObject({
        cafeCodeSessionLoadReady: "replay_idle",
      });

      const unexpectedReplay = yield* Stream.runHead(runtime.getEvents()).pipe(
        Effect.timeoutOption("100 millis"),
        Effect.forkScoped({ startImmediately: true }),
      );
      for (let step = 0; step < 5; step += 1) {
        yield* Effect.yieldNow;
        if (unexpectedReplay.pollUnsafe() !== undefined) break;
        yield* TestClock.adjust("25 millis");
      }
      expect(Option.isNone(yield* Fiber.join(unexpectedReplay))).toBe(true);
    }).pipe(Effect.scoped),
  );
});
