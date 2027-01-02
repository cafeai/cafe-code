// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as EffectAcpErrors from "effect-acp/errors";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import {
  ApprovalRequestId,
  GrokSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSession,
} from "@cafecode/contracts";
import { AuthSessionId } from "@cafecode/contracts/auth";

import { ServerConfig } from "../../config.ts";
import { storeFileAttachment } from "../../fileAttachmentStore.ts";
import {
  MANAGEMENT_SESSION_TOKEN_PREFIX,
  installManagementSessionRuntime,
  makeManagementSessionRuntime,
} from "../../mcp/sessionRuntime.ts";
import { installSchedulingSessionBroker } from "../../scheduledFollowups/sessionRuntime.ts";
import type { AcpSessionRuntime } from "../acp/AcpSessionRuntime.ts";

function extractAddDirs(args: ReadonlyArray<string>): string[] {
  const dirs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--add-dir" && index + 1 < args.length) {
      dirs.push(args[index + 1]!);
    }
  }
  return dirs;
}
import { isProviderRewindOutcomeUnknown } from "../Errors.ts";
import type { GrokAdapterShape } from "../Services/GrokAdapter.ts";
import {
  GROK_TEST_CHILD_PID_LOG_PATH_ENV,
  provideGrokTestProcessSpawner,
  writeGrokAcpMockShim,
  writeGrokTestShim,
} from "../testUtils/grokProcessFixture.ts";
import {
  didGrokContextCompact,
  grokPromptSettlementBelongsToContext,
  makeGrokAdapter,
  readGrokPromptTokenUsage,
  resolveGrokCafeMcpUrl,
  shouldAutoApproveGrokPermission,
  validateGrokImageAttachmentBytes,
  type GrokAdapterLiveOptions,
} from "./GrokAdapter.ts";

const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeGrokSettings = Schema.decodeSync(GrokSettings);

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");

async function makeMockGrokWrapper(extraEnv?: Record<string, string>) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-acp-mock-"));
  return writeGrokAcpMockShim({
    directory: dir,
    mockAgentPath,
    ...(extraEnv ? { environment: extraEnv } : {}),
    name: "fake-grok",
  });
}

function waitForFileContent(
  filePath: string,
  attempts = 40,
  expectedContent?: string,
): Effect.Effect<string> {
  const readAttempt = (remainingAttempts: number): Effect.Effect<string> =>
    Effect.gen(function* () {
      if (remainingAttempts <= 0) {
        return yield* Effect.die(new Error(`Timed out waiting for file content at ${filePath}`));
      }
      const raw = yield* Effect.tryPromise(() => NodeFSP.readFile(filePath, "utf8")).pipe(
        Effect.orElseSucceed(() => ""),
      );
      if (
        raw.trim().length > 0 &&
        (expectedContent === undefined || raw.includes(expectedContent))
      ) {
        return raw;
      }
      yield* Effect.sleep("25 millis");
      return yield* readAttempt(remainingAttempts - 1);
    });
  return readAttempt(attempts);
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : undefined;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function waitForProcessExit(pid: number, attempts = 80): Effect.Effect<void> {
  const poll = (remainingAttempts: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!isProcessRunning(pid)) return;
      if (remainingAttempts <= 0) {
        return yield* Effect.die(
          new Error(`Timed out waiting for fixture process ${pid} to exit.`),
        );
      }
      yield* Effect.sleep("25 millis");
      return yield* poll(remainingAttempts - 1);
    });
  return poll(attempts);
}

function waitForProcessIds(
  filePath: string,
  expectedCount: number,
  attempts = 80,
): Effect.Effect<ReadonlyArray<number>> {
  const poll = (remainingAttempts: number): Effect.Effect<ReadonlyArray<number>> =>
    Effect.gen(function* () {
      const raw = yield* Effect.tryPromise(() => NodeFSP.readFile(filePath, "utf8")).pipe(
        Effect.orElseSucceed(() => ""),
      );
      const pids = raw
        .split("\n")
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
      if (pids.length >= expectedCount) return pids;
      if (remainingAttempts <= 0) {
        return yield* Effect.die(
          new Error(`Timed out waiting for ${expectedCount} fixture process IDs at ${filePath}.`),
        );
      }
      yield* Effect.sleep("25 millis");
      return yield* poll(remainingAttempts - 1);
    });
  return poll(attempts);
}

function waitForSessionReady(
  adapter: Pick<GrokAdapterShape, "listSessions">,
  threadId: ThreadId,
  attempts = 100,
): Effect.Effect<ProviderSession> {
  const poll = (remainingAttempts: number): Effect.Effect<ProviderSession> =>
    Effect.gen(function* () {
      const session = (yield* adapter.listSessions()).find(
        (candidate) => String(candidate.threadId) === String(threadId),
      );
      if (session?.status === "ready" && session.activeTurnId === undefined) {
        return session;
      }
      if (remainingAttempts <= 0) {
        return yield* Effect.die(
          new Error(`Timed out waiting for Grok session '${threadId}' to become ready.`),
        );
      }
      yield* Effect.sleep("25 millis");
      return yield* poll(remainingAttempts - 1);
    });
  // ACP mock traffic uses real subprocess I/O, so polling must not wait on the
  // virtual test clock while that process is still producing its response.
  return poll(attempts).pipe(TestClock.withLive);
}

function awaitSessionReadyLive(
  adapter: Pick<GrokAdapterShape, "listSessions">,
  threadId: ThreadId,
  attempts = 200,
): Effect.Effect<ProviderSession> {
  return Effect.gen(function* () {
    for (let remaining = attempts; remaining > 0; remaining -= 1) {
      const session = (yield* adapter.listSessions()).find(
        (candidate) => String(candidate.threadId) === String(threadId),
      );
      if (session?.status === "ready" && session.activeTurnId === undefined) {
        return session;
      }
      yield* Effect.sleep("25 millis");
    }
    return yield* Effect.die(
      new Error(`Timed out waiting for Grok session '${threadId}' to become ready.`),
    );
  });
}

function unexpectedSyntheticAcpOperation() {
  return Effect.die(new Error("Unexpected synthetic ACP operation."));
}

const grokAdapterTestLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "cafecode-grok-adapter-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

let testMcpCredentialSequence = 0;
const testSessionCredentials = {
  issue: () =>
    DateTime.now.pipe(
      Effect.map((expiresAt) => ({
        sessionId: AuthSessionId.make(`grok-test-mcp-${++testMcpCredentialSequence}`),
        token: "grok-test-mcp-token",
        method: "bearer-session-token" as const,
        client: { deviceType: "bot" as const },
        expiresAt,
        role: "owner" as const,
      })),
    ),
  revoke: () => Effect.succeed(true),
};

const makeTestAdapter = (
  binaryPath: string,
  options?: Parameters<typeof makeGrokAdapter>[1],
  settings?: { readonly homePath?: string; readonly allowUnsandboxedProbe?: boolean },
) =>
  provideGrokTestProcessSpawner(
    binaryPath,
    makeGrokAdapter(decodeGrokSettings({ ...settings, binaryPath }), {
      sessionCredentials: testSessionCredentials,
      ...options,
    }),
  ).pipe(Effect.orDie);

interface InMemoryGrokMockOptions {
  readonly emitToolCalls?: boolean;
  readonly allowOnceOptionId?: string;
  readonly emitXAiAskUserQuestion?: boolean;
  readonly emitXAiExitPlanMode?: boolean;
  readonly emitXAiPromptCompleteThenHang?: boolean;
  readonly emitForeignSessionUpdates?: boolean;
  readonly emitXAiTurnCompletedUpdateThenHang?: boolean;
  readonly hangPromptForever?: boolean;
  readonly hangFirstPromptForever?: boolean;
  readonly failLoadSession?: boolean;
  readonly emitLoadReplay?: boolean;
  readonly exitOnSetConfigOption?: boolean;
  readonly liveEffort?: "confirm" | "ignore";
  readonly failPrompt?: boolean;
  readonly disableUnderscoreUsage?: boolean;
  readonly grokHome?: string;
}

const decodeMockJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeMockJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const mockGrokAcpModels = [
  {
    modelId: "grok-build",
    name: "Grok Build",
    _meta: {
      totalContextTokens: 500_000,
      supportsReasoningEffort: true,
      reasoningEffort: "high",
      reasoningEfforts: [
        { value: "xhigh", label: "Extra High" },
        { value: "high", label: "High", default: true },
        { value: "medium", label: "Medium" },
        { value: "low", label: "Low" },
      ],
    },
  },
  {
    modelId: "grok-mock-alt",
    name: "Grok Mock Alt",
    _meta: {
      totalContextTokens: 250_000,
      supportsReasoningEffort: true,
      reasoningEffort: "medium",
      reasoningEfforts: [
        { value: "high", label: "High" },
        { value: "medium", label: "Medium", default: true },
        { value: "low", label: "Low" },
      ],
    },
  },
] as const;

const mockAvailableModes = [
  { id: "ask", name: "Ask", description: "Request permission before making any changes" },
  {
    id: "architect",
    name: "Architect",
    description: "Design and plan software systems without implementation",
  },
  { id: "code", name: "Code", description: "Write and modify code with full tool access" },
] as const;

function applyInMemoryGoalCommand(
  grokHome: string | undefined,
  requestedSessionId: string,
  command: string,
): void {
  if (!grokHome || !command.startsWith("/goal")) return;
  const statePath = NodePath.join(
    grokHome,
    "sessions",
    encodeURIComponent(process.cwd()),
    encodeURIComponent(requestedSessionId),
    "goal",
    "state.json",
  );
  if (command === "/goal clear") {
    NodeFS.rmSync(statePath, { force: true });
    return;
  }
  const existing = NodeFS.existsSync(statePath)
    ? (JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as Record<string, unknown>)
    : undefined;
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  const next =
    command === "/goal pause" || command === "/goal resume"
      ? {
          ...existing,
          status: command.endsWith("pause") ? "paused" : "active",
          updated_at: now,
        }
      : {
          objective: command.slice("/goal".length).trim(),
          status: "active",
          token_budget: null,
          elapsed_ms: 0,
          created_at: now,
          updated_at: null,
          tokens_used_high_water: 0,
        };
  NodeFS.mkdirSync(NodePath.dirname(statePath), { recursive: true });
  NodeFS.writeFileSync(statePath, `${JSON.stringify(next)}\n`, "utf8");
}

function writeInMemoryGrokInferenceUsage(
  grokHome: string | undefined,
  requestedSessionId: string,
  promptId: string,
): void {
  if (!grokHome) return;
  const logPath = NodePath.join(grokHome, "logs", "unified.jsonl");
  NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
  const base = {
    ver: 1,
    lvl: "info",
    src: "shell",
    pid: process.pid,
    sid: requestedSessionId,
    ts: DateTime.formatIso(DateTime.nowUnsafe()),
  };
  const records = [
    {
      ...base,
      msg: "shell.turn.inference_done",
      ctx: {
        prompt_tokens: 111_118,
        cached_prompt_tokens: 110_080,
        completion_tokens: 679,
        reasoning_tokens: 149,
      },
    },
    {
      ...base,
      msg: "shell.handle_prompt.done",
      ctx: { prompt_id: promptId, ok: true },
    },
  ];
  NodeFS.appendFileSync(logPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
}

function makeInMemoryGrokAdapter(
  mockOptions: InMemoryGrokMockOptions = {},
  adapterOptions?: Parameters<typeof makeGrokAdapter>[1],
  settings?: { readonly homePath?: string; readonly allowUnsandboxedProbe?: boolean },
) {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const requests: Array<{ readonly method: string; readonly params?: unknown }> = [];
    const responses: Array<unknown> = [];
    const requestWaiters = new Map<string, Deferred.Deferred<void>>();
    const spawns: Array<{
      readonly args: ReadonlyArray<string>;
      readonly env: NodeJS.ProcessEnv | undefined;
      readonly killed: Deferred.Deferred<boolean>;
      readonly exitCode: Deferred.Deferred<ChildProcessSpawner.ExitCode>;
    }> = [];
    let currentModeId = "ask";
    let currentModelId = "grok-build";
    let currentEffort = "medium";
    let promptCount = 0;
    let nextServerRpcId = 1;
    const cancelledSessions = new Set<string>();
    const pendingClientRequests = new Map<
      string | number,
      Deferred.Deferred<{ readonly result?: unknown; readonly error?: unknown }>
    >();

    const makeConfigOptions = () => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select" as const,
        currentValue: currentModelId,
        options: [
          { value: "default", name: "Auto" },
          { value: "composer-2", name: "Composer 2" },
          { value: "composer-2[fast=true]", name: "Composer 2 Fast" },
          { value: "gpt-5.3-codex[reasoning=medium,fast=false]", name: "Codex 5.3" },
        ],
      },
      // Put the unrelated mode first to make accidental first-match routing
      // visible. The live effort may differ from the CLI startup argument.
      ...(mockOptions.liveEffort
        ? [
            {
              id: "model_mode",
              name: "Mode",
              category: "thought_level",
              type: "select",
              currentValue: "speed",
              options: [{ value: "speed", name: "Speed" }],
            },
            {
              id: "reasoning_effort",
              name: "Reasoning effort",
              category: "thought_level",
              type: "select",
              currentValue: currentEffort,
              options: ["high", "medium", "low"].map((value) => ({ value, name: value })),
            },
          ]
        : []),
    ];
    const makeModelState = () => ({
      currentModelId: mockGrokAcpModels.some((m) => m.modelId === currentModelId)
        ? currentModelId
        : "grok-build",
      availableModels: mockGrokAcpModels,
    });
    const makeModeState = () => ({
      currentModeId,
      availableModes: mockAvailableModes,
    });

    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const replies = yield* Queue.unbounded<Uint8Array>();
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const killed = yield* Deferred.make<boolean>();
        let running = true;
        const spawnRecord = {
          args: command._tag === "StandardCommand" ? [...command.args] : [],
          env: command._tag === "StandardCommand" ? command.options.env : undefined,
          killed,
          exitCode,
        };
        spawns.push(spawnRecord);

        const send = (msg: unknown) =>
          Queue.offer(replies, encoder.encode(`${encodeMockJson(msg)}\n`)).pipe(Effect.asVoid);

        const callClient = (method: string, params: unknown) =>
          Effect.gen(function* () {
            const rpcId = `srv-${nextServerRpcId++}`;
            const waiter = yield* Deferred.make<{
              readonly result?: unknown;
              readonly error?: unknown;
            }>();
            pendingClientRequests.set(rpcId, waiter);
            yield* send({ jsonrpc: "2.0", id: rpcId, method, params });
            const settled = yield* Deferred.await(waiter);
            responses.push({ id: rpcId, ...settled });
            return settled.result as Record<string, unknown> | undefined;
          });

        const recordRequest = (method: string, params?: unknown) =>
          Effect.gen(function* () {
            requests.push({ method, params });
            const waiter = requestWaiters.get(method);
            if (waiter) {
              requestWaiters.delete(method);
              yield* Deferred.succeed(waiter, undefined).pipe(Effect.ignore);
            }
          });

        const handlePrompt = (id: number | string, params: Record<string, unknown>) =>
          Effect.gen(function* () {
            const requestedSessionId =
              typeof params.sessionId === "string" ? params.sessionId : "mock-session-1";
            promptCount += 1;
            const promptBlocks = Array.isArray(params.prompt)
              ? (params.prompt as Array<{ readonly type?: string; readonly text?: string }>)
              : [];
            const promptText = promptBlocks
              .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
              .join("\n")
              .trim();
            applyInMemoryGoalCommand(
              mockOptions.grokHome ?? settings?.homePath,
              requestedSessionId,
              promptText,
            );

            if (mockOptions.failPrompt) {
              yield* send({
                jsonrpc: "2.0",
                id,
                error: { code: -32603, message: "Mock prompt failure" },
              });
              return;
            }

            if (
              mockOptions.hangPromptForever ||
              (mockOptions.hangFirstPromptForever && promptCount === 1)
            ) {
              return;
            }

            const requestMeta = params._meta as { readonly promptId?: string } | undefined;
            const promptId = requestMeta?.promptId ?? "mock-xai-prompt-1";

            if (mockOptions.emitXAiTurnCompletedUpdateThenHang) {
              writeInMemoryGrokInferenceUsage(
                mockOptions.grokHome ?? settings?.homePath,
                requestedSessionId,
                promptId,
              );
              yield* send({
                jsonrpc: "2.0",
                method: "_x.ai/session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: { sessionUpdate: "task_backgrounded", task_id: "mock-task-1" },
                },
              });
              yield* send({
                jsonrpc: "2.0",
                method: "_x.ai/session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: {
                    sessionUpdate: "turn_completed",
                    prompt_id: promptId,
                    stop_reason: "end_turn",
                    usage: {
                      inputTokens: 2_499_650,
                      outputTokens: 41_918,
                      totalTokens: 2_541_568,
                      cachedReadTokens: 2_397_824,
                      reasoningTokens: 37_848,
                      numTurns: 34,
                    },
                  },
                },
              });
              return;
            }

            if (mockOptions.emitXAiPromptCompleteThenHang) {
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "hello from " },
                  },
                },
              });
              if (mockOptions.emitForeignSessionUpdates) {
                yield* send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "mock-child-session-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "child before completion" },
                    },
                  },
                });
              }
              yield* send({
                jsonrpc: "2.0",
                method: "_x.ai/session/prompt_complete",
                params: {
                  sessionId: requestedSessionId,
                  promptId,
                  stopReason: "end_turn",
                  agentResult: null,
                },
              });
              if (mockOptions.emitForeignSessionUpdates) {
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
                    sessionId: "mock-child-session-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "child after completion" },
                    },
                  },
                });
              }
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "mock" },
                  },
                },
              });
              return;
            }

            if (mockOptions.emitToolCalls) {
              const toolCallId = "tool-call-1";
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId,
                    title: "Terminal",
                    kind: "execute",
                    status: "pending",
                    rawInput: { command: ["cat", "server/package.json"] },
                  },
                },
              });
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" },
                },
              });
              const permission = yield* callClient("session/request_permission", {
                sessionId: requestedSessionId,
                toolCall: {
                  toolCallId,
                  title: "`cat server/package.json`",
                  kind: "execute",
                  status: "pending",
                  content: [
                    {
                      type: "content",
                      content: { type: "text", text: "Not in allowlist: cat server/package.json" },
                    },
                  ],
                },
                options: [
                  {
                    optionId: mockOptions.allowOnceOptionId ?? "allow-once",
                    name: "Allow once",
                    kind: "allow_once",
                  },
                  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
                  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
                ],
              });
              const outcome = permission?.outcome as { readonly outcome?: string } | undefined;
              const cancelled =
                cancelledSessions.delete(requestedSessionId) || outcome?.outcome === "cancelled";
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId,
                    title: "Terminal",
                    kind: "execute",
                    status: "completed",
                    rawOutput: { exitCode: 0, stdout: '{ "name": "cafecode" }', stderr: "" },
                  },
                },
              });
              yield* send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: requestedSessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "hello from mock" },
                  },
                },
              });
              yield* send({
                jsonrpc: "2.0",
                id,
                result: { stopReason: cancelled ? "cancelled" : "end_turn" },
              });
              return;
            }

            if (mockOptions.emitXAiAskUserQuestion) {
              yield* callClient("_x.ai/ask_user_question", {
                method: "x.ai/ask_user_question",
                params: {
                  sessionId: requestedSessionId,
                  toolCallId: "ask-user-question-tool-call-1",
                  mode: "default",
                  questions: [
                    {
                      question: "Which scope should Grok use?",
                      multiSelect: null,
                      options: [
                        { label: "Workspace", description: "Use the current workspace" },
                        { label: "Session", description: "Only use this session" },
                      ],
                    },
                  ],
                },
              });
              yield* send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
              return;
            }

            if (mockOptions.emitXAiExitPlanMode) {
              yield* callClient("x.ai/exit_plan_mode", {
                sessionId: requestedSessionId,
                toolCallId: "exit-plan-tool-call-1",
                planContent: "1. Inspect the implementation\n2. Apply the requested change",
              });
              yield* send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
              return;
            }

            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: requestedSessionId,
                update: {
                  sessionUpdate: "plan",
                  entries: [
                    { content: "Inspect mock ACP state", priority: "high", status: "completed" },
                    {
                      content: "Implement the requested change",
                      priority: "high",
                      status: "in_progress",
                    },
                  ],
                },
              },
            });
            yield* send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: requestedSessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "hello from mock" },
                },
              },
            });
            const inputTokens = promptCount * 10;
            const outputTokens = 5;
            yield* send({
              jsonrpc: "2.0",
              id,
              result: {
                stopReason: "end_turn",
                _meta: {
                  inputTokens,
                  outputTokens,
                  totalTokens: inputTokens + outputTokens,
                  cachedReadTokens: promptCount,
                  cacheCreationTokens: promptCount * 2,
                  reasoningTokens: 2,
                },
              },
            });
          });

        const killHandle = () =>
          Effect.sync(() => {
            running = false;
          }).pipe(
            Effect.andThen(Deferred.succeed(killed, true).pipe(Effect.ignore)),
            Effect.andThen(
              Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(0)).pipe(Effect.ignore),
            ),
            Effect.andThen(Queue.shutdown(replies).pipe(Effect.ignore)),
          );

        const handle = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(7_200 + spawns.length),
          exitCode: Deferred.await(exitCode),
          isRunning: Effect.sync(() => running),
          kill: killHandle,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach((chunk: Uint8Array) =>
            Effect.gen(function* () {
              for (const line of decoder.decode(chunk).trim().split("\n")) {
                if (!line) continue;
                const msg = decodeMockJson(line) as {
                  readonly id?: number | string;
                  readonly method?: string;
                  readonly params?: Record<string, unknown>;
                  readonly result?: unknown;
                  readonly error?: unknown;
                };
                if (msg.method === undefined) {
                  if (msg.id !== undefined) {
                    const pending = pendingClientRequests.get(msg.id);
                    if (pending) {
                      pendingClientRequests.delete(msg.id);
                      yield* Deferred.succeed(pending, {
                        result: msg.result,
                        error: msg.error,
                      }).pipe(Effect.ignore);
                    }
                  }
                  continue;
                }
                const params = msg.params ?? {};
                yield* recordRequest(msg.method, params);
                if (msg.id === undefined) continue;

                if (msg.method === "initialize") {
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      protocolVersion: 1,
                      authMethods: [{ id: "cached_token", name: "Cached login" }],
                      agentCapabilities: { loadSession: true },
                    },
                  });
                } else if (msg.method === "authenticate") {
                  yield* send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/new") {
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      sessionId: "mock-session-1",
                      modes: makeModeState(),
                      models: makeModelState(),
                      configOptions: makeConfigOptions(),
                    },
                  });
                } else if (msg.method === "session/load") {
                  if (mockOptions.failLoadSession) {
                    yield* send({
                      jsonrpc: "2.0",
                      id: msg.id,
                      error: { code: -32000, message: "Mock session/load failure" },
                    });
                    continue;
                  }
                  const requestedSessionId =
                    typeof params.sessionId === "string" ? params.sessionId : "mock-session-1";
                  if (mockOptions.emitLoadReplay) {
                    yield* send({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        _meta: { isReplay: true },
                        sessionId: requestedSessionId,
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
                        sessionId: requestedSessionId,
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "replayed assistant text" },
                        },
                      },
                    });
                  }
                  yield* send({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: requestedSessionId,
                      update: {
                        sessionUpdate: "user_message_chunk",
                        content: { type: "text", text: "replay" },
                      },
                    },
                  });
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      modes: makeModeState(),
                      models: makeModelState(),
                      configOptions: makeConfigOptions(),
                    },
                  });
                } else if (msg.method === "session/set_model") {
                  currentModelId = String(params.modelId ?? currentModelId);
                  // A model change can reset effort without publishing fresh
                  // configOptions. Only the next native setter sees this value.
                  if (mockOptions.liveEffort) currentEffort = "low";
                  yield* send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/set_config_option") {
                  if (
                    mockOptions.liveEffort === "confirm" &&
                    params.configId === "reasoning_effort"
                  ) {
                    currentEffort = String(params.value);
                  }
                  if (mockOptions.exitOnSetConfigOption) {
                    running = false;
                    yield* Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(7)).pipe(
                      Effect.ignore,
                    );
                    yield* Queue.shutdown(replies).pipe(Effect.ignore);
                    continue;
                  }
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { configOptions: makeConfigOptions() },
                  });
                } else if (msg.method === "session/cancel") {
                  cancelledSessions.add(
                    typeof params.sessionId === "string" ? params.sessionId : "mock-session-1",
                  );
                  yield* send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/prompt") {
                  yield* handlePrompt(msg.id, params).pipe(Effect.forkIn(scope));
                } else if (msg.method === "_x.ai/interject") {
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32601, message: "Method not found" },
                  });
                } else if (msg.method === "x.ai/interject") {
                  yield* send({ jsonrpc: "2.0", id: msg.id, result: { status: "queued" } });
                } else if (msg.method === "_x.ai/session/usage") {
                  if (mockOptions.disableUnderscoreUsage) {
                    yield* send({
                      jsonrpc: "2.0",
                      id: msg.id,
                      error: { code: -32601, message: "Method not found" },
                    });
                  } else {
                    yield* send({
                      jsonrpc: "2.0",
                      id: msg.id,
                      result: {
                        usage: {
                          inputTokens: promptCount * 10,
                          outputTokens: promptCount * 5,
                          totalTokens: promptCount * 15,
                          cachedReadTokens: promptCount,
                          cacheCreationTokens: promptCount * 2,
                          reasoningTokens: promptCount * 2,
                          apiDurationMs: promptCount * 25,
                          numTurns: promptCount,
                        },
                      },
                    });
                  }
                } else if (msg.method === "x.ai/session/usage") {
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      usage: {
                        inputTokens: promptCount * 10,
                        outputTokens: promptCount * 5,
                        totalTokens: promptCount * 15,
                        cachedReadTokens: promptCount,
                        cacheCreationTokens: promptCount * 2,
                        reasoningTokens: promptCount * 2,
                        apiDurationMs: promptCount * 25,
                        numTurns: promptCount,
                      },
                    },
                  });
                } else if (
                  msg.method === "_x.ai/rewind/points" ||
                  msg.method === "x.ai/rewind/points"
                ) {
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      rewind_points: Array.from({ length: promptCount }, (_, promptIndex) => ({
                        prompt_index: promptIndex,
                        created_at: "2026-08-16T00:00:00.000Z",
                        num_file_snapshots: 0,
                      })),
                    },
                  });
                } else if (
                  msg.method === "_x.ai/rewind/execute" ||
                  msg.method === "x.ai/rewind/execute"
                ) {
                  yield* send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      success: true,
                      target_prompt_index:
                        typeof params.targetPromptIndex === "number" ? params.targetPromptIndex : 0,
                      mode: "conversation_only",
                      reverted_files: [],
                      conflicts: [],
                    },
                  });
                } else {
                  yield* send({ jsonrpc: "2.0", id: msg.id, result: {} });
                }
              }
            }),
          ),
          stdout: Stream.fromQueue(replies),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });

        return yield* Effect.acquireRelease(Effect.succeed(handle), () =>
          killHandle().pipe(Effect.ignore),
        );
      }),
    );

    const adapter = yield* makeGrokAdapter(
      decodeGrokSettings({
        ...settings,
        binaryPath: "/cafe-in-memory/grok",
      }),
      {
        sessionCredentials: testSessionCredentials,
        ...adapterOptions,
      },
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.orDie);

    const awaitRequest = (method: string) =>
      Effect.gen(function* () {
        if (requests.some((entry) => entry.method === method)) return;
        const deferred = yield* Deferred.make<void>();
        requestWaiters.set(method, deferred);
        yield* Deferred.await(deferred);
      });

    return { adapter, requests, responses, spawns, awaitRequest };
  });
}

/** No process, provider credential, HTTP request or database is used here. */
function makeSchedulingRuntimeFixture(failGeneration?: number, failActivationGeneration?: number) {
  const lifecycle: string[] = [];
  const launches: Parameters<NonNullable<GrokAdapterLiveOptions["makeRuntime"]>>[0][] = [];
  const bindings: { active: boolean; disposed: boolean }[] = [];
  const identities: Parameters<Parameters<typeof installSchedulingSessionBroker>[0]["bind"]>[0][] =
    [];
  const release = installSchedulingSessionBroker({
    bind: async (identity) => {
      identities.push(identity);
      const generation = bindings.length + 1;
      const binding = { active: false, disposed: false };
      bindings.push(binding);
      lifecycle.push(`bind:${generation}`);
      return {
        name: "cafe-scheduling",
        launch: {
          command: process.execPath,
          args: [NodePath.join(process.cwd(), "synthetic-scheduling-bridge.mjs")],
          env: { CAFE_CODE_SCHEDULING_CONNECTION_FILE: `synthetic-private-${generation}` },
        },
        activate: async () => {
          assert.isFalse(binding.disposed);
          lifecycle.push(`activate:${generation}`);
          if (generation === failActivationGeneration)
            throw new Error("private activation diagnostic");
          binding.active = true;
        },
        dispose: async () => {
          if (!binding.disposed) lifecycle.push(`dispose:${generation}`);
          binding.active = false;
          binding.disposed = true;
        },
      };
    },
  });
  const makeRuntime: NonNullable<GrokAdapterLiveOptions["makeRuntime"]> = (input) =>
    Effect.gen(function* () {
      const generation = launches.length + 1;
      launches.push(input);
      lifecycle.push(`launch:${generation}`);
      assert.isFalse(bindings[generation - 1]!.active);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          lifecycle.push(`close:${generation}`);
        }),
      );
      // Every unrelated operation fails visibly, so this fake cannot hide an
      // accidental provider call added to scheduling session initialization.
      const unexpected = () => Effect.die(new Error("Unexpected synthetic ACP operation."));
      const runtime: AcpSessionRuntime["Service"] = {
        handleExtRequest: () => Effect.void,
        handleRequestPermission: () => Effect.void,
        handleElicitation: unexpected,
        handleReadTextFile: unexpected,
        handleWriteTextFile: unexpected,
        handleCreateTerminal: unexpected,
        handleTerminalOutput: unexpected,
        handleTerminalWaitForExit: unexpected,
        handleTerminalKill: unexpected,
        handleTerminalRelease: unexpected,
        handleSessionUpdate: unexpected,
        handleElicitationComplete: unexpected,
        handleUnknownExtRequest: unexpected,
        handleUnknownExtNotification: unexpected,
        handleExtNotification: unexpected,
        start: () =>
          generation === failGeneration
            ? Effect.fail(
                new EffectAcpErrors.AcpTransportError({
                  detail: "Synthetic startup failure.",
                  cause: new Error("Synthetic startup failure."),
                }),
              )
            : Effect.succeed({
                sessionId: "synthetic-native-session",
                initializeResult: { protocolVersion: 1 },
                sessionSetupResult: { sessionId: "synthetic-native-session" },
                modelConfigId: undefined,
              }),
        getEvents: () => Stream.never,
        drainEvents: Effect.void,
        finishPromptEvents: Effect.void,
        getConfigOptions: unexpected(),
        getAvailableCommands: unexpected(),
        prompt: unexpected,
        cancel: unexpected(),
        setConfigOption: unexpected,
        setModel: unexpected,
        setSessionModel: unexpected,
        request: unexpected,
        notify: unexpected,
      };
      return runtime;
    });
  return { lifecycle, launches, bindings, identities, makeRuntime, release };
}

it("routes Cafe MCP through the main backend when Grok runs in the provider daemon", () => {
  assert.strictEqual(
    resolveGrokCafeMcpUrl({ port: 1, cafeMcpPort: 3773 }),
    "http://127.0.0.1:3773/mcp",
  );
  assert.strictEqual(resolveGrokCafeMcpUrl({ port: 3773 }), "http://127.0.0.1:3773/mcp");
});

it("requires a settlement to match the live Grok turn", () => {
  const staleTurnId = TurnId.make("stale-turn");
  const replacementTurnId = TurnId.make("replacement-turn");

  assert.isFalse(
    grokPromptSettlementBelongsToContext({
      liveAcpSessionId: "session-1",
      expectedAcpSessionId: "session-1",
      liveActiveTurnId: replacementTurnId,
      liveSessionActiveTurnId: replacementTurnId,
      turnId: staleTurnId,
    }),
  );
  assert.isFalse(
    grokPromptSettlementBelongsToContext({
      liveAcpSessionId: "replacement-session",
      expectedAcpSessionId: "stale-session",
      liveActiveTurnId: staleTurnId,
      liveSessionActiveTurnId: staleTurnId,
      turnId: staleTurnId,
    }),
  );
  assert.isTrue(
    grokPromptSettlementBelongsToContext({
      liveAcpSessionId: "session-1",
      expectedAcpSessionId: "session-1",
      liveActiveTurnId: staleTurnId,
      liveSessionActiveTurnId: staleTurnId,
      turnId: staleTurnId,
    }),
  );
});

it("revalidates stored Grok attachment bytes before encoding ACP images", () => {
  assert.isUndefined(validateGrokImageAttachmentBytes({ mimeType: "image/png", sizeBytes: 4 }, 4));
  assert.match(
    validateGrokImageAttachmentBytes({ mimeType: "image/png", sizeBytes: 4 }, 3) ?? "",
    /size/i,
  );
  assert.match(
    validateGrokImageAttachmentBytes({ mimeType: "text/plain", sizeBytes: 4 }, 4) ?? "",
    /image/i,
  );
});

it("uses last-call totals for Grok context occupancy without double-counting reasoning", () => {
  assert.deepEqual(
    readGrokPromptTokenUsage({
      stopReason: "end_turn",
      _meta: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cachedReadTokens: 40,
        cacheCreationTokens: 5,
        reasoningTokens: 15,
      },
    }),
    {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cachedInputTokens: 40,
      cacheWriteInputTokens: 5,
      reasoningOutputTokens: 15,
    },
  );
});

it("infers Grok compaction only from a substantial current-context drop", () => {
  assert.isTrue(
    didGrokContextCompact({
      previousContextTokens: 82_000,
      currentContextTokens: 31_000,
      previousProcessedTokens: 120_000,
      currentProcessedTokens: 125_000,
    }),
  );
  assert.isFalse(
    didGrokContextCompact({
      previousContextTokens: 82_000,
      currentContextTokens: 80_000,
      previousProcessedTokens: 120_000,
      currentProcessedTokens: 125_000,
    }),
  );
  assert.isFalse(
    didGrokContextCompact({
      previousContextTokens: 82_000,
      currentContextTokens: 31_000,
      previousProcessedTokens: 125_000,
      currentProcessedTokens: 125_000,
    }),
  );
  assert.isFalse(
    didGrokContextCompact({
      previousContextTokens: undefined,
      currentContextTokens: 31_000,
      previousProcessedTokens: 0,
      currentProcessedTokens: 31_000,
    }),
  );
});

it("auto-approves only edit-like requests in Cafe's auto-accept mode", () => {
  assert.isTrue(shouldAutoApproveGrokPermission("auto-accept-edits", "edit"));
  assert.isTrue(shouldAutoApproveGrokPermission("auto-accept-edits", "move"));
  assert.isFalse(shouldAutoApproveGrokPermission("auto-accept-edits", "execute"));
  assert.isFalse(shouldAutoApproveGrokPermission("approval-required", "edit"));
  // A request that survives Grok's native bypass mode may represent an explicit
  // ask/deny rule or managed policy and must still reach Cafe's approval UI.
  assert.isFalse(shouldAutoApproveGrokPermission("full-access", "edit"));
  assert.isFalse(shouldAutoApproveGrokPermission("auto-accept-edits", "edit", "auto"));
  assert.isFalse(shouldAutoApproveGrokPermission("auto-accept-edits", "edit", "plan"));
});

it.layer(grokAdapterTestLayer)("GrokAdapterLive", (it) => {
  for (const account of [undefined, ProviderInstanceId.make("grok-work-account")]) {
    it.effect(
      `injects scheduling beside management MCP for ${account ?? "the default account"}`,
      () =>
        Effect.gen(function* () {
          const fixture = makeSchedulingRuntimeFixture();
          yield* Effect.addFinalizer(() => Effect.sync(fixture.release));
          const issued: Parameters<
            NonNullable<GrokAdapterLiveOptions["sessionCredentials"]>["issue"]
          >[0][] = [];
          const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
            makeRuntime: fixture.makeRuntime,
            sessionCredentials: {
              ...testSessionCredentials,
              issue: (input) =>
                Effect.sync(() => issued.push(input)).pipe(
                  Effect.andThen(testSessionCredentials.issue()),
                ),
            },
            ...(account ? { instanceId: account } : {}),
          });
          const threadId = ThreadId.make("grok-scheduling-thread");
          yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "approval-required",
          });
          assert.deepEqual(fixture.identities, [
            {
              threadId,
              providerInstanceId: account ?? ProviderInstanceId.make("grok"),
              provider: "grok",
            },
          ]);
          const launch = fixture.launches[0]!;
          assert.equal(issued.length, 1);
          assert.deepEqual(issued[0]?.managementLaunchContext, {
            threadId,
            providerInstanceId: account ?? ProviderInstanceId.make("grok"),
            launchNonce: issued[0]?.managementLaunchContext?.launchNonce,
          });
          assert.match(
            issued[0]?.managementLaunchContext?.launchNonce ?? "",
            /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i,
          );
          assert.equal(launch.permissionMode, "default");
          assert.equal(launch.sandboxProfile, "read-only");
          assert.ok(Array.isArray(launch.mcpServers));
          assert.deepEqual(
            launch.mcpServers.map((server) => server.name),
            ["cafe-code", "cafe-scheduling"],
          );
          assert.deepEqual(launch.mcpServers[1], {
            name: "cafe-scheduling",
            command: process.execPath,
            args: [NodePath.join(process.cwd(), "synthetic-scheduling-bridge.mjs")],
            env: [{ name: "CAFE_CODE_SCHEDULING_CONNECTION_FILE", value: "synthetic-private-1" }],
          });
          assert.deepEqual(fixture.lifecycle, ["bind:1", "launch:1", "activate:1"]);
          yield* adapter.stopSession(threadId);
          assert.deepEqual(fixture.lifecycle, [
            "bind:1",
            "launch:1",
            "activate:1",
            "dispose:1",
            "close:1",
          ]);
        }),
    );
  }

  it.effect(
    "uses the ephemeral management session runtime by default and revokes immediately on stop",
    () =>
      Effect.gen(function* () {
        const fixture = makeSchedulingRuntimeFixture();
        yield* Effect.addFinalizer(() => Effect.sync(fixture.release));
        const managementRuntime = makeManagementSessionRuntime();
        const uninstallManagement = installManagementSessionRuntime(managementRuntime);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            uninstallManagement();
            managementRuntime.close();
          }),
        );
        const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
          makeRuntime: fixture.makeRuntime,
        });
        const threadId = ThreadId.make("grok-ephemeral-mgmt-thread");
        yield* adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        const launchServers = fixture.launches[0]?.mcpServers;
        assert.ok(Array.isArray(launchServers));
        const cafeMcpServer = launchServers.find((server) => server.name === "cafe-code");
        assert.ok(cafeMcpServer && "headers" in cafeMcpServer);
        const authHeader = cafeMcpServer.headers?.find(
          (header: { readonly name: string; readonly value: string }) =>
            header.name === "Authorization",
        )?.value;
        assert.ok(authHeader);
        assert.ok(authHeader.startsWith(`Bearer ${MANAGEMENT_SESSION_TOKEN_PREFIX}`));
        const token = authHeader.slice("Bearer ".length);
        const authority = yield* Effect.promise(() => managementRuntime.authorize(token));
        assert.equal(authority.managementLaunchContext?.threadId, threadId);
        yield* adapter.stopSession(threadId);
        const afterStop = yield* Effect.exit(
          Effect.tryPromise(() => managementRuntime.authorize(token)),
        );
        assert.equal(afterStop._tag, "Failure");
      }),
  );

  it.effect("replaces Grok scheduling only after candidate startup and prior retirement", () =>
    Effect.gen(function* () {
      const fixture = makeSchedulingRuntimeFixture();
      yield* Effect.addFinalizer(() => Effect.sync(fixture.release));
      const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
        makeRuntime: fixture.makeRuntime,
        sessionCredentials: testSessionCredentials,
      });
      const input = {
        threadId: ThreadId.make("grok-scheduling-replacement"),
        cwd: process.cwd(),
        runtimeMode: "approval-required" as const,
      };
      const original = yield* adapter.startSession(input);
      const replacement = yield* adapter.startSession({
        ...input,
        resumeCursor: original.resumeCursor,
      });
      assert.deepEqual(replacement.resumeCursor, original.resumeCursor);
      assert.equal(fixture.launches[1]!.resumeSessionId, "synthetic-native-session");
      assert.deepEqual(fixture.lifecycle, [
        "bind:1",
        "launch:1",
        "activate:1",
        "bind:2",
        "launch:2",
        "dispose:1",
        "activate:2",
        "close:1",
      ]);
      yield* adapter.stopAll();
      assert.isTrue(fixture.bindings.every((binding) => binding.disposed));
    }),
  );

  it.effect(
    "revokes failed Grok scheduling candidates while keeping the prior session active",
    () =>
      Effect.gen(function* () {
        const fixture = makeSchedulingRuntimeFixture(2);
        yield* Effect.addFinalizer(() => Effect.sync(fixture.release));
        const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
          makeRuntime: fixture.makeRuntime,
          sessionCredentials: testSessionCredentials,
        });
        const input = {
          threadId: ThreadId.make("grok-scheduling-failed-candidate"),
          cwd: process.cwd(),
          runtimeMode: "approval-required" as const,
        };
        const original = yield* adapter.startSession(input);
        const failed = yield* adapter
          .startSession({ ...input, resumeCursor: original.resumeCursor })
          .pipe(Effect.exit);
        assert.equal(failed._tag, "Failure");
        assert.isTrue(fixture.bindings[0]!.active);
        assert.isFalse(fixture.bindings[0]!.disposed);
        assert.isFalse(fixture.bindings[1]!.active);
        assert.isTrue(fixture.bindings[1]!.disposed);
        assert.notInclude(fixture.lifecycle, "activate:2");
        assert.deepEqual(yield* adapter.listSessions(), [original]);
        yield* adapter.stopAll();
        assert.isTrue(fixture.bindings.every((binding) => binding.disposed));
      }),
  );

  it.effect("retires the Grok candidate when scheduling activation fails", () =>
    Effect.gen(function* () {
      const fixture = makeSchedulingRuntimeFixture(undefined, 1);
      yield* Effect.addFinalizer(() => Effect.sync(fixture.release));
      const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
        makeRuntime: fixture.makeRuntime,
        sessionCredentials: testSessionCredentials,
      });
      const failure = yield* adapter
        .startSession({
          threadId: ThreadId.make("grok-scheduling-failed-activation"),
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterProcessError");
      assert.notInclude(encodeProviderJsonString(failure), "private activation diagnostic");
      assert.deepEqual(fixture.lifecycle, [
        "bind:1",
        "launch:1",
        "activate:1",
        "dispose:1",
        "close:1",
      ]);
      assert.deepEqual(yield* adapter.listSessions(), []);
    }),
  );

  it.effect(
    "delivers generic file manifests through Grok ACP instead of mislabeling them as images",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("grok-generic-file");
        const { adapter, requests, awaitRequest } = yield* makeInMemoryGrokAdapter();
        const { attachmentsDir } = yield* ServerConfig;
        const attachment = yield* Effect.promise(() =>
          storeFileAttachment({
            attachmentsDir,
            threadId,
            name: "source.tex",
            mimeType: "text/plain",
            bytes: Buffer.from("PRIVATE_GROK_ATTACHMENT_BODY"),
          }),
        );
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "approval-required",
          modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
        });
        yield* adapter.sendTurn({ threadId, attachments: [attachment] });
        yield* awaitRequest("session/prompt");
        const serializedPrompt = encodeProviderJsonString(
          requests.find((entry) => entry.method === "session/prompt"),
        );
        assert.include(serializedPrompt, ".provider.tex");
        assert.include(serializedPrompt, "source.tex");
        assert.notInclude(serializedPrompt, "PRIVATE_GROK_ATTACHMENT_BODY");
        assert.notInclude(serializedPrompt, '"type":"image"');
        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect("starts a session and maps mock ACP prompt flow to runtime events", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-mock-thread");
      const { adapter } = yield* makeInMemoryGrokAdapter();

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const turnCompleted = yield* Deferred.make<void>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.completed"
              ? Deferred.succeed(turnCompleted, undefined)
              : Effect.void,
          ),
        ),
      ).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-mock-alt" },
      });

      assert.equal(session.provider, "grok");
      assert.equal(session.model, "grok-mock-alt");
      assert.deepEqual(session.modelSelection, {
        instanceId: ProviderInstanceId.make("grok"),
        model: "grok-mock-alt",
        options: [{ id: "reasoningEffort", value: "medium" }],
      });
      assert.deepInclude(session.resumeCursor as Record<string, unknown>, {
        schemaVersion: 1,
        sessionId: "mock-session-1",
        sandboxProfile: "off",
        model: "grok-mock-alt",
        reasoningEffort: "medium",
      });

      yield* adapter.sendTurn({
        threadId,
        input: "hello grok",
        attachments: [],
      });

      yield* Deferred.await(turnCompleted);
      yield* Fiber.interrupt(runtimeEventsFiber);
      const types = runtimeEvents.map((e) => e.type);

      assert.includeMembers(types, [
        "session.started",
        "session.state.changed",
        "thread.started",
        "turn.started",
        "item.started",
        "content.delta",
        "turn.completed",
      ] as const);

      const delta = runtimeEvents.find((e) => e.type === "content.delta");
      assert.isDefined(delta);
      if (delta?.type === "content.delta") {
        assert.equal(delta.payload.delta, "hello from mock");
      }

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("binds a late Grok 5 Beta choice before prompting even if session/new omitted it", () =>
    Effect.gen(function* () {
      const { adapter, requests, awaitRequest } = yield* makeInMemoryGrokAdapter();
      const threadId = ThreadId.make("grok-late-catalog");
      const modelSelection = { instanceId: ProviderInstanceId.make("grok"), model: "grok-5-beta" };
      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection,
      });
      assert.equal(session.model, modelSelection.model);
      yield* adapter.sendTurn({ threadId, input: "hello", attachments: [], modelSelection });
      yield* awaitRequest("session/prompt");
      const delivered = requests.filter(
        ({ method }) => method === "session/set_model" || method === "session/prompt",
      );
      assert.deepEqual(
        delivered.map(({ method }) => method),
        ["session/set_model", "session/prompt"],
      );
      assert.deepInclude(delivered[0]?.params, { modelId: modelSelection.model });
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("reconciles Grok's live effort even when cached startup intent already matches", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-live-effort");
      const { adapter, requests, spawns, awaitRequest } = yield* makeInMemoryGrokAdapter({
        liveEffort: "confirm",
      });
      const modelSelection = {
        instanceId: ProviderInstanceId.make("grok"),
        model: "grok-build",
        options: [{ id: "reasoningEffort", value: "high" }],
      } as const;
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection,
      });
      yield* adapter.sendTurn({ threadId, input: "hello", attachments: [], modelSelection });
      yield* awaitRequest("session/prompt");
      assert.lengthOf(spawns, 1);
      const writes = requests.filter((entry) => entry.method === "session/set_config_option");
      assert.lengthOf(writes, 1);
      assert.deepInclude(writes[0]?.params, { configId: "reasoning_effort", value: "high" });
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("withholds the prompt when Grok answers a setter without adopting the effort", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-ignored-effort");
      const { adapter, requests } = yield* makeInMemoryGrokAdapter({ liveEffort: "ignore" });
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const error = yield* adapter
        .sendTurn({
          threadId,
          input: "hello",
          attachments: [],
          modelSelection: {
            instanceId: ProviderInstanceId.make("grok"),
            model: "grok-build",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterValidationError");
      assert.isTrue(requests.some((entry) => entry.method === "session/set_config_option"));
      assert.isFalse(requests.some((entry) => entry.method === "session/prompt"));
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("reconfirms a matching cached effort after a silent model reset", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-silent-effort-reset");
      const { adapter, requests, awaitRequest, spawns } = yield* makeInMemoryGrokAdapter({
        liveEffort: "confirm",
      });
      const modelSelection = {
        instanceId: ProviderInstanceId.make("grok"),
        model: "grok-build",
        options: [{ id: "reasoningEffort", value: "medium" }],
      } as const;
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection,
      });
      yield* adapter.sendTurn({
        threadId,
        input: "hello",
        attachments: [],
        modelSelection: { ...modelSelection, model: "grok-mock-alt" },
      });
      yield* awaitRequest("session/prompt");
      assert.lengthOf(spawns, 1);
      const switchIndex = requests.findIndex((entry) => entry.method === "session/set_model");
      assert.isAtLeast(switchIndex, 0);
      const afterSwitch = requests.slice(switchIndex + 1);
      const acknowledgment = afterSwitch.findIndex(
        (entry) => entry.method === "session/set_config_option",
      );
      assert.isAtLeast(acknowledgment, 0);
      assert.deepInclude(afterSwitch[acknowledgment]?.params, {
        configId: "reasoning_effort",
        value: "medium",
      });
      assert.isAbove(
        afterSwitch.findIndex((entry) => entry.method === "session/prompt"),
        acknowledgment,
      );
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("checks the new Grok model before carrying over the same effort", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-changing-model-effort");
      const { adapter, requests } = yield* makeInMemoryGrokAdapter();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("grok"),
        model: "grok-build",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      } as const;
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection,
      });
      const error = yield* adapter
        .sendTurn({
          threadId,
          input: "hello",
          attachments: [],
          modelSelection: { ...modelSelection, model: "grok-mock-alt" },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterValidationError");
      assert.isFalse(requests.some((entry) => entry.method === "session/set_model"));
      assert.isFalse(requests.some((entry) => entry.method === "session/prompt"));
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("applies a changed reasoning effort turn seamlessly on an idle session", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-reasoning-change");
      const { adapter } = yield* makeInMemoryGrokAdapter();
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "use less reasoning",
        attachments: [],
        modelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      });
      assert.equal(turn.threadId, threadId);
      assert.deepInclude(turn.resumeCursor as Record<string, unknown>, {
        reasoningEffort: "low",
      });
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("passes additionalDirectories via --add-dir and records them on the session", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-add-dir");
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-add-dir-")),
      );
      const extraDir = NodePath.join(tempDir, "extra-workspace");
      yield* Effect.promise(() => NodeFSP.mkdir(extraDir, { recursive: true }));
      const { adapter, spawns } = yield* makeInMemoryGrokAdapter();
      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        additionalDirectories: [extraDir],
        runtimeMode: "full-access",
      });
      assert.deepEqual(session.additionalDirectories, [NodePath.resolve(extraDir)]);
      const argv = spawns[0]?.args ?? [];
      const addDirIndex = argv.indexOf("--add-dir");
      assert.isAtLeast(addDirIndex, 0);
      assert.equal(argv[addDirIndex + 1], NodePath.resolve(extraDir));
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("atomically replaces an idle resumed session for model and reasoning changes", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-restart-resume-selection");
      const { adapter, requests, spawns } = yield* makeInMemoryGrokAdapter();
      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      const initial = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });
      const replacement = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        resumeCursor: initial.resumeCursor,
        modelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-mock-alt",
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      });

      assert.deepEqual(replacement.modelSelection, {
        instanceId: ProviderInstanceId.make("grok"),
        model: "grok-mock-alt",
        options: [{ id: "reasoningEffort", value: "low" }],
      });
      assert.deepInclude(replacement.resumeCursor as Record<string, unknown>, {
        sessionId: "mock-session-1",
        model: "grok-mock-alt",
        reasoningEffort: "low",
      });
      assert.isTrue(requests.some((entry) => entry.method === "session/load"));
      assert.lengthOf(spawns, 2);
      assert.includeMembers([...spawns[1]!.args], ["--reasoning-effort", "low"]);
      assert.isTrue(
        requests.some(
          (entry) =>
            entry.method === "session/set_model" &&
            (entry.params as { modelId?: unknown } | undefined)?.modelId === "grok-mock-alt",
        ),
      );
      assert.isTrue(yield* Deferred.await(spawns[0]!.killed));
      assert.isFalse(yield* Deferred.isDone(spawns[1]!.killed));
      assert.isFalse(runtimeEvents.some((event) => event.type === "session.exited"));
      // Both processes share one native session id. Only the generation tells
      // a retired process from its replacement.
      assert.deepEqual(
        runtimeEvents
          .filter((event) => event.type === "session.started")
          .map((event) => event.subagentRuntimeId),
        [initial.subagentRuntimeId, replacement.subagentRuntimeId],
      );
      assert.notEqual(initial.subagentRuntimeId, replacement.subagentRuntimeId);

      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("keeps the prior Grok process when a replacement cannot load", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-restart-resume-failure");
      const { adapter } = yield* makeInMemoryGrokAdapter({ failLoadSession: true });
      const initial = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });

      const error = yield* adapter
        .startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          resumeCursor: initial.resumeCursor,
          modelSelection: {
            instanceId: ProviderInstanceId.make("grok"),
            model: "grok-mock-alt",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        })
        .pipe(Effect.flip);
      const sessions = yield* adapter.listSessions();

      assert.equal(error._tag, "ProviderAdapterRequestError");
      assert.lengthOf(sessions, 1);
      assert.deepEqual(sessions[0]?.modelSelection, initial.modelSelection);
      assert.isTrue(yield* adapter.hasSession(threadId));
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("does not call unadvertised session configuration methods", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-no-session-config-methods");
      const { adapter, requests, spawns, awaitRequest } = yield* makeInMemoryGrokAdapter({
        exitOnSetConfigOption: true,
      });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "plan",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "plan safely",
        attachments: [],
        interactionMode: "plan",
      });

      yield* awaitRequest("session/prompt");
      yield* waitForSessionReady(adapter, threadId);
      assert.isFalse(requests.some((entry) => entry.method === "session/set_config_option"));
      assert.isTrue(requests.some((entry) => entry.method === "session/prompt"));
      assert.includeMembers([...spawns[0]!.args], ["--permission-mode", "plan"]);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("closes the ACP child process when a session stops", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-stop-session-close");
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-adapter-exit-log-")),
      );
      const exitLogPath = NodePath.join(tempDir, "exit.log");
      const pidLogPath = NodePath.join(tempDir, "pid.log");

      const wrapperPath = yield* Effect.promise(() =>
        makeMockGrokWrapper({
          CAFE_CODE_ACP_EXIT_LOG_PATH: exitLogPath,
          [GROK_TEST_CHILD_PID_LOG_PATH_ENV]: pidLogPath,
        }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      yield* adapter.stopSession(threadId);

      if (process.platform === "win32") {
        const [fixturePid] = yield* waitForProcessIds(pidLogPath, 1).pipe(TestClock.withLive);
        assert.isDefined(fixturePid);
        yield* waitForProcessExit(fixturePid).pipe(TestClock.withLive);
      } else {
        const exitLog = yield* waitForFileContent(exitLogPath);
        assert.include(exitLog, "SIGTERM");
      }
    }),
  );

  it.effect("settles an active turn before session teardown interrupts its prompt scope", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-stop-session-active-turn");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockGrokWrapper({ CAFE_CODE_ACP_HANG_PROMPT_FOREVER: "1" }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);
      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const sessionExited = yield* Deferred.make<void>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (String(event.threadId) !== String(threadId)) return;
          runtimeEvents.push(event);
          if (event.type === "session.exited") {
            yield* Deferred.succeed(sessionExited, undefined).pipe(Effect.ignore);
          }
        }),
      ).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const acknowledgement = yield* adapter.sendTurn({
        threadId,
        input: "stay active until teardown",
        attachments: [],
      });

      yield* adapter.stopSession(threadId);
      yield* Deferred.await(sessionExited);

      const terminalEvents = runtimeEvents.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
          event.type === "turn.completed" && event.turnId === acknowledgement.turnId,
      );
      assert.lengthOf(terminalEvents, 1);
      assert.equal(terminalEvents[0]?.payload.state, "cancelled");
      assert.isBelow(
        runtimeEvents.findIndex((event) => event === terminalEvents[0]),
        runtimeEvents.findIndex((event) => event.type === "session.exited"),
      );
      // Ingestion discards lifecycle evidence that lacks its session's exact
      // generation, so a missing stamp leaves the chat running forever.
      assert.isDefined(session.subagentRuntimeId);
      assert.deepEqual(
        runtimeEvents
          .filter((event) => event.subagentRuntimeId !== session.subagentRuntimeId)
          .map((event) => event.type),
        [],
      );
      assert.isFalse(yield* adapter.hasSession(threadId));

      yield* Fiber.interrupt(runtimeEventsFiber);
    }).pipe(TestClock.withLive),
  );

  it.effect("reports a Grok session running only while the prompt is in flight", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-session-ready-after-prompt");
      const { adapter } = yield* makeInMemoryGrokAdapter({ emitToolCalls: true });
      const requestOpened =
        yield* Deferred.make<Extract<ProviderRuntimeEvent, { type: "request.opened" }>>();
      const turnCompleted = yield* Deferred.make<void>();
      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) => {
        runtimeEvents.push(event);
        return event.type === "request.opened"
          ? Deferred.succeed(requestOpened, event).pipe(Effect.ignore)
          : event.type === "turn.completed" && String(event.threadId) === String(threadId)
            ? Deferred.succeed(turnCompleted, undefined).pipe(Effect.ignore)
            : Effect.void;
      }).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({ threadId, input: "check lifecycle", attachments: [] })
        .pipe(Effect.forkChild);
      const requestOpenedEvent = yield* Deferred.await(requestOpened);

      const runningSessions = yield* adapter.listSessions();
      const runningSession = runningSessions.find((session) => session.threadId === threadId);
      assert.equal(runningSession?.status, "running");
      assert.isDefined(runningSession?.activeTurnId);

      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(String(requestOpenedEvent.requestId)),
        "accept",
      );
      yield* Fiber.join(sendTurnFiber);
      yield* Deferred.await(turnCompleted);

      const readySessions = yield* adapter.listSessions();
      const readySession = readySessions.find((session) => session.threadId === threadId);
      assert.equal(readySession?.status, "ready");
      assert.isUndefined(readySession?.activeTurnId);
      // Approval callbacks are registered before the session context exists and
      // must still carry its generation, as must tool, text and completion rows.
      assert.isTrue(runtimeEvents.some((event) => event.type === "request.resolved"));
      assert.deepEqual(
        runtimeEvents
          .filter((event) => event.subagentRuntimeId !== session.subagentRuntimeId)
          .map((event) => event.type),
        [],
      );

      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("acknowledges a Grok turn without waiting for session/prompt to complete", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-prompt-ack-before-completion");
      const { adapter } = yield* makeInMemoryGrokAdapter({ hangPromptForever: true });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      const acknowledgement = yield* adapter
        .sendTurn({ threadId, input: "keep working for a long time", attachments: [] })
        .pipe(Effect.timeout("2 seconds"));
      const runningSession = (yield* adapter.listSessions()).find(
        (session) => String(session.threadId) === String(threadId),
      );

      assert.equal(acknowledgement.threadId, threadId);
      assert.equal(runningSession?.status, "running");
      assert.equal(String(runningSession?.activeTurnId), String(acknowledgement.turnId));

      const restartError = yield* adapter
        .startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          resumeCursor: runningSession?.resumeCursor,
          modelSelection: {
            instanceId: ProviderInstanceId.make("grok"),
            model: "grok-mock-alt",
          },
        })
        .pipe(Effect.flip);
      assert.equal(restartError._tag, "ProviderAdapterValidationError");
      assert.include(restartError.message, "active turn finishes");

      yield* adapter.interruptTurn(threadId, acknowledgement.turnId);
    }).pipe(TestClock.withLive),
  );

  it.effect("restores ready without completing an unstarted turn when preparation fails", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-preparation-failure-while-connecting");
      const { adapter } = yield* makeInMemoryGrokAdapter();

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      const error = yield* Effect.flip(
        adapter.sendTurn({
          threadId,
          input: "prepare invalid attachment",
          attachments: [
            {
              type: "image",
              id: "missing-image",
              name: "missing.png",
              mimeType: "image/png",
              sizeBytes: 1,
            },
          ],
        }),
      );
      for (let yieldAttempt = 0; yieldAttempt < 4; yieldAttempt += 1) {
        yield* Effect.yieldNow;
      }

      const turnCompletedEvent = runtimeEvents.find(
        (event): event is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
          event.type === "turn.completed",
      );
      const readySessions = yield* adapter.listSessions();
      const readySession = readySessions.find((session) => session.threadId === threadId);

      assert.equal(error._tag, "ProviderAdapterRequestError");
      assert.isUndefined(turnCompletedEvent);
      assert.equal(readySession?.status, "ready");
      assert.isUndefined(readySession?.activeTurnId);

      yield* Fiber.interrupt(runtimeEventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("completes a Grok turn from xAI prompt completion when the prompt RPC hangs", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-xai-prompt-complete-fallback");
      const { adapter } = yield* makeInMemoryGrokAdapter({
        emitXAiPromptCompleteThenHang: true,
        emitForeignSessionUpdates: true,
      });

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const turnCompleted = yield* Deferred.make<void>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.completed"
              ? Deferred.succeed(turnCompleted, undefined)
              : Effect.void,
          ),
        ),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      const sendTurnResult = yield* adapter.sendTurn({
        threadId,
        input: "exercise fallback",
        attachments: [],
      });

      yield* Deferred.await(turnCompleted);
      for (let yieldAttempt = 0; yieldAttempt < 8; yieldAttempt += 1) {
        yield* Effect.yieldNow;
      }
      const readySessions = yield* adapter.listSessions();
      const readySession = readySessions.find((session) => session.threadId === threadId);
      const turnCompletedEvent = runtimeEvents.find(
        (event): event is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
          event.type === "turn.completed",
      );
      const eventTypes = runtimeEvents.map((event) => event.type);
      const content = runtimeEvents
        .filter(
          (event): event is Extract<ProviderRuntimeEvent, { type: "content.delta" }> =>
            event.type === "content.delta" && String(event.threadId) === String(threadId),
        )
        .map((event) => event.payload.delta)
        .join("");
      const terminalIndex = runtimeEvents.findIndex(
        (event) => event.type === "turn.completed" && String(event.threadId) === String(threadId),
      );
      const turnOutputTypes = new Set([
        "content.delta",
        "item.started",
        "item.updated",
        "item.completed",
        "turn.plan.updated",
      ]);
      const outputAfterTerminal = runtimeEvents
        .slice(terminalIndex + 1)
        .filter(
          (event) => String(event.threadId) === String(threadId) && turnOutputTypes.has(event.type),
        );
      const toolTitles = runtimeEvents.flatMap((event) =>
        event.type === "item.updated" && event.payload.title ? [event.payload.title] : [],
      );

      assert.equal(sendTurnResult.threadId, threadId);
      assert.include(eventTypes, "turn.completed");
      assert.equal(content, "hello from mock");
      assert.isAtLeast(terminalIndex, 0);
      assert.deepEqual(outputAfterTerminal, []);
      assert.notInclude(toolTitles, "Child-only tool");
      assert.equal(turnCompletedEvent?.payload.stopReason, "end_turn");
      assert.equal(readySession?.status, "ready");
      assert.isUndefined(readySession?.activeTurnId);

      yield* Fiber.interrupt(runtimeEventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect(
    "handles Grok 1.0.4 turn_completed updates and recovers only last-call context usage",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("grok-xai-session-update-completion");
        const grokHome = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-xai-session-update-")),
        );
        const { adapter } = yield* makeInMemoryGrokAdapter(
          { emitXAiTurnCompletedUpdateThenHang: true, grokHome },
          { environment: { ...process.env, GROK_HOME: grokHome } },
          { homePath: grokHome },
        );

        const runtimeEvents: ProviderRuntimeEvent[] = [];
        const turnCompleted = yield* Deferred.make<void>();
        const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }).pipe(
            Effect.andThen(
              event.type === "turn.completed"
                ? Deferred.succeed(turnCompleted, undefined)
                : Effect.void,
            ),
          ),
        ).pipe(Effect.forkChild);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
        });
        yield* adapter.sendTurn({
          threadId,
          input: "exercise stable session update completion",
          attachments: [],
        });

        yield* Deferred.await(turnCompleted);
        yield* waitForSessionReady(adapter, threadId);
        const usage = runtimeEvents.find(
          (event): event is Extract<ProviderRuntimeEvent, { type: "thread.token-usage.updated" }> =>
            event.type === "thread.token-usage.updated",
        );
        const completed = runtimeEvents.find(
          (event): event is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
            event.type === "turn.completed",
        );

        assert.equal(completed?.payload.state, "completed");
        assert.equal(completed?.payload.stopReason, "end_turn");
        assert.deepInclude(usage?.payload.usage ?? {}, {
          usedTokens: 111_797,
          maxTokens: 500_000,
          inputTokens: 111_118,
          cachedInputTokens: 110_080,
          outputTokens: 679,
          reasoningOutputTokens: 149,
        });
        assert.notEqual(usage?.payload.usage.usedTokens, 2_541_568);

        yield* Fiber.interrupt(runtimeEventsFiber);
        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect("retires the owned child after stopping a fully silent Grok prompt", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-stop-after-full-silence");
      const receiptDirectory = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-silent-receipt-")),
        ),
        (directory) =>
          Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
      );
      const requestLogPath = NodePath.join(receiptDirectory, "requests.jsonl");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockGrokWrapper({
          CAFE_CODE_ACP_HANG_FIRST_PROMPT_FOREVER: "1",
          CAFE_CODE_ACP_REQUEST_LOG_PATH: requestLogPath,
        }),
      );
      const adapter = yield* makeTestAdapter(wrapperPath);

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const firstTurnCompleted = yield* Deferred.make<void>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          runtimeEvents.push(event);
          if (event.type !== "turn.completed" || String(event.threadId) !== String(threadId)) {
            return;
          }
          yield* Deferred.succeed(firstTurnCompleted, undefined).pipe(Effect.ignore);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      const interruptFiber = yield* Effect.gen(function* () {
        yield* waitForFileContent(requestLogPath, 40, "session/prompt");
        yield* adapter.interruptTurn(threadId);
      }).pipe(Effect.forkChild({ startImmediately: true }));

      yield* adapter.sendTurn({
        threadId,
        input: "hang forever",
        attachments: [],
      });
      yield* Deferred.await(firstTurnCompleted);
      yield* Fiber.join(interruptFiber).pipe(Effect.timeout("2 seconds"));

      const cancelledEvents = runtimeEvents.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
          event.type === "turn.completed" && String(event.threadId) === String(threadId),
      );
      assert.lengthOf(cancelledEvents, 1);
      assert.equal(cancelledEvents[0]?.payload.state, "cancelled");
      assert.isFalse(yield* adapter.hasSession(threadId));

      yield* Fiber.interrupt(runtimeEventsFiber);
    }).pipe(TestClock.withLive),
  );

  it.effect("settles a cancelled prompt exactly once before retiring its session", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-cancelled-settlement-before-follow-up");
      const { adapter, awaitRequest } = yield* makeInMemoryGrokAdapter({
        hangFirstPromptForever: true,
      });

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const firstTurnStarted = yield* Deferred.make<TurnId>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          runtimeEvents.push(event);
          if (String(event.threadId) !== String(threadId)) {
            return;
          }
          if (event.type === "turn.started" && event.turnId !== undefined) {
            yield* Deferred.succeed(firstTurnStarted, event.turnId).pipe(Effect.ignore);
            return;
          }
          if (event.type !== "turn.completed") {
            return;
          }
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      const firstSendTurnFiber = yield* adapter
        .sendTurn({ threadId, input: "cancel this prompt", attachments: [] })
        .pipe(Effect.forkChild);
      const firstTurnId = yield* Deferred.await(firstTurnStarted).pipe(Effect.timeout("2 seconds"));
      yield* awaitRequest("session/prompt");

      yield* adapter.interruptTurn(threadId, firstTurnId).pipe(Effect.timeout("2 seconds"));
      assert.isFalse(yield* adapter.hasSession(threadId));
      yield* Fiber.join(firstSendTurnFiber).pipe(Effect.timeout("2 seconds"));

      const turnCompletedEvents = runtimeEvents.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
          event.type === "turn.completed" && String(event.threadId) === String(threadId),
      );
      assert.deepEqual(
        turnCompletedEvents.map((event) => [String(event.turnId), event.payload.state]),
        [[String(firstTurnId), "cancelled"]],
      );

      yield* Fiber.interrupt(runtimeEventsFiber);
    }).pipe(TestClock.withLive),
  );

  it.effect("lets Stop cancel during the xAI completion drain window", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-stop-during-completion-drain");
      const { adapter } = yield* makeInMemoryGrokAdapter({
        emitXAiPromptCompleteThenHang: true,
      });

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const activeTurnIdRef = yield* Ref.make<TurnId | undefined>(undefined);
      const trailingChunkTurnId = yield* Deferred.make<TurnId>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          runtimeEvents.push(event);
          if (String(event.threadId) !== String(threadId)) {
            return;
          }
          if (event.type === "turn.started") {
            yield* Ref.set(activeTurnIdRef, event.turnId);
          }
          if (event.type !== "content.delta" || event.payload.delta !== "mock") {
            return;
          }
          const turnId = event.turnId ?? (yield* Ref.get(activeTurnIdRef));
          if (turnId === undefined) {
            return;
          }
          yield* Deferred.succeed(trailingChunkTurnId, turnId).pipe(Effect.ignore);
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "cancel during completion drain",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      const turnId = yield* Deferred.await(trailingChunkTurnId).pipe(Effect.timeout("2 seconds"));
      yield* adapter.interruptTurn(threadId, turnId).pipe(Effect.timeout("2 seconds"));
      yield* Fiber.join(sendTurnFiber).pipe(Effect.timeout("2 seconds"));

      const turnCompletedEvents = runtimeEvents.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
          event.type === "turn.completed" && String(event.threadId) === String(threadId),
      );
      assert.lengthOf(turnCompletedEvents, 1);
      assert.equal(turnCompletedEvents[0]?.payload.state, "cancelled");
      assert.isFalse(yield* adapter.hasSession(threadId));

      yield* Fiber.interrupt(runtimeEventsFiber);
    }),
  );

  it.effect("settles the in-flight prompt before emitting completion", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-completion-before-next-turn");
      const { adapter } = yield* makeInMemoryGrokAdapter();
      const completedCountRef = yield* Ref.make(0);
      const secondTurnCompleted = yield* Deferred.make<void>();

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (event.type !== "turn.completed" || String(event.threadId) !== String(threadId)) {
          return Effect.void;
        }

        return Ref.modify(completedCountRef, (count) => {
          const nextCount = count + 1;
          return [nextCount, nextCount] as const;
        }).pipe(
          Effect.flatMap((count) => {
            if (count === 1) {
              return adapter
                .sendTurn({
                  threadId,
                  input: "second turn after completion",
                  attachments: [],
                })
                .pipe(Effect.forkChild, Effect.asVoid);
            }
            if (count === 2) {
              return Deferred.succeed(secondTurnCompleted, undefined).pipe(Effect.asVoid);
            }
            return Effect.void;
          }),
        );
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "first turn",
        attachments: [],
      });
      yield* Deferred.await(secondTurnCompleted);

      const completedCount = yield* Ref.get(completedCountRef);
      const readySessions = yield* adapter.listSessions();
      const readySession = readySessions.find((session) => session.threadId === threadId);

      assert.equal(completedCount, 2);
      assert.equal(readySession?.status, "ready");
      assert.isUndefined(readySession?.activeTurnId);

      yield* Fiber.interrupt(runtimeEventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("restores a Grok session to ready when the prompt RPC fails", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-prompt-failure-ready");
      const { adapter } = yield* makeInMemoryGrokAdapter({ failPrompt: true });
      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const turnCompleted = yield* Deferred.make<void>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.completed" && String(event.threadId) === String(threadId)
              ? Deferred.succeed(turnCompleted, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        ),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      const acknowledgement = yield* adapter.sendTurn({
        threadId,
        input: "fail prompt",
        attachments: [],
      });
      yield* Deferred.await(turnCompleted);
      const readySessions = yield* adapter.listSessions();
      const readySession = readySessions.find((session) => session.threadId === threadId);
      const failedTurnCompleted = runtimeEvents.find(
        (event) => event.type === "turn.completed" && event.threadId === threadId,
      );

      assert.equal(acknowledgement.threadId, threadId);
      assert.equal(readySession?.status, "ready");
      assert.isUndefined(readySession?.activeTurnId);
      assert.equal(failedTurnCompleted?.type, "turn.completed");
      if (failedTurnCompleted?.type === "turn.completed") {
        assert.equal(failedTurnCompleted.payload.state, "failed");
        assert.isString(failedTurnCompleted.payload.errorMessage);
      }

      yield* Fiber.interrupt(runtimeEventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("ignores replayed session/load updates when resuming a Grok session", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-load-replay-filter");
      const { adapter } = yield* makeInMemoryGrokAdapter({ emitLoadReplay: true });
      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }),
      ).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
        resumeCursor: { schemaVersion: 1, sessionId: "mock-session-1" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "after resume",
        attachments: [],
      });

      assert.deepInclude(session.resumeCursor as Record<string, unknown>, {
        schemaVersion: 1,
        sessionId: "mock-session-1",
        sandboxProfile: "off",
      });
      // A legacy cursor with no usage cannot supply a fabricated zero
      // baseline. Its first cumulative observation must seed the reader.
      const started = runtimeEvents.find((event) => event.type === "session.started");
      assert.deepInclude(started?.payload.resume as object, { resumed: true });
      assert.notProperty(started?.payload.resume as object, "usageBaseline");
      assert.isFalse(
        runtimeEvents.some(
          (event) => event.type === "item.completed" && event.payload.title === "Replay tool",
        ),
      );
      assert.isFalse(
        runtimeEvents.some(
          (event) =>
            event.type === "content.delta" && event.payload.delta === "replayed assistant text",
        ),
      );

      yield* Fiber.interrupt(runtimeEventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("rejects provider mismatch on startSession and empty sendTurn input", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-validation-guards");
      const { adapter } = yield* makeInMemoryGrokAdapter();

      const mismatchError = yield* Effect.flip(
        adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
        }),
      );
      assert.equal(mismatchError._tag, "ProviderAdapterValidationError");

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
      });

      const emptyError = yield* Effect.flip(
        adapter.sendTurn({
          threadId,
          input: "   ",
          attachments: [],
        }),
      );
      assert.equal(emptyError._tag, "ProviderAdapterValidationError");

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("responds to ACP approvals using provider-supplied option ids", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-custom-approval-option-id");
      const { adapter, responses } = yield* makeInMemoryGrokAdapter({
        emitToolCalls: true,
        allowOnceOptionId: "agent-defined-approval-id",
      });
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "request.opened"
          ? adapter.respondToRequest(
              threadId,
              ApprovalRequestId.make(String(event.requestId)),
              "accept",
            )
          : Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      yield* adapter.sendTurn({ threadId, input: "approve this", attachments: [] });
      yield* waitForSessionReady(adapter, threadId);

      assert.isTrue(
        responses.some(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            "result" in entry &&
            typeof entry.result === "object" &&
            entry.result !== null &&
            "outcome" in entry.result &&
            typeof entry.result.outcome === "object" &&
            entry.result.outcome !== null &&
            "optionId" in entry.result.outcome &&
            entry.result.outcome.optionId === "agent-defined-approval-id",
        ),
      );

      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("handles xAI ask_user_question extension requests", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-xai-ask-user-question");
      const { adapter } = yield* makeInMemoryGrokAdapter({ emitXAiAskUserQuestion: true });
      const requested =
        yield* Deferred.make<Extract<ProviderRuntimeEvent, { type: "user-input.requested" }>>();
      const resolved =
        yield* Deferred.make<Extract<ProviderRuntimeEvent, { type: "user-input.resolved" }>>();

      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (String(event.threadId) !== String(threadId)) {
          return Effect.void;
        }
        if (event.type === "user-input.requested") {
          return Deferred.succeed(requested, event).pipe(Effect.ignore);
        }
        if (event.type === "user-input.resolved") {
          return Deferred.succeed(resolved, event).pipe(Effect.ignore);
        }
        return Effect.void;
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({ threadId, input: "ask before continuing", attachments: [] })
        .pipe(Effect.forkChild);

      const requestedEvent = yield* Deferred.await(requested);
      assert.equal(requestedEvent.payload.questions.length, 1);
      assert.equal(requestedEvent.payload.questions[0]?.id, "Which scope should Grok use?");
      assert.equal(requestedEvent.payload.questions[0]?.question, "Which scope should Grok use?");
      assert.equal(requestedEvent.raw?.method, "_x.ai/ask_user_question");

      yield* adapter.respondToUserInput(
        threadId,
        ApprovalRequestId.make(String(requestedEvent.requestId)),
        {
          "Which scope should Grok use?": "Workspace",
        },
      );

      // Exercise the public response boundary again before awaiting native
      // settlement. A successful duplicate ACK would wrongly let a losing
      // responder claim the first caller's eventual resolution.
      const duplicate = yield* Effect.exit(
        adapter.respondToUserInput(
          threadId,
          ApprovalRequestId.make(String(requestedEvent.requestId)),
          { "Which scope should Grok use?": "Workspace" },
        ),
      );
      assert.equal(duplicate._tag, "Failure");

      const resolvedEvent = yield* Deferred.await(resolved);
      assert.deepEqual(resolvedEvent.payload.answers, {
        "Which scope should Grok use?": "Workspace",
      });
      assert.equal(String(resolvedEvent.turnId), String(requestedEvent.turnId));
      yield* Fiber.join(sendTurnFiber);

      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("continues streaming events when native notification logging fails", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-native-log-failure");
      const { adapter } = yield* makeInMemoryGrokAdapter(
        {},
        {
          nativeEventLogger: {
            filePath: "memory://grok-native-events",
            write: (record: unknown) =>
              typeof record === "object" &&
              record !== null &&
              "event" in record &&
              typeof record.event === "object" &&
              record.event !== null &&
              "kind" in record.event &&
              record.event.kind === "notification"
                ? Effect.die(new Error("native log write failed"))
                : Effect.void,
            close: () => Effect.void,
          },
        },
      );
      const contentDelta = yield* Deferred.make<void>();
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "content.delta" ? Deferred.succeed(contentDelta, undefined) : Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId, input: "keep streaming", attachments: [] });
      yield* Deferred.await(contentDelta);

      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  // Production calls startSession from a request fiber that finishes as soon as
  // the session exists. `Effect.forkChild` made the notification consumer a
  // child of that fiber, and Effect interrupts a fiber's children when it
  // completes, so the consumer died on return and every later session/update
  // was dropped: the thread sat on "Working" forever while the provider
  // streamed its whole turn. Every other test here calls startSession directly
  // from the test fiber, which never completes, so the consumer survived and
  // the bug stayed invisible. Running it in a fiber that finishes is what
  // reproduces production.
  it.effect("keeps consuming notifications after the startSession fiber completes", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-consumer-outlives-start-session");
      const { adapter } = yield* makeInMemoryGrokAdapter();

      // These are passive failure labels, not startup/event readiness receipts.
      // Preserve the original guard error and cancellation: the observer never
      // reads the cause, and even a logger defect cannot replace that failure.
      type GuardPhase = "start-session-join" | "turn-completed" | "send-turn-join";
      let guardPhase: GuardPhase = "start-session-join";
      let guardFailureReported = false;
      const reportGuardFailure = () =>
        Effect.suspend(() => {
          if (guardFailureReported) return Effect.void;
          guardFailureReported = true;
          return Effect.logError("Synthetic Grok notification lifetime guard failed", {
            phase: guardPhase,
          }).pipe(Effect.catchCause(() => Effect.void));
        });

      const runtimeEvents: ProviderRuntimeEvent[] = [];
      const turnCompleted = yield* Deferred.make<void>();
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          runtimeEvents.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.completed" && String(event.threadId) === String(threadId)
              ? Deferred.succeed(turnCompleted, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        ),
      ).pipe(Effect.forkChild);

      const startSessionFiber = yield* adapter
        .startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        })
        .pipe(Effect.forkChild);
      guardPhase = "start-session-join";
      yield* Fiber.join(startSessionFiber).pipe(
        Effect.timeout("10 seconds"),
        Effect.tapError(reportGuardFailure),
      );

      // Forked, and the assertion waits on the projected event rather than on
      // sendTurn: with the consumer dead the turn never settles, so awaiting it
      // directly would hang until the suite timeout instead of failing here.
      const sendTurnFiber = yield* adapter
        .sendTurn({ threadId, input: "hello grok", attachments: [] })
        .pipe(Effect.forkChild);
      guardPhase = "turn-completed";
      yield* Deferred.await(turnCompleted).pipe(
        Effect.timeout("10 seconds"),
        Effect.tapError(reportGuardFailure),
      );
      guardPhase = "send-turn-join";
      yield* Fiber.join(sendTurnFiber).pipe(
        Effect.timeout("10 seconds"),
        Effect.tapError(reportGuardFailure),
      );

      const delta = runtimeEvents.find(
        (event) => event.type === "content.delta" && String(event.threadId) === String(threadId),
      );
      assert.isDefined(
        delta,
        "no content.delta was projected after the startSession fiber completed",
      );
      if (delta?.type === "content.delta") {
        assert.equal(delta.payload.delta, "hello from mock");
      }

      yield* Fiber.interrupt(runtimeEventsFiber);
      yield* adapter.stopSession(threadId);
      // Live clock so the timeouts above are real: under the default test clock
      // they wait on virtual time that never advances, and a regression would
      // hang until the suite timeout instead of failing here.
    }).pipe(TestClock.withLive),
  );

  it.effect("steers only the exact active Grok turn through x.ai/interject", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-live-steer");
      const { adapter, requests } = yield* makeInMemoryGrokAdapter({ hangPromptForever: true });
      const started = yield* Deferred.make<TurnId>();
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "turn.started" && event.turnId
          ? Deferred.succeed(started, event.turnId).pipe(Effect.asVoid)
          : Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const promptFiber = yield* adapter
        .sendTurn({ threadId, input: "keep working", attachments: [] })
        .pipe(Effect.forkChild);
      const turnId = yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"));

      const stale = yield* adapter
        .steerTurn({
          threadId,
          expectedTurnId: TurnId.make("stale-turn"),
          input: "stale guidance",
          attachments: [],
        })
        .pipe(Effect.flip);
      assert.equal(stale._tag, "ProviderAdapterValidationError");

      const steered = yield* adapter.steerTurn({
        threadId,
        expectedTurnId: turnId,
        input: "use the safer implementation",
        attachments: [],
      });
      assert.equal(steered.turnId, turnId);
      const interjectRequest = requests.find((entry) => entry.method === "x.ai/interject");
      assert.isDefined(interjectRequest);
      assert.deepEqual(interjectRequest?.params, {
        sessionId: "mock-session-1",
        text: "use the safer implementation",
        interjectionId: (interjectRequest?.params as { interjectionId?: unknown })?.interjectionId,
      });
      assert.isString((interjectRequest?.params as { interjectionId?: unknown })?.interjectionId);

      yield* adapter.interruptTurn(threadId, turnId);
      yield* Fiber.join(promptFiber).pipe(Effect.timeout("2 seconds"));
      yield* Fiber.interrupt(eventsFiber);
    }).pipe(TestClock.withLive),
  );

  it.effect("round-trips xAI plan approval and emits the proposed plan", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-plan-approval");
      const { adapter } = yield* makeInMemoryGrokAdapter({ emitXAiExitPlanMode: true });
      const events: ProviderRuntimeEvent[] = [];
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)).pipe(
          Effect.andThen(
            event.type === "request.opened" && event.requestId
              ? adapter.respondToRequest(
                  threadId,
                  ApprovalRequestId.make(String(event.requestId)),
                  "accept",
                )
              : Effect.void,
          ),
        ),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "make a plan",
        attachments: [],
        interactionMode: "plan",
      });
      yield* waitForSessionReady(adapter, threadId);

      assert.isTrue(events.some((event) => event.type === "turn.proposed.completed"));
      assert.isTrue(events.some((event) => event.type === "request.resolved"));
      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("reports monotonic xAI usage and persists its resume baseline", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-usage");
      const { adapter, requests } = yield* makeInMemoryGrokAdapter();
      const usageEvents: ProviderRuntimeEvent[] = [];
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          if (event.type === "thread.token-usage.updated") usageEvents.push(event);
        }),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId, input: "first", attachments: [] });
      yield* waitForSessionReady(adapter, threadId);
      yield* adapter.sendTurn({ threadId, input: "second", attachments: [] });
      yield* waitForSessionReady(adapter, threadId);
      const used = usageEvents.flatMap((event) =>
        event.type === "thread.token-usage.updated" ? [event.payload.usage.usedTokens] : [],
      );
      assert.deepEqual(
        used,
        [...used].toSorted((left, right) => left - right),
      );
      assert.isAbove(used.at(-1) ?? 0, 0);
      const snapshots = usageEvents.flatMap((event) =>
        event.type === "thread.token-usage.updated" ? [event.payload.usage] : [],
      );
      assert.deepInclude(snapshots[0] ?? {}, {
        usedTokens: 15,
        maxTokens: 500_000,
        inputTokens: 10,
        cachedInputTokens: 1,
        cacheWriteInputTokens: 2,
        outputTokens: 5,
        reasoningOutputTokens: 2,
      });
      assert.deepInclude(snapshots[1] ?? {}, {
        usedTokens: 25,
        totalProcessedTokens: 30,
        maxTokens: 500_000,
        inputTokens: 20,
        totalInputTokens: 20,
        totalCachedInputTokens: 2,
        totalCacheWriteInputTokens: 4,
        outputTokens: 5,
        totalOutputTokens: 10,
        reasoningOutputTokens: 2,
        totalReasoningOutputTokens: 4,
      });
      assert.isTrue(requests.some((entry) => entry.method === "_x.ai/session/usage"));
      assert.isFalse(requests.some((entry) => entry.method === "x.ai/session/usage"));
      const session = (yield* adapter.listSessions())[0];
      assert.deepInclude(session?.resumeCursor as Record<string, unknown>, {
        schemaVersion: 1,
        sessionId: "mock-session-1",
      });
      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("announces the resumed Grok offset separately from final-call context", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-usage-resumed");
      const { adapter } = yield* makeInMemoryGrokAdapter();
      const events: ProviderRuntimeEvent[] = [];
      const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkChild);
      const baseline = {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 10,
        cacheWriteInputTokens: 20,
        reasoningOutputTokens: 15,
      };
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        resumeCursor: {
          schemaVersion: 1,
          sessionId: "mock-session-1",
          usage: { ...baseline, totalTokens: 150, durationMs: 500, extra: "private" },
          lastContextTokens: 80,
        },
      });
      yield* adapter.sendTurn({ threadId, input: "after resume", attachments: [] });
      yield* waitForSessionReady(adapter, threadId);
      const start = events.find((event) => event.type === "session.started");
      // Project only the five accounting values. Raw cursor fields, provider
      // identifiers, timing and the previous context must stay outside them.
      assert.deepInclude(start?.payload.resume as object, {
        resumed: true,
        usageBaseline: baseline,
      });
      const usage = events.find((event) => event.type === "thread.token-usage.updated");
      assert.deepInclude(usage?.payload.usage ?? {}, {
        usedTokens: 15,
        totalProcessedTokens: 165,
        totalInputTokens: 110,
        totalOutputTokens: 55,
        totalCachedInputTokens: 11,
        totalCacheWriteInputTokens: 22,
        totalReasoningOutputTokens: 17,
      });
      yield* Fiber.interrupt(eventsFiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("falls back to the unprefixed Grok usage method only on method-not-found", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-usage-method-fallback");
      const { adapter, requests } = yield* makeInMemoryGrokAdapter({
        disableUnderscoreUsage: true,
      });
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      yield* adapter.sendTurn({ threadId, input: "measure this", attachments: [] });
      yield* waitForSessionReady(adapter, threadId);

      assert.isTrue(requests.some((entry) => entry.method === "_x.ai/session/usage"));
      assert.isTrue(requests.some((entry) => entry.method === "x.ai/session/usage"));
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("rewinds only Grok conversation state through the native xAI extension", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-native-rewind");
      const { adapter, requests } = yield* makeInMemoryGrokAdapter();
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      yield* adapter.sendTurn({ threadId, input: "first", attachments: [] });
      yield* waitForSessionReady(adapter, threadId);
      yield* adapter.sendTurn({ threadId, input: "second", attachments: [] });
      yield* waitForSessionReady(adapter, threadId);

      const snapshot = yield* adapter.rollbackThread(threadId, 1);
      assert.strictEqual(snapshot.turns.length, 1);
      assert.isTrue(requests.some((entry) => entry.method === "_x.ai/rewind/points"));
      assert.isTrue(
        requests.some(
          (entry) =>
            entry.method === "_x.ai/rewind/execute" &&
            typeof entry.params === "object" &&
            entry.params !== null &&
            "mode" in entry.params &&
            entry.params.mode === "conversation_only" &&
            "targetPromptIndex" in entry.params &&
            entry.params.targetPromptIndex === 1,
        ),
      );
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("controls Grok goals through slash commands and structured provider state", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-goal-control");
      const grokHome = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-goal-home-")),
      );
      const { adapter, requests } = yield* makeInMemoryGrokAdapter(
        { hangPromptForever: true, grokHome },
        undefined,
        { homePath: grokHome },
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });

      const started = yield* adapter.setGoal!({
        threadId,
        objective: "Finish the repository review",
        status: "active",
        tokenBudget: null,
      });
      assert.equal(started?.objective, "Finish the repository review");
      assert.equal(started?.status, "active");

      const paused = yield* adapter.setGoal!({ threadId, status: "paused" });
      assert.equal(paused?.status, "paused");
      const resumed = yield* adapter.setGoal!({ threadId, status: "active" });
      assert.equal(resumed?.status, "active");
      assert.equal((yield* adapter.getGoal!(threadId))?.objective, "Finish the repository review");

      const budgetError = yield* adapter.setGoal!({ threadId, tokenBudget: 10_000 }).pipe(
        Effect.flip,
      );
      assert.equal(budgetError?._tag, "ProviderAdapterValidationError");

      assert.deepEqual(yield* adapter.clearGoal!(threadId), { cleared: true });
      assert.isNull(yield* adapter.getGoal!(threadId));
      assert.isAtLeast(
        requests.filter((entry) => entry.method === "session/load").length,
        1,
        "goal mutations must resume a fresh child after retiring an active prompt",
      );

      yield* adapter.stopSession(threadId);
    }).pipe(TestClock.withLive),
  );

  it.effect(
    "preserves additionalDirectories and --add-dir across Grok goal pause, resume, clear, and guarded restarts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempRoot = yield* Effect.acquireRelease(
            Effect.promise(() =>
              NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-goal-add-dir-")),
            ),
            (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
          );
          const grokHome = NodePath.join(tempRoot, "grok-home");
          const extraDirA = NodePath.join(tempRoot, "extra-a");
          const extraDirB = NodePath.join(tempRoot, "extra-b");
          yield* Effect.promise(() =>
            Promise.all([
              NodeFSP.mkdir(grokHome, { recursive: true }),
              NodeFSP.mkdir(extraDirA, { recursive: true }),
              NodeFSP.mkdir(extraDirB, { recursive: true }),
            ]),
          );
          const expectedDirs = [NodePath.resolve(extraDirA), NodePath.resolve(extraDirB)];

          const threadId = ThreadId.make("grok-goal-add-dir");
          const { adapter, requests, spawns } = yield* makeInMemoryGrokAdapter(
            { hangPromptForever: true, grokHome },
            undefined,
            { homePath: grokHome },
          );
          const initialSession = yield* adapter.startSession({
            threadId,
            provider: ProviderDriverKind.make("grok"),
            cwd: process.cwd(),
            additionalDirectories: [extraDirA, extraDirB],
            runtimeMode: "full-access",
          });
          assert.deepEqual(initialSession.additionalDirectories, expectedDirs);
          assert.deepEqual(extractAddDirs(spawns[0]?.args ?? []), expectedDirs);

          const started = yield* adapter.setGoal!({
            threadId,
            objective: "Keep extra workspaces attached across goal mutations",
            status: "active",
            tokenBudget: null,
          });
          assert.equal(started?.status, "active");

          // Pause during the active goal turn forces retireAndResumeForGoalMutation.
          const paused = yield* adapter.setGoal!({ threadId, status: "paused" });
          assert.equal(paused?.status, "paused");
          assert.isAtLeast(spawns.length, 2);
          assert.deepEqual(extractAddDirs(spawns[1]?.args ?? []), expectedDirs);

          const sessionsAfterPause = yield* adapter.listSessions();
          const pausedSession = sessionsAfterPause.find((entry) => entry.threadId === threadId);
          assert.isDefined(pausedSession);
          assert.notEqual(pausedSession?.subagentRuntimeId, initialSession.subagentRuntimeId);
          assert.deepEqual(pausedSession?.additionalDirectories, expectedDirs);

          // Resume and clear also retire/respawn during the hanging goal prompts.
          const resumed = yield* adapter.setGoal!({ threadId, status: "active" });
          assert.equal(resumed?.status, "active");
          assert.deepEqual(yield* adapter.clearGoal!(threadId), { cleared: true });

          assert.isAtLeast(requests.filter((entry) => entry.method === "session/load").length, 3);
          for (const launch of spawns) {
            assert.deepEqual(extractAddDirs(launch.args), expectedDirs);
          }
          const finalSession = (yield* adapter.listSessions()).find(
            (entry) => entry.threadId === threadId,
          );
          assert.deepEqual(finalSession?.additionalDirectories, expectedDirs);
          yield* adapter.stopSession(threadId);

          // Guarded reasoning-effort restart via sendTurn also preserves --add-dir.
          const guardedThreadId = ThreadId.make("grok-guarded-restart-add-dir");
          const guarded = yield* makeInMemoryGrokAdapter({}, undefined, { homePath: grokHome });
          const guardedInitial = yield* guarded.adapter.startSession({
            threadId: guardedThreadId,
            provider: ProviderDriverKind.make("grok"),
            cwd: process.cwd(),
            additionalDirectories: [extraDirA, extraDirB],
            runtimeMode: "full-access",
            modelSelection: {
              instanceId: ProviderInstanceId.make("grok"),
              model: "grok-build",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          });
          assert.deepEqual(guardedInitial.additionalDirectories, expectedDirs);
          assert.deepEqual(extractAddDirs(guarded.spawns[0]?.args ?? []), expectedDirs);

          assert.isDefined(guardedInitial.providerInstanceId);
          if (!guardedInitial.providerInstanceId) return;
          yield* guarded.adapter.sendTurn({
            threadId: guardedThreadId,
            input: "continue with lower reasoning",
            attachments: [],
            modelSelection: {
              instanceId: guardedInitial.providerInstanceId,
              model: "grok-build",
              options: [{ id: "reasoningEffort", value: "low" }],
            },
          });
          assert.equal(guarded.spawns.length, 2);
          assert.deepEqual(extractAddDirs(guarded.spawns[1]?.args ?? []), expectedDirs);
          const guardedAfter = (yield* guarded.adapter.listSessions()).find(
            (entry) => entry.threadId === guardedThreadId,
          );
          assert.notEqual(guardedAfter?.subagentRuntimeId, guardedInitial.subagentRuntimeId);
          assert.deepEqual(guardedAfter?.additionalDirectories, expectedDirs);
          yield* guarded.adapter.stopSession(guardedThreadId);

          // Sessions without extra folders still omit --add-dir across goal pause.
          const plainThreadId = ThreadId.make("grok-goal-no-add-dir");
          const plain = yield* makeInMemoryGrokAdapter(
            { hangPromptForever: true, grokHome },
            undefined,
            { homePath: grokHome },
          );
          yield* plain.adapter.startSession({
            threadId: plainThreadId,
            provider: ProviderDriverKind.make("grok"),
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          yield* plain.adapter.setGoal!({
            threadId: plainThreadId,
            objective: "No extra directories",
            status: "active",
            tokenBudget: null,
          });
          yield* plain.adapter.setGoal!({ threadId: plainThreadId, status: "paused" });
          assert.isAtLeast(plain.spawns.length, 2);
          for (const launch of plain.spawns) {
            assert.deepEqual(extractAddDirs(launch.args), []);
          }
          const plainAfter = (yield* plain.adapter.listSessions()).find(
            (entry) => entry.threadId === plainThreadId,
          );
          assert.isUndefined(plainAfter?.additionalDirectories);
          yield* plain.adapter.stopSession(plainThreadId);
        }),
      ).pipe(TestClock.withLive),
  );

  it.effect("retries a fragmented Grok goal snapshot but rejects stable malformed JSON", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-goal-fragmented-state");
      const grokHome = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-goal-fragmented-home-")),
      );
      const { adapter } = yield* makeInMemoryGrokAdapter({}, undefined, { homePath: grokHome });
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });

      const goalStatePath = NodePath.join(
        grokHome,
        "sessions",
        encodeURIComponent(process.cwd()),
        encodeURIComponent("mock-session-1"),
        "goal",
        "state.json",
      );
      const serializedGoal = `${encodeProviderJsonString({
        objective: "Finish the fragmented state review",
        status: "active",
        token_budget: null,
        elapsed_ms: 1_000,
        created_at: "2026-09-01T00:00:00.000Z",
        updated_at: null,
        tokens_used_high_water: 42,
      })}\n`;
      const splitAt = Math.floor(serializedGoal.length / 2);
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.dirname(goalStatePath), { recursive: true }),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(goalStatePath, serializedGoal.slice(0, splitAt), "utf8"),
      );
      const finishWrite = yield* Effect.sleep("40 millis").pipe(
        Effect.andThen(
          Effect.promise(() =>
            NodeFSP.appendFile(goalStatePath, serializedGoal.slice(splitAt), "utf8"),
          ),
        ),
        Effect.forkScoped,
      );

      const goal = yield* adapter.getGoal!(threadId);
      assert.equal(goal?.objective, "Finish the fragmented state review");
      assert.equal(goal?.tokensUsed, 42);
      yield* Fiber.join(finishWrite);

      yield* Effect.promise(() =>
        NodeFSP.writeFile(goalStatePath, '{"objective":"persistent malformed state', "utf8"),
      );
      const malformedError = yield* adapter.getGoal!(threadId).pipe(Effect.flip);
      if (malformedError._tag !== "ProviderAdapterRequestError") {
        assert.fail(`Expected ProviderAdapterRequestError, received ${malformedError._tag}`);
      }
      assert.equal(malformedError.method, "thread/goal/get");

      yield* Effect.promise(() => NodeFSP.writeFile(goalStatePath, '{"status":"active"}', "utf8"));
      const invalidSchemaError = yield* adapter.getGoal!(threadId).pipe(Effect.flip);
      assert.equal(invalidSchemaError._tag, "ProviderAdapterRequestError");

      yield* Effect.promise(() =>
        NodeFSP.writeFile(goalStatePath, Buffer.alloc(256 * 1024 + 1, 0x20)),
      );
      const oversizedError = yield* adapter.getGoal!(threadId).pipe(Effect.flip);
      assert.equal(oversizedError._tag, "ProviderAdapterRequestError");

      yield* adapter.stopSession(threadId);
    }).pipe(TestClock.withLive),
  );

  it.effect("revokes the scoped Cafe MCP credential without logging its bearer", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-mcp-credential");
      const secretToken = "mcp-secret-token-that-must-not-be-logged";
      const authSessionId = AuthSessionId.make("grok-mcp-auth-session");
      const revoked = yield* Ref.make<ReadonlyArray<string>>([]);
      const nativeRecords: unknown[] = [];
      const { adapter } = yield* makeInMemoryGrokAdapter(
        {},
        {
          nativeEventLogger: {
            filePath: "memory://grok-mcp-redaction",
            write: (record: unknown) => Effect.sync(() => nativeRecords.push(record)),
            close: () => Effect.void,
          },
          sessionCredentials: {
            issue: () =>
              DateTime.now.pipe(
                Effect.map((expiresAt) => ({
                  sessionId: authSessionId,
                  token: secretToken,
                  method: "bearer-session-token" as const,
                  client: { deviceType: "bot" as const },
                  expiresAt,
                  role: "owner" as const,
                })),
              ),
            revoke: (sessionId) =>
              Ref.update(revoked, (ids) => [...ids, String(sessionId)]).pipe(Effect.as(true)),
          },
        },
      );

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      yield* adapter.stopSession(threadId);

      assert.deepEqual(yield* Ref.get(revoked), [String(authSessionId)]);
      assert.notInclude(encodeProviderJsonString(nativeRecords), secretToken);
    }),
  );

  it.effect(
    "does not deadlock when prompt settlement races stopSession, startSession replacement, or stopAll",
    () =>
      Effect.gen(function* () {
        let disposeEntered = yield* Deferred.make<void>();
        let releaseDispose = yield* Deferred.make<void>();
        let failPromptGate = yield* Deferred.make<void>();
        let scopeFinalizerHook: (() => Effect.Effect<void>) | undefined;
        let scopeFinalizerCompleted = false;
        let generation = 0;

        const releaseBroker = installSchedulingSessionBroker({
          bind: async () => {
            const currentGeneration = ++generation;
            let disposed = false;
            return {
              name: "cafe-scheduling",
              launch: {
                command: process.execPath,
                args: [NodePath.join(process.cwd(), "synthetic-scheduling-bridge.mjs")],
                env: { CAFE_CODE_SCHEDULING_CONNECTION_FILE: `lock-test-${currentGeneration}` },
              },
              activate: async () => undefined,
              dispose: async () => {
                if (disposed) return;
                disposed = true;
                if (currentGeneration === 1 || currentGeneration === 3) {
                  await Effect.runPromise(Deferred.succeed(disposeEntered, undefined));
                  await Effect.runPromise(Deferred.await(releaseDispose));
                }
              },
            };
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(releaseBroker));

        const makeRuntime: NonNullable<GrokAdapterLiveOptions["makeRuntime"]> = () =>
          Effect.gen(function* () {
            const runtimeGeneration = generation;
            if (runtimeGeneration === 2) {
              yield* Effect.addFinalizer(() =>
                (scopeFinalizerHook?.() ?? Effect.void).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      scopeFinalizerCompleted = true;
                    }),
                  ),
                  Effect.ignore,
                ),
              );
            }
            const unexpected = () => Effect.die(new Error("Unexpected synthetic ACP operation."));
            const runtime: AcpSessionRuntime["Service"] = {
              handleExtRequest: () => Effect.void,
              handleRequestPermission: () => Effect.void,
              handleElicitation: unexpected,
              handleReadTextFile: unexpected,
              handleWriteTextFile: unexpected,
              handleCreateTerminal: unexpected,
              handleTerminalOutput: unexpected,
              handleTerminalWaitForExit: unexpected,
              handleTerminalKill: unexpected,
              handleTerminalRelease: unexpected,
              handleSessionUpdate: unexpected,
              handleElicitationComplete: unexpected,
              handleUnknownExtRequest: unexpected,
              handleUnknownExtNotification: unexpected,
              handleExtNotification: unexpected,
              start: () =>
                Effect.succeed({
                  sessionId: `synthetic-session-${runtimeGeneration}`,
                  initializeResult: { protocolVersion: 1 },
                  sessionSetupResult: { sessionId: `synthetic-session-${runtimeGeneration}` },
                  modelConfigId: undefined,
                }),
              getEvents: () => Stream.never,
              drainEvents: Effect.void,
              finishPromptEvents: Effect.void,
              getConfigOptions: Effect.succeed([]),
              getAvailableCommands: Effect.succeed([]),
              prompt: () =>
                Deferred.await(failPromptGate).pipe(
                  Effect.andThen(
                    Effect.fail(EffectAcpErrors.AcpRequestError.internalError("prompt failed")),
                  ),
                ),
              cancel: Effect.void,
              setConfigOption: unexpected,
              setModel: unexpected,
              setSessionModel: unexpected,
              request: unexpected,
              notify: unexpected,
            };
            return runtime;
          });

        const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
          makeRuntime,
          sessionCredentials: testSessionCredentials,
        });

        // 1) stopSession holds thread lock inside stopSessionInternal while prompt fails
        //    and its uninterruptible onExit handler awaits that same thread lock.
        const stopThreadId = ThreadId.make("grok-lock-order-stop-session");
        yield* adapter.startSession({
          threadId: stopThreadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        yield* adapter.sendTurn({ threadId: stopThreadId, input: "fail during stop" });
        const stopFiber = yield* adapter.stopSession(stopThreadId).pipe(Effect.forkChild);
        yield* Deferred.await(disposeEntered);
        yield* Deferred.succeed(failPromptGate, undefined);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseDispose, undefined);
        yield* Fiber.join(stopFiber).pipe(Effect.timeout("2 seconds"));
        assert.isFalse(yield* adapter.hasSession(stopThreadId));

        // 2) startSession replacement holds thread lock while retiring existing session whose
        //    scope finalizer acquires that same thread lock via rollbackThread.
        const replaceThreadId = ThreadId.make("grok-lock-order-start-replacement");
        const firstSession = yield* adapter.startSession({
          threadId: replaceThreadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        scopeFinalizerHook = () => adapter.rollbackThread(replaceThreadId, 0).pipe(Effect.ignore);
        yield* adapter
          .startSession({
            threadId: replaceThreadId,
            cwd: process.cwd(),
            runtimeMode: "approval-required",
            resumeCursor: firstSession.resumeCursor,
          })
          .pipe(Effect.timeout("2 seconds"));
        assert.isTrue(scopeFinalizerCompleted);
        assert.isTrue(yield* adapter.hasSession(replaceThreadId));

        // 3) stopAll holds thread lock while prompt fails and awaits thread lock in onExit.
        disposeEntered = yield* Deferred.make<void>();
        releaseDispose = yield* Deferred.make<void>();
        failPromptGate = yield* Deferred.make<void>();
        yield* adapter.sendTurn({ threadId: replaceThreadId, input: "fail during stopAll" });
        const stopAllFiber = yield* adapter.stopAll().pipe(Effect.forkChild);
        yield* Deferred.await(disposeEntered);
        yield* Deferred.succeed(failPromptGate, undefined);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseDispose, undefined);
        yield* Fiber.join(stopAllFiber).pipe(Effect.timeout("2 seconds"));
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(TestClock.withLive),
  );

  it.effect(
    "retires an idle Grok session when its child exits unexpectedly and starts fresh on the next send",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("grok-unexpected-idle-exit");
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-idle-crash-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
        );
        const pidLogPath = NodePath.join(tempDir, "pids.log");
        const wrapperPath = yield* Effect.promise(() =>
          makeMockGrokWrapper({
            [GROK_TEST_CHILD_PID_LOG_PATH_ENV]: pidLogPath,
          }),
        );
        const adapter = yield* makeTestAdapter(wrapperPath);
        const exited =
          yield* Deferred.make<
            Extract<ProviderRuntimeEvent, { readonly type: "session.exited" }>
          >();
        const turnCompleted =
          yield* Deferred.make<
            Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" }>
          >();
        const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            if (event.threadId !== threadId) return;
            if (event.type === "session.exited") {
              yield* Deferred.succeed(exited, event);
            } else if (event.type === "turn.completed") {
              yield* Deferred.succeed(turnCompleted, event);
            }
          }),
        ).pipe(Effect.forkChild);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        const [firstPid] = yield* waitForProcessIds(pidLogPath, 1);
        assert.isDefined(firstPid);
        assert.isTrue(yield* adapter.hasSession(threadId));

        process.kill(firstPid!, "SIGKILL");
        yield* waitForProcessExit(firstPid!);

        const exitEvent = yield* Deferred.await(exited).pipe(Effect.timeout("5 seconds"));
        assert.equal(exitEvent.payload.exitKind, "error");
        assert.equal(exitEvent.payload.recoverable, true);
        assert.isFalse(yield* adapter.hasSession(threadId));
        assert.deepEqual(yield* adapter.listSessions(), []);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        const pidsAfterRestart = yield* waitForProcessIds(pidLogPath, 2);
        assert.notEqual(pidsAfterRestart[1], firstPid);
        yield* adapter.sendTurn({ threadId, input: "hello after crash", attachments: [] });
        const completed = yield* Deferred.await(turnCompleted).pipe(Effect.timeout("5 seconds"));
        assert.equal(completed.payload.state, "completed");

        yield* Fiber.interrupt(eventsFiber);
        yield* adapter.stopSession(threadId);
      }).pipe(TestClock.withLive),
  );

  it.effect(
    "fails the active turn and retires a Grok session when the child crashes mid-turn",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("grok-unexpected-midturn-exit");
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-midturn-crash-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
        );
        const pidLogPath = NodePath.join(tempDir, "pids.log");
        const wrapperPath = yield* Effect.promise(() =>
          writeGrokTestShim({
            directory: tempDir,
            name: "grok-midturn-crash",
            source: [
              '"use strict";',
              'const fs = require("node:fs");',
              'const url = require("node:url");',
              `const pidLogPath = ${JSON.stringify(pidLogPath)};`,
              "const firstRun = !fs.existsSync(pidLogPath);",
              'fs.appendFileSync(pidLogPath, `${process.pid}\\n`, "utf8");',
              "if (firstRun) {",
              '  process.env.CAFE_CODE_ACP_HANG_PROMPT_FOREVER = "1";',
              "}",
              `import(url.pathToFileURL(${JSON.stringify(mockAgentPath)}).href).catch((error) => {`,
              "  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`, () => process.exit(12));",
              "});",
            ].join("\n"),
          }),
        );
        const adapter = yield* makeTestAdapter(wrapperPath);
        const turnStarted = yield* Deferred.make<void>();
        const firstTurnFailed =
          yield* Deferred.make<
            Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" }>
          >();
        const secondTurnCompleted =
          yield* Deferred.make<
            Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" }>
          >();
        const exited =
          yield* Deferred.make<
            Extract<ProviderRuntimeEvent, { readonly type: "session.exited" }>
          >();
        const eventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            if (event.threadId !== threadId) return;
            if (event.type === "turn.started") {
              yield* Deferred.succeed(turnStarted, undefined);
            } else if (event.type === "turn.completed") {
              if (event.payload.state === "failed") {
                yield* Deferred.succeed(firstTurnFailed, event);
              } else {
                yield* Deferred.succeed(secondTurnCompleted, event);
              }
            } else if (event.type === "session.exited") {
              yield* Deferred.succeed(exited, event);
            }
          }),
        ).pipe(Effect.forkChild);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        const [firstPid] = yield* waitForProcessIds(pidLogPath, 1);
        assert.isDefined(firstPid);

        yield* adapter.sendTurn({ threadId, input: "hang then crash", attachments: [] });
        yield* Deferred.await(turnStarted);

        process.kill(firstPid!, "SIGKILL");
        yield* waitForProcessExit(firstPid!);

        const failedTurn = yield* Deferred.await(firstTurnFailed).pipe(Effect.timeout("5 seconds"));
        assert.equal(failedTurn.payload.state, "failed");
        const exitEvent = yield* Deferred.await(exited).pipe(Effect.timeout("5 seconds"));
        assert.equal(exitEvent.payload.exitKind, "error");
        assert.equal(exitEvent.payload.recoverable, true);
        assert.isFalse(yield* adapter.hasSession(threadId));
        assert.deepEqual(yield* adapter.listSessions(), []);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("grok"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId, input: "recover on fresh child", attachments: [] });
        const recoveredTurn = yield* Deferred.await(secondTurnCompleted).pipe(
          Effect.timeout("5 seconds"),
        );
        assert.equal(recoveredTurn.payload.state, "completed");

        yield* Fiber.interrupt(eventsFiber);
        yield* adapter.stopSession(threadId);
      }).pipe(TestClock.withLive),
  );

  it.effect(
    "retires the session when prompt fails with a terminal ACP transport error without awaitExit",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("grok-prompt-transport-retires");
        const promptErrors: ReadonlyArray<EffectAcpErrors.AcpError> = [
          new EffectAcpErrors.AcpProcessExitedError({ code: 1 }),
          new EffectAcpErrors.AcpInputStreamEndedError({}),
          new EffectAcpErrors.AcpTransportError({
            operation: "call-rpc",
            method: "session/prompt",
            cause: new Error("broken transport"),
          }),
        ];
        let attempt = 0;
        const closedScopes: number[] = [];

        const makeRuntime: NonNullable<GrokAdapterLiveOptions["makeRuntime"]> = () =>
          Effect.gen(function* () {
            const currentAttempt = ++attempt;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closedScopes.push(currentAttempt);
              }),
            );
            const unexpected = () => Effect.die(new Error("Unexpected synthetic ACP operation."));
            const runtime: AcpSessionRuntime["Service"] = {
              handleExtRequest: () => Effect.void,
              handleRequestPermission: () => Effect.void,
              handleElicitation: unexpected,
              handleReadTextFile: unexpected,
              handleWriteTextFile: unexpected,
              handleCreateTerminal: unexpected,
              handleTerminalOutput: unexpected,
              handleTerminalWaitForExit: unexpected,
              handleTerminalKill: unexpected,
              handleTerminalRelease: unexpected,
              handleSessionUpdate: unexpected,
              handleElicitationComplete: unexpected,
              handleUnknownExtRequest: unexpected,
              handleUnknownExtNotification: unexpected,
              handleExtNotification: unexpected,
              start: () =>
                Effect.succeed({
                  sessionId: `synthetic-session-${currentAttempt}`,
                  initializeResult: { protocolVersion: 1 },
                  sessionSetupResult: { sessionId: `synthetic-session-${currentAttempt}` },
                  modelConfigId: undefined,
                }),
              getEvents: () => Stream.never,
              drainEvents: Effect.void,
              finishPromptEvents: Effect.void,
              getConfigOptions: Effect.succeed([]),
              getAvailableCommands: Effect.succeed([]),
              prompt: () => {
                const failure = promptErrors[currentAttempt - 1];
                return failure
                  ? Effect.fail(failure)
                  : Effect.succeed({ stopReason: "end_turn" as const });
              },
              cancel: Effect.void,
              setConfigOption: unexpected,
              setModel: unexpected,
              setSessionModel: unexpected,
              request: unexpected,
              notify: unexpected,
            };
            return runtime;
          });

        const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
          makeRuntime,
          sessionCredentials: testSessionCredentials,
        });

        for (let idx = 0; idx < promptErrors.length; idx += 1) {
          const exited =
            yield* Deferred.make<
              Extract<ProviderRuntimeEvent, { readonly type: "session.exited" }>
            >();
          const failed =
            yield* Deferred.make<
              Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" }>
            >();
          const fiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.gen(function* () {
              if (event.threadId !== threadId) return;
              if (event.type === "turn.completed") yield* Deferred.succeed(failed, event);
              if (event.type === "session.exited") yield* Deferred.succeed(exited, event);
            }),
          ).pipe(Effect.forkChild);

          yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "approval-required",
          });
          yield* adapter.sendTurn({ threadId, input: `crash ${idx}` });
          const turnEvent = yield* Deferred.await(failed).pipe(Effect.timeout("2 seconds"));
          assert.equal(turnEvent.payload.state, "failed");
          const exitEvent = yield* Deferred.await(exited).pipe(Effect.timeout("2 seconds"));
          assert.equal(exitEvent.payload.exitKind, "error");
          assert.isFalse(yield* adapter.hasSession(threadId));
          assert.deepEqual(yield* adapter.listSessions(), []);
          yield* Fiber.interrupt(fiber);
        }

        // Next send starts a fresh session and succeeds.
        const recovered =
          yield* Deferred.make<
            Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" }>
          >();
        const fiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          event.threadId === threadId && event.type === "turn.completed"
            ? Deferred.succeed(recovered, event).pipe(Effect.asVoid)
            : Effect.void,
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        yield* adapter.sendTurn({ threadId, input: "succeed on fresh session" });
        const recoveredEvent = yield* Deferred.await(recovered).pipe(Effect.timeout("2 seconds"));
        assert.equal(recoveredEvent.payload.state, "completed");
        yield* Fiber.interrupt(fiber);
        yield* adapter.stopSession(threadId);
        assert.deepEqual(closedScopes, [1, 2, 3, 4]);
      }).pipe(TestClock.withLive),
  );

  it.effect(
    "reapIdleSession assigns subagentRuntimeId and closes only matching idle sessions",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("grok-reap-idle-session");
        let scopeClosed = false;
        const makeRuntime: NonNullable<GrokAdapterLiveOptions["makeRuntime"]> = () =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                scopeClosed = true;
              }),
            );
            const unexpected = () => Effect.die(new Error("Unexpected synthetic ACP operation."));
            const runtime: AcpSessionRuntime["Service"] = {
              handleExtRequest: () => Effect.void,
              handleRequestPermission: () => Effect.void,
              handleElicitation: unexpected,
              handleReadTextFile: unexpected,
              handleWriteTextFile: unexpected,
              handleCreateTerminal: unexpected,
              handleTerminalOutput: unexpected,
              handleTerminalWaitForExit: unexpected,
              handleTerminalKill: unexpected,
              handleTerminalRelease: unexpected,
              handleSessionUpdate: unexpected,
              handleElicitationComplete: unexpected,
              handleUnknownExtRequest: unexpected,
              handleUnknownExtNotification: unexpected,
              handleExtNotification: unexpected,
              start: () =>
                Effect.succeed({
                  sessionId: "grok-reap-idle-native",
                  initializeResult: { protocolVersion: 1 },
                  sessionSetupResult: { sessionId: "grok-reap-idle-native" },
                  modelConfigId: undefined,
                }),
              getEvents: () => Stream.never,
              drainEvents: Effect.void,
              finishPromptEvents: Effect.void,
              getConfigOptions: Effect.succeed([]),
              getAvailableCommands: Effect.succeed([]),
              prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
              cancel: Effect.void,
              setConfigOption: unexpected,
              setModel: unexpected,
              setSessionModel: unexpected,
              request: unexpected,
              notify: unexpected,
            };
            return runtime;
          });

        const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
          makeRuntime,
          sessionCredentials: testSessionCredentials,
        });

        const started = yield* adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        assert.isDefined(started.subagentRuntimeId);

        const wrongRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000099");
        assert.isFalse(yield* adapter.reapIdleSession!(threadId, wrongRuntimeId));
        assert.isTrue(yield* adapter.hasSession(threadId));
        assert.isFalse(scopeClosed);

        assert.isTrue(yield* adapter.reapIdleSession!(threadId, started.subagentRuntimeId!));
        assert.isFalse(yield* adapter.hasSession(threadId));
        assert.isTrue(scopeClosed);
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(TestClock.withLive),
  );

  it.effect(
    "does not block stopSession, interruptTurn, or stopAll while optional session/usage hangs, and still finishes turns once with last known usage",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-hanging-usage-")),
        );
        const grokHome = NodePath.join(tempDir, "grok-home");
        const runHungUsageScenario = (
          action: "stopSession" | "interruptTurn" | "stopAll" | "settle",
        ) =>
          Effect.gen(function* () {
            const requestLogPath = NodePath.join(tempDir, `requests-${action}.jsonl`);
            const wrapper = yield* Effect.promise(() =>
              makeMockGrokWrapper({
                CAFE_CODE_ACP_REQUEST_LOG_PATH: requestLogPath,
                CAFE_CODE_ACP_HANG_USAGE_FOREVER: "1",
              }),
            );
            const adapter = yield* makeTestAdapter(
              wrapper,
              action === "settle" ? { optionalUsageTimeout: "150 millis" } : undefined,
              { homePath: grokHome },
            );
            const threadId = ThreadId.make(`grok-hang-usage-${action}`);
            const completedEvents: Array<
              Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" }>
            > = [];
            const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
              Effect.sync(() => {
                if (event.threadId === threadId && event.type === "turn.completed") {
                  completedEvents.push(event);
                }
              }),
            ).pipe(Effect.forkScoped);

            yield* adapter.startSession({
              threadId,
              cwd: tempDir,
              runtimeMode: "full-access",
              resumeCursor: {
                schemaVersion: 1,
                sessionId: "mock-session-1",
                sandboxProfile: "off",
                usage: {
                  totalTokens: 77,
                  inputTokens: 50,
                  outputTokens: 27,
                  cachedInputTokens: 5,
                  cacheWriteInputTokens: 2,
                  reasoningOutputTokens: 4,
                  durationMs: 120,
                },
              },
            });
            const sent = yield* adapter.sendTurn({
              threadId,
              input: `prompt-${action}`,
            });

            // Wait until the child has actually received the hanging session/usage RPC.
            yield* waitForFileContent(requestLogPath, 80, "session/usage");

            if (action === "stopSession") {
              yield* adapter.stopSession(threadId).pipe(
                Effect.timeoutOrElse({
                  duration: "2 seconds",
                  orElse: () => Effect.die(new Error("stopSession timed out during hung usage")),
                }),
              );
              assert.isFalse(yield* adapter.hasSession(threadId));
            } else if (action === "interruptTurn") {
              yield* adapter.interruptTurn(threadId, sent.turnId).pipe(
                Effect.timeoutOrElse({
                  duration: "2 seconds",
                  orElse: () => Effect.die(new Error("interruptTurn timed out during hung usage")),
                }),
              );
              assert.isFalse(yield* adapter.hasSession(threadId));
            } else if (action === "stopAll") {
              yield* adapter.stopAll().pipe(
                Effect.timeoutOrElse({
                  duration: "2 seconds",
                  orElse: () => Effect.die(new Error("stopAll timed out during hung usage")),
                }),
              );
              assert.deepEqual(yield* adapter.listSessions(), []);
            } else {
              // Without Stop, the timed-out optional usage request still allows the
              // turn to finish cleanly with its last known usage.
              const readySession = yield* awaitSessionReadyLive(adapter, threadId);
              assert.equal(readySession.status, "ready");
              assert.isUndefined(readySession.activeTurnId);
              assert.deepEqual(
                (readySession.resumeCursor as { readonly usage?: unknown } | undefined)?.usage,
                {
                  totalTokens: 77,
                  inputTokens: 50,
                  outputTokens: 27,
                  cachedInputTokens: 5,
                  cacheWriteInputTokens: 2,
                  reasoningOutputTokens: 4,
                  durationMs: 120,
                },
              );
              yield* adapter.stopSession(threadId).pipe(
                Effect.timeoutOrElse({
                  duration: "2 seconds",
                  orElse: () => Effect.die(new Error("stopSession timed out after settle")),
                }),
              );
            }

            yield* Effect.sleep("50 millis");
            yield* Fiber.interrupt(collector);
            assert.equal(
              completedEvents.length,
              1,
              `expected exactly one terminal event for ${action}`,
            );
            assert.equal(completedEvents[0]?.turnId, sent.turnId);
          }).pipe(Effect.scoped);

        yield* runHungUsageScenario("stopSession");
        yield* runHungUsageScenario("interruptTurn");
        yield* runHungUsageScenario("stopAll");
        yield* runHungUsageScenario("settle");

        // Verify normal usage still arrives when the mock ACP child answers session/usage.
        yield* Effect.gen(function* () {
          const requestLogPath = NodePath.join(tempDir, "requests-normal-usage.jsonl");
          const wrapper = yield* Effect.promise(() =>
            makeMockGrokWrapper({
              CAFE_CODE_ACP_REQUEST_LOG_PATH: requestLogPath,
            }),
          );
          const adapter = yield* makeTestAdapter(wrapper, undefined, { homePath: grokHome });
          const threadId = ThreadId.make("grok-normal-usage-check");
          const usageEvents: Array<
            Extract<ProviderRuntimeEvent, { readonly type: "thread.token-usage.updated" }>
          > = [];
          const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              if (event.threadId === threadId && event.type === "thread.token-usage.updated") {
                usageEvents.push(event);
              }
            }),
          ).pipe(Effect.forkScoped);

          yield* adapter.startSession({
            threadId,
            cwd: tempDir,
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({ threadId, input: "normal usage turn" });
          const readySession = yield* awaitSessionReadyLive(adapter, threadId);
          assert.deepEqual(
            (readySession.resumeCursor as { readonly usage?: unknown } | undefined)?.usage,
            {
              totalTokens: 15,
              inputTokens: 10,
              outputTokens: 5,
              cachedInputTokens: 1,
              cacheWriteInputTokens: 2,
              reasoningOutputTokens: 2,
              durationMs: 25,
            },
          );
          assert.isAtLeast(usageEvents.length, 1);
          yield* Fiber.interrupt(collector);
          yield* adapter.stopSession(threadId);
        }).pipe(Effect.scoped);

        // Verify a hanging rewind/points extension request also never blocks stopSession.
        yield* Effect.gen(function* () {
          const requestLogPath = NodePath.join(tempDir, "requests-hang-rewind.jsonl");
          const wrapper = yield* Effect.promise(() =>
            makeMockGrokWrapper({
              CAFE_CODE_ACP_REQUEST_LOG_PATH: requestLogPath,
              CAFE_CODE_ACP_HANG_REWIND_FOREVER: "1",
            }),
          );
          const adapter = yield* makeTestAdapter(wrapper, undefined, { homePath: grokHome });
          const threadId = ThreadId.make("grok-hang-rewind-stop");
          yield* adapter.startSession({
            threadId,
            cwd: tempDir,
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({ threadId, input: "turn before hung rewind" });
          yield* awaitSessionReadyLive(adapter, threadId);
          const rewindFiber = yield* adapter.rollbackThread(threadId, 1).pipe(Effect.forkChild);
          yield* waitForFileContent(requestLogPath, 80, "rewind/points");
          yield* adapter.stopSession(threadId).pipe(
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () => Effect.die(new Error("stopSession timed out during hung rewind")),
            }),
          );
          assert.isFalse(yield* adapter.hasSession(threadId));
          const rewindExit = yield* Fiber.await(rewindFiber).pipe(
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () => Effect.die(new Error("rewindFiber timed out after stopSession")),
            }),
          );
          assert.equal(rewindExit._tag, "Failure");
        }).pipe(Effect.scoped);
      }).pipe(TestClock.withLive),
  );

  it.effect(
    "holds messages sent while a finished turn is settling instead of interjecting into it",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-settling-turn-")),
        );
        const requestLogPath = NodePath.join(tempDir, "requests.jsonl");
        const wrapper = yield* Effect.promise(() =>
          makeMockGrokWrapper({
            CAFE_CODE_ACP_REQUEST_LOG_PATH: requestLogPath,
            CAFE_CODE_ACP_HANG_USAGE_FOREVER: "1",
          }),
        );
        const adapter = yield* makeTestAdapter(
          wrapper,
          { optionalUsageTimeout: "400 millis" },
          { homePath: NodePath.join(tempDir, "grok-home") },
        );
        const threadId = ThreadId.make("grok-settling-turn");
        yield* adapter.startSession({ threadId, cwd: tempDir, runtimeMode: "full-access" });
        const first = yield* adapter.sendTurn({ threadId, input: "first" });
        // Grok has answered the prompt; only the optional usage read is pending.
        yield* waitForFileContent(requestLogPath, 80, "session/usage");

        const steered = yield* adapter
          .steerTurn({ threadId, expectedTurnId: first.turnId, input: "late guidance" })
          .pipe(Effect.result);
        assert.equal(steered._tag, "Failure");
        if (steered._tag === "Failure") {
          assert.include(steered.failure.message, "no active turn to steer");
        }

        const second = yield* adapter.sendTurn({ threadId, input: "second" });
        assert.notEqual(second.turnId, first.turnId);
        // Grok answers this prompt immediately too, so the next message arrives in
        // the same gap and must start its own turn rather than being refused.
        yield* Effect.sleep("100 millis");
        const third = yield* adapter.sendTurn({ threadId, input: "third" });
        assert.notEqual(third.turnId, second.turnId);
        const requests = yield* waitForFileContent(requestLogPath, 80);
        assert.notInclude(requests, "x.ai/interject");
        assert.notInclude(requests, "late guidance");
        yield* adapter.stopSession(threadId);
      }).pipe(Effect.scoped, TestClock.withLive),
  );

  it.effect("reports an unanswered rewind as unverified instead of unchanged", () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-unanswered-rewind-")),
      );
      const runRewind = (end: "timeout" | "stop", hang: "points" | "execute") =>
        Effect.gen(function* () {
          const requestLogPath = NodePath.join(tempDir, `requests-${end}-${hang}.jsonl`);
          const wrapper = yield* Effect.promise(() =>
            makeMockGrokWrapper({
              CAFE_CODE_ACP_REQUEST_LOG_PATH: requestLogPath,
              ...(hang === "points"
                ? { CAFE_CODE_ACP_HANG_REWIND_FOREVER: "1" }
                : { CAFE_CODE_ACP_HANG_REWIND_EXECUTE_FOREVER: "1" }),
            }),
          );
          const adapter = yield* makeTestAdapter(
            wrapper,
            end === "timeout" ? { rewindRequestTimeout: "250 millis" } : undefined,
            { homePath: NodePath.join(tempDir, "grok-home") },
          );
          const threadId = ThreadId.make(`grok-unanswered-rewind-${end}-${hang}`);
          yield* adapter.startSession({ threadId, cwd: tempDir, runtimeMode: "full-access" });
          yield* adapter.sendTurn({ threadId, input: "turn to remove" });
          yield* awaitSessionReadyLive(adapter, threadId);
          const rewinding = yield* adapter
            .rollbackThread(threadId, 1)
            .pipe(Effect.result, Effect.forkChild);
          yield* waitForFileContent(requestLogPath, 80, `rewind/${hang}`);
          if (end === "stop") yield* adapter.stopSession(threadId);
          const result = yield* Fiber.join(rewinding);
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure") {
            // Only an execute that was already sent can have removed messages.
            assert.equal(isProviderRewindOutcomeUnknown(result.failure), hang === "execute");
          }
          if (end === "timeout") {
            // The chat stays usable; the reservation ended with the attempt.
            const next = yield* adapter.sendTurn({ threadId, input: "after rewind" });
            assert.ok(next.turnId);
            yield* adapter.stopSession(threadId);
          }
        }).pipe(Effect.scoped);
      yield* runRewind("timeout", "points");
      yield* runRewind("timeout", "execute");
      yield* runRewind("stop", "execute");
    }).pipe(TestClock.withLive),
  );

  it.effect("cancels timed-out session/usage requests so no pending ACP entry leaks", () =>
    Effect.gen(function* () {
      const pendingRequests = new Set<number>();
      let nextId = 1;
      const threadId = ThreadId.make("grok-usage-pending-cleanup");
      const makeRuntime: NonNullable<GrokAdapterLiveOptions["makeRuntime"]> = () => {
        const runtime: AcpSessionRuntime["Service"] = {
          handleExtRequest: () => Effect.void,
          handleRequestPermission: () => Effect.void,
          handleElicitation: unexpectedSyntheticAcpOperation,
          handleReadTextFile: unexpectedSyntheticAcpOperation,
          handleWriteTextFile: unexpectedSyntheticAcpOperation,
          handleCreateTerminal: unexpectedSyntheticAcpOperation,
          handleTerminalOutput: unexpectedSyntheticAcpOperation,
          handleTerminalWaitForExit: unexpectedSyntheticAcpOperation,
          handleTerminalKill: unexpectedSyntheticAcpOperation,
          handleTerminalRelease: unexpectedSyntheticAcpOperation,
          handleSessionUpdate: unexpectedSyntheticAcpOperation,
          handleElicitationComplete: unexpectedSyntheticAcpOperation,
          handleUnknownExtRequest: unexpectedSyntheticAcpOperation,
          handleUnknownExtNotification: unexpectedSyntheticAcpOperation,
          handleExtNotification: unexpectedSyntheticAcpOperation,
          start: () =>
            Effect.succeed({
              sessionId: "grok-pending-cleanup-native",
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: { sessionId: "grok-pending-cleanup-native" },
              modelConfigId: undefined,
            }),
          getEvents: () => Stream.never,
          drainEvents: Effect.void,
          finishPromptEvents: Effect.void,
          getConfigOptions: Effect.succeed([]),
          getAvailableCommands: Effect.succeed([]),
          prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          cancel: Effect.void,
          setConfigOption: unexpectedSyntheticAcpOperation,
          setModel: unexpectedSyntheticAcpOperation,
          setSessionModel: unexpectedSyntheticAcpOperation,
          request: () => {
            const requestId = nextId++;
            pendingRequests.add(requestId);
            return Effect.never.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  pendingRequests.delete(requestId);
                }),
              ),
            );
          },
          notify: unexpectedSyntheticAcpOperation,
        };
        return Effect.succeed(runtime);
      };

      const adapter = yield* makeGrokAdapter(decodeGrokSettings({}), {
        makeRuntime,
        sessionCredentials: testSessionCredentials,
        optionalUsageTimeout: "50 millis",
      });

      const completed = yield* Deferred.make<void>();
      const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.threadId === threadId && event.type === "turn.completed"
          ? Deferred.succeed(completed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      ).pipe(Effect.forkScoped);

      yield* adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId, input: "time out usage" });
      yield* Deferred.await(completed).pipe(Effect.timeout("1 second"));
      assert.equal(pendingRequests.size, 0);
      yield* Fiber.interrupt(collector);
      yield* adapter.stopSession(threadId);
    }).pipe(TestClock.withLive),
  );

  it.effect(
    "expands ~/... homePath for the chat ACP child environment and host goal-state reads",
    () =>
      Effect.gen(function* () {
        const tempHome = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-chat-tilde-home-")),
        );
        const workspaceDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grok-chat-tilde-cwd-")),
        );
        // os.homedir reads USERPROFILE on Windows, even when HOME is present.
        const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
        const previousHome = process.env[homeKey];
        process.env[homeKey] = tempHome;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousHome === undefined) {
              delete process.env[homeKey];
            } else {
              process.env[homeKey] = previousHome;
            }
          }),
        );

        const wrapper = yield* Effect.promise(() => makeMockGrokWrapper());
        const spawned: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly grokHome: string | undefined;
        }> = [];
        const adapter = yield* provideGrokTestProcessSpawner(
          wrapper,
          Effect.gen(function* () {
            const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const capturingSpawner = ChildProcessSpawner.make((command) => {
              if (command._tag === "StandardCommand") {
                spawned.push({
                  command: command.command,
                  args: command.args,
                  grokHome: command.options.env?.GROK_HOME,
                });
              }
              return baseSpawner.spawn(command);
            });
            return yield* makeGrokAdapter(
              decodeGrokSettings({ binaryPath: wrapper, homePath: "~/grok-chat" }),
              {
                sessionCredentials: testSessionCredentials,
                environment: { PATH: process.env.PATH },
              },
            ).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner),
            );
          }),
        ).pipe(Effect.orDie);

        const expectedHome = NodePath.join(tempHome, "grok-chat");
        const threadId = ThreadId.make("grok-tilde-home-chat");
        yield* adapter.startSession({
          threadId,
          cwd: workspaceDir,
          runtimeMode: "full-access",
        });

        assert.equal(spawned.length, 1);
        assert.equal(spawned[0]?.command, wrapper);
        assert.deepEqual(spawned[0]?.args, [
          "--no-auto-update",
          "--sandbox",
          "off",
          "--permission-mode",
          "bypassPermissions",
          "agent",
          "--no-leader",
          "stdio",
        ]);
        assert.equal(spawned[0]?.grokHome, expectedHome);

        // Verify host-side goal state resolution reads the expanded ~/grok-chat
        // directory rather than a literal ./~/grok-chat folder.
        const goalPath = NodePath.join(
          expectedHome,
          "sessions",
          encodeURIComponent(workspaceDir),
          encodeURIComponent("mock-session-1"),
          "goal",
          "state.json",
        );
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.dirname(goalPath), { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            goalPath,
            JSON.stringify({
              objective: "Verify expanded goal home",
              status: "active",
              token_budget: null,
              elapsed_ms: 0,
              created_at: "2026-12-21T00:00:00.000Z",
              updated_at: null,
              tokens_used_high_water: 0,
            }),
            "utf8",
          ),
        );
        const goal = yield* adapter.getGoal!(threadId);
        assert.equal(goal?.objective, "Verify expanded goal home");
        assert.isFalse(NodeFS.existsSync(NodePath.join(workspaceDir, "~")));
        yield* adapter.stopSession(threadId);
      }).pipe(Effect.scoped, TestClock.withLive),
  );
});
